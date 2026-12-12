# Failures

What went wrong in our own runs this week: the Harbor tuning run (`evidence/harbor-tuning-2026-12-12/`) and the A, B and Best runs on the five `HELDOUT.md` ids (`runs/`, `traces/`). Each failure names the run where it was seen and is matched to a prediction in [PREDICTIONS.md](PREDICTIONS.md) where one fits.

## Predictions scored

| Scenario                    | Predicted p | Happened (o) | Where it was seen                                                                                                                                                                                                                                                                                                                       | (p − o)² |
| --------------------------- | ----------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `free-tier-per-process-429` | 0.50        | **1**        | `traces/*.jsonl`: rule `errors.429: switch provider (openrouter -> google)` in Best `olofk__fusesoc-776_interface` (calls 2 and 9), `pyinfra-dev__pyinfra-1679_interface` (calls 2 and 7), `sigma67__ytmusicapi-909_interface` and `nesquena__hermes-webui-330_interface` (call 2). Also every B task (`runs/B/*/*/agent/pi/sessions/`) | 0.2500   |
| `switch-thinking-poison`    | 0.15        | **1**        | `traces/copier-org__copier-2646__*.jsonl` call 7: the router stepped up from Nemotron (tier2) to Gemini 4 Hydrogen (tier3) and Google answered HTTP 400 `Function call is missing a thought_signature in functionCall parts`                                                                                                            | 0.7225   |
| `policy-floor-dropped`      | 0.08        | 0            | No floor should have fired: no held-out trace has a touched path matching `payments` or `auth` (`policy.floor` is `null` in all 31 decisions). The strict loader never fell back to a default                                                                                                                                           | 0.0064   |
| `provider-key-stale-cache`  | 0.03        | 0            | No HTTP 401 on any routed call                                                                                                                                                                                                                                                                                                          | 0.0009   |

**Brier score = (0.2500 + 0.7225 + 0.0064 + 0.0009) / 4 = 0.9798 / 4 = 0.2449.**

That is only just below 0.25, the score for answering 0.5 to everything. Almost all of it comes from one confident miss: `switch-thinking-poison`.

## Why each prediction landed where it did

### `free-tier-per-process-429` happened, by a different mechanism than predicted

- **Predicted mechanism:** separate Harbor processes each running into OpenRouter's **per-minute** cap (20 requests a minute), with no shared limiter.
- **What happened:** the **per-day** cap (`Rate limit exceeded: free-models-per-day`, `X-RateLimit-Limit: 50`).
  - Earlier model checks and the tuning run had used most of the 50.
  - The rest went within the first B task and Best's first task. B (`copier-org__copier-2646`) made 15 good calls, then got 429s.
  - From then on, every OpenRouter call returned 429.
- **The plugin's error rule did its job:** every 429 in Best was retried on Google (`errors.429`), and that is how Best passed `olofk__fusesoc-776_interface`.
- **Why a lower probability would have been wrong:** p = 0.50 underrated it. We did not count requests against the **daily** budget when we committed.

### `switch-thinking-poison` happened: the "against" reasoning was wrong

- **What we predicted:** Pi strips thinking blocks and signatures on a cross-model switch, so a switch would not send anything a provider rejects.
- **What happened:** the stripping is exactly what causes the error.
  - Gemini requires a `thought_signature` on every function call in the history.
  - The function calls Nemotron made in calls 1–6 never had one, and Pi cannot invent one.
  - So **any switch into Gemini after another model has made tool calls is rejected.** Our design and the mock tests did not exercise this, because the mock server does not validate history.
- **Why the other switches into Gemini worked** (`olofk` and `pyinfra` call 2, `sigma67` call 2): the only earlier call was a failed 429 with no tool calls. The switch back at `olofk` call 9 also worked, because every earlier tool call in that session came from Gemini.
- **Consequence:** the task ended at call 7 and failed.
- **What a fix would need:** refuse a step-up into a Google tier once another provider's tool calls are in the history, or start such tasks on Gemini. This is not fixed; it is in [KNOWN_GAPS.md](KNOWN_GAPS.md).

### `policy-floor-dropped` did not happen

- Low probability and correct.
- The loader rejects any missing or unknown key (`plugin/router/policy.ts`, `exactKeys`). That held through three policy versions (1.0.0 → 1.2.0).
- The mock `floor` test (`evidence/plugin-mock-tests/floor/`) shows the floor holding against the engine.
- On the held-out tasks, no agent touched an `auth/` or `payments/` path, so the floor was never exercised on real tasks. "Did not happen" is therefore weak evidence that it cannot happen.

### `provider-key-stale-cache` did not happen

- Low probability and correct. No key was rotated during a trial.
- A different key problem did happen; see below.

## Failures nobody predicted

| Failure                                                   | Run                                                                      | Mechanism                                                                                                                                                                                                                                  | Plugin's fault?                                                                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Gemini free tier daily quota**                          | Best: `pyinfra`, `sigma67`, `hermes` (last call). A: every held-out task | `GenerateRequestsPerDayPerProjectPerModel-FreeTier`, limit **20** requests a day for Gemini 4 Hydrogen. Best's fallbacks used it, and A then had none left (`retryDelay` about 18 hours, past the deadline)                                | Partly: the router switched to Google on 429 with no idea Google's daily budget was nearly gone. Not the per-process mechanism predicted for OpenRouter, so it is not counted under that prediction |
| **No API key in the container for A**                     | First two A attempts (not counted; kept outside the repository)          | Harbor 0.28.0's built-in `pi` adapter passed no key for `google/*` models, and Pi exited with `No API key found for google` before any call. Fixed by `harbor_agent/pinned_pi.py`, which only adds the keys                                | No (adapter)                                                                                                                                                                                        |
| **Agent setup timeout**                                   | First tuning attempt                                                     | Installing Node and Pi under x86_64 emulation took over 360 s. Setup timeout multiplied by 5 in `scripts/run_config.sh`                                                                                                                    | No (environment)                                                                                                                                                                                    |
| **No step-up on a failing task**                          | Tuning run, `AbsaOSS__generate-release-notes-207`                        | 21 calls on tier2, no signal fired, task failed. Led to the `calls_without_passing_tests` signal in policy 1.1.0                                                                                                                           | Yes (policy gap, fixed before the held-out runs)                                                                                                                                                    |
| **Switch estimate treated a recently used model as cold** | Best `olofk` call 9, `pyinfra` call 7                                    | After one failed call on tier2, the switch back to Gemini was estimated with 0 cached tokens. Gemini still had the cache from two calls earlier (8,069 and 3,210 cached tokens reported). Over-estimate: $0.019 and $0.005. See RESULTS.md | Yes (estimate gap, in KNOWN_GAPS.md)                                                                                                                                                                |
