# Design: the routed harness

A Pi 1.8.0 extension (`plugin/router/`) that picks the model and reasoning effort for every LLM call and for every delegated sub-task. The rules are in `policy/policy.json` (explained in `POLICY.md`).

## Architecture

```
            Pi agent loop (tools, context, compaction: unchanged)
                        │  before every LLM request
                        ▼
 ┌──────────── router/auto (virtual model, plugin/router/index.ts) ───────────┐
 │ signals.ts   features from the session: failed commands, failing tests,    │
 │              repeated edits, turns without progress, touched paths,        │
 │              prefix size, time since last call                             │
 │ engines.ts   ENGINE (advice): rules | llm  ──► {tier, effort, confidence}  │
 │ decide.ts    POLICY (decides): errors → floors → cost ceiling → clamp      │
 │              engine answer → no-switch rules (min calls, warm-cache payback, │
 │              latency target)                                               │
 │ cost.ts      stay vs switch estimate (prefix, cache warmth, prices)        │
 └───────┬───────────────────────────────────────────────────────┬────────────┘
         │ physical model + thinking level                       │ JSONL record
         ▼                                                       ▼
 tier1/tier2: OpenRouter :free (Nemotron)      ROUTER_TRACE_DIR/decisions.jsonl
 tier3: Google Gemini API (Gemini 4 Hydrogen)  (+ actual usage at message_end,
                                                 receipt at agent_settled)
 delegate_subtask tool ──► child `pi -p --no-session` on tier1 with a written spec
```

## Engines and their shared interface

- **Interface:** `Engine.suggest({features, currentTier, reason}) → {tier, effort, confidence, rationale}` (`engines.ts`).
- **`RulesEngine`:** no LLM. It reads the step-up signals: one signal moves up one tier, two or more move up two with effort medium. A clean streak of 6 tool results moves down one tier.
- **`LlmEngine`:** a hosted decision model, Gemini 3.1 Flash-Lite, used because Jev is not available to us. It gets the session features and the task text, fenced as data, and must answer in JSON. It is called only on a user request or when the fired signals change. On any failure (no key, HTTP error, timeout of 8 s, unknown tier) it falls back to the rules answer with confidence 0.
- **Swapping:** set `ROUTER_ENGINE=rules|llm`. The policy file and `decide.ts` are untouched.
- **What an engine can do:** its answer is clamped in `decide.ts` after it is returned. A floor raises it; the ceiling and the no-switch rules can hold it back. Text injected into a task can push the LLM engine _up_ (costing reference money), but never below a floor. The mock `floor` test shows the floor overriding the engine's step-down at calls 10–11.

## Two levels of routing

| Level         | Where it decides                                                                                           | Context the work receives                                                                                                                                     | Cost                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Between calls | `route()` of the virtual model `router/auto`, before every request (`reason`: user, continuation or retry) | Pi's own full context, unchanged. The plugin never rewrites the request: no `before_provider_request` and no `context` handler                                | Staying: cached prefix at the cache-read price plus new tokens. Switching: the whole prefix at full or cache-write price on the new model |
| Sub-task      | `delegate_subtask` tool, which spawns a child `pi --no-session` on tier1                                   | Only a written spec of at most 6,000 characters: the goal, the parent's facts, files already read, and the tail of the last command output. No parent history | Always a cold cache: spec tokens at the input price. Recorded as a `subtask` trace and added to the session with `pi.appendUsage`         |

The spec is the one place this plugin assembles context. It carries what the child would otherwise have to rediscover: which files matter, and what failed.

## Switch-cost model (`cost.ts`)

Before every decision that could change the model, the router estimates the cost of the next call if it stays and if it switches, and logs both.

