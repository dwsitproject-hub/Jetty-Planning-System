#!/usr/bin/env bash
# Build and roll out the JPS pilot: backend (two API containers, one at a time) or frontend.
#   bash deploy/zone-b-pilot/release.sh be <git-branch>
#   bash deploy/zone-b-pilot/release.sh fe <git-branch>
# Runs from the code checkout (default /opt/jetty-planning-system-pilot). Settings stay in /opt/jps-pilot/.
set -euo pipefail

ROLE="${1:?usage: release.sh be|fe <git-branch>}"
BRANCH="${2:?usage: release.sh be|fe <git-branch>}"
REPO_DIR="${JPS_REPO_DIR:-/opt/jetty-planning-system-pilot}"
ENV_FILE="${JPS_ENV_FILE:-/opt/jps-pilot/jps-pilot.env}"
HERE="deploy/zone-b-pilot"

cd "$REPO_DIR"
git fetch origin
git checkout "$BRANCH"
git pull origin "$BRANCH"
TAG="$(git rev-parse --short HEAD)"
echo "== releasing $ROLE from $BRANCH @ $TAG"

# Read the pilot settings without sourcing them (a password may contain # or $).
# A key that is not in the file gives an empty value (the frontend file has no backend keys); it must not stop the script.
get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
export JPS_ENV_FILE="$ENV_FILE"
JPS_SUBNET="$(get JPS_SUBNET)"; export JPS_SUBNET
JPS_BIND_IP="$(get JPS_BIND_IP)"; export JPS_BIND_IP
JPS_PILOT_API_PORT_1="$(get JPS_PILOT_API_PORT_1)"; export JPS_PILOT_API_PORT_1
JPS_PILOT_API_PORT_2="$(get JPS_PILOT_API_PORT_2)"; export JPS_PILOT_API_PORT_2
JPS_PILOT_MAILPIT_UI_PORT="$(get JPS_PILOT_MAILPIT_UI_PORT)"; export JPS_PILOT_MAILPIT_UI_PORT
# Instance ids must differ between nodes (an ATG job is owned by an instance id; a restart fails the jobs that id owns).
JPS_INSTANCE_PREFIX="$(get JPS_INSTANCE_PREFIX)"; export JPS_INSTANCE_PREFIX="${JPS_INSTANCE_PREFIX:-pilot}"
# 2 = both API containers (Zone B backend, default). 1 = one API container on this node (Zone A Test backend, guideline: one backend per server).
API_COUNT="$(get JPS_PILOT_API_COUNT)"; API_COUNT="${API_COUNT:-2}"

wait_healthy() {
  local name="$1" i
  for i in $(seq 1 30); do
    if [ "$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null)" = "healthy" ]; then
      echo "   $name healthy"
      return 0
    fi
    sleep 3
  done
  echo "   $name did not become healthy in 90 s"
  docker logs --tail 30 "$name"
  return 1
}

if [ "$ROLE" = "be" ]; then
  JPS_API_IMAGE="jps-api:pilot-$TAG"; export JPS_API_IMAGE
  if docker image inspect jps-api:pilot-current >/dev/null 2>&1; then docker tag jps-api:pilot-current jps-api:pilot-prev; fi
  docker build -f Backend/Dockerfile.prod -t "$JPS_API_IMAGE" -t jps-api:pilot-current Backend
  COMPOSE="docker compose -f $HERE/docker-compose.pilot.backend.yml"

  # The pilot uses the existing staging database and changes nothing in it. Run migrations only on purpose.
  if [ "${RUN_MIGRATE:-}" = "1" ]; then
    echo "== migrations, once (RUN_MIGRATE=1)"
    $COMPOSE --profile migrate run --rm jps-pilot-migrate
  else
    echo "== migrations skipped (set RUN_MIGRATE=1 to run them)"
  fi

  echo "== mail catcher and first API"
  $COMPOSE up -d jps-pilot-mailpit
  $COMPOSE up -d --no-deps jps-pilot-api-1
  wait_healthy "$($COMPOSE ps -q jps-pilot-api-1)"

  if [ "$API_COUNT" = "1" ]; then
    echo "== one API container on this node (JPS_PILOT_API_COUNT=1)"
  else
    echo "== second API (the first keeps serving)"
    $COMPOSE up -d --no-deps jps-pilot-api-2
    wait_healthy "$($COMPOSE ps -q jps-pilot-api-2)"
  fi
  $COMPOSE ps
else
  JPS_FE_IMAGE="jps-fe:pilot-$TAG"; export JPS_FE_IMAGE
  docker build -f Frontend/Dockerfile --build-arg VITE_API_BASE_URL=/api/v1 --build-arg VITE_GIT_SHA="$TAG" -t "$JPS_FE_IMAGE" Frontend
  BACKEND_SERVERS="$(get BACKEND_SERVERS)"; export BACKEND_SERVERS
  JPS_PILOT_FE_PORT="$(get JPS_PILOT_FE_PORT)"; export JPS_PILOT_FE_PORT
  BACKEND_FIRST="${BACKEND_SERVERS%%,*}"; export BACKEND_FIRST
  COMPOSE="docker compose -f $HERE/docker-compose.pilot.frontend.yml"
  $COMPOSE up -d jps-pilot-fe
  wait_healthy "$($COMPOSE ps -q jps-pilot-fe)"
fi
echo "== done: $ROLE $TAG"
