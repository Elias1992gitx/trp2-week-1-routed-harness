#!/usr/bin/env bash
# Run one configuration through Harbor on a list of SWE-rebench task ids.
#
#   scripts/run_config.sh A|B|Best [task-id ...]      (no ids: every id in HELDOUT.md)
#
#   A     Pi 1.8.0 pinned to Gemini 4 Hydrogen (Google), default effort     - Harbor's built-in `pi` adapter
#   B     Pi 1.8.0 pinned to Nemotron 3 Ultra :free (OpenRouter)            - Harbor's built-in `pi` adapter
#   Best  Pi 1.8.0 + router plugin, model router/auto, engine $ROUTER_ENGINE (default rules)
#                                                                            - harbor_agent.routed_pi:RoutedPi
#
# Keys come from the git-ignored .env (GEMINI_API_KEY, OPENROUTER_API_KEY). Output: jobs/<config>/.
# MAX_TURNS (default 30) caps every configuration the same way, to fit the free-tier quotas.
set -euo pipefail
cd "$(dirname "$0")/.."
CONF=${1:?usage: run_config.sh A|B|Best [task-id ...]}
shift
if [ $# -gt 0 ]; then IDS=("$@"); else IDS=($(grep -oE '[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+' HELDOUT.md | sort -u)); fi
MAX_TURNS=${MAX_TURNS:-30}
# Harbor's built-in pi adapter reads provider keys from Harbor's own environment, not from
# --env-file (which only reaches the task container). Load .env here; values are never printed.
set -a; . ./.env; set +a
export PATH="$HOME/.local/bin:$PATH" PYTHONWARNINGS=ignore PYTHONPATH="$PWD"

case "$CONF" in
  A)    AGENT=(--agent harbor_agent.pinned_pi:PinnedPi -m google/gemini-4-hydrogen) ;;
  B)    AGENT=(-a pi -m "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free") ;;
  Best) AGENT=(--agent harbor_agent.routed_pi:RoutedPi -m router/auto) ;;
  *) echo "unknown configuration $CONF" >&2; exit 2 ;;
esac

INCLUDE=()
for id in "${IDS[@]}"; do INCLUDE+=(-i "*${id}"); done

mkdir -p "jobs/$CONF"
harbor run "${AGENT[@]}" --ak version=1.8.0 --ak "max_turns=$MAX_TURNS" \
  -d swe-rebench/swe-rebench-leaderboard@2 "${INCLUDE[@]}" \
  -n 1 --env-file .env -o "jobs/$CONF" --job-name "$CONF-$(date -u +%Y%m%dT%H%M%SZ)" \
  --agent-timeout-multiplier "${TIMEOUT_MULT:-1}" --agent-setup-timeout-multiplier "${SETUP_TIMEOUT_MULT:-5}" --memory "${MEMORY_POLICY:-auto}"
