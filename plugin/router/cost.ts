// Switch-cost model. Before any model change, estimate the next call's cost if we stay and if we
// switch, from the prefix size, whether the current model's cache is still warm, and the prices
// (including the cache-write price). All costs are reference costs at published rates: actual
// spend on these free tiers is $0.

import type { Policy, TierModel } from "./policy.ts";

export interface CallEstimate {
  model: string; // tier
  cache_warm: boolean;
  cached_tokens: number;
  uncached_tokens: number;
  output_tokens: number;
  usd: number;
}

export interface SwitchEstimate {
  prefix_tokens: number;
  seconds_since_last_call: number | null;
  cache_ttl_seconds: number;
  compacted_since_last_call: boolean;
  stay: CallEstimate;
  switch: CallEstimate | null;
  extra_cost_of_switch_usd: number | null;
  steady_saving_per_call_usd: number | null;
  payback_calls: number | null; // calls after the switch needed to recover its extra cost
  note: string;
}

const M = 1_000_000;

function price(
  m: TierModel,
  cached: number,
  uncachedWrite: number,
  uncachedPlain: number,
  out: number,
): number {
  const p = m.price_per_million_usd;
  return (
    (cached * p.cache_read +
      uncachedWrite * p.cache_write +
      uncachedPlain * p.input +
      out * p.output) /
    M
  );
}

/** Cost of one call on `tier` with `prefix` prompt tokens. Warm: `cachedPart` tokens read from cache. */
export function callCost(
  policy: Policy,
  tier: string,
  prefix: number,
  cachedPart: number,
  out: number,
): CallEstimate {
  const m = policy.models[tier];
  const cached = Math.min(cachedPart, prefix);
  const uncached = prefix - cached;
  // Uncached prompt tokens are written to the cache (cache_write price; equals input where there is no premium).
  return {
    model: tier,
    cache_warm: cached > 0,
    cached_tokens: cached,
    uncached_tokens: uncached,
    output_tokens: out,
    usd: price(m, cached, uncached, 0, out),
  };
}

export function estimateSwitch(args: {
  policy: Policy;
  currentTier: string;
  targetTier: string | null;
  prefixTokens: number;
  lastPromptTokens: number;
  lastOutputTokens: number;
  secondsSinceLastCall: number | null;
  compactedSinceLastCall: boolean;
  lastModelWasCurrent: boolean;
}): SwitchEstimate {
  const { policy, currentTier, targetTier, prefixTokens } = args;
  const cur = policy.models[currentTier];
  const ttl = cur.cache_ttl_seconds;
  const warm =
    args.lastModelWasCurrent &&
    !args.compactedSinceLastCall &&
    args.secondsSinceLastCall !== null &&
    args.secondsSinceLastCall < ttl &&
    args.lastPromptTokens > 0;
  const out = Math.max(args.lastOutputTokens, 200);
  // Staying on a warm cache re-reads the previous prompt (plus the previous output, which is now
  // part of the prefix) from cache and pays full price only for the new tokens.
  const stay = callCost(
    policy,
    currentTier,
    prefixTokens,
    // Providers cache in blocks (OpenRouter's Nemotron reported multiples of 4,384 tokens), so only
    // whole blocks of the previous prompt are expected back from cache.
    warm
      ? Math.floor(args.lastPromptTokens / cur.cache_block_tokens) *
          cur.cache_block_tokens
      : 0,
    out,
  );

  let sw: CallEstimate | null = null;
  let extra: number | null = null;
  let saving: number | null = null;
  let payback: number | null = null;
  if (targetTier && targetTier !== currentTier) {
    sw = callCost(policy, targetTier, prefixTokens, 0, out); // a new model never reads the old model's cache
    extra = sw.usd - stay.usd;
    // Steady state after the switch: both models would read the same prefix from a warm cache.
    const growth = Math.max(500, out); // tokens added per call
    const stayNext = callCost(
      policy,
      currentTier,
      prefixTokens + growth,
      prefixTokens,
      out,
    ).usd;
    const switchNext = callCost(
      policy,
      targetTier,
      prefixTokens + growth,
      prefixTokens,
      out,
    ).usd;
    saving = stayNext - switchNext;
    if (extra <= 0) payback = 0;
    else if (saving > 0) payback = Math.ceil(extra / saving);
    else payback = null; // switching up never pays back in money; only quality justifies it
  }
  const note = warm
    ? `cache warm on ${currentTier} (${args.secondsSinceLastCall}s < ${ttl}s TTL)`
    : args.compactedSinceLastCall
      ? "cache cold: compaction since last call (treated as a cache reset)"
      : args.secondsSinceLastCall === null
        ? "cache cold: no previous call on this model"
        : !args.lastModelWasCurrent
          ? "cache cold: last call was on another model"
          : `cache cold: idle ${args.secondsSinceLastCall}s >= ${ttl}s TTL`;
  return {
    prefix_tokens: prefixTokens,
    seconds_since_last_call: args.secondsSinceLastCall,
    cache_ttl_seconds: ttl,
    compacted_since_last_call: args.compactedSinceLastCall,
    stay,
    switch: sw,
    extra_cost_of_switch_usd: extra,
    steady_saving_per_call_usd: saving,
    payback_calls: payback,
    note,
  };
}

/** Reference cost of a finished call from the usage the provider reported. */
export function actualCost(
  policy: Policy,
  tier: string,
  usage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  },
) {
  const p = policy.models[tier].price_per_million_usd;
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const output = usage.output ?? 0;
  return {
    uncached_input_usd: (input * p.input + cacheWrite * p.cache_write) / M,
    cached_input_usd: (cacheRead * p.cache_read) / M,
    output_usd: (output * p.output) / M,
    total_usd:
      (input * p.input +
        cacheWrite * p.cache_write +
        cacheRead * p.cache_read +
        output * p.output) /
      M,
  };
}
