#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${MINISITE_E2E_PORT:-8898}"
TOKEN="e2e-token-$(date +%s)"
DATA="$(mktemp -d)"
SITE="$(mktemp -d)"
ANON="$(mktemp -d)"
ANON_CONFIG="$(mktemp -d)"
SERVER_PID=""
CLEANUP_FILES=("$DATA" "$SITE" "$ANON" "$ANON_CONFIG")

cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  for dir in "${CLEANUP_FILES[@]}"; do
    rm -rf "$dir"
  done
}
trap cleanup EXIT

cd "$ROOT"

npm run build >/dev/null

echo "== starting daemon on 127.0.0.1:$PORT =="
DATA_DIR="$DATA" MINISITE_TOKEN="$TOKEN" TOKEN="$TOKEN" PORT="$PORT" \
  PUBLIC_BASE_DOMAIN=localhost PUBLIC_PORT="$PORT" PUBLIC_SCHEME=http \
  node dist/server.js >"$DATA/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null

export MINISITE_URL="http://localhost:$PORT"
export MINISITE_TOKEN="$TOKEN"

cp examples/hello/index.html "$SITE/index.html"
mkdir -p "$SITE/assets"
printf 'console.log("e2e");\n' >"$SITE/assets/app.js"

echo "== cli publish =="
node dist/cli.js publish "$SITE" --label e2e --json >"$DATA/publish.json"
SLUG="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.slug)' "$DATA/publish.json")"
URL="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.siteUrl)' "$DATA/publish.json")"
VERSION1="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.versionId)' "$DATA/publish.json")"
echo "slug=$SLUG url=$URL version=$VERSION1"

BODY="$(curl -fsS -H "Host: $SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/")"
[[ "$BODY" == *"hello from minisite"* ]]
echo "slug host ok"

LABEL_BODY="$(curl -fsS -H "Host: e2e.localhost:$PORT" "http://127.0.0.1:$PORT/")"
[[ "$LABEL_BODY" == *"hello from minisite"* ]]
echo "label host ok"

LOW_VERSION="$(echo "$VERSION1" | tr 'A-Z' 'a-z')"
PREVIEW_BODY="$(curl -fsS -H "Host: $LOW_VERSION--$SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/")"
[[ "$PREVIEW_BODY" == *"hello from minisite"* ]]
echo "preview host ok"

echo "== republish =="
printf '\n<!-- second -->\n' >>"$SITE/index.html"
node dist/cli.js publish "$SITE" --json >"$DATA/publish2.json"
VERSION2="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.versionId)' "$DATA/publish2.json")"
[[ "$VERSION2" != "$VERSION1" ]]
BODY2="$(curl -fsS -H "Host: $SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/")"
[[ "$BODY2" == *"second"* ]]
echo "update ok"

node dist/cli.js versions "$SLUG" --json >"$DATA/versions.json"
COUNT="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(v.versions.length))' "$DATA/versions.json")"
[[ "$COUNT" == "2" ]]
echo "versions ok"

node dist/cli.js rollback "$SLUG" "$VERSION1" >/dev/null
ROLLED="$(curl -fsS -H "Host: $SLUG.localhost:$PORT" "http://127.0.0.1:$PORT/")"
[[ "$ROLLED" == *"hello from minisite"* ]]
[[ "$ROLLED" != *"second"* ]]
echo "rollback ok"

echo "== anonymous + claim =="
cp examples/hello/index.html "$ANON/index.html"
MINISITE_CONFIG_DIR="$ANON_CONFIG" MINISITE_TOKEN="" node dist/cli.js publish "$ANON" --json >"$DATA/anon.json"
ANON_SLUG="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.slug)' "$DATA/anon.json")"
CLAIM_TOKEN="$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(v.claimToken||"")' "$DATA/anon.json")"
[[ -n "$CLAIM_TOKEN" ]]
node dist/cli.js claim "$ANON_SLUG" --claim-token "$CLAIM_TOKEN" >/dev/null
echo "claim ok"

if command -v jq >/dev/null 2>&1 && command -v file >/dev/null 2>&1; then
  if curl -fsSL --max-time 20 \
    "https://raw.githubusercontent.com/heredotnow/skill/main/here-now/scripts/publish.sh" \
    -o "$DATA/publish.sh"; then
    echo "== here.now publish.sh compatibility =="
    COMPAT="$(mktemp -d)"
    CLEANUP_FILES+=("$COMPAT")
    cp examples/hello/index.html "$COMPAT/index.html"
    (
      cd "$COMPAT"
      HERENOW_API_KEY="$TOKEN" bash "$DATA/publish.sh" . \
        --base-url "http://localhost:$PORT" \
        --allow-nonherenow-base-url >/dev/null
    )
    COMPAT_SLUG="$(jq -r '.publishes | keys[0]' "$COMPAT/.herenow/state.json")"
    (
      cd "$COMPAT"
      HERENOW_API_KEY="$TOKEN" bash "$DATA/publish.sh" . \
        --slug "$COMPAT_SLUG" \
        --base-url "http://localhost:$PORT" \
        --allow-nonherenow-base-url >/dev/null 2>"$DATA/publish-update.log"
    )
    grep -q 'action=update' "$DATA/publish-update.log"
    echo "publish.sh create and update ok"
  else
    echo "publish.sh compatibility skipped (download failed)"
  fi
else
  echo "publish.sh compatibility skipped (jq or file missing)"
fi

echo "e2e ok"