- **Prefix:** P = prompt tokens of the latest response + its output + new messages since then (characters ÷ 4). On the first call, P = all messages' characters ÷ 4.
- **Warm cache:** the last response came from the current model, and the time since it is below the model's cache lifetime (300 s), and no compaction has happened since.
- **Stay, warm:** `C × cache_read + (P − C) × cache_write + out × output`, where C = the previous prompt rounded down to whole cache blocks (`cache_block_tokens`: 4,384 for OpenRouter's Nemotron, as observed in the tuning run; 1 for Gemini).
- **Stay, cold:** `P × cache_write + out × output`.
- **Switch:** the new model never reads the old model's cache: `P × cache_write_new + out × output_new`.
- **Payback:** calls needed for the steady-state saving per call (both models warm) to recover the switch's extra cost. A step up never pays back in money; only quality justifies it.
- **After the call:** the provider's reported `input`, `cacheRead`, `cacheWrite` and `output` are logged, together with the reference cost and the estimate error, so every estimate can be checked.

**When a switch pays,** at our prices, worked from the brief's example of a 60,000-token prefix with a warm cache:

- **Staying on tier3:** 60,000 × $0.075/M = **$0.0045**.
- **Switching down to tier2:** 60,000 × $0.30/M = **$0.018**, 4× dearer for that call.
- **Steady state after the switch:** each later call reads the cache for $0.0036 on tier2 instead of $0.0045 on tier3, saving about $0.0009 per call, before output.
- **Output dominates:** with 500 output tokens per call, tier2 saves (7.50 − 1.20) × 500/M ≈ $0.0032 per call. The extra $0.0135 is then recovered in about 4 calls.
- **With a cold cache** (idle past the cache lifetime, after a compaction, or at a sub-task), staying costs 60,000 × $1.50/M = $0.09 and switching down costs $0.018. Switching is 5× cheaper. So a step-down on a warm cache must pay back within 4 calls (`decide()` rule `no_switch.warm_cache_step_down`), and on a cold cache with no signal firing, `decide()` actively steps down to the start tier (rule `step_down.cache_cold`, mock test `evidence/plugin-mock-tests/coldcache/`: step-down at call 9, one call earlier than the warm-cache `basic` test). Sub-tasks start cold and always go to tier1.

## What a switch loses

- **The prompt cache.** The trace field `switch_loses.cached_prefix_tokens_lost` records it.
- **The previous model's thinking blocks and signatures.** Pi's `transformMessages()` strips them on a model change; this was observed in Pi 1.8.0 source and container tests (`interim/SOURCES.md`). The trace records `thinking_blocks_dropped_by_pi`.
- **Tool and reasoning formats.** These differ by provider: OpenRouter uses OpenAI chat completions, and Gemini uses `google-generative-ai`. Pi converts between them, and the plugin does not touch them.
- **The ability to switch into Gemini at all, once another model has called tools.** Found on the held-out runs: Gemini requires a `thought_signature` on every function call in the history. The tool calls Nemotron made have none, and Pi cannot create one, so Google rejects the request with HTTP 400 (`traces/copier-org__copier-2646__*.jsonl` call 7). The plugin does not work around this: adding signatures would mean rewriting the request. A step-up from OpenRouter to Gemini therefore fails mid-task (KNOWN_GAPS item 6). Switching into Gemini works when the earlier tool calls came from Gemini, or when there are none (Best `olofk` calls 2 and 9).

## Compaction

- **What Pi's compaction does:** it summarises older turns and rewrites the prefix. Summary requests disable cache writes (Pi `docs/compaction.md`).
- **How the plugin treats it:** the `session_compact` handler writes a `compaction` trace and marks every cache cold (`estimateSwitch()` gets `compactedSinceLastCall`), so the next estimate treats the call as a cache rebuild and `decide()` may step down under `step_down.cache_cold`.
- **Summary requests themselves** are `direct` requests: the router sends them to tier1, and they are not routing decisions.

## Does a model change take effect at the next LLM call?

**Yes.**

- **`pi.setModel()`** (used by `/route off`), Pi 1.8.0 in Docker image `pi-eval:1.8.0` against a mock OpenAI server:
  - a `tool_result` hook called `pi.setModel()`;
  - the very next request in the same agent loop carried the new model;
  - its reasoning effort was reset, and `hasReasoningInHistory` was false (`interim/SOURCES.md`).
- **The virtual model:** `route()` runs before every request. In every mock test (`evidence/plugin-mock-tests/*/`), the model in each decision's `to.model` equals the model the mock server received for that same call (`mock-requests.jsonl`) and the model Pi recorded in `actual.model`.
- **The same check on real providers** is run in the Harbor traces. `scripts/check_traces.py` counts any mismatches.

## Platform

- **Pi:** `@earendil-works/pi-coding-agent@1.8.0`.
- **Harbor:** 0.28.0.
- **Agent adapter:** Harbor's built-in `pi` adapter for A and B. For Best, `harbor_agent.routed_pi:RoutedPi`, a subclass that uploads the plugin and policy, adds `--extension`, passes both provider keys, and sets `ROUTER_TRACE_DIR` under the agent logs directory.
- **Proof of loading:** each Best run's trace starts with a `plugin_loaded` record carrying `harbor: "harbor 0.28.0, agent harbor_agent.routed_pi:RoutedPi"`.
