// Routed harness: a Pi 1.8 extension that routes each LLM call (and each delegated sub-task) to a
// model tier and reasoning effort.
//
//   pi -e plugin/router/index.ts --model router/auto
//
// Level 1, between calls: the virtual model `router/auto` picks the physical model before every
// request. Pi keeps the context; this plugin never rewrites the request (no before_provider_request).
// Level 2, sub-tasks: the `delegate_subtask` tool runs a child `pi` process in a fresh context with
// a written spec instead of the full history.
//
// Off switch: `/route off` (pins the session to the policy's pinned model with pi.setModel) or
// ROUTER_DISABLED=1. Traces: one JSONL record per decision in ROUTER_TRACE_DIR/decisions.jsonl.

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { loadPolicy, rank, type Effort, type Policy } from "./policy.ts";
import { readFeatures, firedSignals, type Features } from "./signals.ts";
import { makeEngine, type Advice } from "./engines.ts";
import { decide, type Decision } from "./decide.ts";
import { actualCost, estimateSwitch, type SwitchEstimate } from "./cost.ts";

const PLUGIN_VERSION = "1.0.0";

interface RouterState {
  tier: string;
  effort: Effort;
  callIndex: number;
  lastSwitchCall: number;
  switches: number;
}

interface TraceRecord {
  type: "decision" | "subtask" | "compaction" | "routing_off" | "plugin_loaded";
  ts: string;
  session_id?: string;
  decision_id?: string;
  call_index?: number;
  reason?: string;
  engine?: { name: string; inputs: Record<string, unknown>; output: Advice };
  policy?: {
    version: string;
    rule_fired: string;
    rules_checked: string[];
    floor: Decision["floor"];
    ceiling_hit: boolean;
  };
  from?: { tier: string; model: string; effort: string };
  to?: { tier: string; model: string; effort: string };
  switched?: boolean;
  effort_changed?: boolean;
  estimate?: SwitchEstimate;
  switch_loses?: {
    thinking_blocks_dropped_by_pi: number;
    cached_prefix_tokens_lost: number;
    note: string;
  } | null;
  actual?: Record<string, unknown> | null;
  outcome?: string | null; // filled in after the run by scripts/collect_runs.py from Harbor's verifier result
  [k: string]: unknown;
}

const here = (() => {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
})();
const POLICY_PATH =
  process.env.ROUTER_POLICY ?? join(here, "..", "..", "policy", "policy.json");
const TRACE_DIR =
  process.env.ROUTER_TRACE_DIR ?? join(process.cwd(), ".pi-router");

