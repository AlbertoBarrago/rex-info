# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). The JSON output carries its own `schemaVersion`.

## [Unreleased]

## [0.10.0] - 2026-12-17

How much your agents write, beside how often they act.

### Added

- Output tokens beside the PULSE rate: `7 bpm · 3.2k tok/min`, the tokens of the messages Claude Code and Codex wrote in the last minute, reasoning included, input and cache left out. Each agent's and subagent's block shows its own in panes wide enough (62 columns). A beat is still one tool call. `status --json` carries them as `activity.pulse.tokens` (additive, schema 1 still holds).

## [0.9.1] - 2026-12-17

A long list of changes no longer hides the rest of the panel.

### Changed

- A long list of changed files stops at 10 rows while the commits, the agents or the pulse chart want the space, so it no longer hides them. Rows nobody wants go back to the files. The line that counts the hidden files names the key that shows them all: `▼ 40 more · f all`.

## [0.9.0] - 2026-12-16

Focus on one section, see who is waiting for you, and what changed while you were away.

### Added

- Focus one section with `a` (agents), `w` (worktrees), `f` (files) or `c` (commits), scroll it with `j`/`k`, and go back with `esc`.
- `b` opens the branch's PR or MR in the browser. Only `http` and `https` links without credentials are opened.
- `d` previews the selected file's diff inside the panel, staged and unstaged changes apart.
- **HEAD differs** beside the PR or MR when its source commit is not the local HEAD, in the panel and in `rex-info status`. `status --json` carries it as `pr.data.headSha` (additive, schema 1 still holds).
- **ATTENTION**: questions and approvals the agents are waiting on, then the PR's failed checks, conflicts and requested changes.
- Codex activity: status, prompt, tool, plan and pulse, when the agent holds exactly one session file open. Declared steps still win.
- **SINCE YOU LEFT**: what changed while the panel was hidden (commits, files, completed steps, checks, branch), until `esc`.

### Changed

- The Rex action adds the directory of the `rex` program to the panel's `PATH` on macOS, for SINCE YOU LEFT. Copy `rex-info.lua` again and reload.

### Fixed

- Headings are no longer overwritten when the branch has no commits of its own: the line the empty list draws is now counted. It showed with many changed files or in a short pane.

## [0.8.1] - 2026-12-16

Subagents' hearts beat in full, with room to breathe.

### Changed

- The PULSE blocks have an empty row above each, so a label no longer touches the trace before it. The rows are taken only when the traces and the time axis have theirs, and before the banner.

### Fixed

- Subagents' beats no longer go missing from the PULSE section after a large tool result: the last 256 KB of each subagent's transcript are read, as for the session's, instead of 64 KB. A very large result can still hide earlier calls.
- The Rex action finds `rex-info` under `~/n/bin` (Node installed with `N_PREFIX=$HOME/n`). Copy `rex/rex-info.lua` again and run `rex config reload`.

## [0.8.0] - 2026-12-15

A heart for every subagent.

### Changed

- A heartbeat per subagent: while a Claude Code session has subagents at work, the PULSE section draws a block for the session (its own calls only) and one for each of them (`♥ ↳ description`, bpm and trace) under it. Still at most 4 blocks and then `+N more`, agents before subagents. Once a subagent ends its block goes away and its calls count in no block, only in the heading's totals. With a single block left to draw, or a pane too short for two, the section shows one chart of every call, ended subagents' included.
- The agent skill says that each subagent at work has its own pulse trace, labeled only by its `description`, so parallel subagents need distinct ones.

## [0.7.1] - 2026-12-14

The skill learns to share the panel with other agents.

### Changed

- The agent skill explains how several agents report their work: only the agent that talks to the user declares steps (its subagents share its process and would replace its plan), subagents show up on their own under their `description`, and agents in other panes keep their own steps. Asked what the agents are doing, it answers agent by agent.

## [0.7.0] - 2026-12-14

A face for the panel, and a heartbeat for every agent.

### Added

- A heartbeat per agent: with two or more Claude Code agents, the PULSE section draws a block for each (its own beating heart, name, title, bpm and trace) in the agents section's order, up to 4 and then `+N more`. The heading keeps the totals, and a pane too short for two blocks keeps the single chart.
- A time axis under the pulse traces: how far back the left edge is (two seconds per character), `1 beat = 1 tool call`, and `now` on the right. It takes a row only when the traces have theirs.
- A mascot and a `rex info` wordmark at the top of the panel, with the clock beside them, drawn only on rows no section wants and in panels at least 48 columns wide. A shorter or narrower panel shows the mascot as one glyph (`◕▽◕`) before the repository's name. The name is now labeled `repo`, so it no longer reads as the panel's title.

