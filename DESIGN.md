# Design: the routed harness

A Pi 1.8.0 extension (`plugin/router/`) that picks the model and effort for every LLM call and every sub-task. Rules: `policy/policy.json`, explained in `POLICY.md`.

## Architecture

```
            Pi agent loop (tools, context, compaction: unchanged)
                        │  before every LLM request
                        ▼
 ┌──────────── router/auto (virtual model, plugin/router/index.ts) ───────────┐
 │ signals.ts   session features: failed commands, failing/no passing tests,  │
 │              repeated edits, no progress, touched paths, prefix, idle time │
 │ engines.ts   ENGINE (advice): rules | llm  ──► {tier, effort, confidence}  │
 │ decide.ts    POLICY (decides): errors → floors → ceiling → engine clamped  │
 │              → cold-cache step-down → no-switch rules                      │
 │ cost.ts      stay vs switch estimate (prefix, cache warmth, prices)        │
 └───────┬───────────────────────────────────────────────────────┬────────────┘
         │ model + thinking level                                │ JSONL record
         ▼                                                       ▼
 tier1/2: OpenRouter :free (Nemotron)            decisions.jsonl (+ reported usage
 tier3:   Google (Gemini 4 Hydrogen)              at message_end; receipt at end)
 delegate_subtask tool ──► child `pi -p --no-session` on tier1 with a written spec
```

## Engines

- **Shared interface:** `Engine.suggest(input) → {tier, effort, confidence, rationale}` (`engines.ts`). `ROUTER_ENGINE=rules|llm` swaps the engine without touching the policy.
- **`RulesEngine`** uses no LLM:
  - one fired signal moves up one tier;
  - two or more move up two, at effort medium;
  - 6 clean tool results move down one tier.
- **`LlmEngine`** uses Gemini 3.1 Flash-Lite, because Jev was not available to us.
  - It sees the features and the task text, fenced as data, and answers in JSON.
  - It is called on a user turn or when the fired signals change.
  - On any failure it falls back to the rules answer, with confidence 0.
- **What an engine's answer can do:** `decide()` clamps it _after_ it returns. A floor raises it; the cost ceiling and the no-switch rules hold it back. Task text can raise a floor but never lower one. Mock test: `evidence/plugin-mock-tests/floor/`.

## Two levels of routing

| Level         | Decides in                                                 | Context the work receives                                                                                                                      |
| ------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Between calls | `route()` of `router/auto`, before every request           | Pi's own context, unchanged. The plugin has no `before_provider_request` or `context` handler, and changes no messages, system prompt or tools |
| Sub-task      | `delegate_subtask` tool → child `pi --no-session` on tier1 | Only a written spec of at most 6,000 characters (see below). No parent history, so the cache starts cold                                       |

The spec is the only context the plugin assembles. It holds:

- the goal;
- the parent's stated facts;
- the files the parent already read;
- the tail of the last command output.

These are what a fresh-context child would otherwise rediscover, or get wrong: which files matter, and what just failed. The child's usage is added with `pi.appendUsage` and logged as a `subtask` trace.

## Switch-cost model (`cost.ts`, `estimateSwitch`)

`route()` estimates the next call's cost _if it stays_ and _if it switches_ before choosing, and logs both.

**Inputs:**

- **Prefix P:** the last prompt, plus its output, plus new message characters ÷ 4.
- **Warm cache:** the last call was on this model, less than `cache_ttl_seconds` (300 s) ago, and there has been no compaction since.

**Estimates:**

- **Stay, warm:** `C × cache_read + (P − C) × cache_write + out × output`. C is the previous prompt in whole cache blocks: 4,384 tokens for Nemotron, as measured in the tuning run; 1 for Gemini.
- **Stay, cold:** `P × cache_write + out × output`.
- **Switch:** `P × cache_write_new + out × output_new`. A new model never reads the old model's cache.
- **Payback:** the switch's extra cost ÷ the steady saving per call once both are warm.

**After the call:** the reported `input`, `cacheRead`, `cacheWrite` and `output` are logged next to the estimate. RESULTS.md compares them call by call.

**When a switch pays**, for a 60,000-token prefix at our prices:

| Cache state | Stay on tier3               | Switch to tier2           |
| ----------- | --------------------------- | ------------------------- |
| Warm        | 60,000 × $0.075/M = $0.0045 | 60,000 × $0.30/M = $0.018 |
| Cold        | 60,000 × $1.50/M = $0.09    | $0.018 (5× cheaper)       |

- **Warm:** the switch costs $0.0135 extra, but saves about $0.0032 a call on 500 output tokens ((7.50 − 1.20) × 500/M). **Break-even is about 4 calls.** `decide()` allows a warm step-down only if payback ≤ 4 calls (rule `no_switch.warm_cache_step_down`).
- **Cold** (idle past the cache lifetime, or after a compaction), the switch is cheaper outright. `decide()` steps down to the start tier as soon as no signal is firing (rule `step_down.cache_cold`). In the mock, that happened at call 9, against call 10 with a warm cache (`evidence/plugin-mock-tests/coldcache/`).
- **Sub-tasks** always start cold, so they always go to tier1.

## What a switch loses

- **The prompt cache.** The trace records `switch_loses.cached_prefix_tokens_lost`.
- **The previous model's thinking blocks and signatures.** Pi's `transformMessages()` strips them on a model change (`interim/SOURCES.md`). The trace records `thinking_blocks_dropped_by_pi`.
- **Provider formats.** OpenRouter uses OpenAI chat completions and Gemini uses `google-generative-ai`. Pi converts between them; the plugin does not.
- **Switching into Gemini at all, after another model has called tools.**
  - Gemini requires a `thought_signature` on every earlier function call. Nemotron's calls have none, so Google answers HTTP 400 (`traces/copier-org__copier-2646__*.jsonl`, call 7).
  - It works when every earlier tool call is Gemini's, or there are none (`olofk` calls 2 and 9).
  - Not worked around, since that would mean rewriting the request (KNOWN_GAPS item 6).

## Compaction

- **What Pi does:** compaction summarises older turns and rewrites the prefix, so every cache is lost.
- **What the plugin does:**
  - The `session_compact` handler (`index.ts`) writes a `compaction` trace and marks the cache cold. The next `estimateSwitch()` gets `compactedSinceLastCall`.
  - That lets `step_down.cache_cold` fire.
  - Summary requests (`reason: direct`) go to tier1.

## Does a model change take effect at the next LLM call? Yes.

- **`pi.setModel()`, used by `/route off`:** in `pi-eval:1.8.0` against a mock server, a `tool_result` hook called `pi.setModel()`. The very next request carried the new model, with its effort reset (`interim/SOURCES.md`).
- **The virtual model:** `scripts/check_traces.py` compares each decision's `to.model` with the model that answered (`actual.provider/model`).
  - **Result: 0 mismatches** across 60 mock decisions (`evidence/plugin-mock-tests/`) and 31 real held-out decisions (`traces/`).

## Platform

- **Versions:** Pi `@earendil-works/pi-coding-agent@1.8.0` and Harbor 0.28.0.
- **Best's adapter:** `harbor_agent.routed_pi:RoutedPi` uploads the plugin and policy, adds `--extension`, passes both keys, and writes traces under the agent logs.
- **Proof of loading:** every Best trace starts with a `plugin_loaded` record naming Harbor 0.28.0 and RoutedPi.
