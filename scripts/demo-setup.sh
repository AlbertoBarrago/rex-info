#!/usr/bin/env bash
# Builds the synthetic world the README demo (demo/demo.tape) records.
#
#   scripts/demo-setup.sh start           prints the temp dir it created
#   scripts/demo-setup.sh cleanup <dir>   stops the demo processes, removes <dir>
#
# Everything lives in one mktemp dir: a small TypeScript repo with a local
# bare "origin", a linked worktree, a fake `gh` that answers from a fixture
# (nothing reaches GitHub), and fake agents (copies of /bin/sleep named
# `claude` and `codex`) plus one node TCP listener, so the processes section
# has rows to show. Git identity is set per repository only, never globally.
set -euo pipefail

# Long enough for a recording, short enough that a crashed run cleans itself up.
LIFETIME=900

start() {
  local tmp repo hotfix origin bin now
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/rex-info-demo.XXXXXX")
  tmp=$(cd "$tmp" && pwd -P)
  repo="$tmp/linkshelf"
  hotfix="$tmp/linkshelf-hotfix"
  origin="$tmp/origin/linkshelf.git"
  bin="$tmp/bin"
  now=$(date +%s)
  mkdir -p "$repo" "$bin" "$(dirname "$origin")"

  # Quiet, deterministic git: no hooks, templates or signing from the user's setup.
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TEMPLATE_DIR=''

  git init -q --bare -b main "$origin"
  git -C "$repo" init -q -b main
  git -C "$repo" config user.name 'Demo User'
  git -C "$repo" config user.email 'demo@example.invalid'
  git -C "$repo" config commit.gpgsign false
  git -C "$repo" remote add origin "$origin"

  # commit <minutes ago> <message>: commits everything staged, dated in the past.
  commit() {
    local when=$((now - $1 * 60))
    GIT_AUTHOR_DATE="$when +0000" GIT_COMMITTER_DATE="$when +0000" git -C "$repo" commit -q -m "$2"
  }

  cd "$repo"
  cat > package.json <<'EOF'
{
  "name": "linkshelf",
  "version": "0.3.0",
  "type": "module",
  "scripts": { "dev": "tsx watch src/server.ts", "test": "tsx --test test/*.test.ts" }
}
EOF
  cat > README.md <<'EOF'
# linkshelf

A tiny bookmark API.

## Run

    npm run dev
EOF
  git add -A && commit 4320 'chore: scaffold the project'

  mkdir -p src test
  cat > src/server.ts <<'EOF'
import { createServer } from 'node:http';
import { route } from './router.js';

const port = Number(process.env.PORT ?? 5173);
createServer(route).listen(port, '127.0.0.1');
EOF
  cat > src/router.ts <<'EOF'
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listLinks, saveLink } from './store.js';

export function route(req: IncomingMessage, res: ServerResponse): void {
  if (req.method === 'GET' && req.url === '/links') {
    res.end(JSON.stringify(listLinks()));
    return;
  }
  if (req.method === 'POST' && req.url === '/links') {
    saveLink(req, res);
    return;
  }
  res.statusCode = 404;
  res.end();
}
EOF
  cat > src/store.ts <<'EOF'
import type { IncomingMessage, ServerResponse } from 'node:http';

const links: string[] = [];

export function listLinks(): string[] {
  return links;
}

export function saveLink(req: IncomingMessage, res: ServerResponse): void {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    links.push(body.trim());
    res.statusCode = 201;
    res.end();
  });
}
EOF
  git add -A && commit 2900 'feat: add the links router and store'
  cat > test/router.test.ts <<'EOF'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listLinks } from '../src/store.js';

test('starts empty', () => {
  assert.deepEqual(listLinks(), []);
});
EOF
  git add -A && commit 1500 'test: cover the router'
  git push -q -u origin main 2>/dev/null
  git remote set-head origin main

  # The feature branch: two commits pushed, one more only local (ahead by 1).
  git switch -q -c feat/rate-limit
  cat > src/limiter.ts <<'EOF'
/** A token bucket per client address. */
export class Limiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly perMinute: number) {}

  allow(key: string, now = Date.now()): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: now };
    const refill = ((now - b.at) / 60_000) * this.perMinute;
    b.tokens = Math.min(this.perMinute, b.tokens + refill);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }
}
EOF
  git add -A && commit 240 'feat: add a token bucket limiter'
  cat > test/limiter.test.ts <<'EOF'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Limiter } from '../src/limiter.js';

test('blocks after the budget', () => {
  const l = new Limiter(1);
  assert.equal(l.allow('a', 0), true);
  assert.equal(l.allow('a', 0), false);
});
EOF
  git add -A && commit 170 'test: cover the limiter budget'
  git push -q -u origin feat/rate-limit 2>/dev/null
  cat >> src/limiter.ts <<'EOF'

/** Requests per minute when LIMIT_PER_MINUTE is not set. */
export const DEFAULT_PER_MINUTE = 60;
EOF
  git add -A && commit 35 'feat: default the limit to 60 per minute'

  # Uncommitted work: a staged edit, unstaged edits and an untracked file.
  cat > src/router.ts <<'EOF'
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_PER_MINUTE, Limiter } from './limiter.js';
import { listLinks, saveLink } from './store.js';

const limiter = new Limiter(Number(process.env.LIMIT_PER_MINUTE ?? DEFAULT_PER_MINUTE));