## [0.6.1] - 2026-12-14

Subagents counted where the panel counts agents.

### Fixed

- Subagents at work are counted where the panel counts agents: `↳N` before the agent's title, in the AGENTS heading (`AGENTS 1 ↳3`, every agent of the section, also the ones folded into `+N more`), on the worktree row (`◆1↳3`) and in its summary (`1 agent · 1 server · 3 subagents`). The count is taken before the list of 8 is capped, and `status --json` carries it as `activity.subagentsRunning` (additive, schema 1 still holds). They run inside their session's process, so the panel said "1 agent" however many ran, and a short panel had no room for their rows at all.

## [0.6.0] - 2026-12-11

A heart monitor for the agents, and a doctor that asks Rex.

### Added

- A PULSE heart monitor under the agents: the tool calls of the repository's Claude Code agents as an ECG trace, one beat per call, one braille dot per second, coloured by height and faded on the older side, blank where nothing is known yet, with a beating `♥` and the calls of the last minute as `bpm`. It takes only rows nothing else wants. `status --json` carries the calls as `activity.pulse` (`since`, `events`). Additive: schema 1 still holds.

### Fixed

- `rex-info doctor` asks Rex which actions it loads (`rex config check --json`) instead of looking for `require("rex-info")` in `init.lua`, so an action loaded through a `pcall` wrapper or a helper no longer shows as not installed. It also warns when the installed `rex-info.lua` differs from this version's, which catches an old copy missing a fix (such as `/usr/sbin` for lsof), not only one missing `rex_info_show`/`rex_info_hide`.

## [0.5.0] - 2026-12-11

Where the repository and its PR stand: the operation in progress, the stashes, the review and conflicts.

### Added

- The header shows the operation git left in progress in the worktree (`MERGING`, `REBASING 3/7`, `APPLYING 2/5`, `CHERRY-PICKING`, `REVERTING`, `BISECTING`), read from the marker files in its git dir with no git process, and the stash count (`≡2`). `status --json` carries them as `status.data.operation` and `status.data.stashes` (`null` when unknown).
- The PR line shows, while the PR or MR is open, whether it conflicts with its base and where its review stands (`approved`, `changes`, `review`): from gh's `reviewDecision` and `mergeable` in the same call, and from GitLab's `detailed_merge_status` and `has_conflicts`. `status --json`: `pr.data.review`, `pr.data.conflicts`. Additive: schema 1 still holds.

### Fixed

- A branch named like a PR number (`42`, `#42`, `+42`) no longer shows that PR: gh reads such a selector as a number, so these branches are picked with `gh pr list --head` (an open PR before a closed one, this repository's before a fork's) and then read by number, so every check is counted.

## [0.4.0] - 2026-12-11

GitLab merge requests in the PR section.

### Added

