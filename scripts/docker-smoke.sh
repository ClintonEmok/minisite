#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

npm run build >/dev/null

IMAGE="minisite:e2e"
NAME="minisite-e2e"
VOLUME="minisite-e2e-data"
PORT="${MINISITE_DOCKER_PORT:-8897}"
TOKEN="docker-e2e-token"
SITE="$(mktemp -d)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -rf "$SITE"
}
trap cleanup EXIT

docker build -t "$IMAGE" .
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm "$VOLUME" >/dev/null 2>&1 || true

docker run -d --name "$NAME" \
  -p "127.0.0.1:$PORT:8787" \
  -e "MINISITE_TOKEN=$TOKEN" \
  -e "PUBLIC_PORT=$PORT" \
  -e "PUBLIC_BASE_DOMAIN=localhost" \
  -e "PUBLIC_SCHEME=http" \
  -v "$VOLUME:/data" \
  "$IMAGE" >/dev/null

for _ in $(seq 1 80); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null

cp examples/hello/index.html "$SITE/index.html"
export MINISITE_URL="http://localhost:$PORT"
export MINISITE_TOKEN="$TOKEN"
OUTPUT="$(node dist/cli.js publish "$SITE" --json)"
SLUG="$(node -e 'const v=JSON.parse(process.argv[1]);process.stdout.write(v.slug)' "$OUTPUT")"
curl -fsS -H "Host: $SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/" | grep -q "hello from minisite"

docker restart "$NAME" >/dev/null
for _ in $(seq 1 80); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
curl -fsS -H "Host: $SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/" | grep -q "hello from minisite"

echo "docker smoke ok"
