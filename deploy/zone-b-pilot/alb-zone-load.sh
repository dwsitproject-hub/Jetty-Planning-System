#!/usr/bin/env bash
# Load generator for the whole-zone test. Run it on a server in the zone that STAYS UP.
#   bash deploy/zone-b-pilot/alb-zone-load.sh        (about 110 s, 300 requests)
# Meanwhile, in two other terminals (the FE and the BE of the zone you take down), run alb-zone-node.sh and press Enter in both.
set -uo pipefail
ALB="${ALB_ADDR:-172.28.92.71}"; HOSTHDR="${ALB_HOST:-jps-ha.energi-up.com}"
URLPATH="${ALB_PATH:-/api/v1/health/ready}"; N="${N:-300}"
code() { curl -s -m 3 -o /dev/null -w '%{http_code}' -H "Host: $HOSTHDR" "http://$ALB$URLPATH"; }
[ "$(code)" = "200" ] || { echo "The ALB did not answer 200 before the test. Fix that first."; exit 1; }
OUT="$(mktemp)"; START=$(date +%s)
echo "Sending $N requests. Now press Enter in the two node terminals (after about 15 s)."
for i in $(seq 1 "$N"); do
  c="$(code)"; echo "$(( $(date +%s) - START )) $c" >> "$OUT"
  [ "$c" = "200" ] || printf '  request #%s at %ss: %s\n' "$i" "$(( $(date +%s) - START ))" "$c"
  sleep 0.2
done
echo "== result"
awk '{print $2}' "$OUT" | sort | uniq -c | awk '{printf "  %s x %s\n",$1,$2}'
FIRST=$(awk '$2!="200"{print $1; exit}' "$OUT"); LAST=$(awk '$2!="200"{t=$1} END{print t}' "$OUT")
if [ -z "$FIRST" ]; then echo "PASS: no request failed."
else
  echo "first failure at ${FIRST}s, last failure at ${LAST}s (window $((LAST-FIRST+1)) s)"
  if [ $((LAST-FIRST)) -le 8 ]; then echo "PASS WITH A BLIP: failures only in one short window, the ALB then served everything from the other zone."
  else echo "FAIL: failures lasted more than 8 s. Check the other zone and the health check settings."; fi
fi
rm -f "$OUT"
