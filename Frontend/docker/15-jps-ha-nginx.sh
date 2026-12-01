#!/bin/sh
# Renders the nginx config for two backend nodes when BACKEND_SERVERS is set.
# Without it the image keeps its default nginx.conf (today's behaviour).
#
#   BACKEND_SERVERS      comma list of host:port, e.g. jps-be-a.int:3000,jps-be-b.int:3000   (required to enable)
#   JETTY_LIVE_HTTP      host:port of the Jetty Live relay HTTP side   (default jps-jetty-live:3081)
#   JETTY_LIVE_WS        host:port of the Jetty Live relay WebSocket    (default jps-jetty-live:9999)
#   REAL_IP_FROM         comma list of CIDRs of the ALB / WAF to trust for the client IP (optional)
#   CLIENT_MAX_BODY_SIZE upload limit                                   (default 25m)
set -eu

if [ -z "${BACKEND_SERVERS:-}" ]; then
  echo "[jps-ha-nginx] BACKEND_SERVERS not set: using the image's default nginx.conf"
  exit 0
fi

JETTY_LIVE_HTTP="${JETTY_LIVE_HTTP:-jps-jetty-live:3081}"
JETTY_LIVE_WS="${JETTY_LIVE_WS:-jps-jetty-live:9999}"
CLIENT_MAX_BODY_SIZE="${CLIENT_MAX_BODY_SIZE:-25m}"

BACKEND_UPSTREAM_SERVERS=""
for s in $(echo "$BACKEND_SERVERS" | tr ',' ' '); do
  BACKEND_UPSTREAM_SERVERS="${BACKEND_UPSTREAM_SERVERS}    server ${s} max_fails=2 fail_timeout=5s;
"
done

REAL_IP_BLOCK=""
if [ -n "${REAL_IP_FROM:-}" ]; then
  for c in $(echo "$REAL_IP_FROM" | tr ',' ' '); do
    REAL_IP_BLOCK="${REAL_IP_BLOCK}    set_real_ip_from ${c};
"
  done
  REAL_IP_BLOCK="${REAL_IP_BLOCK}    real_ip_header X-Forwarded-For;
    real_ip_recursive on;
"
fi

export BACKEND_UPSTREAM_SERVERS REAL_IP_BLOCK JETTY_LIVE_HTTP JETTY_LIVE_WS CLIENT_MAX_BODY_SIZE
envsubst '${BACKEND_UPSTREAM_SERVERS} ${REAL_IP_BLOCK} ${JETTY_LIVE_HTTP} ${JETTY_LIVE_WS} ${CLIENT_MAX_BODY_SIZE}' \
  < /etc/nginx/jps-ha.conf.template > /etc/nginx/conf.d/default.conf
echo "[jps-ha-nginx] rendered /etc/nginx/conf.d/default.conf for backends: ${BACKEND_SERVERS}"
