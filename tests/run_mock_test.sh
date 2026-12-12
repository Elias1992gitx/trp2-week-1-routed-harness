#!/usr/bin/env bash
# Runs Pi 1.8.0 (pi-eval:1.8.0 image) with the router against tests/mock_openai.py. Costs no quota.
# Usage: tests/run_mock_test.sh <name> "<prompt>" [extra env, e.g. MOCK_429_ONCE=mock-mid]
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
NAME=$1; PROMPT=$2; shift 2
OUT=$ROOT/tests/out/$NAME; rm -rf "$OUT"; mkdir -p "$OUT/work" "$OUT/traces" "$OUT/agent"
cp "$ROOT/tests/fixtures/agent/models.json" "$OUT/agent/"
env "$@" python3 -I "$ROOT/tests/mock_openai.py" 8765 > "$OUT/mock-requests.jsonl" 2>&1 &
MOCK=$!; trap 'kill $MOCK 2>/dev/null' EXIT; sleep 1
docker run --rm --add-host=host.docker.internal:host-gateway \
  -e PI_CODING_AGENT_DIR=/agent -e ROUTER_POLICY=/plugin/tests/${MOCK_POLICY:-policy.mock.json} -e ROUTER_TRACE_DIR=/traces \
  -e ROUTER_ENGINE="${ROUTER_ENGINE:-rules}" -e ROUTER_DISABLED="${ROUTER_DISABLED:-0}" \
  -v "$ROOT":/plugin:ro -v "$OUT/work":/work -v "$OUT/traces":/traces -v "$OUT/agent":/agent -w /work \
  pi-eval:1.8.0 pi --print --mode json --no-session -e /plugin/plugin/router/index.ts --model router/auto "$PROMPT" \
  > "$OUT/pi-output.jsonl" 2> "$OUT/pi-stderr.txt" || echo "pi exit $?"
echo "requests by model:"; python3 -I -c "import json,sys;[print(' ',l['step'],l['model'],l.get('reasoning_effort')) for l in map(json.loads,open(sys.argv[1])) if l.strip()]" "$OUT/mock-requests.jsonl" 2>/dev/null || cat "$OUT/mock-requests.jsonl"
