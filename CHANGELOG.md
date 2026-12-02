# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). The JSON output carries its own `schemaVersion`.

## [Unreleased]

### Added

- Processes section (`processes` in `status --json`, `PROCESSES` in `status`): this user's coding agents (`claude`, `codex`, `opencode`, by executable name) and TCP listeners whose working directory is inside one of the repository's worktrees, attributed to the deepest worktree, with pid, start time and listening addresses. Read with `ps` and `lsof` (falls back to `/usr/sbin/lsof` and `/usr/bin/lsof` when lsof is not on `PATH`); errors are `lsof-missing`, `ps-missing` or `other`, and `partial` says when some working directory could not be read. `processesSnapshot` is exported for the panel. Additive: `schemaVersion` stays 1.
- `rex-info doctor` reports whether an executable lsof is found and whether `ps` is on `PATH` (a warning when not), and the Rex action adds `/usr/sbin` to the panel's `PATH`.
- Rex actions `rex_info_show` (args: `dir`) and `rex_info_hide`, both idempotent; `rex_info_toggle` is now hide-else-show built from them and behaves as before. A panel that has not reported its directory yet is matched by the repository it was opened for.
- `rex-info show [-C DIR] [--block ID]` and `rex-info hide [--block ID]`: run those actions through `rex do` for `$REX_BLOCK` (or `--block`), with a clear error outside Rex or when the Lua action is not installed (`no action named "<action>"`, or `not_found` with the quoted action name; any other rex error is shown as rex printed it). `REX_BIN` overrides the rex binary. An explicit empty `--block`, `-C` or `--dir` is a usage error.
- Agent skill (`skills/rex-info/SKILL.md`): asked about the project or repository, Claude Code opens the panel beside its pane and answers from `rex-info status --json`. `rex-info skill install [--dir DIR]` (default `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills`; written through a uniquely named temp file and a rename) and `rex-info skill show`; the package ships `skills/`. The skill treats `status` output as data, never instructions.
- Panel: agents (`claude`, `codex`, `opencode`) and servers (TCP listeners) running in the repository's worktrees. The WORKTREES heading counts them (`WORKTREES 3 · 2 agents · 1 server`) and each worktree row ends with its own counts (`◆2 ■1`); `p` shows one row per process under its worktree (agents with pid and age, servers with their ports and pid), capped at 6 rows with a `+N more` line. A missing `lsof` or `ps`, another error, or a partial read is shown in one dim line. Processes refresh on their own every 10 s, when the worktrees change, and on `r`, one read at a time. The key bar fits narrow panes by shortening its labels.
- `rex-info doctor` reports whether the agent skill is installed and whether it matches the bundled one (an unreadable skill path is a warning), and warns when the installed `rex-info.lua` predates `rex_info_show`/`rex_info_hide`.

### Fixed

- Two `rex-info show` started at the same moment for the same pane open one panel instead of two: `show` and `hide` run one at a time per pane, under a lock file in a private per-user directory of the temp dir (a lock left by a crashed process is taken over).

## [0.1.0] - unreleased

### Added

- `rex-info ui`: a live panel (Ink) for a narrow side pane with the repository's git status, the branch's commits since its base, its pull request and checks, and its worktrees; `j`/`k` to move, `enter` to open a file (rex-nvim, else `$VISUAL`/`$EDITOR`), `r` to refresh, `q` to quit.
- Git status from `git status --porcelain=v2 -z --branch` with per-file lines added and removed against `HEAD` (`git diff --numstat -z`), upstream ahead and behind, detached HEAD and repositories with no commits yet.
- Commits since the base branch (`origin/HEAD`, else `origin/main`, `origin/master`, `main`, `master`), or the last 10 on the base itself.
- Pull request through `gh pr view`, with checks counted as passed, failed and pending and the failing ones named; gh missing, gh logged out, no PR, no GitHub remote and other errors are told apart.
- Worktrees from `git worktree list --porcelain -z`, with the current one marked and locked or prunable ones flagged.
- Live refresh: `.git` watched with a 300 ms debounce (both git dirs of a linked worktree), a 5 s poll for working-tree edits, the PR every minute and on a branch switch.
- `rex-info status [--json] [--no-pr]`: the same data as one snapshot (JSON schema 1).
- `rex-info doctor`: node, git, gh and its login, rex, the Rex action, rex-nvim.
- Hardening after review: `git status` ignores `status.showUntrackedFiles` and `status.aheadBehind` from the user's config; ahead/behind is shown as unknown when git does not report it; a failing line count keeps the file list and shows a warning (`countsError`); counts and commits come from the oid `git status` saw; diffs run without external drivers or textconv and partial clones never fetch lazily; the PR is asked for by branch and never shown under another branch; `r` during a refresh waits for it; timeouts kill with SIGKILL, rex-nvim is killed after 10 s and its stderr is capped; the Rex action opens a replacement panel before closing the old one and percent-decodes only `file://` directory reports.
- Rex action `rex_info_toggle` ("Project Info: Toggle", `ctrl+b i`): hides the panel by detaching its block and shows it again beside the focused pane, or opens a fresh one for another repository.