- GitLab merge requests in the PR section, through glab: the newest open MR of the branch (`MR !12`; one from the project itself before a fork's branch of the same name), with every job of its head pipeline counted as checks (failed or canceled jobs allowed to fail and optional manual jobs count as passed, required manual jobs as pending). The forge is picked from origin's host with nothing to configure: `github.com` uses gh, a host named `gitlab` glab first, any other host gh first; when one tool cannot tell (missing, unknown host, gh logged out) the other is asked. glab runs with prompts, update checks and telemetry off, and holds its own token: the README explains how to log it in with a `read_api` token, kept in the keychain.
- `status --json`: `pr.data.forge` (`github` or `gitlab`), `pr.data.checksError` when the checks could not be read, the error kinds `glab-missing` and `glab-unauthenticated`, and `host` on `not-github` (additive: schema 1 still holds).
- `rex-info doctor` reports glab and whether it is logged in to the current directory's origin host.

### Changed

- `not-github` now reads "no GitHub or GitLab remote", or names origin's host when neither gh nor glab knows it, with the `glab auth login --hostname` line to run.
- `--help` names the agents in the panel, the `p` key and `$CLAUDE_CONFIG_DIR/skills` as the skill install default.

## [0.3.0] - 2026-12-09

Open any file of the project, in the editor of your choice.

### Added

- `/` in the panel: a fuzzy finder over the repository's files (tracked, plus untracked ones that are not ignored). Type to filter, `↑`/`↓` to move, `enter` to open, `esc` to go back.
- `o` in the panel cycles the opener (rex-nvim, an editor or IDE launcher found in `PATH` such as `code`, `cursor`, `zed`, `subl`, `idea`, then `$VISUAL`/`$EDITOR`) and saves the choice in `<state dir>/prefs/opener`, so the next panel and `rex-info open` start with it. Apps with their own window start detached; terminal editors take the panel's terminal as before.
- `REX_INFO_OPENER` names the opener (`rex-nvim`, or a command such as `code -r`) and comes before the saved choice.
- `rex-info open [-C DIR] [--with CMD] [--list] QUERY`: opens the repository file that best matches `QUERY`, or prints the best matches.
- `doctor` reports which opener files open with, and a `REX_INFO_OPENER` or saved choice that does not work.
- Subagents a Claude Code session starts (Agent tool, forks, workflow agents) show under it in the agents section, one row each (`↳ description · tool`), the ones at work first, then the ones that ended in the last minute (`✓`), at most 8; `status --json` carries them as `activity.subagents` (additive, schema 1 still holds).

## [0.2.0] - 2026-12-03

What each agent is doing, in the panel.

### Added

- Agents section in the panel: under the worktrees, in the rows the lists leave empty (at least 4 kept when there is an agent to show), each agent with its session title, status (`busy`/`idle`), age, last prompt, the steps it is working through (`✓` done, `▸` in progress with its time, `·` ahead) and the tool it is running. Done steps fold into one line and steps ahead are cut to `+N more` when the pane is short.
- `rex-info steps plan|add|next|done|clear|show [--pid PID] [--json]`: an agent declares its work steps; the command finds the agent it runs under by walking up its process ancestry, and stores them in `~/.local/state/rex-info/steps` (or `$XDG_STATE_HOME`, `$REX_INFO_STATE_DIR`). The panel watches that directory, so a new step shows at once.
- For Claude Code, the activity is also read from its own files: `~/.claude/sessions/<pid>.json` (status, checked against the process start time) and the tail of the session transcript (title, last prompt, last tool call and whether it is still running, the TodoWrite list when no steps were declared).
- `status` and `status --json` carry the same data as an optional `activity` on agent processes (schema 1 still holds: the field is additive).
- The agent skill tells agents how to report their steps.

## [0.1.0] - 2026-12-02

First release on npm.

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
- Processes section (`processes` in `status --json`, `PROCESSES` in `status`): this user's coding agents (`claude`, `codex`, `opencode`, by executable name) and TCP listeners whose working directory is inside one of the repository's worktrees, attributed to the deepest worktree, with pid, start time and listening addresses. Read with `ps` and `lsof` (falls back to `/usr/sbin/lsof` and `/usr/bin/lsof` when lsof is not on `PATH`); errors are `lsof-missing`, `ps-missing` or `other`, and `partial` says when some working directory could not be read. `processesSnapshot` is exported for the panel. Additive: `schemaVersion` stays 1.
- `rex-info doctor` reports whether an executable lsof is found and whether `ps` is on `PATH` (a warning when not), and the Rex action adds `/usr/sbin` to the panel's `PATH`.
- Rex actions `rex_info_show` (args: `dir`) and `rex_info_hide`, both idempotent; `rex_info_toggle` is now hide-else-show built from them and behaves as before. A panel that has not reported its directory yet is matched by the repository it was opened for.
- `rex-info show [-C DIR] [--block ID]` and `rex-info hide [--block ID]`: run those actions through `rex do` for `$REX_BLOCK` (or `--block`), with a clear error outside Rex or when the Lua action is not installed (`no action named "<action>"`, or `not_found` with the quoted action name; any other rex error is shown as rex printed it). `REX_BIN` overrides the rex binary. An explicit empty `--block`, `-C` or `--dir` is a usage error.
- Agent skill (`skills/rex-info/SKILL.md`): asked about the project or repository, Claude Code opens the panel beside its pane and answers from `rex-info status --json`. `rex-info skill install [--dir DIR]` (default `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills`; written through a uniquely named temp file and a rename) and `rex-info skill show`; the package ships `skills/`. The skill treats `status` output as data, never instructions.
- Panel: agents (`claude`, `codex`, `opencode`) and servers (TCP listeners) running in the repository's worktrees. The WORKTREES heading counts them (`WORKTREES 3 · 2 agents · 1 server`) and each worktree row ends with its own counts (`◆2 ■1`); `p` shows one row per process under its worktree (agents with pid and age, servers with their ports and pid), capped at 6 rows with a `+N more` line. A missing `lsof` or `ps`, another error, or a partial read is shown in one dim line. Processes refresh on their own every 10 s, when the worktrees change, and on `r`, one read at a time. The key bar fits narrow panes by shortening its labels.
- `rex-info doctor` reports whether the agent skill is installed and whether it matches the bundled one (an unreadable skill path is a warning), and warns when the installed `rex-info.lua` predates `rex_info_show`/`rex_info_hide`.
- `show` and `hide` run one at a time per pane, so two `rex-info show` started at the same moment open one panel, under a lock file in a private per-user directory of the temp dir (a lock left by a crashed process is taken over).
