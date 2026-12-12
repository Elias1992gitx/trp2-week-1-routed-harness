# TRP2 Week 1: The Routed Harness

A Pi plugin that routes each LLM call, and each delegated sub-task, to a model and reasoning effort. A policy file a non-engineer can read decides; a swappable decision engine only advises. The plugin prices every switch against the warm prompt cache before making it, explains itself with `/route` and an end-of-task receipt, and can be switched off with one command.

- **Policy (plain words):** [POLICY.md](POLICY.md)
- **Design** (engines, routing levels, switch-cost model, compaction, `setModel` test): [DESIGN.md](DESIGN.md)
- **Results on the held-out tasks:** [RESULTS.md](RESULTS.md)
- **Recommendation to Copperline:** [MEMO.md](MEMO.md)
- **Claims and gaps:** [CLAIMS.md](CLAIMS.md), [KNOWN_GAPS.md](KNOWN_GAPS.md)
- **Failures:** [PREDICTIONS.md](PREDICTIONS.md) (committed before the first held-out run) and [FAILURES.md](FAILURES.md)
- **Read first:** free-tier daily quotas ran out during the held-out runs. A made no successful call, and B made real calls on one task. See RESULTS.md and KNOWN_GAPS.md.

## What I built (my contributions)

| Part | Files | What it does |
| --- | --- | --- |
| Router plugin for Pi | `plugin/router/index.ts` | Registers the virtual model `router/auto`. Routes every call, writes a JSONL decision record per call, prints a receipt per task, and provides `/route`, the off switch and the `delegate_subtask` tool |
| Policy and loader | `policy/policy.json`, `plugin/router/policy.ts`, `POLICY.md` | Versioned rules: allowed models, floors, cost ceiling, latency target, step up and down, no-switch rules, error handling. The loader rejects any missing or unknown key |
| Decision engines | `plugin/router/engines.ts` | Two engines behind one interface: rules (no LLM) and an LLM engine (Gemini Flash-Lite) |
| Policy enforcement | `plugin/router/decide.ts` | Applies errors, then floors, then the ceiling, then the engine's answer (clamped), then the cold-cache step-down and the no-switch rules |
| Switch-cost model | `plugin/router/cost.ts`, `plugin/router/signals.ts` | Prices staying against switching before each call, from prefix size, cache warmth, cache blocks and prices |
| Harbor adapters | `harbor_agent/routed_pi.py`, `harbor_agent/pinned_pi.py` | Run the plugin, or a pinned model, inside Harbor task containers |
| Scripts | `scripts/` | Run a configuration; collect runs and traces; compute results and estimate-against-reported tables; check traces |
| Tests | `tests/`, `evidence/plugin-mock-tests/` | A mock OpenAI server and 7 recorded scenarios, using no quota |
| Evaluation and write-up | `runs/`, `traces/`, `RESULTS.md`, `FAILURES.md`, `CLAIMS.md`, `KNOWN_GAPS.md`, `MEMO.md`, `DESIGN.md`, `PREDICTIONS.md` | Real A, B and Best runs on the five held-out tasks, and the analysis of them |

Not mine: Pi and Harbor, which are installed, not copied (see Credits). Written with an AI coding agent; I directed and reviewed the work.

## Pinned platform

| Component     | Version                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi            | `@earendil-works/pi-coding-agent@1.8.0` (Harbor installs it in each task container with `--ak version=1.8.0`; local tests use Docker image `pi-eval:1.8.0`) |
| Harbor        | `harbor==0.28.0` (`uv tool install "harbor==0.28.0"`)                                                                                                       |
| Agent adapter | B: Harbor's built-in `pi` adapter. A: `harbor_agent.pinned_pi:PinnedPi`, the built-in adapter plus the API keys (the built-in adapter passed no Google key). Best: `harbor_agent.routed_pi:RoutedPi`, the built-in adapter plus the plugin, policy and keys |
| Dataset       | `swe-rebench/swe-rebench-leaderboard@2`                                                                                                                     |
| Models        | A: Gemini 4 Hydrogen (Google AI Studio, free tier). B: Nemotron 3 Ultra `:free` (OpenRouter). Router tiers: see POLICY.md                                   |

