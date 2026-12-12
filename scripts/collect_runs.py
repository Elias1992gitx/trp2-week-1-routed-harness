"""Copy Harbor trial output for the held-out ids into runs/<config>/<task-id>/, and the Best
configuration's decision records into traces/<task-id>.jsonl with each record's task outcome.

Usage: python3 -I scripts/collect_runs.py            (reads jobs/A, jobs/B, jobs/Best and HELDOUT.md)
Only trials whose task is in HELDOUT.md are copied. Files over 20 MB are skipped and listed.
"""

import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIGS = ("A", "B", "Best")
MAX_BYTES = 20 * 1024 * 1024
EXCLUDE_DIRS = {"node_modules", ".nvm", ".npm", "dist"}


def heldout_ids() -> list[str]:
    return sorted(set(re.findall(r"[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+", (ROOT / "HELDOUT.md").read_text())))


def task_id(result: dict) -> str:
    return result["task_name"].split("/")[-1]


def outcome(result: dict) -> str:
    if result.get("exception_info") and not (result.get("verifier_result") or {}).get("rewards"):
        return "error: " + result["exception_info"].get("exception_type", "?")
    rewards = (result.get("verifier_result") or {}).get("rewards") or {}
    reward = rewards.get("reward", next(iter(rewards.values()), None))
    return "passed" if reward is not None and float(reward) >= 1 else "failed"


def main() -> int:
    ids = heldout_ids()
    skipped = []
    for conf in CONFIGS:
        trials = []
        for res_path in (ROOT / "jobs" / conf).glob("*/*/result.json"):
            result = json.loads(res_path.read_text())
            if "task_name" not in result or task_id(result) not in ids:
                continue
            trials.append((result.get("started_at") or "", res_path.parent, result))
        # Keep every attempt; results.py uses the latest finished attempt per id and lists the others.
        for started, trial_dir, result in sorted(trials, key=lambda t: t[0]):
            tid = task_id(result)
            dest = ROOT / "runs" / conf / tid / trial_dir.name
            if dest.exists():
                shutil.rmtree(dest)
            for src in trial_dir.rglob("*"):
                if src.is_dir():
                    continue
                if any(part in EXCLUDE_DIRS for part in src.relative_to(trial_dir).parts):
                    continue  # never commit installed packages (Pi's own code) from a container
                if src.stat().st_size > MAX_BYTES:
                    skipped.append(str(src))
                    continue
                out = dest / src.relative_to(trial_dir)
                out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, out)
            if conf == "Best":
                dec = trial_dir / "agent" / "router" / "decisions.jsonl"
                if dec.exists():
                    (ROOT / "traces").mkdir(exist_ok=True)
                    oc = outcome(result)
                    lines = []
                    for line in dec.read_text().splitlines():
                        rec = json.loads(line)
                        rec["outcome"] = oc
                        rec["task_id"] = tid
                        rec["trial"] = trial_dir.name
                        lines.append(json.dumps(rec))
                    (ROOT / "traces" / f"{tid}__{trial_dir.name}.jsonl").write_text("\n".join(lines) + "\n")
            print(f"{conf:5} {tid:42} {trial_dir.name:40} {outcome(result)}")
    if skipped:
        print("skipped (over 20 MB):", *skipped, sep="\n  ")
    return 0


if __name__ == "__main__":
    sys.exit(main())
