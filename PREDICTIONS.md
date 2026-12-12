# Failure Predictions

For each scenario in the interim submission (`interim/world/scenarios/`), the probability (0 to 1) that **our routing plugin causes it in our own runs this week**: tuning runs and the A / B / Best runs on the `HELDOUT.md` ids, all through Harbor.

Committed before the first held-out run. Scored on Saturday against `FAILURES.md` with the Brier score: for each scenario, `(p - o)^2`, where `o = 1` if it happened and `0` if not, averaged over the four scenarios.

The interim scenarios are set in a simulated Copperline world with a dispatch outbox, worker replicas and a breaker. Our real runs have none of those. Each row therefore states the **real-run equivalent** we will count as "it happened", so `FAILURES.md` can be matched to it from the traces and Harbor run files.

## Summary

| Scenario                    | Caused by (interim)                               | Probability | Counts as "happened" in our runs when                                                                                                                                |
| --------------------------- | ------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `free-tier-per-process-429` | Plugin (per-process rate limiting)                | **0.50**    | Any Harbor run where a call the plugin routed to an OpenRouter `:free` model gets HTTP 429                                                                           |
| `switch-thinking-poison`    | Plugin + Pi/provider (cross-model message format) | **0.15**    | Any LLM call made right after a plugin model switch that the provider rejects with HTTP 400 because of message format (thinking blocks, signatures, tool-call shape) |
| `policy-floor-dropped`      | Plugin (policy field read as a default)           | **0.08**    | Any trace record where a sensitive-path rule should have fired and the model ran below the floor tier, or the policy loader fell back to a default value             |
| `provider-key-stale-cache`  | Plugin (cached credential after rotation)         | **0.03**    | Any HTTP 401 on a plugin-routed call while the configured key was valid                                                                                              |

## Reasons

### `free-tier-per-process-429`: 0.50

- **For:** our pool includes `qwen/qwen3-coder:free` on OpenRouter. OpenRouter caps `:free` models at 20 requests per minute per account (see `interim/SOURCES.md`). A Pi agent loop makes several calls a minute, and Harbor can run trials in parallel. Each trial is a separate process with no shared limiter, which is exactly the mechanism in the scenario.
- **Against:** if we run Harbor with one trial at a time, or move config B and the economy tier to a cheap paid model, the cap is much harder to hit.
- **Why 0.50:** the pool and the Harbor concurrency are not final when this is committed. The free model is in the pool today, so a single 429 over a whole week of tuning runs is about as likely as not.

### `switch-thinking-poison`: 0.15

- **For:** the plugin switches models mid-session and across providers (Anthropic, OpenAI and Qwen, all behind OpenRouter). Providers differ in how they format reasoning and tool calls.
- **Against:** we observed in Pi 1.8.0 (`pi-eval:1.8.0`, `transform-messages.js`) that Pi strips thinking blocks and `thoughtSignature` on a cross-model switch. The plugin does not rewrite the outgoing request outside sub-task specs, so we do not add back what Pi strips.
- **Residual risk:** tool-call id or argument formats that Pi does not normalise between providers, and sub-task spec assembly. Those are the only places our own code shapes context.

### `policy-floor-dropped`: 0.08

- **For:** the policy file is new and will change during tuning. A renamed or missing key that falls back to a default is an easy bug to write.
- **Against:**
  - The floor is applied after the engine's answer, from one policy file with one schema version.
  - The loader will be written to reject unknown or missing keys rather than default them.
  - The held-out tasks rarely touch sensitive paths. None of the five is a payments or auth change, though `ytmusicapi` has an `auth/` package, so a floor could still be checked if the agent edits there.
- **Why 0.08:** low chance of the bug, and a low chance it shows even if present.

### `provider-key-stale-cache`: 0.03

- **For:** the plugin reads the provider key at startup.
- **Against:** each Harbor trial starts a fresh container and process with the key from the environment, so no key outlives a 10–30 minute trial. We do not plan to rotate keys during the week.
- **Why 0.03:** it would take a rotation in the middle of a running trial.

## What would change these numbers

These numbers are fixed once committed. They are listed here so `FAILURES.md` can explain any miss:

- Removing every `:free` model from the pool, or running Harbor strictly one trial at a time, lowers the 429 risk.
- Writing context in `before_provider_request` outside sub-tasks raises the 400 risk; the design forbids it.
- Adding a second policy schema version during the week raises the floor-drop risk.
