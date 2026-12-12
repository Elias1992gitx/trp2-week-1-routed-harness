"""Compute the RESULTS.md tables from runs/ (Harbor output) and policy prices. Every figure comes
from committed files: runs/<config>/<id>/<trial>/result.json and agent/pi/sessions/*.jsonl.

Usage: python3 -I scripts/results.py     (rewrites the block between the results markers in RESULTS.md)
"""

import json
import re
import statistics
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIGS = ("A", "B", "Best")
START, END = "<!-- results:start -->", "<!-- results:end -->"
M = 1_000_000


def heldout_ids():
    return sorted(set(re.findall(r"[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+", (ROOT / "HELDOUT.md").read_text())))


def prices():
    pol = json.loads((ROOT / "policy" / "policy.json").read_text())
    return {f"{m['provider']}/{m['id']}": m["price_per_million_usd"] for m in pol["models"].values()}, pol["version"]


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def outcome(result):
    rewards = (result.get("verifier_result") or {}).get("rewards") or {}
    if not rewards:
        return "error" if result.get("exception_info") else "no result"
    reward = rewards.get("reward", next(iter(rewards.values())))
    return "passed" if float(reward) >= 1 else "failed"


def pick_trial(task_dir: Path):
    trials = []
    for res in task_dir.glob("*/result.json"):
        r = json.loads(res.read_text())
        trials.append((outcome(r) not in ("no result",), r.get("started_at") or "", res.parent, r))
    if not trials:
        return None, [], None
    trials.sort(key=lambda t: (t[0], t[1]))
    chosen = trials[-1]
    return chosen[2], [t[2].name for t in trials[:-1]], chosen[3]


def calls_from_sessions(trial_dir: Path):
    calls, extra = [], []
    for f in sorted((trial_dir / "agent" / "pi" / "sessions").glob("*.jsonl")):
        for line in f.read_text().splitlines():
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            m = e.get("message") or {}
            if e.get("type") == "message" and m.get("role") == "assistant":
                calls.append(m)
            elif e.get("type") == "usage":
                extra.append(e)
    return calls, extra


