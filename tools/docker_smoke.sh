#!/bin/sh
# Docker Compose smoke test: build, start, health, token, then the backup and restore
# procedure from docs/docker.md onto a wiped volume. Uses its own compose project and port,
# and removes its containers and volume on exit.
set -eu

cd "$(dirname "$0")/.."
# Never inherit Compose file selection: cleanup could delete another deployment's data.
unset COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR
export COMPOSE_FILE="$PWD/compose.yaml"
# Never inherit COMPOSE_PROJECT_NAME: cleanup runs `down -v`, which would delete that project's data.
export COMPOSE_PROJECT_NAME="fi-smoke-$$"
port_set=${FACE_INFERENCE_PORT+x}
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
FACE_INFERENCE_PORT="${FACE_INFERENCE_PORT:-$(free_port)}"
export FACE_INFERENCE_PORT
URL="http://127.0.0.1:$FACE_INFERENCE_PORT"
WORK=$(mktemp -d)
cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

step() { echo "==> $*"; }
wait_healthy() {
    i=0
    until curl -fsS "$URL/health" >/dev/null 2>&1; do
        i=$((i + 1)); [ "$i" -le 120 ] || { docker compose logs; echo 'FAIL: not healthy' >&2; exit 1; }
        sleep 1
    done
}
api() { curl -sS --fail-with-body -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }

step 'Build and start'
docker compose build --quiet
attempt=1
until docker compose up -d --wait --quiet-pull; do
    [ -z "$port_set" ] && [ "$attempt" -lt 3 ] || exit 1
    docker compose down -v --remove-orphans >/dev/null 2>&1 || true
    FACE_INFERENCE_PORT=$(free_port)
    export FACE_INFERENCE_PORT
    URL="http://127.0.0.1:$FACE_INFERENCE_PORT"
    attempt=$((attempt + 1))
done
wait_healthy
docker compose logs face | grep -q 'docker exec <container> face-inference token' \
    || { echo 'FAIL: startup output lacks the container token hint' >&2; exit 1; }

step 'Token and data'
TOKEN=$(docker compose exec -T face face-inference token)
api -X POST "$URL/api/v1/collections" -d '{"id":"smoke","name":"Smoke","idempotency_key":"smoke-collection"}' >/dev/null
api -X POST "$URL/api/v1/collections/smoke/people" -d '{"id":"alice","name":"Alice","idempotency_key":"smoke-person"}' >/dev/null
# A browser on the published port sends its own Origin; the server must accept it.
api -H "Origin: $URL" -X POST "$URL/api/v1/collections/smoke/people" -d '{"id":"bob","name":"Bob","idempotency_key":"smoke-person-browser"}' >/dev/null

step 'Backup while running (docs/docker.md)'
docker compose cp face:/data/config.json "$WORK/config.json"
docker compose exec -T face face-inference backup --output /data/backup.sqlite3
docker compose cp face:/data/backup.sqlite3 "$WORK/faces-backup.sqlite3"
docker compose exec -T face cat /data/config.json | cmp - "$WORK/config.json"
docker compose exec -T face rm /data/backup.sqlite3

step 'Wipe the volume and start fresh (new key)'
docker compose down -v
docker compose up -d --wait
wait_healthy

step 'Restore (docs/docker.md)'
docker compose stop face
docker compose run --rm -T face sh -c 'umask 077; old=/data/old-$(date +%Y%m%d%H%M%S); mkdir "$old" && for f in /data/config.json /data/faces.sqlite3*; do [ ! -e "$f" ] || mv "$f" "$old/"; done && cat > /data/config.json' < "$WORK/config.json"
docker compose run --rm -T face sh -c 'umask 077; cat > /data/restore.sqlite3' < "$WORK/faces-backup.sqlite3"
docker compose run --rm -T face restore --input /data/restore.sqlite3
docker compose run --rm -T face check >/dev/null
docker compose run --rm -T face purge >/dev/null
docker compose run --rm -T face rm /data/restore.sqlite3
docker compose up -d --wait
wait_healthy

step 'Verify restored data and token'
RESTORED=$(docker compose exec -T face face-inference token)
[ "$RESTORED" = "$TOKEN" ] || { echo 'FAIL: restored token differs' >&2; exit 1; }
api "$URL/api/v1/collections/smoke/people" | grep -q '"alice"' \
    || { echo 'FAIL: restored person missing' >&2; exit 1; }
echo 'DOCKER SMOKE PASSED'
