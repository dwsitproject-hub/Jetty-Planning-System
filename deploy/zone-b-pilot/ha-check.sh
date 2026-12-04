#!/usr/bin/env bash
# Failover and database-drop checks for the JPS pilot, run through the frontend.
#   export FE_URL=http://172.28.96.50:8083
#   export BE_NODE_SSH=root@172.28.96.51        # where the two API containers run ("local" if you are on it)
#   bash deploy/zone-b-pilot/ha-check.sh
# Prints the numbers to put in the write-up; changes nothing except stopping and restarting jps-pilot-api-1.
set -uo pipefail

FE_URL="${FE_URL:?set FE_URL}"
BE_NODE_SSH="${BE_NODE_SSH:-local}"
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

echo "== 2. failover: stop jps-pilot-api-1 while $N requests run"
( burst "$N" > "$OUT" ) &
LOOP=$!
sleep 2
run_be "docker stop jps-pilot-api-1 >/dev/null"
wait "$LOOP"
count_codes < "$OUT"
run_be "docker start jps-pilot-api-1 >/dev/null"
sleep 15

echo "== 3. database drop: end only the pilot's own connections, then request again"
echo "   Run this on the staging database as the postgres user, then press Enter here"
echo "   (it ends only connections named jps-pilot-*, never the staging server's own):"
echo "   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='jps_db' AND application_name LIKE 'jps-pilot-%' AND pid <> pg_backend_pid();"
read -r _
burst 30 | count_codes
echo "   Expect only 200. One 5xx right at the drop is acceptable; a 5xx that stays is not."

echo "== 4. both API containers healthy?"
run_be "docker ps --filter name=jps-pilot-api --format '{{.Names}} {{.Status}}'"
rm -f "$OUT"
