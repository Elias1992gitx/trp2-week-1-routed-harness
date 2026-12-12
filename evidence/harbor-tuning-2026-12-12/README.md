# Harbor tuning run, 12 Dec 2026 (not a held-out task)

- **Task and command:** `AbsaOSS__generate-release-notes-207` from `swe-rebench/swe-rebench-leaderboard@2`, run with `harbor run --agent harbor_agent.routed_pi:RoutedPi -m router/auto --ak version=1.8.0 --ak max_turns=20`, on Harbor 0.28.0 and Pi 1.8.0.
- **Proof the plugin loaded in Harbor:** the first line of `router/decisions.jsonl` is a `plugin_loaded` record with `harbor: "harbor 0.28.0, agent harbor_agent.routed_pi:RoutedPi"`.
- **Result:** reward 0.0, a failed task (`reward.txt`, `report.json`). 21 calls, all on tier2, with no switches; the receipt is in `router/receipt.txt`. Call 21 was cut off when the turn cap was reached.
- **First attempt:** it timed out during agent setup, after 360 s of installing Node and Pi under x86_64 emulation. `scripts/run_config.sh` now multiplies the setup timeout by 5.

## What this run changed in the policy (version 1.0.0 → 1.1.0)
1. **No step-up signal fired in 21 calls,** so the router never left tier2 while the task failed. The agent ran commands that succeeded but never got the tests to pass. A new signal, `calls_without_passing_tests: 12`, steps up after 12 calls with no passing test run.
2. **OpenRouter reported cached tokens for Nemotron only in blocks of 4,384** (0 on calls 1–5, then 4,384, 8,768, 13,152). The stay estimate assumed the whole previous prompt was cached, so it underestimated every call (median error +$0.0005). The estimate now counts only whole blocks (`cache_block_tokens`).
3. **This run used 21 of OpenRouter's 50 free requests for the day.**
