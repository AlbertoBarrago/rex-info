# Architecture

## Shape

One long-running process per panel (`rex-info ui`), plus short-lived ones for `status` and `doctor`. No daemon. The only state on disk is the steps agents declare with `rex-info steps` (D14); everything else shown is read from git, gh or glab, ps, lsof and the agents' own files each time.

```text
Rex: ctrl+b i ──► rex/rex-info.lua (rex_info_toggle = hide, else show)
agent: rex-info show/hide ──► rex do -b $REX_BLOCK rex_info_show / rex_info_hide
                     │ new_split / detach_block / move_block / block.close
                     ▼
              terminal block "rex-info": rex-info ui -C <repo root>
                     │
   fs.watch(.git dirs) + 5 s poll ──► gitSnapshot ──► git rev-parse / status / diff --numstat / log / worktree list
   60 s timer, r, branch switch   ──► prSnapshot  ──► gh pr view --json | glab (D16)
   10 s timer, r, worktrees change ──► processesSnapshot ──► ps / lsof
   status (once)                  ──► processesSnapshot ──► ps, lsof (listeners, cwd)
                     │
                     ▼
              Panel (Ink): header, changes, commits, PR, worktrees
                     │ enter
                     ▼
              rex-nvim open rex-nvim://open/<path>   (else $VISUAL/$EDITOR, terminal suspended)
```

## Modules

| File | Role | Pure |
| --- | --- | --- |
| `src/types.ts` | `ProjectInfo`, the `Section` union, `SCHEMA_VERSION` | yes |
| `src/exec.ts` | `Runner`: `execFile` with an argument list and a timeout, injectable | I/O |
| `src/git.ts` | Repository paths, status, numstat, base detection, commits, worktrees, project files; their parsers | parsers yes |
| `src/forge.ts` | Picks GitHub or GitLab from origin's host (D16) | yes |
| `src/pr.ts` | `gh pr view`, check summary, error classification, PR error text | parsers yes |
| `src/gitlab.ts` | `glab mr list`/`mr view`, pipeline jobs, error classification | parsers yes |
| `src/procs.ts` | Agents and listeners in the worktrees: `ps`, `lsof`, attribution, error classification | parsers yes |
| `src/activity.ts` | An agent's activity: declared steps, Claude Code's session file, transcript tail and subagents | parsers yes |
| `src/steps.ts` | The steps store, step transitions, agent ancestry | transitions yes |
| `src/stepsCmd.ts` | `rex-info steps`: find the agent, apply the action, write, prune | I/O |
| `src/snapshot.ts` | Runs the readers, turns each failure into its section's error | I/O |
| `src/format.ts` | Text and JSON output, `safe()`, relative times | yes |
| `src/open.ts` | Path validation, openers (rex-nvim link, detached app, terminal editor), their order | I/O |
| `src/fuzzy.ts` | Fuzzy scoring and ranking of paths | yes |
| `src/openCmd.ts` | `rex-info open`: match a query, pick the opener, open | I/O |
| `src/cli.ts`, `src/doctor.ts` | Commands | I/O |
| `src/rex.ts` | `rex do` of the Lua actions for `show` and `hide` | I/O |
| `src/lock.ts` | `withLock`: a pid lock file that serializes `rex do` per pane | I/O |
| `src/skill.ts` | The bundled agent skill: read and install | I/O |
| `src/ui/model.ts` | Selection, viewport, height budget | yes |
| `src/ui/Panel.tsx` | The whole panel from data alone (no state, no effects) | yes |
| `src/ui/App.tsx` | State, timers, watchers, keys, opening | I/O |
| `src/ui/finderModel.ts` | The `/` finder's keys as a pure reducer | yes |
| `src/ui/Finder.tsx` | The finder from data alone, drawn in place of the panel | yes |
| `src/ui/watch.ts` | `fs.watch` of the git dirs and of the steps dir, with debounce | I/O |
| `src/ui/run.tsx` | Alternate screen, OSC 7 report, render | I/O |
| `rex/rex-info.lua` | Rex actions: show, hide, toggle the panel |
| `skills/rex-info/SKILL.md` | Agent skill: open the panel, answer from `status --json`, report work steps | |

## Decisions

### D1. Same stack as rex-scry

TypeScript on Node 22, ESM, TS 7, `node:test` through `tsx`, Ink 8 and React 19 as the only runtime dependencies. Ink and React load through a dynamic import in `cmdUi` only, so `status` and `doctor` start fast.

### D2. Sections fail independently

Every section of `ProjectInfo` is `{ ok: true, data } | { ok: false, error }`. `snapshot.ts` runs each reader inside one `try` that turns a thrown error into that section's `error`; nothing is caught anywhere else without becoming a visible state. A missing gh, a corrupt worktree entry or a timeout leave the other sections intact. The PR error is a discriminated union of its own (`gh-missing`, `gh-unauthenticated`, `glab-missing`, `glab-unauthenticated`, `no-pr`, `not-github`, `other`), because each case asks the user for something different.

### D3. Subprocesses: argument lists, timeouts, a fixed environment

All git and gh calls go through one `Runner` (`execFile`, no shell, 10 s for git, 20 s for gh, 64 MiB buffer). A timeout kills with SIGKILL, so a wrapper script that ignores SIGTERM cannot hang a refresh. A non-zero exit is data, not an exception: "not a repository" and "no pull request" are answers. git runs with:

