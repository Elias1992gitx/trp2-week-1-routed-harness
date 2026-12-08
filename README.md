# TRP2 Week 1: The Routed Harness — Interim Submission

> **Status:** Interim Submission (Wednesday 20:00 UTC — *A World Where Routing Fails*)  
> This README currently documents only the **Interim** deliverables. It will be updated for the **Final** submission (Saturday 20:00 UTC) with one-command Pi plugin installation, Harbor evaluation commands, pinned versions (`@earendil-works/pi-coding-agent`, Harbor, and agent adapter), and code attribution.

## Overview

For the Week 1 Interim, this repository models **Copperline's Pi agent platform** in **Sim Hours** and defines failure incidents where model routing goes wrong—before the routing plugin is finalized. Each incident pairs observable production symptoms (the public half) with a mechanism-backed root cause, ordered investigation milestones, tempting unsafe moves, and an evidence-ruled-out decoy (the sealed half).

## Interim Repository Structure

| Path | Purpose |
| :--- | :--- |
| `interim/world/` | Sim Hours world definition of Copperline's agent platform and incident files loaded with **Import & check** |
| `interim/ADMISSION.md` | Sim Hours Admission result and pass date for each incident |
| `interim/PLAYS.md` | Self-play and baseline agent play records (naming agent and model), debrief scores, and what the baseline agent did differently |
| `interim/SOURCES.md` | Mechanism citations by alias (specifying documentation vs. observed behavior) with full references |
| `PREDICTIONS.md` | Root-level probability (`0`–`1`) per incident that our routing plugin causes it during tuning and held-out runs, with reasoning |

## Interim Scope & Rules

* **World coverage:** Engineers running Pi and their work; routing plugin (`policy`, decision engines, decision records, `/route` command); model providers in the pool (pricing, prompt cache lifetimes, read/write prices); any gateway; CI, cost dashboard, traces, and where each is read; component owners and on-call paging.
* **Incidents (minimum 3 admitted):**
  * At least one caused inside the routing plugin (policy, decision engine, switch-cost estimate, sub-task specs, or step-up/step-down rules).
  * At least one caused by Pi or a model provider (delayed model switch, dropped thinking blocks, compaction cache reset, early cache expiry, or usage/price-sheet discrepancy).
  * At least one resting on behavior observed directly in our own runs/testing.
* **Prediction freeze:** `PREDICTIONS.md` is committed at the repository root by **Wednesday 20:00 UTC** and must **not be edited afterward**; it is scored on Saturday against `FAILURES.md` using a Brier score.

