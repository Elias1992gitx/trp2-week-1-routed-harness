// The policy decides. Order: error handling, floors, cost ceiling, then the engine's advice
// clamped between the floor and the ceiling, then the no-switch rules. The engine's answer can
// raise a tier above a floor but can never take it below one.

import type { Advice } from "./engines.ts";
import type { Effort, Policy } from "./policy.ts";
import { clampEffort, rank, tierAt } from "./policy.ts";
import type { Features } from "./signals.ts";
import { firedSignals } from "./signals.ts";
import type { SwitchEstimate } from "./cost.ts";

export interface Decision {
  tier: string;
  effort: Effort;
  rule: string; // the policy rule that fired
  rules_checked: string[];
  floor: { tier: string; matched: string[] } | null;
  ceiling_hit: boolean;
}

export interface DecideInput {
  policy: Policy;
  advice: Advice;
  features: Features;
  currentTier: string;
  reason: "user" | "continuation" | "retry" | "direct";
  callsSinceSwitch: number;
  spentUsd: number;
  failedError?: string; // errorMessage of the failed request on a retry
  failedTier?: string;
  estimateFor: (target: string) => SwitchEstimate;
  latencyP50ByTier: Record<string, number | undefined>;
}

export function floorFor(
  policy: Policy,
  features: Features,
): { tier: string; matched: string[] } | null {
  let best: { tier: string; matched: string[] } | null = null;
  for (const f of policy.floors) {
    const re = new RegExp(f.path_pattern);
    const hits = features.touchedPaths.filter((p) => re.test(p));
    if (
      hits.length &&
      (!best || rank(policy, f.min_tier) > rank(policy, best.tier))
    )
      best = { tier: f.min_tier, matched: [f.name, ...hits.slice(0, 5)] };
  }
  return best;
}

function errorCode(msg: string | undefined): "429" | "503" | "413" | null {
  if (!msg) return null;
  if (/\b429\b|rate.?limit|quota|RESOURCE_EXHAUSTED/i.test(msg)) return "429";
  if (/\b503\b|overloaded|unavailable/i.test(msg)) return "503";
  if (
    /\b413\b|too large|context.{0,20}(length|window|overflow)|maximum context/i.test(
      msg,
    )
  )
    return "413";
  return null;
}

