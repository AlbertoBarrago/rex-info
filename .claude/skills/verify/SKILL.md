---
name: verify
description: Verify a change to rex-info end to end before saying "ready for testing" or committing. Runs the cheap checks first, then drives the built CLI and the panel on throwaway repositories and reports the evidence plus the Verified trailer value.
---

# Verify rex-info

Run the steps in order and stop at the first failure. Fix the code, not the check.

## Rules

- Never add retries, sleeps or skips, and never edit the existing tests, typecheck config or this skill to make a step pass.
- If a step still fails after three fix attempts, stop and report the failing output and what was tried.
- Clean up what you started (temp repositories, Rex test windows) even when a step fails.
- Never point the panel or `status` at a repository you then modify: create throwaway repositories in the scratchpad, with `user.name`/`user.email` set in each repository's own config, never in the global one.
- Never create, close, detach or move blocks in the user's own Rex session.

## 1. Cheap checks

    npm run typecheck
    npm test
    npm run build
    rex config check rex/rex-info.lua   # skip if rex is not installed, and say so

## 2. Run it

Use the built CLI (`node dist/cli.js`) on a throwaway repository in the scratchpad. The panel needs a terminal: run it under `script -q <log> ...` with keys piped in, and replace rex-nvim with a stub (`REX_INFO_REX_NVIM=<script that appends its args to a log>`).

Smoke flows (always):

1. Snapshot: in a temp repo with one commit, modify a tracked file (+2 -1) and add an untracked one, then `node dist/cli.js status -C <repo> --json --no-pr`. Expected: exit 0, `status.data.files` lists the tracked file with `added: 2, deleted: 1` and the untracked one with `kind: "untracked"`, `commits.data.mode` is `recent`, `worktrees.data[0].current` is true.
2. Not a repository: `node dist/cli.js status -C <empty temp dir> --no-pr`. Expected: exit 1, `not a git repository`.
3. Panel: pipe `j`, then `\r`, then `q` (with pauses) into `script -q <log> env REX_INFO_REX_NVIM=<stub> COLUMNS=40 LINES=24 node dist/cli.js ui -C <repo>`. Expected: exit 0, the log shows `CHANGES`, `COMMITS` or `RECENT`, `PR`, `WORKTREES`, no line wider than 40 columns, and the stub logged `open` and `rex-nvim://open<abs path of the second file>`.
4. Must fail: `node dist/cli.js ui < /dev/null`. Expected: exit 64, `needs a terminal`.

Flows for the changed area: git readers (add a case to `test/git.test.ts` against a real temp repo), PR states (`test/pr.test.ts` with a fixture and the injected runner; never call the real gh in tests), layout (`test/ui.test.ts` renders `Panel` with `renderToString`), Rex action (`rex config check rex/rex-info.lua`; a live toggle only in a Rex test window the user asked for).

Out of scope: `npm link` or global installs, copying `rex/rex-info.lua` into `~/.config/rex`, `rex config reload`, running the toggle in the user's session.

## 3. Report

Reply with:

- each command run with its exit code;
- the evidence for every flow (output excerpt);
- the `Verified:` trailer value: `verify` when steps 1 and 2 passed, `tests` when only step 1 ran, `none (<reason>)` otherwise.
