# Memo: should Copperline route its coding agent between models?

**To:** VP of Engineering, Copperline. **Date:** 12 Dec 2026.

## Recommendation: do not turn routing on yet.

- **What we found:** our router works end to end, and it explains every choice it makes. But this week's runs show **no saving and no evidence that quality holds.** In its one real test of a quality step-up, it broke a task.
- **What we recommend:** keep the agent pinned to one model, and keep the router installed but **off**. Run one more comparison on a paid (or higher-quota) account before deciding.

## What routing saved and what it cost

- **Saved:** nothing measurable.
  - On the five held-out tasks, the routed agent's reference cost was $0.094. The same tokens pinned to our strong model (Gemini 4 Hydrogen) are estimated at $0.091, so routing cost about 3% more.
  - Most work ran on the strong model anyway. Each model switch threw away a warm prompt cache and paid full price to rebuild it.
- **Actual money spent:** $0. Everything ran on free tiers.
- **Quality:**
  - The routed agent passed 1 of 5 tasks. The cheap model alone passed 0 of 5, with real work on only one task.
  - The strong model alone could not be measured: Google's free quota (20 requests a day) was used up before it ran.
  - Five tasks could not show a quality difference even if one exists.
- **Its one clear win was resilience.** When the cheap provider refused requests (rate limit), the router moved the work to the other provider, and that task passed.
- **Its one clear loss was a switch.** Moving a task from the cheap model to Gemini mid-task was rejected by Google, because Gemini needs signatures on earlier tool calls that the other model never made. Until that is fixed, stepping up mid-task to Gemini is not safe.

## What an engineer will see

- **During a task:**
  - `/route` explains the latest decisions in plain words: which model, which rule, and what the engine advised.
  - `/route receipt` shows the running totals.
- **At the end of each task, a receipt with:**
  - the model mix;
  - tokens, cached and uncached;
  - the cache hit rate;
  - the reference cost and the actual spend;
  - an estimate, labelled as an estimate, of the cost if the task had stayed on the strong model.
- **One JSON line per decision** in `decisions.jsonl`, with:
  - the signals read;
  - the engine's advice and the rule that decided;
  - the cost estimate of staying and of switching;
  - what the provider then reported.

## How to turn it off

- **In a session:** `/route off`. It pins the session to Gemini 4 Hydrogen; `/route on` restores routing.
- **For a whole run:** start Pi with `ROUTER_DISABLED=1`, or select a real model instead of `router/auto`.
- **To remove it:** delete the `routed-harness` link from `~/.pi/agent/extensions/`.

## What would change this recommendation

- **A second comparison on a paid or higher-quota account,** with A, B and Best each running every task to completion. Twenty or more tasks are needed to detect a 25-point quality drop.
- **Two fixes first:**
  1. Do not step up into Gemini once another provider's tool calls are in the history; start such tasks on Gemini instead.
  2. Price a return to a recently used model as warm, not cold.
- **Evidence:** RESULTS.md, CLAIMS.md and KNOWN_GAPS.md in this repository.
