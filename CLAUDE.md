# CLAUDE.md

Guidance for coding agents working in this repository. `AGENTS.md` (Codex) links to this file and `.agents/skills` to `.claude/skills`: edit only the originals.

## What this is

`rex-info`: a project info panel for the Rex terminal multiplexer, toggled with `ctrl+b i`. It shows the focused pane's repository: git status with per-file `+/-`, recent commits on the branch vs its base, the branch's PR with check status (via `gh`), or its GitLab MR and pipeline jobs (via `glab`), worktrees, and the coding agents and TCP listeners running in them (via `ps`/`lsof`). Consumers: the Ink panel (`rex-info ui`, `src/ui/`), the plain/JSON snapshot (`rex-info status [--json] [--no-pr]`), `rex-info open QUERY [--with CMD] [--list]` (`src/commands/openCmd.ts`), `rex-info doctor`, the Rex Lua actions (`rex/rex-info.lua`: show, hide, toggle), `rex-info show|hide` (run those actions through `rex do`, one at a time per pane under a lock file, `src/commands/rex.ts`, `src/core/lock.ts`), and the agent skill (`skills/rex-info/SKILL.md`, `rex-info skill install|show`, `src/commands/skill.ts`). Ink and React are the only runtime dependencies and load only for `ui`. Same stack and conventions as rex-scry, rex-usage and rex-canvas.

## Commands

```sh
npm run dev -- status -C . --no-pr          # run from source (tsx src/cli.ts)
npm run build                               # empty dist/, tsc to dist/, chmod +x dist/cli.js
npm run typecheck
npm test                                    # tsx --test test/*.test.ts (node:test)
npx tsx --test test/git.test.ts             # single file
npx tsx --test --test-name-pattern="worktree" test/*.test.ts   # single test
rex config check rex/rex-info.lua           # validate the Rex action
```

Tests never call real gh and never touch global git config: git tests build throwaway repos (local bare remote for ahead/behind) with per-repo `user.name`/`user.email`; `pr.ts` is tested through an injected `Runner` and JSON fixtures in `test/fixtures/`; the stateless `Panel` is tested with Ink's `renderToString`, and `test/app.test.ts` renders the whole `App` on fake stdin/stdout with an injected `runner` (fake gh, real git) to cover refresh and PR ordering. `REX_INFO_REX_NVIM` points the opener at a stub, and `REX_BIN` points `show`/`hide` at a stub `rex` that records its argv (`test/rex.test.ts`). `test/lua/rex-info_spec.lua` runs the Lua actions against a fake `rex` global (`test/lua.test.ts`, needs `luajit` or `lua` on PATH, else skipped). The skills dir is `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills`: tests set `HOME`/`CLAUDE_CONFIG_DIR` to temp dirs.

To check against real Rex without touching the user's sessions: create a separate session (`rex new rex-info-test -c <dir> --json`), drive the action with `rex do -s <session> -b <block> rex_info_toggle`, inspect with `rex block ls -s <session>` (placement `placed`/`detached`) and `rex capture -s <session> -b <panel> --trim`, then `rex kill rex-info-test`. The installed action is a copy in `~/.config/rex/rex-info.lua`: after editing `rex/rex-info.lua`, copy it again and run `rex config reload`.

## Architecture

Read `docs/architecture.md` (decisions and the Rex Lua API calls the toggle relies on). Source layout: `src/cli.ts` (entry, keeps `dist/cli.js` in place), then `src/core/`, `src/repo/`, `src/agents/`, `src/report/`, `src/open/`, `src/commands/`, `src/ui/`; a new file goes in the folder of its concern, never back at the top. Key points that span files:

