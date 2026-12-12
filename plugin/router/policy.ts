// Policy: the rules that decide. Loaded from one JSON file (policy/policy.json by default,
// or ROUTER_POLICY). The loader rejects missing or unknown keys instead of falling back to
// defaults, so a renamed field cannot silently drop a floor (interim scenario policy-floor-dropped).

import { readFileSync } from "node:fs";

export type Effort =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface Prices {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface TierModel {
  label: string;
  provider: string;
  id: string;
  price_per_million_usd: Prices;
  price_checked: string;
  cache_ttl_seconds: number;
  cache_block_tokens: number;
  cache_note: string;
  efforts: Effort[];
}

export interface Floor {
  name: string;
  why: string;
  path_pattern: string;
  min_tier: string;
}

export interface Policy {
  version: string;
  updated: string;
  note: string;
  models: Record<string, TierModel>;
  allowed_tiers: string[];
  start_tier: string;
  start_effort: Effort;
  pinned_tier_when_off: string;
  baseline_tier_for_receipt: string;
  cost_ceiling_usd_per_task: number;
  latency_target_ms_per_call: number;
  floors: Floor[];
  step_up: {
    why: string;
    failed_commands: { window: number; count: number };
    failing_tests: boolean;
    same_file_edits: number;
    turns_without_progress: number;
    calls_without_passing_tests: number;
    tiers_per_signal: number;
  };
  step_down: {
    why: string;
    clean_tool_results: number;
    only_when_cache_cold_or_switch_pays: boolean;
    prefer_when_cache_cold: boolean;
  };
  no_switch: {
    why: string;
    min_calls_between_switches: number;
    max_payback_calls: number;
    expected_remaining_calls: number;
  };
  errors: { why: string; "429": string; "503": string; "413": string };
  engine: string;
  llm_engine: {
    provider: string;
    model: string;
    call_on: string;
    timeout_ms: number;
  };
  subtasks: {
    enabled: boolean;
    tier: string;
    max_spec_chars: number;
    timeout_seconds: number;
  };
}

const TOP_KEYS = [
  "version",
  "updated",
  "note",
  "models",
  "allowed_tiers",
  "start_tier",
  "start_effort",
  "pinned_tier_when_off",
  "baseline_tier_for_receipt",
  "cost_ceiling_usd_per_task",
  "latency_target_ms_per_call",
  "floors",
  "step_up",
  "step_down",
  "no_switch",
  "errors",
  "engine",
  "llm_engine",
  "subtasks",
];

function exactKeys(obj: unknown, keys: string[], where: string): void {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj))
    throw new Error(`policy: ${where} must be an object`);
  const have = Object.keys(obj);
  const missing = keys.filter((k) => !have.includes(k));
  const unknown = have.filter((k) => !keys.includes(k));
  if (missing.length)
    throw new Error(`policy: ${where} is missing ${missing.join(", ")}`);
  if (unknown.length)
    throw new Error(
      `policy: ${where} has unknown key(s) ${unknown.join(", ")}`,
    );
}

export function validatePolicy(raw: unknown): Policy {
  exactKeys(raw, TOP_KEYS, "top level");
  const p = raw as Policy;
  for (const [tier, m] of Object.entries(p.models)) {
    exactKeys(
      m,
      [
        "label",
        "provider",
        "id",
        "price_per_million_usd",
        "price_checked",
        "cache_ttl_seconds",
        "cache_block_tokens",
        "cache_note",
        "efforts",
      ],
      `models.${tier}`,
    );
    exactKeys(
      m.price_per_million_usd,
      ["input", "output", "cache_read", "cache_write"],
      `models.${tier}.price_per_million_usd`,
    );
    if (!m.efforts.length)
      throw new Error(`policy: models.${tier}.efforts is empty`);
  }
  const tiers = Object.keys(p.models);
  const known = (t: string, where: string) => {
    if (!tiers.includes(t))
      throw new Error(`policy: ${where} names unknown tier ${t}`);
  };
  p.allowed_tiers.forEach((t) => known(t, "allowed_tiers"));
  [
    p.start_tier,
    p.pinned_tier_when_off,
    p.baseline_tier_for_receipt,
    p.subtasks.tier,
  ].forEach((t) => known(t, "a tier field"));
  for (const f of p.floors) {
    exactKeys(
      f,
      ["name", "why", "path_pattern", "min_tier"],
      `floors.${f.name}`,
    );
    known(f.min_tier, `floors.${f.name}.min_tier`);
    new RegExp(f.path_pattern); // throws on a bad pattern
  }
  exactKeys(
    p.step_up,
    [
      "why",
      "failed_commands",
      "failing_tests",
      "same_file_edits",
      "turns_without_progress",
      "calls_without_passing_tests",
      "tiers_per_signal",
    ],
    "step_up",
  );
  exactKeys(
    p.step_down,
    ["why", "clean_tool_results", "only_when_cache_cold_or_switch_pays",
      "prefer_when_cache_cold"],
    "step_down",
  );
  exactKeys(
    p.no_switch,
    [
      "why",
      "min_calls_between_switches",
      "max_payback_calls",
      "expected_remaining_calls",
    ],
    "no_switch",
  );
  exactKeys(p.errors, ["why", "429", "503", "413"], "errors");
  exactKeys(
    p.llm_engine,
    ["provider", "model", "call_on", "timeout_ms"],
    "llm_engine",
  );
  exactKeys(
    p.subtasks,
    ["enabled", "tier", "max_spec_chars", "timeout_seconds"],
    "subtasks",
  );
  if (!["rules", "llm"].includes(p.engine))
    throw new Error(`policy: engine must be "rules" or "llm", got ${p.engine}`);
  return p;
}

export function loadPolicy(path: string): Policy {
  return validatePolicy(JSON.parse(readFileSync(path, "utf8")));
}

/** Tier rank: tier1 < tier2 < tier3, by position in allowed_tiers. */
export function rank(policy: Policy, tier: string): number {
  return policy.allowed_tiers.indexOf(tier);
}

export function tierAt(policy: Policy, index: number): string {
  const i = Math.max(0, Math.min(policy.allowed_tiers.length - 1, index));
  return policy.allowed_tiers[i];
}

export function clampEffort(model: TierModel, effort: Effort): Effort {
  if (model.efforts.includes(effort)) return effort;
  const order: Effort[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  const want = order.indexOf(effort);
  // Nearest allowed level, preferring the higher one (Gemini 4 Hydrogen cannot go below "low").
  const sorted = [...model.efforts].sort(
    (a, b) =>
      Math.abs(order.indexOf(a) - want) - Math.abs(order.indexOf(b) - want) ||
      order.indexOf(b) - order.indexOf(a),
  );
  return sorted[0];
}
