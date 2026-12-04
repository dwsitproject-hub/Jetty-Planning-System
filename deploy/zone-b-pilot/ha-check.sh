#!/usr/bin/env bash
# Failover and database-drop checks for the JPS pilot, run through the frontend.
#   export FE_URL=http://172.28.96.50:8083
#   export BE_NODE_SSH=root@172.28.96.51        # where the two API containers run ("local" if you are on it)
#   bash deploy/zone-b-pilot/ha-check.sh
# Prints the numbers to put in the write-up; changes nothing except stopping and restarting jps-pilot-api-1.
set -uo pipefail

FE_URL="${FE_URL:?set FE_URL}"
BE_NODE_SSH="${BE_NODE_SSH:-local}"
# Docker Compose prefixes container names with the project name (jps-pilot-be).
API_CONTAINER="${API_CONTAINER:-jps-pilot-be-jps-pilot-api-1-1}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
N="${N:-120}"
OUT="$(mktemp)"

run_be() {
  if [ "$BE_NODE_SSH" = local ]; then bash -c "$1"; else ssh "$BE_NODE_SSH" "$1"; fi
}
count_codes() { sort | uniq -c | tr '\n' ' '; echo; }
burst() {
  local i
  for i in $(seq 1 "$1"); do
    curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 "$FE_URL/api/v1/health/ready"
    sleep 0.05
  done
}

echo "== 1. baseline: $N requests"
burst "$N" | count_codes

echo "== 2. failover: stop $API_CONTAINER while $N requests run"
( burst "$N" > "$OUT" ) &
LOOP=$!
sleep 2
run_be "docker stop $API_CONTAINER >/dev/null" || { echo "FAILED to stop $API_CONTAINER: this test is not valid"; exit 1; }
wait "$LOOP"
count_codes < "$OUT"
run_be "docker start $API_CONTAINER >/dev/null"
sleep 15

echo "== 3. database drop: end only the pilot's own connections (jps-pilot-*), then request again"
bash "$HERE/db-drop.sh" || { echo "db-drop.sh failed: this test is not valid"; exit 1; }
sleep 2
burst 30 | count_codes
echo "   Expect only 200. One 5xx right at the drop is acceptable; a 5xx that stays is not."

echo "== 4. both API containers healthy?"
run_be "docker ps --filter name=jps-pilot-api --format '{{.Names}} {{.Status}}'"
rm -f "$OUT"
