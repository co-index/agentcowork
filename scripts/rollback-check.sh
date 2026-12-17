#!/usr/bin/env bash
# Rollback check (design 5.5, 9.3): the previous release must run on a database that this
# release already migrated, because migrations only add.
#
#   scripts/rollback-check.sh
#
# 1. builds HEAD, starts its hub on a temp database (migrations run), smoke-tests it, stops it
# 2. checks the previous release tag out into a temp worktree, installs and builds it
# 3. starts that old hub on the same database and runs HEAD's scripts/smoke.mjs against it
#
# Env: PNPM (default "pnpm"; e.g. PNPM="npx -y pnpm@10.30.0"), PREV_TAG (override the tag found
# with `git describe --tags --abbrev=0 HEAD^`), SKIP_BUILD=1 (HEAD is already built).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PNPM="${PNPM:-pnpm}"
cd "$ROOT"

PREV_TAG="${PREV_TAG:-$(git describe --tags --abbrev=0 HEAD^ 2>/dev/null || true)}"
if [ -z "$PREV_TAG" ]; then
  echo "SKIP: no release tag before HEAD, nothing to roll back to."
  exit 0
fi
echo "Previous release: $PREV_TAG ($(git rev-parse --short "$PREV_TAG^{commit}")), HEAD: $(git rev-parse --short HEAD)"

WORK="$(mktemp -d)"
DB="$WORK/rollback.db"
HUB_PID=""
PREV_TREE="$WORK/prev"

stop_hub() {
  if [ -n "$HUB_PID" ] && kill -0 "$HUB_PID" 2>/dev/null; then
    kill "$HUB_PID" 2>/dev/null || true
    wait "$HUB_PID" 2>/dev/null || true
  fi
  HUB_PID=""
}
cleanup() {
  stop_hub
  git -C "$ROOT" worktree remove --force "$PREV_TREE" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

free_port() {
  node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"
}

# start_hub <dir> <log>: runs <dir>'s built hub on the shared database; sets HUB_URL.
start_hub() {
  local dir="$1" log="$2" port
  port="$(free_port)"
  (
    cd "$dir"
    AGENTCOWORK_AUTH=none AGENTCOWORK_BIND=127.0.0.1 AGENTCOWORK_PORT="$port" AGENTCOWORK_DB="$DB" \
      exec node packages/server/dist/cli.js serve
  ) >"$log" 2>&1 &
  HUB_PID=$!
  HUB_URL="http://127.0.0.1:$port"
  for _ in $(seq 1 60); do
    if curl -fsS "$HUB_URL/healthz" >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$HUB_PID" 2>/dev/null; then break; fi
    sleep 0.5
  done
  echo "FAIL: hub in $dir did not become healthy; log:" >&2
  cat "$log" >&2
  exit 1
}

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  echo "== Building HEAD"
  $PNPM install --frozen-lockfile >/dev/null
  $PNPM build >/dev/null
fi

echo "== HEAD hub creates and migrates the database"
start_hub "$ROOT" "$WORK/head.log"
node "$ROOT/scripts/smoke.mjs" --hub "$HUB_URL"
stop_hub

echo "== Building $PREV_TAG in a temporary worktree"
git worktree add --detach "$PREV_TREE" "$PREV_TAG" >/dev/null
(
  cd "$PREV_TREE"
  $PNPM install --frozen-lockfile >/dev/null
  $PNPM build >/dev/null
)

echo "== $PREV_TAG hub on the database HEAD migrated"
start_hub "$PREV_TREE" "$WORK/prev.log"
# Releases before 0.5.0 have no /api/version.
node "$ROOT/scripts/smoke.mjs" --hub "$HUB_URL" --allow-missing-version
stop_hub

echo "ROLLBACK CHECK PASS: $PREV_TAG runs on a database migrated by HEAD"
