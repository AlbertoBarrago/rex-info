# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). The JSON output carries its own `schemaVersion`.

## [Unreleased]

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
