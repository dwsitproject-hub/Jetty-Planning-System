#!/usr/bin/env bash
# Takes one jps-pilot container down for a while, on this server, when you press Enter.
#   bash deploy/zone-b-pilot/alb-zone-node.sh <jps-pilot container> [seconds_down]   (default 45)
# For a whole-zone test run it on the FE server and on the BE server of the same zone, then press Enter in both
# while alb-zone-load.sh is running on a server of the other zone.
set -uo pipefail
C="${1:?usage: alb-zone-node.sh <jps-pilot container> [seconds_down]}"; DOWN="${2:-45}"
case "$C" in jps-pilot-*) ;; *) echo "Refusing: $C is not a jps-pilot container"; exit 1;; esac
docker inspect "$C" >/dev/null 2>&1 || { echo "No such container: $C"; exit 1; }
read -r -p "Ready to stop $C for ${DOWN}s. Press Enter at the moment the load script is running... "
docker stop "$C" >/dev/null && echo "$(date +%T) stopped $C"
sleep "$DOWN"
docker start "$C" >/dev/null && echo "$(date +%T) started $C"
for i in $(seq 1 30); do
  s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$C" 2>/dev/null)"
  { [ "$s" = "healthy" ] || [ "$s" = "running" ]; } && break; sleep 2
done
echo "container state: $s"