## Install the plugin into Pi (one command)

```bash
mkdir -p ~/.pi/agent/extensions && ln -sfn "$PWD/plugin/router" ~/.pi/agent/extensions/routed-harness && echo "start Pi with: pi --model router/auto"
```

Pi auto-discovers `~/.pi/agent/extensions/*/index.ts`. The plugin reads `policy/policy.json` next to it (override with `ROUTER_POLICY`). It needs `GEMINI_API_KEY` and `OPENROUTER_API_KEY` in the environment; keep them in a git-ignored `.env`, never in the repository. For a one-off run without installing: `pi -e plugin/router/index.ts --model router/auto`.

## Run a configuration through Harbor (one command)

```bash
scripts/run_config.sh Best            # or A, or B; no ids = every id in HELDOUT.md
scripts/run_config.sh A copier-org__copier-2646
```

Output goes to `jobs/<config>/`. Then `python3 -I scripts/collect_runs.py` copies run files into `runs/` and decision traces into `traces/` (adding each task's outcome), and `python3 -I scripts/results.py` and `python3 -I scripts/estimates.py` write the tables in `RESULTS.md` from those files.

## Use and switch off

- **In Pi:**
  - `/route` explains the latest decisions in plain words.
  - `/route receipt` prints the receipt so far.
  - `/route off` pins the session to Gemini 4 Hydrogen; `/route on` turns routing back on.
- **At startup:** `ROUTER_DISABLED=1` pins the model; `ROUTER_ENGINE=llm` swaps to the LLM engine.
- **Traces and receipt:**
  - `ROUTER_TRACE_DIR/decisions.jsonl`: one record per decision.
  - `receipt.txt` and `receipt.json`: written at the end of each task.

## Tests (no quota)

```bash
tests/run_mock_test.sh basic "Fix the bug and run the tests."
```

These run Pi 1.8.0 with the router against `tests/mock_openai.py`. The saved results are in `evidence/plugin-mock-tests/`:

- `basic`: step up, then step down;
- `err429`: a 429 switches provider;
- `floor`: the payments floor holds against the engine;
- `subtask`: a fresh-context child runs;
- `off`: routing off;
- `coldcache`: an early step-down when the cache is cold (policy 1.2.0);
- `route-command`: `/route`, `/route receipt` and `/route off` output.

Check traces with `python3 -I scripts/check_traces.py <dir>`.

## Repository map

| Path                 | What                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin/router/`     | The plugin: `index.ts` (virtual model, traces, `/route`, receipt, sub-tasks), `policy.ts`, `engines.ts`, `decide.ts`, `cost.ts`, `signals.ts` |
| `policy/policy.json` | The policy file (version 1.0.0)                                                                                                               |
| `harbor_agent/` | Harbor adapters: `routed_pi.py` (Best) and `pinned_pi.py` (A) |
| `scripts/`           | Run, collect, results and trace-check scripts                                                                                                 |
| `runs/`, `traces/`   | Harbor output and decision records for A, B and Best on the held-out ids                                                                      |
| `evidence/`          | Model A/B check (12 Dec 2026) and plugin mock tests                                                                                           |
| `interim/`           | Interim submission: Sim Hours world and scenarios                                                                                             |

## Credits and what is ours

- **Pi** (Earendil Works) provides the virtual-model API (`pi.registerVirtualModel`) that the router uses.
- **Pi examples, read and not copied:** `examples/extensions/jev-router.ts` (pi-jev-router) shaped the virtual-model approach. `examples/extensions/subagent/` shaped how `delegate_subtask` spawns a child `pi --mode json -p --no-session` and reads its JSON events.
- **Harbor** (Laude Institute) provides the `pi` adapter that `RoutedPi` subclasses.
- **The tutors' "Free API keys" guide** shaped the $0 model pool and the 413/429/503 handling.
- **Ours:** everything in `plugin/router/`, `policy/`, `harbor_agent/`, `scripts/` and `tests/`. Written with an AI coding agent and reviewed by the author.
- **No third-party packages are installed.** The plugin uses only Pi's bundled modules and Node built-ins.