- Every section of `ProjectInfo` (`types.ts`) is `{ ok: true, data } | { ok: false, error }`; `snapshot.ts` is the single place that turns a reader's thrown error into a section error. The PR error is its own union (`gh-missing`, `gh-unauthenticated`, `glab-missing`, `glab-unauthenticated`, `no-pr`, `not-github`, `other`). Do not add catches elsewhere.
- All git/gh calls go through the `Runner` in `exec.ts` (`execFile`, no shell, timeouts). A non-zero exit is data, not an exception. git runs with `GIT_OPTIONAL_LOCKS=0` (otherwise the panel's own `git status` rewrites `.git/index`, fires the watcher, and loops) and `LC_ALL=C` (messages matched in English).
- `classifyGhFailure` (`pr.ts`) matches gh's messages: the "no GitHub host" check must stay before the login check, because that message also contains `gh auth login`. Same for `classifyGlabFailure` (`gitlab.ts`) and `glab auth login`.
- GitHub or GitLab (`forge.ts`, D16): picked from origin's host (`github.com` gh only, `*gitlab*` glab first, else gh first), the other tool asked when the first cannot tell (missing, unknown host, gh logged out). GitLab reads the open MR with `glab mr list --source-branch` then `mr view <iid>` (never `mr view <branch>`: ambiguous on long-lived branches), jobs through `glab api --paginate` on the MR's host and in the pipeline's own project; unreadable checks set `checksError`, never "no checks". rex-info never touches a token: glab holds it.
- Refresh (`ui/App.tsx`, `ui/watch.ts`): `fs.watch` on the git dir and common dir (they differ in linked worktrees) with a 300 ms debounce that ignores `*.lock`, plus an always-on 5 s poll (working tree edits do not touch `.git`), PR refetched every 60 s, on `r` and on branch switch.
- The panel writes OSC 7 itself at start (`ui/run.tsx`): it runs without a shell, and the Lua toggle reads its directory through `block.method` `pwd` to decide whether a hidden panel can be shown again or must be replaced for another repository.
- Lua actions (`rex/rex-info.lua`): one `show(ctx, dir)` and one `hide(ctx)`; `rex_info_show` (args `dir`, idempotent; a panel with no `pwd` yet is matched by `requested_root`, filled from `new_split`'s `block_ids`), `rex_info_hide` (no-op if none) and `rex_info_toggle` (hide, else show) wrap them. Toggle: placed in the current window, then `detach_block` (hide, process keeps running); detached with the same repo root, then `move_block` beside the focused block; otherwise `new_split` labeled `rex-info` first, and `block.close` of the old panel only once the split succeeded (a failed split keeps the old panel).
- Processes (`procs.ts`, D13): `ps` plus two `lsof` calls (listeners, then one cwd query); lsof needs `-a` or it ORs its selectors, and its exit 1 can mean "no matches". Processes are attributed to the deepest worktree by physical path; agents are detected by executable name only.
- Agent activity (`activity.ts`, `codex.ts`, `steps.ts`, D14): declared steps (`rex-info steps`, stored per `<pid>-<startedAt>` in the state dir, owner found by walking up `ps` ancestry) and Claude Code's `sessions/<pid>.json` plus transcript tail. Claude's files are not a public format: read defensively, a broken one becomes `activity.error`, never a section error. Codex's rollout is found by the descriptor the agent holds open; several open ones are an error, never a guess. Tests set `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `REX_INFO_STATE_DIR` to temp dirs in `test/helpers.ts`.
- Alerts and SINCE YOU LEFT (`ui/attention.ts`, `ui/recap.ts`, D19): the panel learns it was hidden by polling `rex block ls -s $REX_BLOCK` (2 s, read-only), so `rex` must be on its `PATH` (`rex-info.lua` adds it). Both take rows only through `noticeBudget` (`ui/model.ts`).
- `status --json` carries `SCHEMA_VERSION` (`types.ts`): bump it on breaking changes.
- `open.ts` validates that the selected path resolves inside the repo root before opening it with an opener (D15): `REX_INFO_OPENER`, else rex-nvim (`rex-nvim://open/...` link), else an IDE launcher in PATH, else `$VISUAL`/`$EDITOR`; apps start detached, terminal editors take the panel's terminal; the saved choice comes right after `REX_INFO_OPENER`. `o` cycles openers and saves the choice in `<state dir>/prefs/opener` (`openerStore.ts`: the panel gets Rex's env, not the shell's); `/` opens the finder (`ui/finderModel.ts` pure reducer, `ui/Finder.tsx` view, `fuzzy.ts`, `git.readProjectFiles`), which owns every key while open.

## Rex constraints

- `rex.exec` runs without the user's shell profile: the Lua file builds `PATH` itself (`search_path()`); with nvm, set `REX_INFO_BIN` to an absolute path.
- Rex has no hide for blocks other than `detach_block`: a detached block keeps running and is listed with placement `detached`.