export function route(req: IncomingMessage, res: ServerResponse): void {
  const client = req.socket.remoteAddress ?? 'unknown';
  if (!limiter.allow(client)) {
    res.statusCode = 429;
    res.setHeader('retry-after', '60');
    res.end();
    return;
  }
  if (req.method === 'GET' && req.url === '/links') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(listLinks()));
    return;
  }
  if (req.method === 'POST' && req.url === '/links') return saveLink(req, res);
  res.statusCode = 404;
  res.end();
}
EOF
  git add src/router.ts
  cat >> README.md <<'EOF'

## Rate limit

Each client gets `LIMIT_PER_MINUTE` requests a minute (60 by default).
Past that the API answers `429` with a `retry-after` header.
EOF
  cat > src/store.ts <<'EOF'
import type { IncomingMessage, ServerResponse } from 'node:http';

const links: string[] = [];

export function listLinks(): string[] {
  return links;
}

export function saveLink(req: IncomingMessage, res: ServerResponse): void {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = body.trim();
    if (!URL.canParse(url)) {
      res.statusCode = 400;
      res.end();
      return;
    }
    links.push(url);
    res.statusCode = 201;
    res.end();
  });
}
EOF
  cat > src/limiter.config.ts <<'EOF'
export const LIMIT_PER_MINUTE = Number(process.env.LIMIT_PER_MINUTE ?? 60);
EOF

  # A second worktree for a hotfix, branched from main.
  git worktree add -q -b fix/redirect-loop "$hotfix" main

  # Fake gh: answers `gh pr view <branch> --json ...` for the feature branch only.
  cat > "$tmp/pr.json" <<'EOF'
{
  "isDraft": false,
  "number": 27,
  "state": "OPEN",
  "title": "feat: rate limit the links API",
  "url": "https://github.com/example/linkshelf/pull/27",
  "statusCheckRollup": [
    { "__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS" },
    { "__typename": "CheckRun", "name": "test (ubuntu-latest)", "status": "COMPLETED", "conclusion": "SUCCESS" },
    { "__typename": "CheckRun", "name": "test (macos-latest)", "status": "COMPLETED", "conclusion": "FAILURE" },
    { "__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "SUCCESS" },
    { "__typename": "CheckRun", "name": "typecheck", "status": "COMPLETED", "conclusion": "SUCCESS" },
    { "__typename": "CheckRun", "name": "review", "status": "IN_PROGRESS", "conclusion": "" },
    { "__typename": "StatusContext", "context": "license", "state": "SUCCESS" }
  ]
}
EOF
  cat > "$bin/gh" <<EOF
#!/bin/sh
# Demo stand-in for gh: never touches the network.
if [ "\$1" = pr ] && [ "\$2" = view ] && [ "\$3" = feat/rate-limit ]; then
  cat '$tmp/pr.json'
  exit 0
fi
if [ "\$1" = pr ] && [ "\$2" = view ]; then
  echo "no pull requests found for branch \"\$3\"" >&2
  exit 1
fi
echo "demo gh: unsupported: \$*" >&2
exit 1
EOF
  chmod +x "$bin/gh"

  # Fake agents: sleep under an agent's name, cwd inside a worktree.
  # macOS kills a copied platform binary (SIGKILL on exec) until it is re-signed ad hoc.
  for agent in claude codex; do
    cp /bin/sleep "$bin/$agent"
    if [ "$(uname)" = Darwin ]; then codesign -s - -f "$bin/$agent" 2>/dev/null; fi
  done
  : > "$tmp/pids"
  (cd "$repo/src" && exec "$bin/claude" "$LIFETIME") </dev/null >/dev/null 2>&1 &
  echo $! >> "$tmp/pids"
  (cd "$hotfix" && exec "$bin/codex" "$LIFETIME") </dev/null >/dev/null 2>&1 &
  echo $! >> "$tmp/pids"
  # A dev server: 5173 when free, else any port.
  (cd "$repo" && exec node -e "
    const net = require('node:net');
    const listen = (port) => {
      const s = net.createServer();
      s.once('error', () => { if (port) listen(0); else process.exit(1); });
      s.listen(port, '127.0.0.1');
    };
    listen(5173);
    setTimeout(() => process.exit(0), $LIFETIME * 1000);
  ") </dev/null >/dev/null 2>&1 &
  echo $! >> "$tmp/pids"

  echo "$tmp"
}

cleanup() {
  local tmp=${1:?usage: demo-setup.sh cleanup <dir>}
  case "$(basename "$tmp")" in
    rex-info-demo.*) ;;
    *) echo "refusing: $tmp is not a demo dir" >&2; exit 1 ;;
  esac
  if [ -f "$tmp/pids" ]; then
    while read -r pid; do
      [ -n "$pid" ] || continue
      # Only the processes this script started, still running under the expected names.
      case "$(ps -p "$pid" -o comm= 2>/dev/null || true)" in
        *claude | *codex | *node) kill "$pid" 2>/dev/null || true ;;
      esac
    done < "$tmp/pids"
  fi
  git -C "$tmp/linkshelf" worktree remove --force "$tmp/linkshelf-hotfix" 2>/dev/null || true
  rm -rf "$tmp"
}

case "${1:-}" in
  start) start ;;
  cleanup) cleanup "${2:-}" ;;
  *) echo "usage: $0 start | cleanup <dir>" >&2; exit 2 ;;
esac