export function decide(i: DecideInput): Decision {
  const p = i.policy;
  const checked: string[] = [];
  const floor = floorFor(p, i.features);
  const floorRank = floor ? rank(p, floor.tier) : 0;
  const ceilingHit = i.spentUsd >= p.cost_ceiling_usd_per_task;
  // Over the cost ceiling, stop at tier2 unless a floor demands more.
  const capRank = ceilingHit
    ? Math.max(
        Math.min(rank(p, "tier2"), p.allowed_tiers.length - 1),
        floorRank,
      )
    : p.allowed_tiers.length - 1;
  const effortFor = (tier: string, e: Effort) => clampEffort(p.models[tier], e);

  // 1. A retry after a provider error: switch provider rather than hammer the same one.
  if (i.reason === "retry") {
    const code = errorCode(i.failedError);
    checked.push(`errors:${code ?? "other"}`);
    if (code && p.errors[code] === "switch_provider" && i.failedTier) {
      const failedProvider = p.models[i.failedTier].provider;
      const candidates = p.allowed_tiers.filter(
        (t) =>
          p.models[t].provider !== failedProvider && rank(p, t) >= floorRank,
      );
      // Prefer the closest tier at or above the failed one, else the closest below (never below a floor).
      const sorted = candidates.sort((a, b) => {
        const da = rank(p, a) - rank(p, i.failedTier!);
        const db = rank(p, b) - rank(p, i.failedTier!);
        return (da >= 0 ? da : 100 - da) - (db >= 0 ? db : 100 - db);
      });
      if (sorted.length) {
        const t = sorted[0];
        return {
          tier: t,
          effort: effortFor(t, i.advice.effort),
          rule: `errors.${code}: switch provider (${failedProvider} -> ${p.models[t].provider})`,
          rules_checked: checked,
          floor,
          ceiling_hit: ceilingHit,
        };
      }
    }
    const t = i.failedTier ?? i.currentTier;
    return {
      tier: t,
      effort: effortFor(t, i.advice.effort),
      rule: "errors: retry on the same model (no other provider allowed)",
      rules_checked: checked,
      floor,
      ceiling_hit: ceilingHit,
    };
  }

  // 2. Engine advice, clamped between floor and ceiling.
  let target = rank(p, i.advice.tier);
  checked.push(`engine:${i.advice.tier}`);
  let rule =
    target > rank(p, i.currentTier)
      ? "step_up"
      : target < rank(p, i.currentTier)
        ? "step_down"
        : "stay";
  if (target < floorRank) {
    target = floorRank;
    rule = `floor:${floor!.matched[0]}`;
    checked.push("floor raised the engine's answer");
  }
  if (target > capRank) {
    target = capRank;
    rule = "cost_ceiling";
    checked.push(`cost ceiling $${p.cost_ceiling_usd_per_task} reached`);
  }
  // Cold cache (idle past the cache lifetime, after a compaction, or no cached prefix yet): a
  // switch costs no more than staying, so step back down to the start tier when nothing is wrong.
  if (
    rule === "stay" &&
    p.step_down.prefer_when_cache_cold &&
    target > Math.max(rank(p, p.start_tier), floorRank) &&
    firedSignals(i.features, p).length === 0 &&
    !i.estimateFor(i.currentTier).stay.cache_warm
  ) {
    target = Math.max(rank(p, p.start_tier), floorRank);
    rule = "step_down.cache_cold";
    checked.push("cache cold and no signal fired: switching costs no more than staying");
  }
  let tier = tierAt(p, target);

  // 3. No-switch rules. A floor always applies; everything else must pass them.
  if (tier !== i.currentTier && !rule.startsWith("floor")) {
    const est = i.estimateFor(tier);
    const warm = est.stay.cache_warm;
    if (i.callsSinceSwitch < p.no_switch.min_calls_between_switches) {
      checked.push(
        `no_switch.min_calls_between_switches (${i.callsSinceSwitch} < ${p.no_switch.min_calls_between_switches})`,
      );
      return {
        tier: i.currentTier,
        effort: effortFor(i.currentTier, i.advice.effort),
        rule: "no_switch.min_calls_between_switches",
        rules_checked: checked,
        floor,
        ceiling_hit: ceilingHit,
      };
    }
    if (
      rule.startsWith("step_down") &&
      warm &&
      p.step_down.only_when_cache_cold_or_switch_pays
    ) {
      const pays =
        est.payback_calls !== null &&
        est.payback_calls <= p.no_switch.max_payback_calls;
      if (!pays) {
        checked.push(
          `step_down blocked: cache warm, payback ${est.payback_calls ?? "never"} calls > ${p.no_switch.max_payback_calls}`,
        );
        return {
          tier: i.currentTier,
          effort: effortFor(i.currentTier, i.advice.effort),
          rule: "no_switch.warm_cache_step_down",
          rules_checked: checked,
          floor,
          ceiling_hit: ceilingHit,
        };
      }
    }
    // Latency target: do not step up to a model whose median call already misses the target,
    // unless two or more signals fired (quality matters more than latency then).
    const lat = i.latencyP50ByTier[tier];
    if (
      rule === "step_up" &&
      lat !== undefined &&
      lat > p.latency_target_ms_per_call &&
      i.advice.confidence < 0.9
    ) {
      checked.push(
        `latency target: ${tier} median ${Math.round(lat)}ms > ${p.latency_target_ms_per_call}ms`,
      );
      return {
        tier: i.currentTier,
        effort: effortFor(i.currentTier, i.advice.effort),
        rule: "latency_target",
        rules_checked: checked,
        floor,
        ceiling_hit: ceilingHit,
      };
    }
  }
  if (
    tier === i.currentTier &&
    rule !== "cost_ceiling" &&
    !rule.startsWith("floor")
  )
    rule = "stay";
  return {
    tier,
    effort: effortFor(tier, i.advice.effort),
    rule,
    rules_checked: checked,
    floor,
    ceiling_hit: ceilingHit,
  };
}
