"""Check decision traces: every decision's routed model equals the model that answered, every
switch has a stay/switch estimate, and estimates are compared with reported usage.

Usage: python3 -I scripts/check_traces.py traces/   (or any folder of decisions*.jsonl files)
"""

import glob
import json
import os
import statistics
import sys


def main(root: str) -> int:
    files = sorted(glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True))
    decisions, loaded, mismatches, switches, missing_est, errs = 0, 0, [], 0, 0, []
    for f in files:
        for line in open(f):
            r = json.loads(line)
            if r.get("type") == "plugin_loaded":
                loaded += 1
            if r.get("type") != "decision":
                continue
            decisions += 1
            a = r.get("actual") or {}
            routed = r["to"]["model"]
            answered = f"{a.get('provider')}/{a.get('model')}" if a else None
            if answered and answered != routed:
                mismatches.append((f, r["call_index"], routed, answered))
            if r.get("switched"):
                switches += 1
                if not (r.get("estimate") or {}).get("switch"):
                    missing_est += 1
            if a and a.get("estimate_error_usd") is not None and not a.get("error"):
                errs.append(a["estimate_error_usd"])
    print(f"files={len(files)} plugin_loaded={loaded} decisions={decisions} switches={switches}")
    print(f"routed model != answering model: {len(mismatches)}")
    for m in mismatches[:10]:
        print("  ", m)
    print(f"switches without a switch estimate: {missing_est}")
    if errs:
        print(f"estimate error (actual - estimate) USD: median={statistics.median(errs):.6f} mean={statistics.mean(errs):.6f} n={len(errs)}")
    return 1 if mismatches or missing_est else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "traces"))