export default function (pi: ExtensionAPI) {
  const policy: Policy = loadPolicy(POLICY_PATH);
  const engineName = process.env.ROUTER_ENGINE ?? policy.engine;
  const engine = makeEngine(engineName, policy);

  const rt = {
    disabled: process.env.ROUTER_DISABLED === "1",
    compactedSinceLastCall: false,
    pending: [] as TraceRecord[],
    records: [] as TraceRecord[],
    spentUsd: 0,
    latencies: {} as Record<string, number[]>,
    sessionId: undefined as string | undefined,
    loadedLogged: false,
  };

  const modelName = (tier: string) =>
    `${policy.models[tier].provider}/${policy.models[tier].id}`;
  const tierOfModel = (provider?: string, id?: string) =>
    Object.keys(policy.models).find(
      (t) =>
        policy.models[t].provider === provider && policy.models[t].id === id,
    );

  function write(rec: TraceRecord) {
    mkdirSync(TRACE_DIR, { recursive: true });
    appendFileSync(
      join(TRACE_DIR, "decisions.jsonl"),
      JSON.stringify(rec) + "\n",
    );
    rt.records.push(rec);
  }

  function logLoaded(ctx?: ExtensionContext) {
    if (rt.loadedLogged) return;
    rt.loadedLogged = true;
    write({
      type: "plugin_loaded",
      ts: new Date().toISOString(),
      session_id: rt.sessionId,
      plugin_version: PLUGIN_VERSION,
      policy_version: policy.version,
      policy_path: POLICY_PATH,
      engine: engineName as any,
      disabled: rt.disabled,
      cwd: ctx?.cwd ?? process.cwd(),
      harbor: process.env.ROUTER_HARBOR_RUN ?? null,
    });
  }

  function physical(ctx: ExtensionContext, tier: string) {
    const m = policy.models[tier];
    const model = ctx.modelRegistry.find(m.provider, m.id);
    if (!model)
      throw new Error(
        `router: ${m.provider}/${m.id} is not in Pi's model catalog`,
      );
    return model;
  }

  function p50(xs: number[] | undefined) {
    if (!xs?.length) return undefined;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  pi.on("session_start", async (_e, ctx) => {
    rt.sessionId = ctx.sessionManager.getSessionId?.();
    logLoaded(ctx);
  });

  // Compaction rewrites the prefix: every cache is cold afterwards. Record it and treat the next call as a cheap moment to switch.
  pi.on("session_compact", async (event: any) => {
    rt.compactedSinceLastCall = true;
    write({
      type: "compaction",
      ts: new Date().toISOString(),
      session_id: rt.sessionId,
      reason: event?.reason,
      tokens_before: event?.compactionEntry?.tokensBefore ?? null,
      note: "compaction treated as a cache reset on every model",
    });
  });

  pi.registerVirtualModel<RouterState>({
    provider: "router",
    id: "auto",
    name: "Routed (policy + engine)",
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 262_144,
    maxTokens: 65_536,
    async route(request, ctx) {
      logLoaded(ctx);
      const now = Date.now();
      const state: RouterState = request.state ?? {
        tier: policy.start_tier,
        effort: policy.start_effort,
        callIndex: 0,
        lastSwitchCall: 0,
        switches: 0,
      };

      // Requests outside the agent loop (compaction summaries) go to the cheapest tier and are not decisions.
      if (request.reason === "direct") {
        const t = policy.allowed_tiers[0];
        return {
          model: physical(ctx, t),
          thinkingLevel: policy.models[t].efforts[0],
        };
      }

      const callIndex = state.callIndex + 1;
      const features: Features = readFeatures(request.messages as any, policy);
      const prevTier =
        tierOfModel(
          request.previous?.model.provider,
          request.previous?.model.id,
        ) ?? state.tier;
      const failedTier = request.failed
        ? tierOfModel(request.failed.model.provider, request.failed.model.id)
        : undefined;
      const secondsSince = features.lastResponseAt
        ? Math.round((now - features.lastResponseAt) / 1000)
        : null;
      const estimateFor = (target: string | null) =>
        estimateSwitch({
          policy,
          currentTier: state.tier,
          targetTier: target,
          prefixTokens: features.prefixTokensEstimate,
          lastPromptTokens: features.lastPromptTokens,
          lastOutputTokens: features.lastOutputTokens,
          secondsSinceLastCall: secondsSince,
          compactedSinceLastCall: rt.compactedSinceLastCall,
          lastModelWasCurrent:
            features.lastResponseModel === modelName(state.tier),
        });

      let advice: Advice;
      let decision: Decision;
      if (rt.disabled) {
        const t = policy.pinned_tier_when_off;
        advice = {
          tier: t,
          effort: state.effort,
          confidence: 1,
          rationale: "routing off",
        };
        decision = {
          tier: t,
          effort: policy.models[t].efforts.includes(state.effort)
            ? state.effort
            : policy.models[t].efforts[0],
          rule: "routing_off: pinned model",
          rules_checked: [],
          floor: null,
          ceiling_hit: false,
        };
      } else {
        advice = await engine.suggest(
          { features, currentTier: state.tier, reason: request.reason },
          request.signal,
        );
        decision = decide({
          policy,
          advice,
          features,
          currentTier: state.tier,
          reason: request.reason,
          callsSinceSwitch: callIndex - 1 - state.lastSwitchCall,
          spentUsd: rt.spentUsd,
          failedError: request.failed?.message.errorMessage,
          failedTier,
          estimateFor: (t) => estimateFor(t),
          latencyP50ByTier: Object.fromEntries(
            policy.allowed_tiers.map((t) => [t, p50(rt.latencies[t])]),
          ),
        });
      }

      const switched = decision.tier !== state.tier;
      const estimate = estimateFor(switched ? decision.tier : null);
      const rec: TraceRecord = {
        type: "decision",
        ts: new Date(now).toISOString(),
        session_id: rt.sessionId,
        decision_id: `${rt.sessionId ?? "s"}-${callIndex}`,
        call_index: callIndex,
        reason: request.reason,
        engine: {
          name: rt.disabled ? "none" : engine.name,
          inputs: {
            ...features,
            taskExcerpt: features.taskExcerpt.slice(0, 300),
            fired_signals: firedSignals(features, policy),
            previous_tier: prevTier,
            failed_error: request.failed?.message.errorMessage ?? null,
          },
          output: advice,
        },
        policy: {
          version: policy.version,
          rule_fired: decision.rule,
          rules_checked: decision.rules_checked,
          floor: decision.floor,
          ceiling_hit: decision.ceiling_hit,
        },
        from: {
          tier: state.tier,
          model: modelName(state.tier),
          effort: state.effort,
        },
        to: {
          tier: decision.tier,
          model: modelName(decision.tier),
          effort: decision.effort,
        },
        switched,
        effort_changed: !switched && decision.effort !== state.effort,
        estimate,
        switch_loses: switched
          ? {
              thinking_blocks_dropped_by_pi:
                features.thinkingBlocksInHistory,
              cached_prefix_tokens_lost: estimate.stay.cached_tokens,
              note: "Pi drops other models' thinking blocks and signatures on a model change; the new model starts with a cold cache.",
            }
          : null,
        actual: null,
        outcome: null,
      };
      rt.pending.push(rec);
      rt.compactedSinceLastCall = false;

      const next: RouterState = {
        tier: decision.tier,
        effort: decision.effort,
        callIndex,
        lastSwitchCall: switched ? callIndex : state.lastSwitchCall,
        switches: state.switches + (switched ? 1 : 0),
      };
      return {
        model: physical(ctx, decision.tier),
        thinkingLevel: decision.effort,
        state: next,
      };
    },
  });

  // After each response: attach what the provider actually reported to the pending decision.
  pi.on("message_end", async (event: any) => {
    const m = event.message;
    if (m?.role !== "assistant") return;
    const rec = rt.pending.shift();
    if (!rec) return;
    const tier = tierOfModel(m.provider, m.model) ?? rec.to!.tier;
    const u = m.usage ?? {};
    const cost = actualCost(policy, tier, u);
    const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    rec.actual = {
      provider: m.provider,
      model: m.model,
      tier,
      thinking_level: m.thinkingLevel ?? null,
      input_uncached: u.input ?? 0,
      cache_read: u.cacheRead ?? 0,
      cache_write: u.cacheWrite ?? 0,
      output: u.output ?? 0,
      reasoning: u.reasoning ?? null,
      prompt_tokens: prompt,
      reference_cost_usd: cost,
      provider_reported_cost_usd: u.cost?.totalFromProvider
        ? u.cost.total
        : null,
      actual_spend_usd: 0,
      duration_ms: m.durationMs ?? null,
      stop_reason: m.stopReason,
      error: m.errorMessage ?? null,
      estimate_error_usd: rec.estimate
        ? cost.total_usd -
          (rec.switched && rec.estimate.switch
            ? rec.estimate.switch.usd
            : rec.estimate.stay.usd)
        : null,
    };
    rt.spentUsd += cost.total_usd;
    if (m.durationMs && m.stopReason !== "error")
      (rt.latencies[tier] ??= []).push(m.durationMs);
    write(rec);
  });

  // ---------- explanations, receipt, off switch ----------

  function explain(rec: TraceRecord): string {
    const e = rec.estimate!;
    const money = (x: number | null | undefined) =>
      x === null || x === undefined ? "n/a" : `$${x.toFixed(5)}`;
    const ran = rec.actual
      ? `${policy.models[rec.actual.tier as string]?.label ?? rec.actual.model}`
      : policy.models[rec.to!.tier].label;
    const why = rec.policy!.rule_fired;
    const sig = (rec.engine!.inputs as any).fired_signals as string[];
    const lines = [
      `Call ${rec.call_index}: ran ${ran} (${rec.to!.tier}, effort ${rec.to!.effort}). Rule: ${why}. Engine (${rec.engine!.name}) said ${rec.engine!.output.tier} at confidence ${rec.engine!.output.confidence.toFixed(2)}: ${rec.engine!.output.rationale}.`,
    ];
    if (sig.length) lines.push(`  Signals: ${sig.join(", ")}.`);
    if (rec.switched) {
      lines.push(
        `  Switched from ${rec.from!.tier}. Staying would have cost about ${money(e.stay.usd)}; switching about ${money(e.switch?.usd)} (${e.note}; pays back in ${e.payback_calls ?? "never, money-wise"} calls).`,
      );
    } else {
      lines.push(
        `  Stayed. Estimated ${money(e.stay.usd)} for this call (${e.note}).`,
      );
    }
    if (rec.actual)
      lines.push(
        `  Reported: ${rec.actual.input_uncached} uncached + ${rec.actual.cache_read} cached input, ${rec.actual.output} output tokens; reference cost ${money((rec.actual.reference_cost_usd as any).total_usd)}; actual spend $0.`,
      );
    return lines.join("\n");
  }

  function receipt() {
    const calls = rt.records.filter((r) => r.type === "decision" && r.actual);
    const subs = rt.records.filter((r) => r.type === "subtask");
    const mix: Record<string, number> = {};
    let inU = 0,
      cr = 0,
      cw = 0,
      out = 0,
      usd = 0,
      cachedUsd = 0,
      uncachedUsd = 0,
      outUsd = 0,
      pinned = 0;
    const base =
      policy.models[policy.baseline_tier_for_receipt].price_per_million_usd;
    for (const r of calls) {
      const a = r.actual as any;
      mix[a.tier] = (mix[a.tier] ?? 0) + 1;
      inU += a.input_uncached;
      cr += a.cache_read;
      cw += a.cache_write;
      out += a.output;
      usd += a.reference_cost_usd.total_usd;
      cachedUsd += a.reference_cost_usd.cached_input_usd;
      uncachedUsd += a.reference_cost_usd.uncached_input_usd;
      outUsd += a.reference_cost_usd.output_usd;
      // Estimate for staying pinned to the baseline model: same tokens; on a pinned model every call
      // after the first reads the previous prompt from cache, so cached = previous prompt size.
      const prevPrompt =
        calls.indexOf(r) > 0
          ? (calls[calls.indexOf(r) - 1].actual as any).prompt_tokens
          : 0;
      const cached = Math.min(prevPrompt, a.prompt_tokens);
      pinned +=
        (cached * base.cache_read +
          (a.prompt_tokens - cached) * base.cache_write +
          a.output * base.output) /
        1e6;
    }
    for (const s of subs)
      usd += (s.actual as any)?.reference_cost_usd?.total_usd ?? 0;
    const prompt = inU + cr + cw;
    const switches = calls.filter((r) => r.switched).length;
    const r = {
      plugin_version: PLUGIN_VERSION,
      policy_version: policy.version,
      engine: engineName,
      routing_off: rt.disabled,
      calls: calls.length,
      subtasks: subs.length,
      switches,
      model_mix: Object.fromEntries(
        Object.entries(mix).map(([t, n]) => [
          `${t} ${policy.models[t].label}`,
          n,
        ]),
      ),
      tokens: {
        input_uncached: inU,
        cache_read: cr,
        cache_write: cw,
        output: out,
      },
      cache_hit_rate: prompt ? cr / prompt : 0,
      reference_cost_usd: {
        total: usd,
        cached_input: cachedUsd,
        uncached_input: uncachedUsd,
        output: outUsd,
      },
      actual_spend_usd: 0,
      estimated_cost_pinned_to_baseline_usd: pinned,
      estimate_label: `ESTIMATE: same token counts priced as ${policy.models[policy.baseline_tier_for_receipt].label} with each call reading the previous prompt from cache.`,
    };
    const text = [
      `Routing receipt (plugin ${PLUGIN_VERSION}, policy ${policy.version}, engine ${engineName}${rt.disabled ? ", ROUTING OFF" : ""})`,
      `Calls: ${r.calls} (+${r.subtasks} sub-tasks), switches: ${switches}`,
      `Model mix: ${
        Object.entries(r.model_mix)
          .map(([k, v]) => `${k} x${v}`)
          .join("; ") || "none"
      }`,
      `Tokens: ${inU} uncached in, ${cr} cached in, ${cw} cache write, ${out} out. Cache hit rate ${(r.cache_hit_rate * 100).toFixed(1)}%`,
      `Reference cost: $${usd.toFixed(5)} (cached in $${cachedUsd.toFixed(5)}, uncached in $${uncachedUsd.toFixed(5)}, out $${outUsd.toFixed(5)}). Actual spend: $0.`,
      `Estimated cost if pinned to ${policy.models[policy.baseline_tier_for_receipt].label}: $${pinned.toFixed(5)} (estimate).`,
      "Turn routing off: /route off, or start Pi with ROUTER_DISABLED=1, or select a physical model instead of router/auto.",
    ].join("\n");
    return { r, text };
  }

  pi.on("agent_settled", async () => {
    const { r, text } = receipt();
    mkdirSync(TRACE_DIR, { recursive: true });
    writeFileSync(
      join(TRACE_DIR, "receipt.json"),
      JSON.stringify(r, null, 2) + "\n",
    );
    const recent = rt.records
      .filter((x) => x.type === "decision" && x.actual)
      .slice(-5)
      .map(explain)
      .join("\n");
    writeFileSync(
      join(TRACE_DIR, "receipt.txt"),
      `${text}\n\nLatest decisions:\n${recent}\n`,
    );
    console.error(`\n${text}\n`);
  });

  // Print mode has no UI, so notifications would be dropped: write them to stderr there.
  const say = (ctx: any, text: string, level: "info" | "warning" | "error" = "info") => {
    if (ctx.hasUI) ctx.ui.notify(text, level);
    else process.stderr.write(text + "\n");
  };

  pi.registerCommand("route", {
    description: "Explain the latest routing decisions; /route off|on|receipt",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim();
      if (arg === "off") {
        rt.disabled = true;
        const ok = await pi.setModel(
          physical(ctx, policy.pinned_tier_when_off),
        );
        write({
          type: "routing_off",
          ts: new Date().toISOString(),
          session_id: rt.sessionId,
          pinned: modelName(policy.pinned_tier_when_off),
          set_model_ok: ok,
        });
        say(ctx, 
          `Routing off. Pinned to ${policy.models[policy.pinned_tier_when_off].label}.`,
          "info",
        );
        return;
      }
      if (arg === "on") {
        rt.disabled = false;
        const virt = ctx.modelRegistry.find("router", "auto");
        if (virt) await pi.setModel(virt);
        say(ctx, "Routing on (router/auto).", "info");
        return;
      }
      if (arg === "receipt") {
        say(ctx, receipt().text, "info");
        return;
      }
      const recent = rt.records
        .filter((x) => x.type === "decision" && x.actual)
        .slice(-5);
      say(ctx, 
        recent.length
          ? recent.map(explain).join("\n")
          : "No routing decisions yet.",
        "info",
      );
    },
  });

  // ---------- level 2: sub-tasks in a fresh context ----------

  if (policy.subtasks.enabled) {
    pi.registerTool({
      name: "delegate_subtask",
      label: "Delegate sub-task",
      description:
        "Run a self-contained sub-task (for example: find where a function is defined and how it is used, or summarise how a module works) in a fresh agent with a cheaper model. It receives only the written spec, not this conversation, so state the goal and the facts it needs. It returns a short report. Do not use it for the final edit.",
      parameters: Type.Object({
        goal: Type.String({
          description:
            "What the sub-agent must find out or do, and what to report back.",
        }),
        facts: Type.String({
          description:
            "Facts it needs from this conversation: file paths, names, error messages.",
        }),
      }),
      async execute(_id, params: any, signal, _onUpdate, ctx) {
        const tier = policy.subtasks.tier;
        const m = policy.models[tier];
        const entries: any[] = ctx.sessionManager.getEntries?.() ?? [];
        const msgs = entries
          .filter((e) => e.type === "message")
          .map((e) => e.message);
        const readPaths = [
          ...new Set(
            msgs
              .flatMap((x: any) =>
                (x.role === "assistant" && Array.isArray(x.content)
                  ? x.content
                  : []
                )
                  .filter(
                    (b: any) => b.type === "toolCall" && b.name === "read",
                  )
                  .map((b: any) => b.arguments?.path),
              )
              .filter(Boolean),
          ),
        ];
        const lastBash = [...msgs]
          .reverse()
          .find((x: any) => x.role === "toolResult" && x.toolName === "bash");
        const bashTail = lastBash
          ? JSON.stringify(lastBash.content).slice(-1200)
          : "";
        let spec = [
          "You are a sub-agent with a fresh context. Work only from this spec.",
          `Goal: ${params.goal}`,
          `Facts from the parent agent: ${params.facts}`,
          readPaths.length
            ? `Files the parent already read: ${readPaths.slice(0, 30).join(", ")}`
            : "",
          bashTail
            ? `Latest command output the parent saw (tail): ${bashTail}`
            : "",
          "Do not modify files unless the goal says so. Finish with a short report: findings, file paths and line numbers.",
        ]
          .filter(Boolean)
          .join("\n");
        spec = spec.slice(0, policy.subtasks.max_spec_chars);

        const args = [
          "--mode",
          "json",
          "-p",
          "--no-session",
          "--provider",
          m.provider,
          "--model",
          m.id,
          "--thinking",
          m.efforts[0],
          spec,
        ];
        const cmd = process.argv[1] ? process.execPath : "pi";
        const argv = process.argv[1] ? [process.argv[1], ...args] : args;
        const started = Date.now();
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        let finalText = "";
        let error: string | null = null;
        await new Promise<void>((resolve) => {
          const proc = spawn(cmd, argv, {
            cwd: ctx.cwd,
            env: { ...process.env, ROUTER_CHILD: "1" },
            stdio: ["ignore", "pipe", "pipe"],
          });
          const timer = setTimeout(() => {
            error = "timeout";
            proc.kill("SIGTERM");
          }, policy.subtasks.timeout_seconds * 1000);
          signal?.addEventListener("abort", () => proc.kill("SIGTERM"));
          let buf = "";
          proc.stdout.on("data", (d) => {
            buf += d.toString();
            let i: number;
            while ((i = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, i);
              buf = buf.slice(i + 1);
              try {
                const ev = JSON.parse(line);
                if (
                  ev.type === "message_end" &&
                  ev.message?.role === "assistant"
                ) {
                  const u = ev.message.usage ?? {};
                  usage.input += u.input ?? 0;
                  usage.output += u.output ?? 0;
                  usage.cacheRead += u.cacheRead ?? 0;
                  usage.cacheWrite += u.cacheWrite ?? 0;
                  const t = (ev.message.content ?? [])
                    .filter((b: any) => b.type === "text")
                    .map((b: any) => b.text)
                    .join("\n");
                  if (t) finalText = t;
                  if (ev.message.errorMessage) error = ev.message.errorMessage;
                }
              } catch {
                /* plain-text diagnostics */
              }
            }
          });
          proc.on("close", () => {
            clearTimeout(timer);
            resolve();
          });
          proc.on("error", (e) => {
            error = String(e);
            clearTimeout(timer);
            resolve();
          });
        });
        const cost = actualCost(policy, tier, usage);
        write({
          type: "subtask",
          ts: new Date(started).toISOString(),
          session_id: rt.sessionId,
          level: "subtask",
          to: { tier, model: modelName(tier), effort: m.efforts[0] },
          context_received:
            "written spec only (goal, facts, files already read, last command output tail); no parent history",
          spec_chars: spec.length,
          spec_preview: spec.slice(0, 600),
          estimate: {
            note: "a sub-task always starts with a cold cache: the whole spec is uncached input",
            spec_tokens_est: Math.ceil(spec.length / 4),
          } as any,
          actual: {
            ...usage,
            reference_cost_usd: cost,
            actual_spend_usd: 0,
            duration_ms: Date.now() - started,
            error,
          },
          outcome: null,
        });
        rt.spentUsd += cost.total_usd;
        pi.appendUsage?.({
          kind: "subagent",
          provider: m.provider,
          model: m.id,
          usage: {
            ...usage,
            totalTokens:
              usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: cost.total_usd,
            },
          } as any,
          note: "delegate_subtask",
        });
        const report =
          finalText ||
          `Sub-task produced no report${error ? ` (error: ${error})` : ""}.`;
        return {
          content: [{ type: "text", text: report.slice(0, 8000) }],
          details: { tier, usage, error },
        };
      },
    });
  }
}
