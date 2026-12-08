#!/bin/sh
# Runs the images CI built, on the machine's own platform:
#
#   sh .github/scripts/smoke-images.sh <panel image> <runner image> <mongo image>
#
# - The panel starts against a MongoDB, serves its login page, signs the
#   admin it seeded in and refuses a wrong password.
# - The backup worker of each image (the panel's and the runner's) makes a
#   backup of a server's world and restores it.
#
# Everything it starts is named $SMOKE_NAME (default aethera-smoke) or
# $SMOKE_NAME-* and removed at the end.
set -eu

PANEL_IMAGE=$1
RUNNER_IMAGE=$2
MONGO_IMAGE=$3
PORT=${SMOKE_PORT:-3917}
NAME=${SMOKE_NAME:-aethera-smoke}
PASSWORD=Smoke-Test-Pass-1

cleanup() {
  docker rm -f "$NAME-panel" "$NAME-mongo" >/dev/null 2>&1 || true
  docker network rm "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "$1" >&2
  docker logs "$NAME-panel" 2>&1 | tail -40 >&2 || true
  exit 1
}

echo "== The panel"
docker network create "$NAME" >/dev/null
docker run -d --name "$NAME-mongo" --network "$NAME" "$MONGO_IMAGE" >/dev/null
docker run -d --name "$NAME-panel" --network "$NAME" -p "127.0.0.1:$PORT:3000" \
  -e MONGODB_URI="mongodb://$NAME-mongo:27017/aethera" \
  -e JWT_SECRET=smoke-test-secret-0123456789abcdef0123456789 \
  -e ADMIN_USERNAME=admin -e ADMIN_EMAIL=admin@example.test -e ADMIN_PASSWORD="$PASSWORD" \
  -e APP_PUBLIC_URL="http://localhost:$PORT" -e AETHERA_SELF_UPDATE=false \
  "$PANEL_IMAGE" >/dev/null
docker exec "$NAME-panel" node -v || fail "The panel is not running"

login() {
  curl -s --max-time 10 -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
    -d "{\"usernameOrEmail\":\"admin\",\"password\":\"$1\"}" "http://127.0.0.1:$PORT/api/auth/login"
}

# The admin is seeded at the start, once the database answers.
status=
for _ in $(seq 1 60); do
  status=$(login "$PASSWORD" || true)
  [ "$status" = 200 ] && break
  sleep 2
done
[ "$status" = 200 ] || fail "The seeded admin was not signed in (last answer: $status)"
echo "admin signed in"

status=$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login" || true)
[ "$status" = 200 ] || fail "The login page answered $status"
echo "login page served"

status=$(login wrong-password || true)
[ "$status" = 401 ] || fail "A wrong password answered $status, not 401"
echo "wrong password refused"

# A backup of a server's world, made and restored by the worker in the image.
worker_smoke() {
  image=$1
  worker=$2
  docker run --rm -i --entrypoint sh "$image" -s "$worker" <<'EOF'
set -eu
W=$1
mkdir -p /tmp/smoke/run/p1-s1/world /tmp/smoke/backup
echo original > /tmp/smoke/run/p1-s1/world/level.dat
DIRS='"dirs":{"data":"/tmp/smoke/run","backup":"/tmp/smoke/backup"}'
SERVER='"server":{"id":"abc","projectKey":"p1","identifier":"s1"}'
echo "{$DIRS,\"job\":{\"type\":\"backup:create\",$SERVER,\"filename\":\"smoke.tar.gz\",\"components\":[\"world\"]}}" | node "$W"
test -s /tmp/smoke/backup/abc/smoke.tar.gz
echo changed > /tmp/smoke/run/p1-s1/world/level.dat
echo "{$DIRS,\"job\":{\"type\":\"backup:restore\",$SERVER,\"location\":\"abc/smoke.tar.gz\",\"components\":[\"world\"]}}" | node "$W"
test "$(cat /tmp/smoke/run/p1-s1/world/level.dat)" = original
EOF
}

echo "== The backup worker of the panel"
worker_smoke "$PANEL_IMAGE" /app/scripts/backup-worker.js
echo "== The backup worker of the runner"
worker_smoke "$RUNNER_IMAGE" /opt/aethera-runner/backup-worker.cjs
echo "== All passed"