- `GIT_OPTIONAL_LOCKS=0`: `git status` does not rewrite the index to refresh stat data. Without it the panel's own refresh would touch `.git/index`, fire the watcher, and refresh again.
- `LC_ALL=C`: messages are matched in English (`not a git repository`).
- `GIT_TERMINAL_PROMPT=0`: never waits for credentials.
- `GIT_NO_LAZY_FETCH=1`: a partial clone never downloads missing blobs on a refresh. `core.fsmonitor` is left alone: it only makes `status` faster.

gh runs with `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1` and `LC_ALL=C`. gh has no machine-readable error codes, so `classifyGhFailure` matches its messages; the "no GitHub host" check runs before the login check because that message also says `gh auth login`.

### D4. What the git sections read

- **Paths**: `git rev-parse --path-format=absolute --show-toplevel --git-dir --git-common-dir`. In a linked worktree the git dir (HEAD, index) and the common dir (refs, packed-refs) differ, and both are watched.
- **Status**: `git status --porcelain=v2 -z --branch --untracked-files=normal --ahead-behind`. The last two override `status.showUntrackedFiles=no` and `status.aheadBehind=false` in the user's config, which would make a dirty or diverged repository look clean. When git reports an upstream but no `branch.ab` line (the upstream ref is gone), ahead and behind are `null`, shown as unknown, never as up to date. `-z` keeps paths unquoted; a rename entry is followed by one more NUL field, the original path. Paths may contain spaces, so each entry is split on a fixed number of fields and the rest is the path.
- **One commit per snapshot**: the line counts and the commit log use the oid `git status` reported (`branch.oid`), not `HEAD`, so a checkout between two commands cannot mix two commits in one snapshot.
- **Line counts**: `git diff --no-ext-diff --no-textconv --numstat -z <oid>`, which counts staged and unstaged changes together. External diff drivers and textconv filters are off: they can be slow and change what is counted. Before the first commit, against the empty tree (its id asked from `git hash-object -t tree /dev/null`, since it depends on the hash algorithm). If the counts fail, the file list from `git status` is kept and the failure goes into `status.countsError`, shown as a warning line in CHANGES and in `status` output; commits and the PR are not affected.
- **Untracked files have no counts.** git has no diff for them, and counting lines ourselves means reading arbitrary files (large, binary, generated) on every refresh. They show `new`. Untracked directories stay one entry (`git status`'s default `-unormal`), which bounds the list when a build output directory is not ignored; `enter` on one says it is not a regular file.
- **Base**: `git symbolic-ref refs/remotes/origin/HEAD`, then the first existing of `origin/main`, `origin/master`, `main`, `master` (`rev-parse --verify`). On the base branch itself (`main` against `origin/main` counts) or with no base, the section shows the last 10 commits of HEAD; otherwise `base..HEAD`, up to 30. One extra commit is asked for to know whether the list was cut.
- **Worktrees**: `git worktree list --porcelain -z` (git 2.36+). The current one is the one whose physical path equals the repository root.

### D5. PR checks

`statusCheckRollup` mixes CheckRuns (`status`, `conclusion`) and commit StatusContexts (`state`). Passed: `SUCCESS`, `NEUTRAL`, `SKIPPED`. Failed: `FAILURE`, `ERROR`, `CANCELLED`, `TIMED_OUT`, `ACTION_REQUIRED`, `STARTUP_FAILURE`. Everything else, including any CheckRun not `COMPLETED` and `STALE`, is pending. The same call reads `reviewDecision` (`APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`; empty when no review is required) and `mergeable` (`CONFLICTING`, `MERGEABLE`; `UNKNOWN` while GitHub computes it, left out). On GitLab, `detailed_merge_status` gives `not_approved` and `requested_changes` (it has no approved state) and `conflict`, and `has_conflicts` is read only when that status is not still being computed (`unchecked`, `checking`, `preparing`, `approvals_syncing`). The panel shows both only while the PR is open. On a detached HEAD gh is not asked at all. A branch named like a PR number (`42`, `#42`, `+42`: gh strips `#` and reads a signed integer) is picked with `gh pr list --head=<branch> --state all --json number,state,isCrossRepository` (an open PR before a closed or merged one, this repository's before a fork's branch of the same name), then read with `gh pr view <number>`, because the list does not page through more than 100 checks. Close to `gh pr view <branch>`, not identical: gh also skips closed history when the head is the default branch. Other names cannot be mistaken (git refuses `-` at the start and `:`), so they keep the plain view.

Checks that cannot be read do not fail the section: on GitLab the MR is the answer and its jobs a second call, so a failing jobs call keeps the MR and sets `checksError`, shown where the counts would be instead of "no checks".

### D6. Refresh

- `fs.watch` on the git dir and the common dir (not recursive: HEAD, index, packed-refs, FETCH_HEAD) and on `refs` (recursive), debounced 300 ms into one refresh. `*.lock` events are ignored: git writes a lock and renames it, and the rename reports the final name.
- A 5 s poll runs even while the watcher works. Editing a file in the working tree changes nothing under `.git`, so without the poll a file made dirty in the editor would not appear until the next git command. If no watcher starts, the status line says so and the poll is all there is.
- One git refresh at a time: a change during a refresh schedules exactly one more.
- The PR is fetched on the first snapshot, every 60 s, on `r`, and when the branch (or the repository) changes, with the branch named (`gh pr view <branch>`) so gh answers for the branch the git snapshot saw. Answers to an older request are dropped. The PR is stored with the branch it was fetched for and shown only while that branch is on screen: after a switch the section says loading, even in the frame before the refetch starts.
- A refresh asked for while one runs returns the in-flight promise, which settles after one more pass. `r` awaits it before fetching the PR, so the PR always comes from a snapshot taken after the key press.
- Processes (agents and servers in the worktrees) have their own refresh, kept out of `GitInfo` and of the 5 s git poll: every 10 s, right after a git refresh whose set of worktree paths changed (and on the first snapshot), and on `r` after the git refresh. Separate because `ps` and `lsof` cost more than `git status` and nothing under `.git` changes when an agent or a server starts or stops, so the git triggers say nothing about them; tying them to the git refresh would make every file save pay for a process scan. Single-flight like git: never two reads at once, and requests during a read become one more read of the newest git snapshot. Until the first read answers the panel shows nothing about processes, so the worktree rows do not flicker. `App` takes the reader as a prop (`readProcesses`, default `processesSnapshot`) next to the `runner`, so tests can hold or count reads.

### D7. The panel is a pure component

`Panel.tsx` renders from props only, so tests render it with Ink's `renderToString` at a given width and check the text. `App.tsx` holds state and effects. Rows are a `Box` of fixed parts (`flexShrink={0}`) around one flexible `Text`: a fixed part allowed to shrink wraps onto a second line and breaks the layout. Paths truncate at the start (the file name stays visible), subjects at the end. `model.budget()` splits the height: PR and worktrees take the few rows they need, the changed files most of the rest (at least 3), commits what remains (up to 10). With the `p` detail view on, process rows (at most 6, a `+N more` line included) and one note line (an error, a partial read, or none running) come out of that remainder, but never take the files below 3 rows or the commits below 2; with it off the budget is the same as without processes, and a processes error goes into the WORKTREES heading instead of a row. The key bar picks the most verbose of a few fixed variants that fits the width (labels shrink, then go) instead of truncating a key away.

The selection is anchored to the file path, not the index, so a refresh that reorders the list keeps the cursor on the same file. A batch of keys (`jj`, `j\r` from `rex send` or key repeat) is replayed one key at a time with the selection threaded through, so each move is seen by the next key.

### D8. Opening files

`validateTarget` joins the path from `git status` to the physical repository root, resolves symlinks, and requires a regular file inside the root. Then rex-nvim gets `rex-nvim://open/<percent-encoded path>` (killed after 10 s; at most 64 KiB of its stderr is kept) (no line: the file opens where Neovim last had it), which cannot be confused with a `FILE:LINE` suffix. Without rex-nvim, `$VISUAL`/`$EDITOR` runs, with no timeout, in the panel's terminal through Ink's `suspendTerminal`, which hands the terminal over and redraws when the editor exits; vi-family editors get `--` before the path. Without either, the status line shows the path.

### D9. The Rex action matches panels by OSC 7

The panel runs without a shell, so nothing would report its directory. `runPanel` writes OSC 7 (`file://host/<path>`) itself before entering the alternate screen; the Lua action reads it back with the terminal's `pwd` method. The action passes the repository root (from `git rev-parse --show-toplevel`, physical like the panel's own report) as `-C`, so the two compare as strings.

