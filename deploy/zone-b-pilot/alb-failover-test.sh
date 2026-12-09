#!/usr/bin/env bash
# Failover test through the ALB. Run it ON the server that hosts the container you stop.
#   bash deploy/zone-b-pilot/alb-failover-test.sh <jps-pilot container> [seconds_down]
#   e.g. frontend node: bash deploy/zone-b-pilot/alb-failover-test.sh jps-pilot-fe-jps-pilot-fe-1
#        backend node:  bash deploy/zone-b-pilot/alb-failover-test.sh jps-pilot-be-jps-pilot-api-1-1
# It sends requests to the ALB from this server (so your laptop/VPN is not part of the test), stops the container
# after about 15 s, starts it again after <seconds_down> (default 15), and prints how many requests failed and when.
# Only a container whose name starts with jps-pilot can be stopped.
set -uo pipefail

C="${1:?usage: alb-failover-test.sh <jps-pilot container> [seconds_down]}"
DOWN="${2:-15}"
ALB="${ALB_ADDR:-172.28.92.71}"
HOSTHDR="${ALB_HOST:-jps-ha.energi-up.com}"
URLPATH="${ALB_PATH:-/api/v1/health/ready}"
N="${N:-150}"

case "$C" in jps-pilot-*) ;; *) echo "Refusing: $C is not a jps-pilot container"; exit 1;; esac
docker inspect "$C" >/dev/null 2>&1 || { echo "No such container: $C"; exit 1; }

code() { curl -s -m 3 -o /dev/null -w '%{http_code}' -H "Host: $HOSTHDR" "http://$ALB$URLPATH"; }
first="$(code)"
[ "$first" = "200" ] || { echo "The ALB did not answer 200 before the test (got $first). Fix that first."; exit 1; }

OUT="$(mktemp)"
echo "Sending $N requests to http://$ALB$URLPATH (Host: $HOSTHDR). Stopping $C after about 15 s, for ${DOWN} s."
( for i in $(seq 1 "$N"); do code >> "$OUT"; echo >> "$OUT"; sleep 0.2; done ) &
LOOP=$!

sleep 15
STOP_AT=$(wc -l < "$OUT" | tr -d ' ')
docker stop "$C" >/dev/null && echo "stopped $C after request #$STOP_AT"
sleep "$DOWN"
START_AT=$(wc -l < "$OUT" | tr -d ' ')
docker start "$C" >/dev/null && echo "started $C after request #$START_AT"
wait "$LOOP"

echo "waiting for $C to come back"
for i in $(seq 1 30); do
  s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$C" 2>/dev/null)"
  { [ "$s" = "healthy" ] || [ "$s" = "running" ]; } && break
  sleep 2
done
echo "container state: $s"

echo "== result"
sort "$OUT" | uniq -c | awk '{printf "  %s x %s\n", $1, $2}'
BAD="$(grep -vc '^200$' "$OUT" || true)"
echo "  failed request numbers: $(awk '$1!="200"{printf "#%s ", NR}' "$OUT")"
LATE="$(awk -v s="$STOP_AT" '$1!="200" && (NR<s || NR>s+25){c++} END{print c+0}' "$OUT")"
if [ "$BAD" = "0" ]; then
  echo "PASS: no request failed."
elif [ "$LATE" = "0" ] && [ "$BAD" -le 10 ]; then
  echo "PASS WITH A BLIP: $BAD request(s) failed, all within the first seconds after the stop (the ALB needs about 4 s to drop a stopped node)."
else
  echo "FAIL: $BAD request(s) failed, some outside the first seconds after the stop. Check the health check settings and the other node."
fi
rm -f "$OUT"