def main():
    price, pol_version = prices()
    ids = heldout_ids()
    rows, per_task, notes, totals = [], [], [], []
    for conf in CONFIGS:
        agg = dict(passed=0, ran=0, cached_usd=0.0, uncached_usd=0.0, output_usd=0.0, inp=0, cr=0, cw=0, out=0, calls=0, switches=0, sub_usd=0.0, errors=0)
        lat, wall = [], []
        for tid in ids:
            tdir = ROOT / "runs" / conf / tid
            trial, others, r = pick_trial(tdir)
            if trial is None:
                per_task.append((conf, tid, "NOT RUN", "", "", "", "", ""))
                continue
            if others:
                notes.append(f"{conf} {tid}: used trial {trial.name}; other attempts kept in runs/: {', '.join(others)}")
            agg["ran"] += 1
            oc = outcome(r)
            agg["passed"] += oc == "passed"
            calls, extra = calls_from_sessions(trial)
            t_usd, prev_model, sw = 0.0, None, 0
            for m in calls:
                u = m.get("usage") or {}
                key = f"{m.get('provider')}/{m.get('model')}"
                p = price.get(key)
                if m.get("stopReason") == "error":
                    agg["errors"] += 1
                if p is None:
                    notes.append(f"{conf} {tid}: no policy price for {key}; call left out of cost")
                    continue
                inp, cr, cw, out = u.get("input", 0), u.get("cacheRead", 0), u.get("cacheWrite", 0), u.get("output", 0)
                agg["inp"] += inp; agg["cr"] += cr; agg["cw"] += cw; agg["out"] += out
                c_cached = cr * p["cache_read"] / M
                c_uncached = (inp * p["input"] + cw * p["cache_write"]) / M
                c_out = out * p["output"] / M
                agg["cached_usd"] += c_cached; agg["uncached_usd"] += c_uncached; agg["output_usd"] += c_out
                t_usd += c_cached + c_uncached + c_out
                if m.get("durationMs") and m.get("stopReason") != "error":
                    lat.append(m["durationMs"])
                if prev_model and key != prev_model:
                    sw += 1
                prev_model = key
            for e in extra:  # sub-task usage recorded with pi.appendUsage (reference cost from the router)
                c = ((e.get("usage") or {}).get("cost") or {}).get("total", 0) or 0
                agg["sub_usd"] += c
                t_usd += c
            agg["calls"] += len(calls)
            agg["switches"] += sw
            st, fin = ts(r.get("started_at")), ts(r.get("finished_at"))
            w = (fin - st).total_seconds() if st and fin else None
            if w is not None:
                wall.append(w)
            per_task.append((conf, tid, oc, str(len(calls)), f"${t_usd:.4f}", str(sw), f"{w/60:.1f}" if w else "n/a", trial.name))
        total = agg["cached_usd"] + agg["uncached_usd"] + agg["output_usd"] + agg["sub_usd"]
        prompt = agg["inp"] + agg["cr"] + agg["cw"]
        no_ok = not lat  # no successful LLM call in this configuration
        per_pass = (lambda x: f"${x / agg['passed']:.4f}" if agg["passed"] else f"undefined: 0 passed (total ${x:.4f})")
        totals.append((conf, f"${agg['cached_usd']:.4f}", f"${agg['uncached_usd']:.4f}", f"${agg['output_usd']:.4f}", f"${agg['sub_usd']:.4f}", f"${total:.4f}", f"{agg['inp'] + agg['cw']:,}", f"{agg['cr']:,}", f"{agg['out']:,}", "$0"))
        rows.append((
            conf,
            f"{agg['passed']}/{len(ids)}" + ("" if agg["ran"] == len(ids) else f" ({len(ids) - agg['ran']} not run)"),
            per_pass(total), per_pass(agg["cached_usd"]), per_pass(agg["uncached_usd"]), per_pass(agg["output_usd"]), per_pass(agg["sub_usd"]),
            f"${total:.4f}",
            f"{100 * agg['cr'] / prompt:.1f}%" if prompt else "none: no successful call (quota 429)",
            f"{statistics.median(lat) / 1000:.1f}" if lat else "none: no successful call (quota 429)",
            f"{statistics.median(wall) / 60:.1f}" if wall else "n/a",
            str(agg["switches"]),
            str(agg["calls"]),
            str(agg["errors"]),
        ))

    out = [START, "",
           f"Generated by `scripts/results.py` from `runs/` and policy {pol_version} prices. Costs are **reference costs** at published prices; **actual spend was $0** for every configuration. Cost per passed task = total reference cost ÷ tasks passed; its four parts (cached input, uncached input including cache writes, output, sub-tasks) add up to it. Latency per call = Pi's `durationMs` on each successful assistant message; wall-clock = Harbor trial `started_at` to `finished_at`; switches = changes of provider/model between consecutive calls.", "",
           "| Config | Passed | Cost per passed task | …cached input | …uncached input | …output | …sub-tasks | Total reference cost | Cache hit rate | Median latency per call (s) | Median wall-clock per task (min) | Switches | LLM calls | Failed calls |",
           "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    out += ["| " + " | ".join(r) + " |" for r in rows]
    out += ["", "Total reference cost split (all held-out tasks, passed or not):", "", "| Config | Cached input | Uncached input | Output | Sub-tasks | Total | Uncached input tokens | Cached input tokens | Output tokens | Actual spend |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    out += ["| " + " | ".join(t) + " |" for t in totals]
    out += ["", "Per task:", "", "| Config | Task | Outcome | LLM calls | Reference cost | Switches | Wall-clock (min) | Trial |", "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    out += ["| " + " | ".join(r) + " |" for r in per_task]
    if notes:
        out += ["", "Notes from the script:", ""] + [f"- {n}" for n in sorted(set(notes))]
    out += ["", END]
    block = "\n".join(out)
    path = ROOT / "RESULTS.md"
    text = path.read_text() if path.exists() else f"# Results on the held-out tasks\n\n{START}\n{END}\n"
    text = re.sub(re.escape(START) + r".*?" + re.escape(END), lambda _: block, text, flags=re.S)
    path.write_text(text)
    print(block)
    return 0


if __name__ == "__main__":
    sys.exit(main())
