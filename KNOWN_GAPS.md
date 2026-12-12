# Known gaps

Everything below is something a reader could otherwise assume we did or measured. Each item says where it shows in the repository.

## The held-out comparison is mostly a quota measurement

1. **A (Gemini 4 Hydrogen) made no successful call on any held-out task.**
   - Google's free tier allows 20 requests a day per project for this model (`GenerateRequestsPerDayPerProjectPerModel-FreeTier`, value 20, in `runs/A/*/*/agent/pi/sessions/`).
   - Earlier model checks and Best's fallbacks used them up before A could run. The quota resets after the deadline.
   - **A's 0/5 says nothing about Gemini's ability**, and there is no Best-versus-A comparison of quality or cost.
2. **B (Nemotron) made real calls only on `copier-org__copier-2646`:** 15 calls, then 429s. Its other four tasks got only 429 errors (OpenRouter's 50 free requests a day). B's 0/5 is one genuine failure and four quota failures.
3. **Best ran mostly on Gemini through the 429 fallback,** not through quality-based routing.
   - Of its 20 answered calls, 6 were Nemotron (all on `copier`) and 14 were Gemini.
   - Its one pass (`olofk__fusesoc-776_interface`) ran on Gemini after OpenRouter returned 429.
4. **Five tasks per configuration is too few to detect any difference in pass rate.** With 1/5 vs 0/5, even a 60-point drop in either direction would not be statistically distinguishable. No claim here generalises beyond these runs.
5. **We did not use a second OpenRouter account or Google project** to get more free requests. Doing so would break the providers' terms.

## Router behaviour found broken or untested

6. **A step-up into Gemini fails once another provider's tool calls are in the history.** Gemini requires a `thought_signature` on each function call, and Nemotron's have none (HTTP 400, `traces/copier-org__copier-2646__*.jsonl` call 7). Not fixed. Until it is, the step-up rule in `decide.ts` can end a task. See FAILURES.md.
7. **Parts of the router never ran on a real task, only in mock tests** (`evidence/plugin-mock-tests/`):
   - Sub-tasks (`delegate_subtask`) were never called on the held-out runs (sub-task cost $0).
   - No compaction happened. The `session_compact` cache-reset handler in `plugin/router/index.ts` is untested, even on the mock.
   - The cold-cache step-down (`step_down.cache_cold`) never fired.
   - Neither the cost ceiling nor the latency target fired.
   - No floor fired on a held-out task.
8. **The LLM engine** (`LlmEngine` in `engines.ts`, on Gemini 3.1 Flash-Lite) **was not used on any Harbor run.** All held-out and tuning runs used the rules engine. Jev, the brief's suggested engine, was not available to us.
9. **`/route`, `/route receipt` and `/route off` were run only without a session** (`evidence/plugin-mock-tests/route-command/output.txt`, Pi 1.8.0 print mode). `/route` with decisions in the session was never run. The same decision explanations appear in every receipt (`runs/Best/*/*/agent/router/receipt.txt`). Until 12 Dec 14:20 UTC, after the held-out runs, these commands printed nothing in print mode: they used only `ctx.ui.notify`, and print mode has no UI. They now also write to stderr. Routing decisions are unchanged.

## Switch-cost estimate gaps (measured in RESULTS.md)

10. **The first call's prefix omits the system prompt and tool declarations.** The estimate counts message characters only, so the first call on a model is under-estimated by about 1,500–1,900 tokens.
11. **A switch is always estimated as a cold cache on the new model.** In fact, a model used a few calls earlier may still be warm. Best `olofk` call 9 was over-estimated by $0.019 and `pyinfra` call 7 by $0.005.
12. **Gemini's cache is under-modelled.** On warm calls, Gemini reported about 2,049 fewer cached tokens than the previous prompt, and none on the first warm call of `pyinfra`. The policy treats Gemini as caching token by token (`cache_block_tokens: 1`).
13. **Output is assumed to be max(last output, 200) tokens,** which misses long outputs.
14. **The cache lifetime of 300 s is an assumption** for every model, not something we measured.

## Comparability of A, B and Best

15. **Adapters differ.**
    - B uses Harbor's built-in `pi` adapter.
    - A uses `harbor_agent/pinned_pi.py`. It is the built-in adapter plus the API keys, needed because the built-in adapter passed no Google key.
    - Best uses `harbor_agent/routed_pi.py`.
    - All three run Pi 1.8.0 with `max_turns=30`.
16. **Hydrogen cannot run with thinking off;** its lowest effort is `low`. A ran at Pi's default effort.
17. **The A runs were attempted three times.** The first two exited before any call because of the missing key, and they are not in `runs/`. **Best was stopped once,** during setup and before any LLM call, to load policy 1.2.0. Every Best trial in `runs/` ran policy 1.2.0.
18. **Wall-clock times include x86_64 emulation** on an arm64 Mac: about 5–6 minutes of Node and Pi install per trial. LLM call latency is measured on the provider side and is not affected.

## Prices and spend

19. **All costs are reference costs** at the published prices of the paid versions, checked 12 Dec 2026. **Actual spend was $0.** Provider-reported cost was $0 or absent on every call.
20. **The A/B price gap** (5.0× input, 6.25× output) is between list prices. The free models' real price to us is $0.

## Repository

21. **The interim world uses a different model pool** (Anthropic, OpenAI and Qwen through OpenRouter) from the $0 pool tested here. The predictions were written for the interim pool; FAILURES.md scores them on the real runs.
22. **`interim/ADMISSION.md` and `interim/PLAYS.md` are empty files.**
23. **`.DS_Store` is tracked in git.**