### D10. Toggle flow

1. `rex.session.list_blocks{}`: find the focused block (`ctx.block_id`) and its `window_id`, and a block labeled `rex-info`, preferring one placed in that window.
2. Placed in this window: `rex.session.detach_block{ block_id }`. The process keeps running. Checked before anything else, so the key also works with the panel itself focused.
3. Otherwise, the focused directory: `rex.call("block.method", { session_id, block_id = ctx.block_id, method = "pwd", args = {} })`, then its repository root with `rex.exec({ "git", "-C", dir, "rev-parse", "--show-toplevel" })` (the directory itself outside a repository).
   Only a `file://` report (OSC 7) is percent-decoded; a plain path is used as is. From git's output only the trailing newline is stripped, since a directory name may end in spaces.
4. A panel exists (detached, or placed in another window) and its `pwd` equals that root: `rex.session.move_block{ block_id, anchor_block_id = ctx.block_id, direction = "horizontal", side = "after", ratio = 0.7 }`.
5. It exists for another directory: open the new panel first (step 6), then `rex.call("block.close", { session_id = ctx.session_id, block_id })` with the old block's id, captured before the split. If the split fails, the old panel is kept and the error is shown.
6. None: `rex.session.new_split{ anchor_id = ctx.block_id, direction = "horizontal", side = "after", ratio = 0.7, focus = false, layout = rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = "rex-info", options = { command = { "/usr/bin/env", "PATH=...", "rex-info", "ui", "-C", root }, cwd = root } } }`.

### D11. Show, hide, toggle

The Lua file has one `show(ctx, dir)` and one `hide(ctx)`; the three actions are thin wrappers, so placement logic lives in one place.

