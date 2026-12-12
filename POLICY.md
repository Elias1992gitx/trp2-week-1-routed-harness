# Routing policy, version 1.2.0

This page explains the rules in [`policy/policy.json`](policy/policy.json) in plain words. The router follows that file; this page and the file say the same thing. To change a rule, change the file, raise its `version`, and check the change against past traces before relying on it.

**Who decides.** A _decision engine_ suggests a model, an effort level and how sure it is. The _policy_ decides. The engine's answer is advice: it can move work to a stronger model, but it can never take work below a floor, past the cost ceiling, or around a no-switch rule.

## Models we allow

| Tier  | Model                                        | Who serves it  | Reference price per million tokens (input / output / cached input) | Effort levels     |
| ----- | -------------------------------------------- | -------------- | ------------------------------------------------------------------ | ----------------- |
| tier1 | Nemotron 3.5 Lightning (free)                | OpenRouter     | $0.05 / $0.16 / $0.01                                              | off               |
| tier2 | Nemotron 3 Ultra (free), configuration **B** | OpenRouter     | $0.30 / $1.20 / $0.06                                              | off               |
| tier3 | Gemini 4 Hydrogen, configuration **A**       | Google, direct | $1.50 / $7.50 / $0.075                                             | low, medium, high |

- **Prices:** checked on 12 December 2026 from OpenRouter's model list. For the free models, these are the prices of the paid version. We pay $0; the prices are used to compare choices and to report a reference cost.
- **Cache lifetime:** assumed to be 5 minutes for every model. After 5 idle minutes, a model's cache is treated as gone.
- **Cache blocks:** OpenRouter reported Nemotron cache reads only in whole blocks of 4,384 tokens, so the estimate counts only whole blocks as cached for tier1 and tier2. Gemini is treated as caching token by token.
- **Gemini 4 Hydrogen cannot turn thinking off.** Its lowest effort is "low". Observed on 12 Dec 2026; see `evidence/model-check-2026-12-12/`.

## Where a task starts

Every task starts on **tier2** at effort **low**. This is the "start lower, step up when needed" setup the tutors recommend; it keeps the expensive model for the work that needs it.

## Floors: work that always gets the strongest model

| Floor             | Rule                                                                                                                                                               | Why                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| payments-and-auth | Any path under `payments/` or `auth/` that the task names, or that the agent reads, edits or mentions in a command, puts the task on **tier3** from that point on. | Payment and login code is where a subtle mistake costs the most. |

Text in the task can _raise_ a task to a floor, for example by naming `payments/charge.py`. Nothing can _lower_ it below one.

## Cost ceiling

- **$0.50 per task**, at reference prices.
- Once a task's reference cost reaches the ceiling, the router stops moving it above tier2, unless a floor requires tier3.

## Latency target

- **30 seconds per call**, measured as each model's median call time in the current task.
- The router will not step up to a model whose median already misses the target, unless the engine is at least 90% sure.

## When to step up

Each of these signals, read from the session itself, counts once:

1. **Failed commands:** 2 or more failed shell commands in the last 6 tool results.
2. **Failing tests:** the latest shell output shows failing tests (`N failed`, `FAILED`, `AssertionError`, a traceback, or a collection error).
3. **Going in circles:** the same file edited 3 or more times.
4. **No progress:** 8 or more turns in a row without a file edit.
5. **No passing tests:** 12 or more calls since a test run last passed (or since the start). Added in 1.1.0 after a tuning task failed with no other signal firing in 21 calls.

One signal moves the task up one tier, and two or more move it up two. With two or more signals, effort rises to medium.

## When to step down

- After **6 tool results in a row without an error**, the task moves down one tier, but never below the starting tier.
- It steps down **only when it is cheap to switch**: either the cache is already cold, or the switch pays for itself within 4 calls.
- **When the cache is already cold** (idle past the cache lifetime, or after a compaction) and no step-up signal is firing, the task moves straight back to the starting tier, without waiting for 6 clean results: switching then costs no more than staying. Added in 1.2.0.
- Sub-tasks always start cold, so they always go to the cheapest tier (see Sub-tasks).

## When not to switch

1. **Too soon:** no switch within **3 calls** of the last one. This stops the router from flapping.
2. **Warm cache:** a step down on a warm cache must pay back within **4 calls**. A switch throws away the cache: the new model reads the whole prompt at full price, and the old model would have read most of it at the cached price.
3. **Floors always apply,** even when the two rules above would block a switch.

## When a provider says no

| Error         | Meaning             | What the router does                                                                             |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| 429           | Rate or daily limit | Retry on the other provider, at the closest tier at or above the failed one, never below a floor |
| 503           | Provider overloaded | Same: switch provider                                                                            |
| 413           | Request too large   | Same: switch provider                                                                            |
| Anything else |                     | Retry on the same model (Pi's own retry)                                                         |

## Sub-tasks

- The agent can hand a self-contained question to a sub-agent with the `delegate_subtask` tool, for example "find where this function is defined".
- The sub-agent runs on **tier1** in a **fresh context**. It gets only a written spec: the goal, the facts the parent gives it, the files the parent already read, and the tail of the last command output.
- The spec is capped at 6,000 characters, and a sub-task stops after 300 seconds.

## Which engine

- **`rules`** (default): reads the signals above; no LLM involved.
- **`llm`**: asks Gemini 3.1 Flash-Lite. It is called on a new user request, and again only when the set of fired signals changes.
- Choose with `ROUTER_ENGINE=rules` or `ROUTER_ENGINE=llm`. Changing the engine does not change any rule on this page.

## Turning routing off

Any one of these returns Pi to a single pinned model (tier3, Gemini 4 Hydrogen):

- type **`/route off`** in Pi;
- start Pi with **`ROUTER_DISABLED=1`**;
- select a normal model instead of `router/auto`.

## What gets recorded

- **Decisions:** every routing decision is one line in `decisions.jsonl`. It holds what the engine saw and said, the rule that fired, the estimated cost of staying versus switching, and the tokens the provider reported afterwards.
- **Receipt:** at the end of each task, the router writes a receipt with the model mix, reference cost, cache hit rate, and an _estimate_ of the cost had the task stayed on tier3.
- **`/route`:** explains the latest decisions in plain words.