- `rex_info_hide`: step 2 of D10, or nothing when no panel is placed in the anchor block's window.
- `rex_info_show` (`args = { dir = "string?" }`, the same schema syntax as rex-scry's `severity`): steps 3 to 6 of D10, with `args.dir` in place of the focused pane's directory when given. It is idempotent: a panel already placed in this window whose `pwd` equals the root is left alone. A placed panel that has not reported its directory yet (just opened) is compared by the root it was opened for: `open_panel` records `requested_root[block_id] = root`, the block id taken from `new_split`'s `block_ids` (only the new blocks; the anchor is `anchor_id`), and `block.close` forgets it. The table lives as long as the loaded config. Only when both are unknown (a panel opened before a config reload) does it count as shown, so two quick calls never open two panels. A placed panel of another repository is replaced like any other (new split first, then `block.close`). Neither action takes focus.
- `rex_info_toggle`: `hide`, and `show` with no `dir` when there was nothing to hide. That is the exact D10 flow: `requested_root` is read only for a panel placed in this window, which toggle never passes to `show`, so a detached panel with no `pwd` is still replaced.

`test/lua/rex-info_spec.lua` runs the file against a fake `rex` global (through `test/lua.test.ts`, with `luajit` or `lua` from PATH; skipped with the reason when neither is installed). Its toggle cases pass unchanged against the `feat/v1-panel` version of the file.

### D12. CLI to Lua bridge

`rex-info show` and `hide` do not reimplement placement in TypeScript: they run the Lua actions with `rex --autostart=false do -b <block> <action> [--args JSON]` (through the `Runner`, no shell, 35 s timeout, a few seconds over Rex's 30 s action limit). The block is `--block`, else `$REX_BLOCK`; a full block id also names its session, so no `-s` is needed. `ctx.block_id` is then the agent's own pane, which becomes the anchor and the window the panel goes in. `-C` is checked and made physical before sending, because the action runs with Rex's working directory. For an unknown name `rex do` prints `Error: no action named "<name>". Run "rex actions" to list them.` (the API code is `not_found`). `isUnknownAction` maps only that message for the requested action, or `not_found` with the quoted action name, to "the Lua action is not installed" with the setup pointers; any other failure, a missing block included, carries rex's stderr unchanged. Explicit empty `--block`, `-C` and `--dir` are usage errors, checked before rex or the filesystem is touched. `REX_BIN` replaces the binary in tests.

`rexDo` runs one action per pane at a time, under a lock file named after a hash of the block id, in a per-user directory of the temp dir (`paneLockPath`; `ensurePrivateDir` creates it `0700` and refuses one that is a symlink, owned by another user or open to others, since `/tmp` is shared on Linux). Without it, two `rex-info show` started at the same moment both find no panel and open two: `requested_root` covers calls made one after the other, but concurrent actions do not see each other's state (checked live: two parallel shows opened two panels even with a guard table in the Lua file). The lock file is published complete (pid written to a unique file, then `link()`, atomic and failing with `EEXIST`), and one whose pid is no longer running, or that holds none, is taken over. A waiter gives up after the `rex do` timeout plus 5 s. Two waiters that find the same stale lock at the same instant could both take it over; that needs a crashed holder first, and the cost is the duplicate panel the lock exists to prevent, so there is no claim protocol on top.

The agent skill ships in the package (`skills/`) and `skill install` copies it to `<dir>/rex-info/SKILL.md`, where `dir` is `--dir`, else `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills`. It writes a uniquely named temp file in the destination dir (`.SKILL.md.<pid>.<random>.tmp`, flag `wx`), renames it over `SKILL.md`, and removes it if anything fails before rethrowing. `doctor` compares the installed copy with the bundled one (an unreadable path is a warning, not an exit) and checks that the installed `rex-info.lua` defines `rex_info_show` and `rex_info_hide`.

### D13. Agents and servers in the worktrees

The processes section lists this user's coding agents and TCP listeners whose working directory is inside one of the repository's worktrees (`src/procs.ts`, `processesSnapshot` in `snapshot.ts`).

- **Why ps and lsof**: both ship with macOS and common Linux distributions, and together they answer the three questions with three calls at most, whatever the number of processes: `ps -axo pid=,ppid=,uid=,lstart=,comm=` (every process, its parent, owner, start time and executable), `lsof -nP -a -u <uid> -iTCP -sTCP:LISTEN -Fpn0` (this user's listening sockets) in parallel, then one `lsof -a -p <pids> -d cwd -Fpfn0` for every candidate's working directory (skipped when there is none). Reading `/proc` would be Linux only, and `libproc` would need a native module. All three run through the `Runner` with `LC_ALL=C` (so `lstart` is `Wed Dec  2 17:07:01 2026`), without `COLUMNS` (procps `ps` honors it even when piped and would truncate `comm` in a narrow terminal), and a 3 s timeout: the section is a side note and must never hold a refresh back.
- **The `-a` pitfall**: lsof ORs its selectors unless `-a` is given, so `-u <uid> -iTCP` without it lists every user's TCP files and every file of this user. Both queries pass `-a`, and a test checks the argv.
- **Output**: `-F...0` makes every field `<letter><value>` NUL-terminated, with a newline between sets: a `p` set per process, `f`/`n` sets per file. Endpoint names are `*:3000`, `127.0.0.1:5173`, `[::1]:8080`; brackets are stripped and endpoints are deduplicated per pid (IPv4 and IPv6 sockets, several fds on one port). Under `LC_ALL=C` lsof prints every byte outside printable ASCII as `\xNN` and a backslash as `\\`; cwd names are unescaped and decoded as UTF-8 before resolving, or a worktree named `caffè` would silently lose its processes. `ps`'s `comm` is a full path on macOS and a truncated name on Linux, so its basename is the command; the rest of the line after `lstart` is kept whole, spaces included.
- **Candidates**: this uid's processes whose executable basename is `claude`, `codex` or `opencode`, plus every listener. Every candidate's cwd is read, wrapper children included. An agent whose parent is an agent with the same name (a wrapper and its child) is one agent when both run in the same worktree: the topmost such ancestor is kept, the child's sockets are merged into it, and the child's identity is listed in `merged` (its activity is the agent's: D14). A child whose cwd could not be read is assumed to run where its parent does; one started in another worktree, or under a parent outside the repository, stays an agent of its own. An agent that also listens stays `kind: agent`. A listener `ps` did not see (it exited in between) has no start time and is left out.
- **Attribution**: every usable worktree path (not bare, not prunable, resolvable) and every cwd are resolved physically (`/var` vs `/private/var`, symlinked checkouts), and a process goes to the deepest worktree containing its cwd, by whole path segments (`/x/app-old` is not inside `/x/app`; a worktree nested in another wins). `worktree` is reported as `Worktree.path` spells it, so the UI can match it to the worktrees section. Processes outside every worktree are dropped silently: they are not this repository's.
- **Partial**: a candidate with no `fcwd` record (it exited between the calls, or its directory cannot be read: Linux prints `(readlink: Permission denied)` instead of a path) is dropped and sets `partial: true`, so the list is never shown as complete when it may not be.
- **Exit codes**: lsof exits 1 both for errors and for "nothing matched" (no listener, or a pid that exited). Exit 1 is an answer when stderr holds nothing but lsof's warnings (`WARNING: can't stat() ...`, `Output information may be incomplete.`); then stdout is parsed, possibly empty. Any other stderr, another code, or a timeout is `{ kind: 'other', message }`. lsof not on `PATH` (Rex and GUI apps often lack `/usr/sbin`) is retried as `/usr/sbin/lsof`, then `/usr/bin/lsof`, before `lsof-missing` (a candidate that exists but cannot be executed, `EACCES`, is skipped too); the one that started is reused for the cwd query. `ps` not found is `ps-missing`. `rex/rex-info.lua` also appends `/usr/sbin` to the panel's `PATH`, and `doctor` warns when no lsof it could execute is found, or `ps` is not on `PATH`.
- **Best effort by design**: agents are recognized by executable name only. One run as `node .../cli.js` (or any other interpreter) shows up as `node`, and only if it listens; a renamed binary is not seen. `startedAt` comes from `lstart`, whole seconds, and together with the pid identifies the process instance for later actions.

### D14. What the agents are doing

The agents section shows, per agent, its task, the steps it works through and the tool it runs (`src/activity.ts`, attached to each agent by `processesSnapshot` as an optional `activity`).

- **Two sources, two kinds of trust**: steps an agent declares with `rex-info steps` (any agent, a format rex-info owns), and Claude Code's own files (status, title, prompt, tool, todo list; a format Claude Code owns and may change). The first is the contract; the second is read defensively: every field checked, a line that does not parse skipped, an unexpected shape means no rows, never a broken panel. Declared steps win over the todo list, because they are what the agent chose to report. Codex and opencode keep state in SQLite databases with no stable schema to rely on: for them, only declared steps.
- **Why the agent declares its steps**: no agent writes its "phase" anywhere. Inferring it from tool calls (edits mean implementing, `npm test` means testing) would guess, and guess wrong on the cases that matter. One command per transition is cheap for the agent and exact for the user; the skill and a line in the agent's instructions make it a habit.
- **Which agent a `steps` call belongs to**: the command walks up its own ancestry with the same `ps` call as the processes section (`readPs`) to the nearest agent-named process, and stores the steps under that exact instance (`--pid` names one instead). It does not climb to a same-name wrapper: whether the processes section merges a child into its wrapper depends on their worktrees, which the writer does not know. The reader instead looks at the agent and every process merged into it (`merged`), and shows the most recently updated steps. No id goes through the agent, so it cannot get one wrong.
- **Store**: one JSON file per agent instance, named `<pid>-<startedAt>.json` (a pid alone could name a later process), outside the repository (a file under `.git` would fire the git watcher). The directory is private (`ensurePrivateDir` from `lock.ts`: `0700`, owned by this user, not a symlink), since its names are predictable. A write goes to a random temp name created exclusively (`wx`, `0600`) and is renamed into place, so the panel never reads half a list. Read, transition and write run under a per-instance lock (`withLock`), so parallel calls (an agent's parallel tool calls) all land; the transition time is taken inside it. `plan` and `clear` do not read the old file, so they recover from a damaged one. A file whose content names another pid or start time than its name is refused. `REX_INFO_STATE_DIR` must be absolute (agent and panel run in different directories); a relative `XDG_STATE_HOME` is ignored, as the XDG spec says.
- **Pruning**: after every write, the files of instances `ps` no longer lists are deleted, but only those last written before the process list was taken: an agent started after `ps` ran is missing from the list but alive. A prune failure after a saved change is a warning on stderr, exit 0, so a retry does not advance twice.
- **Claude Code's session**: `~/.claude/sessions/<pid>.json` (under `$CLAUDE_CONFIG_DIR` when set; the agent's pid, then its merged processes') gives the session id, cwd and `status`; its `procStart` is the `lstart` format, written in UTC by the version checked (2.1.335) while `ps` prints local time, so both readings are accepted. A file without `procStart`, or whose time matches neither, cannot be told from one left by an earlier process with this pid, and is not used. Every file is opened non-blocking and must be a regular file (a FIFO would otherwise hang every refresh); session and steps files are capped at 1 MB. The transcript is `projects/<cwd with every non-alphanumeric as ->/<sessionId>.jsonl`, else searched in every project directory. Only its last 256 KB are read (transcripts reach megabytes, the read happens every 10 s), from a line boundary (a record starting exactly at the cut is kept), newest record first: the latest `ai-title`, `last-prompt`, `TodoWrite` input (entries checked one by one) and tool call. The tool is the newest call of the current turn with no `tool_result` yet (parallel calls can finish out of order), else the newest call, finished; never running while the session is `idle` (an interrupted call gets no result). Subagent records (`isSidechain`) are skipped there: subagents are read from their own files (below). A transcript that cannot be read keeps the session's status and adds an error.
- **Subagents**: Claude Code writes each subagent's transcript beside the session's, in `<sessionId>/subagents/agent-<id>.jsonl` with an `agent-<id>.meta.json` (`description`, `agentType`, `finished`), workflow agents one level deeper under `workflows/<run>/` (version checked: 2.1.335). Only files written in the last 10 minutes are opened, the newest 32 of them (`MAX_SUBAGENT_READS`: whether one is at work is known only once read, so the display cap cannot bound the reads, and a workflow can start dozens), and only their last 64 KB, read like the session's transcript but keeping the sidechain records. `finished` is set for Agent tool calls but never for workflow agents, and an interrupted one keeps what it had, so a subagent is at work when not `finished` and its transcript was written in the last minute, or in the last 10 minutes while a tool call of its own is open (Bash's limit); ended ones stay listed for a minute. A workflow agent that ends therefore shows as at work for up to a minute, then disappears, with no `✓`: the price of not guessing from the record shapes. At work first, then by last write, at most 8 (`MAX_SUBAGENTS`). A file that cannot be read is named in the error, the others still listed; the meta file is optional. In the layout, subagents come after the current tool, always leaving a row for the step in progress, and fold into `+N subagents`; an agent with a subagent at work counts as at work, since background subagents run while the session is `idle`.
- **Pulse**: `activity.pulse` holds the tool calls of the last 10 minutes (`PULSE_WINDOW_MS`, equal to the age past which subagent files are not opened), collected from the same tails: the session's calls, and its subagents' calls (prefixed with the subagent's id) even when the subagent is no longer listed. `since` says what is covered: the window's start when the tail reached it or is the whole file (a session that started later did nothing before), else the oldest timestamp the tail holds, since the 256 KB tail of a busy session can cover two minutes or less (measured: up to 870 KB in 10 minutes). Subagent calls are best effort (64 KB tails, at most 32 files). The panel keeps a `PulseHistory` across process reads (`ui/pulse.ts`, `mergePulse`): calls by agent identity and call id, so one seen twice counts once; a read whose `since` reaches back to the previous read keeps the history continuous, otherwise the unknown part starts over at the read's `since`. With several agents, a read covers what the least covered one covers. The chart is a heart monitor's trace (`ecgTrace`, `brailleRows`): one dot column per second, aligned to the clock, the last one the current second, so the panel's width sets the span (a monitor shows a short span: at 10 s per column, as first tried, a busy agent's beats merged into blocks). Every call is a beat on a flat baseline (P bump, Q dip, R spike, S dip, T hump; one call reaches 85% of the height above the baseline, a burst in one second the top); where beats overlap, the higher point wins upwards and the lower downwards, and consecutive points are joined by vertical runs. Braille gives 2x4 dots per character, and the baseline is made of the same dots as the trace, so the two line up. Dots before `since` stay blank: a partly covered second could otherwise show a flat line for calls never read. Colour by text row, green to magenta upwards, faded towards the background in four steps leftwards, joined into runs per row. The heading counts the calls of the last minute as bpm, with a heart that beats every other second while that is not zero. The clock ticks every second while the history exists (else every 15 s). The budget gives it only rows nothing else wants, after the agents, between 2 and 6 rows plus its heading and gap.
- **Errors**: each source fails on its own into `activity.error` (`steps: ...`, `claude session: ...`, `claude session: subagents: ...`), shown as one dim row; the processes section never fails because of an agent's files. A missing file is not an error: it means nothing to show.
- **Layout**: `budget` reserves up to `MIN_AGENT_ROWS` (4) for the section, after the files' minimum and the `p` process rows (shown on request, so they win), and gives it every row the lists leave empty, up to what the agents ask for; an empty commit list counts its one line. `layoutAgents` gives every agent its own row first (`+N more` when even that does not fit), then the rest in order (agents at work first), charging each agent the rows it actually drew, and within one agent by priority: current tool, steps, prompt, error. `fitSteps` never exceeds its rows: the step in progress always shows, steps ahead fold into `+N more`, and the `✓ N done` line goes first when rows are short. The agent row caps the worktree name (16) and the status (10).
- **Refresh**: the activity is read with the processes (every 10 s, on `r`, on a worktree change), plus 300 ms after a write in the steps directory, which the panel watches (creating it if missing; temp and lock files ignored). If that watcher fails, the status line says so and the poll carries on; it is not re-armed if the directory is recreated. Claude Code's own files are not watched: they change on every message of every session on the machine.

### Rex API relied on

Checked with `rex api describe` and the [Rex Lua API reference](https://www.superlogical.com/rex/docs/reference/lua.md):

| Call | Used for | Notes from the API description |
| --- | --- | --- |
| `rex.session.list_blocks{}` | find the panel and the focused block's window | `blocks[]` with `block_id`, `label`, `placement` (`placed`/`detached`, unknown values to be read as detached), `window_id` (absent when detached). `session_id` is filled in by `rex.session.*`. |
| `rex.session.detach_block{ block_id }` | hide | The block keeps running. If it was the last block of its window, the window closes. |
| `rex.session.move_block{ block_id, anchor_block_id, direction, side, ratio }` | show again | Places a detached block (or one from another window) in a new split; a detached block does not take focus. `ratio` is the share of the before part. Fails with `conflict` when the anchor's window is full. |
| `rex.session.new_split{ ... }` | first show | As in rex-scry's panel action, with `focus = false`. |
| `rex.call("block.method", { session_id, block_id, method = "pwd", args = {} })` | the focused pane's and the panel's directory | `pwd` returns the last reported directory as a `file://` URL (OSC 7) or a plain path. Called through `block.method` because it names the block explicitly, which works for detached blocks too. |
| `rex.call("block.close", { session_id, block_id })` | replace a panel of another repository | "It may be a detached block." `session_id` is passed explicitly because `rex.call` is a raw method call. |
| `rex.exec(argv, { env, timeout })` | repository root | No shell. |
| `rex.bind("ctrl+b>i", "rex_info_toggle")` | key | Free in the default keymap when this was written. |
| `rex do -b BLOCK ACTION --args JSON` | `rex-info show`/`hide` | `client.action`: an unknown action name fails with `not_found`, printed by `rex do` as `no action named "<name>"`; the args are typed against the action's schema. |

Verified live on 2026-12-02 in a separate Rex session, driven with `rex do -b <block> rex_info_toggle`: create, hide (`detach_block`, same block and process afterwards), show again in the same repository (`move_block`), show from a pane in another repository (`pwd` of the detached panel read through `block.method`, then `block.close` and a new split), hide with the panel itself focused, and the 5 s poll picking up working tree edits. Not checked: whether `move_block` restores the panel's exact previous width (the action passes `ratio = 0.7` anyway).

### D15. Openers and the finder

- **One opener for every way of opening**: `enter`, `/` and `rex-info open` go through `openFile(opener, path)`, after `validateTarget` (D8). An opener is `rex-nvim` (D8's link), `gui` (spawned `detached` with `stdio: 'ignore'` and `unref`ed: it has its own window, outlives the panel, and is never waited for, since an IDE launcher may run as long as the IDE; only an `error` before `spawn` is reported) or `terminal` (D8's `suspendTerminal` path). A command is `terminal` when its basename is a known terminal editor, else `gui`: guessing wrong the other way would leave an app holding the panel's terminal. The path given is absolute, so it cannot be read as an option.
- **Order**: `REX_INFO_OPENER`, the saved choice, rex-nvim, the known IDE launchers found in `PATH`, `$VISUAL`/`$EDITOR`, one per label. Found once when the panel starts. `o` moves through them and saves the one it lands on as a command line in `<state dir>/prefs/opener` (`openerStore.ts`: `prefs` created private like `steps`, the file written `0600` through a temporary file and a rename; saves are chained, so fast presses end with the last choice). It is read synchronously before the first frame, so `o` never races the read, and only from a `prefs` that is a real directory of this user closed to others and an `opener` that is a regular file (a symlink is refused): its content is run as a program. A refused one is ignored with a warning. Saved, not kept in memory, because the panel runs with Rex's environment (checked: no `$EDITOR`, no variable from the shell profile), so an environment variable alone could not choose for it. An invalid `REX_INFO_OPENER` or saved choice is skipped in the panel (it still opens files) and the first is reported by `doctor`; `rex-info open` fails on `--with` or `REX_INFO_OPENER`, because there the user named it.
- **Files**: `git ls-files -co --exclude-standard -z` through the `Runner`, read each time the finder opens (not on every refresh: the 5 s poll must stay cheap), deduplicated (a conflicted path is listed once per stage), at most 100,000. A tracked file deleted from the working tree is listed and fails in `validateTarget`, rather than costing a `stat` per file.
- **Matching** (`fuzzy.ts`): an ordered subsequence, found backward from the end of the path and then tightened forward, scored for runs, word starts and the file name, with a cost per gap and per path length. Linear per path, so ranking 100,000 paths on each key needs no index. No dependency: fzf-like matchers on npm bring more than this needs.
- **Keys**: while the finder is open, every key goes to `finderKey` (pure), never to the panel's keys or to its batch replay (`jkrpq`), so those letters can be typed. A batch with a carriage return (`rex send "app\r"` once the finder is open) submits what was typed before it, and the pick is ranked again from the new query rather than taken from the last render. The finder replaces the panel while open; leaving it returns to the panel with its state untouched.

### D16. GitLab through glab

The PR section also reads GitLab merge requests, through glab, the way it reads GitHub through gh: rex-info never sees a token, and the CLI already knows the user's hosts, protocols and logins (`glab auth login --use-keyring` keeps the token in the keychain). Calling the REST API directly would mean storing or finding a token ourselves.

- **Which forge** (`forge.ts`, `readChangeRequest`): from `git remote get-url origin` (`git.remoteHost` parses https, ssh and scp-like URLs, bracketed IPv6 included, and refuses a host with characters no hostname has, since it ends up in a `glab auth login --hostname` line the user may paste). `github.com`: gh only. A host whose name contains `gitlab`: glab first. Anything else, or no origin: gh first. When the first tool cannot tell (`not-github`, `gh-missing`, `glab-missing`, or `gh-unauthenticated`, because gh checks its login before it looks at the remote), the other one is asked; when that one cannot tell either, the first answer stands, with origin's host on a `not-github`. gh's "not a known GitHub host" is decided locally, so the fallback costs no network call. A failing origin read (a timeout, a broken config; exit 2 is "no origin") is a PR section error, never a thrown one: `prSnapshot` runs outside `section()`. `readPr` (gh) is unchanged and still callable alone.
- **Which MR**: `glab mr list --source-branch <branch> --output json` (open only); an MR from the project itself (`source_project_id` equal to `target_project_id`) before a fork's branch of the same name, then the largest `iid`; then `glab mr view <iid> --output json`. Not `glab mr view <branch>`: it also weighs merged and closed MRs and stops with "you must select a merge request" on a long-lived branch with many of them (found on a real `develop` with 27). A merged or closed MR is therefore never shown on GitLab, unlike gh, which shows a branch's last PR in any state.
- **Checks**: the jobs of `head_pipeline`, through `glab api --hostname <MR host> --paginate --output ndjson projects/<project_id>/pipelines/<id>/jobs?per_page=100`: every page, on the instance the MR's `web_url` names (so `GITLAB_REPO` or `GITLAB_HOST` cannot point the jobs call elsewhere), with the pipeline's own `project_id` (a fork's MR runs its pipeline in the fork, where `glab ci get --merge-request` answers 404). The API lists the latest attempt of each job. Passed: `success`, `skipped`, `manual` with `allow_failure` (optional), and `failed` or `canceled` with `allow_failure`. Failed: `failed`, `canceled`. Pending: everything else, a required `manual` job included (it blocks the pipeline). Trigger jobs (`/bridges`) are not read: one more call for a rare pipeline shape. A head pipeline with no id or project, a job list that is not one, or a job with no status set `checksError`: unknown checks are never shown as "no checks".
- **Errors**: glab with `--output json` prints `{"error":{"message"}}` on stdout and a boxed copy on stderr; `classifyGlabFailure` reads the JSON first, else stderr, with `LC_ALL=C`. "none of the git remotes ... known GitLab host" and "no git remotes found" are `not-github`, matched before the login check because that message also says `glab auth login`; an HTTP `401` as glab prints it (`: 401 {message`, `401 Unauthorized`, not any 401 in a URL) and an invalid, expired or revoked token are `glab-unauthenticated`. Unexpected MR states show as `UNKNOWN`.
- **Environment**: `GLAB_NO_PROMPT=1`, `GLAB_CHECK_UPDATE=false`, `GLAB_SEND_TELEMETRY=false`, `GLAB_NOTIFY_SKILL_UPDATES=false`, `NO_COLOR=1`, `LC_ALL=C`, same 20 s timeout as gh. Three calls per refresh with a pipeline (list, view, jobs; more for a pipeline over 100 jobs), at most once a minute.
- **doctor**: only the exit status of `glab auth status --hostname <origin host>` (current directory; glab's default host when origin is github.com or missing). Without `--hostname` it may check every configured host, and one stale or unreachable login among them makes it slow (over 10 s) and fail.
- **Schema**: `forge`, `checksError`, the `glab-*` error kinds and `host` on `not-github` are additions, so `schemaVersion` stays 1. A consumer that rejects unknown `kind` values meets them only on GitLab repositories, which gave no PR at all before.

### D17. Operation in progress and stashes

`readOperation` reads the files git leaves in the worktree's own git dir (`gitDir`, not `commonDir`: each worktree has its own merge or rebase), with no git process, since it runs on every refresh. One label when several apply (a conflicted merge inside `rebase --rebase-merges`, a bisect under anything), in this order:

- rebase, merge backend (`rebase-merge/`): the step counts the commands in `done` against those plus the ones in `git-rebase-todo`, comments and blank lines left out, so `--edit-todo` shows at once (git recomputes `end` only when it resumes); `exec` and `break` are steps too. Without those files, `msgnum`/`end`.
- rebase, apply backend, and `git am` (`rebase-apply/`, `am` when it holds `applying`): `next`/`last`.
- merge (`MERGE_HEAD`).
- cherry-pick or revert: `CHERRY_PICK_HEAD`/`REVERT_HEAD`, else the first command of `sequencer/todo` (a sequence whose conflict was committed by hand clears the head file but still waits for `--continue`). With the reftable backend those heads are refs, not files: a single stopped cherry-pick or revert there is not seen, as reading refs would cost a git process per refresh.
- bisect (`BISECT_LOG`).

Counters must be whole numbers with `1 <= step <= total` (`git am` reads 6/5 between its last patch and its cleanup); otherwise the operation shows without its step.

The stash count is `git stash list --no-show-signature --format=%H` in parallel with `git status`, counting only object ids (a config can make git print more), through the runner directly: a failure leaves `stashes` null (unknown, like ahead/behind) instead of failing the status section. Both refresh with the rest: the watcher sees `refs/stash` and the files at the top of the git dirs, and the 5 s poll covers the files inside `rebase-merge/` and `sequencer/`.

GitLab conflicts (D16 reads the MR): `detailed_merge_status` `conflict` is a conflict; otherwise `has_conflicts` counts only once GitLab has finished checking (not while `unchecked`, `checking`, `preparing`, `approvals_syncing`, nor when the deprecated `merge_status`, absent from glab's JSON, says a recheck runs) and not with `commits_status`, where it is also set for a missing or empty source branch. The panel puts these words after the checks, so a narrow pane truncates them before a failed check.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | `status` outside a repository, a missing `-C` directory, runtime error, `doctor` found Node too old or no git |
| 64 | Usage error (sysexits `EX_USAGE`), `ui` without a terminal |

## Not in v1

Staging or any other write to the repository, PR review comments and the PR body, CI logs, multiple remotes (only `origin` is considered for the base), a Neovim plugin.
