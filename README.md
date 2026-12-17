# rex-info

**Project info for the repo you're working in, one key away.**

[![npm](https://img.shields.io/npm/v/rex-info.svg)](https://www.npmjs.com/package/rex-info)
![Node](https://img.shields.io/badge/node-%3E%3D22-8787ff.svg)
[![License: MIT](https://img.shields.io/badge/license-MIT-ff5fd7.svg)](LICENSE)

<img src="demo/rex-info.gif" alt="rex-info demo: a side panel showing a feature branch one commit ahead of its upstream, changed files with line counts and a moving selection, the branch's commits since origin/main, an open pull request with passed, failing and pending checks, two worktrees whose Claude Code and Codex agents and dev server are listed after pressing p, and an agents section where the Claude Code agent's session title, last prompt, running tool and work steps show, one step moving to the next live" width="440">

A panel for [Rex](https://www.superlogical.com/rex) that you show and hide with a key. It sits beside the focused pane and shows that pane's repository: the git status with per-file line counts, the branch's commits since its base, its pull request (GitHub) or merge request (GitLab) with check results, the repository's worktrees, the coding agents and dev servers running in them, and what each agent is doing: its task, the steps it is working through and the tool it is running. It follows the repository live, and `enter` on a changed file opens it in Neovim.

```text
 ╭─────╮  ╭─╴ ╭─╮ ╲ ╱  ╷ ╭─╮ ╭─╴ ╭─╮      12:25:00
 │ ◕ ◕ │  │   ├─╯  ╳   │ │ │ ├─  │ │
 ╰──▽──╯  ╵   ╰─╴ ╱ ╲  ╵ ╵ ╵ ╵   ╰─╯
 repo rex-info
 feat/v1-panel ≡1 origin/feat/v1-panel ↑2

 CHANGES 3
 ▸ M  src/ui/Panel.tsx          +41 -12
   M* README.md                  +9 -2
   ?  docs/architecture.md          new

 COMMITS since origin/main · 2
 1a2b3c4 feat: add the panel        3h
 5d6e7f8 test: cover the panel      2h

 PR #12
 feat: project info panel
 OPEN ✔5 ✖1 ●2 review
   ✖ test (macos-latest)

 WORKTREES 2 · 1 agent · 1 server · 1 subagent
 ● rex-info feat/v1-panel      ◆1↳1 ■1
   hotfix fix/crash               locked

 AGENTS 1 ↳1
 ◆ claude ↳1 Agent panel    busy 25m
   › show what the agent is doing
   ✓ read the code
   ▸ write the reader             4m
   · test
   └ Bash: npm test               12s
   ↳ Review the diff · Read       3s

 ♥ PULSE 7 bpm · 3.2k tok/min · last 4s
   ⢀⡀    ⢀⡀       ⣀   ⣀⢀⡀
   ⢸⡇    ⢸⡇       ⣿   ⣿⢸⡇
 ⢀⣀⢸⡇⣠⣄⢀⣀⢸⡇⣠⣄   ⣀⡀⣿⢀⣤⣀⣿⢸⢧⣠⣄
 ⠉⠈⠛⣿⠁⠈⠉⠈⠛⣿⠁⠈⠉⠉⠉⠁⠙⢻⡏ ⠉⢸⡞  ⠈⠉

 j/k enter open / find o r p q quit
```

It runs locally and never changes your repository: every git command is a read (`status`, `diff --numstat`, `log`, `worktree list`), the processes come from `ps` and `lsof`, which only read, the agents' activity from files they write, and the only network calls are `gh pr view` (GitHub) or `glab` reads of the merge request and its pipeline (GitLab). Its only runtime dependencies are Ink and React.

## Install

Requires **Node.js 22+** and **git**. [gh](https://cli.github.com) (for GitHub pull requests), [glab](https://gitlab.com/gitlab-org/cli) (for GitLab merge requests), Rex and [rex-nvim](https://github.com/AlbertoBarrago/rex-nvim) are optional.

```sh
npm install -g rex-info
rex-info doctor
```

The latest `main` installs with `npm install -g github:AlbertoBarrago/rex-info` (it builds on install). Or from a clone, which the Rex action below can point at:

```sh
git clone https://github.com/AlbertoBarrago/rex-info.git ~/Projects/rex-info
cd ~/Projects/rex-info
npm install          # also builds dist/ through the prepare script
npm link             # or: ln -s "$PWD/dist/cli.js" ~/.local/bin/rex-info
rex-info doctor
```

### Rex action

```sh
cp rex/rex-info.lua ~/.config/rex/
echo 'require("rex-info")' >> ~/.config/rex/init.lua
rex config check && rex config reload
```

| Key | Action | Does |
| --- | --- | --- |
| `ctrl+b i` | `rex_info_toggle` | Show or hide the panel beside the focused pane ("Project Info: Toggle" in the palette) |
| | `rex_info_show` | Show the panel (args: `dir`, whose repository to show instead of the focused pane's); does nothing if it is already shown in this window |
| | `rex_info_hide` | Hide the panel of this window; does nothing if none is shown |

- **Hide** detaches the panel's block instead of closing it: the process keeps running, and showing it again brings it back as it was, beside the focused pane.
- **Show** in a pane of another repository opens a fresh panel for it, then closes the old one (if the new one cannot open, the old one stays).
- The panel opens on the right, with about 30% of the width, and does not take focus.

`rex-info show` and `rex-info hide` run the last two for the pane they are started in (see Usage), which is how an agent opens the panel beside its own pane.

The repository comes from the directory the focused terminal reports (OSC 7, which zsh, fish and most prompts send). Rex runs actions without your shell profile: the action looks for `rex-info`, `node` and `git` in `~/.local/bin`, `~/.npm-global/bin`, Homebrew, and the shims of volta, mise, asdf and fnm. With nvm, set `REX_INFO_BIN` at the top of the `.lua` file to the absolute path of `rex-info` (`which rex-info`), or add nvm's bin directory to `EXTRA_PATH`.

### Uninstall

```sh
npm uninstall -g rex-info       # or npm unlink -g, or remove the ~/.local/bin symlink
rm ~/.config/rex/rex-info.lua   # and the require line in ~/.config/rex/init.lua
rm -r ~/.claude/skills/rex-info # if you installed the agent skill (or under $CLAUDE_CONFIG_DIR/skills)
```

## Usage

```sh
rex-info ui [-C DIR]                  # the live panel
rex-info status [-C DIR] [--json]     # one snapshot of the same data
rex-info status --no-pr               # without the gh call (offline, scripts)
rex-info show [-C DIR] [--block ID]   # show the panel beside this Rex pane (no focus change; no-op if shown)
rex-info hide [--block ID]            # hide it
rex-info open [-C DIR] QUERY          # open the file that best matches QUERY (see Opening files)
              [--with CMD] [--list]   # with this opener; print the matches instead
rex-info steps plan STEP...           # (agents) declare the work steps; the first one starts
rex-info steps next [STEP]            # (agents) close the step in progress, start the next
rex-info steps add STEP... | done | clear | show [--pid PID] [--json]
rex-info skill install [--dir DIR]    # install the agent skill (default $CLAUDE_CONFIG_DIR/skills, else ~/.claude/skills)
rex-info skill show                   # print the agent skill
rex-info doctor
rex-info --help | --version
```

`-C DIR` picks the directory whose repository to show (default: the current one). `status` exits 1 outside a repository, after printing why.

`show` and `hide` run the Rex actions `rex_info_show` and `rex_info_hide` through `rex do -b <pane>`, for the pane in `--block` or `$REX_BLOCK` (they fail outside a Rex pane). `show -C DIR` sends `DIR` as an absolute path; without it the action uses the directory the pane reports. If Rex does not know the action, they say so: install the Lua file (Rex action, above) and run `rex-info doctor`; any other error from rex is printed as is. `REX_BIN` names the rex binary. An empty `--block`, `-C` or `--dir` is a usage error, not the default.

### Panel keys

| Key | Does |
| --- | --- |
| `j` / `k`, `↓` / `↑` | move through the changed files |
| `enter` | open the selected file with the current opener (see Opening files) |
| `/` | find any file of the repository and open it (see Opening files) |
| `o` | switch the opener to the next one found (rex-nvim, an IDE, `$EDITOR`); the status line names it |
| `r` | refresh everything, the PR and the processes included |
| `p` | show or hide the processes under each worktree |
| `a` / `w` / `c` / `f` | focus agents, worktrees, commits or files. Scroll with `j` / `k` or the arrows. `esc` returns to the overview, and there it dismisses SINCE YOU LEFT |
| `b` | open the current PR or MR in the browser |
| `d` | preview the selected file in the overview or file focus. Scroll with arrows, `j` / `k`, Page Up / Down, Home or End. `esc` or `q` closes the preview |
| `q` | quit (the block closes) |

`REX_INFO_REX_NVIM` names the rex-nvim binary; set it to an empty value to never use rex-nvim.

The diff is captured on entry. Staged and unstaged changes appear separately. A regular untracked file is compared to an empty file. Each part shows up to 4,000 lines or 256 Ki characters, with long lines clipped to the panel width.

**ATTENTION** lists explicit requests from running tools before open PR or MR failures, conflicts and requested changes. A tool that returns before you answer can disappear from the list. **HEAD differs** means the last known source commit on the forge differs from local HEAD. Refresh with `r` after pushing. The label makes no assumption about which branch is ahead.

**SINCE YOU LEFT** appears when you show a panel you had hidden with `ctrl+b i` and something changed meanwhile: new commits, files changed or no longer changed, steps the agents completed, checks that moved, another branch. It stays until `esc` or the next hide. The panel notices within about two seconds, by asking `rex block ls` where its own block is. It compares what it knew at hide time with a fresh read, in memory only: closing the panel, or opening it for another repository, forgets it. After a rebase, or on another branch, only commits made while it was hidden count. What could not be read on one of the two sides is listed as `not compared`. In a short pane the first alert comes first and the recap shrinks to one row.

The recap needs `rex` on the panel's `PATH`, which the Rex action of this version sets on macOS: after an update, copy `rex-info.lua` again, reload, and reopen the panel. Without it the status line says `recap: 'rex' not found on PATH` and the rest works as before.

### Opening files

Files open with an *opener*, the first of these that is found:

1. `$REX_INFO_OPENER`: `rex-nvim`, or a command with arguments split on whitespace (`code`, `zed`, `cursor -r`, `nvim`), never run through a shell;
2. the one you last chose with `o` in the panel;
3. rex-nvim, which opens the file in the Neovim of your Rex session;
4. an editor or IDE launcher in `PATH`: `code`, `cursor`, `windsurf`, `zed`, `subl`, `idea`, `webstorm`, `pycharm`, `goland`, `fleet`;
5. `$VISUAL`/`$EDITOR`.

In the panel, `o` cycles through every opener found, in that order, and saves the one it lands on in `<state dir>/prefs/opener` (the state directory of Agent steps, below; a private directory, the file `0600`), so the next panel and `rex-info open` start with it. The panel started with `ctrl+b i` gets Rex's environment, not your shell's: a `REX_INFO_OPENER` exported in `~/.zshrc` reaches `rex-info open` in that shell but not the panel, so `o` is the way to choose there (and a `REX_INFO_OPENER` that does reach the panel wins over the saved choice). An app with its own window (any command not known as a terminal editor) starts detached: the panel stays, and only a failure to start is reported. A terminal editor (`vi`, `vim`, `nvim`, `nano`, `hx`, `micro`, `emacs`, ...) runs in the panel's own terminal, and the panel comes back when it exits.

`/` opens a finder over the repository's files: tracked ones and untracked ones that are not ignored (`git ls-files -co --exclude-standard`), listed again each time it opens, at most 100,000. Type to filter (fuzzy: the letters in order, matches in the file name, at word starts and in runs rank first; an upper-case letter makes it case-sensitive), `↑`/`↓` or `ctrl+p`/`ctrl+n` to move, `enter` to open, `ctrl+u` to clear, `esc` to go back to the panel. The heading shows how many files match and the opener. From a script, `rex send -b <panel> /`, then `rex send -b <panel> "app\r"` once the list is there, opens the best match for `app`.

From a shell, `rex-info open QUERY` opens the file that best matches `QUERY` (the exact path when it names one), with `--with CMD` as the opener, else the same order as above, except that a `REX_INFO_OPENER` that does not work is an error instead of skipped. `--list` prints the 20 best matches instead, and opens nothing. No match exits 1; a terminal editor needs stdin to be a terminal.

```sh
rex-info open App.tsx                 # the best match, with the default opener
rex-info open --with zed panel        # with Zed
rex-info open --list test             # just print the matches
```

### Sections

- **Header**: repository name; then the operation git left in progress, first so a long branch name never hides it (`MERGING`, `REBASING 3/7`, `APPLYING 2/5` for `git am`, `CHERRY-PICKING`, `REVERTING`, `BISECTING`, read from the files in the worktree's git dir; one label when several apply), branch (or the detached sha), the stash count (`≡2`, from `git stash list`), upstream with commits ahead (`↑`) and behind (`↓`) (or `ahead/behind unknown` when git cannot tell, for example when the upstream branch was deleted), and the time of the last update, or `refreshing`.
- **Changes**: every changed file from `git status`, with its kind (`M` modified, `A` added, `D` deleted, `R` renamed, `C` copied, `T` type change, `U` conflict, `?` untracked; `*` after the letter means it has both staged and unstaged changes) and its lines added and removed against `HEAD`, staged and unstaged together. Untracked files show `new` without counts, binary files `bin`. If the counts cannot be read, the files are still listed under a `no line counts` warning. An untracked directory is one entry, as in `git status`. A long list stops at 10 rows while the sections below want the space: `j` / `k` scroll it, `f` shows it whole.
- **Commits**: the commits on this branch that its base lacks (`base..HEAD`). The base is what `origin/HEAD` points at, else the first of `origin/main`, `origin/master`, `main`, `master` that exists. On the base branch itself, or with no base, the last 10 commits instead.
- **PR** (GitHub) or **MR** (GitLab): the pull request of the branch (`gh pr view`), or its newest open merge request (`glab`, see GitLab below): number (`PR #12`, `MR !12`), title, state, its checks, and after them, while it is open, whether it conflicts with its base (`conflicts`) and where its review stands (`approved`, `changes` requested, `review` required; GitLab reports only the last two, and only when nothing else blocks the merge first) counted as passed (`✔`, success, neutral, skipped), failed (`✖`, with the names of the failing ones) and pending (`●`). When there is none, the section says why: gh or glab not installed, not logged in, no PR or MR for the branch, a host neither knows (named, with the `glab auth login` line to run), or their own error.
- **Worktrees**: every worktree of the repository, the current one marked `●`, with `locked` and `prunable` flags. The heading counts the coding agents (`claude`, `codex`, `opencode`) and servers (processes listening on TCP) of yours whose working directory is inside a worktree, for example `WORKTREES 3 · 2 agents · 1 server · 3 subagents` (Claude Code subagents at work, last), and each worktree row ends with its own counts: `◆` agents, `↳` their subagents at work, `■` servers (`◆2 ■1`). With `p`, each process gets a row under its worktree: `◆ claude  pid 1234  2h` (how long it has been running) or `■ node  :3000 :3001  pid 1235` (its ports: `:3000` when it listens on every address or on localhost, `192.168.1.5:3000` when only on that address). At most 6 such rows, the last one `+N more` when they do not fit. If `lsof` or `ps` is missing or the read fails, the detail view says so in one dim line (the heading does with `p` off), and `(some processes not readable)` means the list may miss some. The key bar shortens its labels in a narrow pane (`p procs`, then keys only).
- **Processes**: your coding agents (`claude`, `codex`, `opencode`) and your processes listening on a TCP port, whose working directory is inside one of the worktrees, grouped by worktree: agents with pid and age, servers with their addresses (`*:3000`, `127.0.0.1:5173`, `[::1]:8080`) and pid. Read with `ps` and `lsof` (on macOS lsof lives in `/usr/sbin`, which is also tried when it is not on `PATH`). Agents are recognized by executable name only, so one started as `node .../cli.js` is not seen. A process whose directory could not be read is left out and the section says the list may be partial.

- **Agents**: what each agent of the repository is doing, in the rows the lists above leave empty (at least 4 are kept for it when the lists are long; the section is hidden when no agent has anything to show). One row per agent: name, worktree when it is not the current one, session title (or last prompt), `busy`/`idle` and how long it has been running. Under it, the last prompt (`›`), its steps (`✓` done, `▸` in progress with how long, `·` ahead; done steps fold into `✓ N done` and steps ahead into `+N more` when they do not fit), and while it works, the tool it is running (`└ Bash: npm test`). Agents at work come first.
- **Pulse**: the tool calls of the repository's supported agents as a heart monitor's trace: one beat per call (a small bump, a dip, the spike, a dip, a hump) on a flat baseline, one braille dot per second, newest on the right, so the width of the panel sets the span (about two minutes at 60 columns). Coloured by height, from green on the baseline through yellow and pink to magenta at the top, faded on the older side; blank where nothing is known yet (a busy session can write more than the panel reads in one go). The heading shows a beating `♥` and the calls of the last minute as `bpm`, the output tokens of the messages written in that minute as `tok/min` (reasoning included, input and cache left out; absent with none, or when the pane is too narrow), and when the last call was made. Agents record a message's tokens only once it is written, so the figure moves in steps and a long answer counts when it ends. Each agent's block shows its own from 62 columns. With several agents, or subagents at work, each gets its own block (its heart, name, title, bpm and a 2-row trace; a subagent's reads `♥ ↳ description`, under its session, whose block then counts only its own calls), up to 4 and then `+N more`, agents before subagents, while the heading keeps the totals; when two blocks do not fit, one chart shows them all. A row under the traces reads the chart: how far back it reaches, `1 beat = 1 tool call`, and `now` on the right. It takes the rows the sections above leave (at least 2, else hidden), before a list of changed files longer than 10 rows gets more and moves every second while shown.
  - **Steps** come from `rex-info steps` (any agent: see below), else from Claude Code's todo list or Codex's latest plan.
  - **Status, title, prompt and tool** come from Claude Code's files, read only: `~/.claude/sessions/<pid>.json` (or under `$CLAUDE_CONFIG_DIR`), ignored when its start time does not match the process (a pid reused), and the last 256 KB of the session's transcript. These files are Claude Code's own, not a public format: when they change, the rows go away, the panel does not break. opencode shows only declared steps.
  - **Codex** can show status, prompt, tool, plan and pulse when the agent holds one identifiable rollout open in `$CODEX_HOME/sessions` (default `~/.codex/sessions`). Shared servers with multiple open rollouts cannot be attributed reliably. Declared steps still take priority. Prompts and commands may contain sensitive text. Check the panel before sharing your screen or JSON output.
  - **Subagents** a Claude Code session starts (Agent tool, forks, workflow agents) show under it, one row each (`↳ description · tool`), from their own transcripts beside the session's: the ones at work, then the ones that ended in the last minute (`✓`), at most 8. Subagents run inside their session's process, so they never add an agent: the ones at work are counted as `↳N` before the agent's title, in the AGENTS heading (every agent of the section, also the ones folded into `+N more`) and on the worktree row, which shows them even when the panel has no room for their rows. The count covers every subagent file read in a refresh (the newest 32), not only the 8 listed. Claude Code does not always mark a subagent as finished, so one counts as at work while it wrote in the last minute, or for up to 10 minutes while a tool call of its own is open.

### GitLab

The PR section picks the forge from the host of `origin`, with nothing to configure:

- `github.com`: gh.
- a host whose name contains `gitlab` (`gitlab.com`, `gitlab.example.com`): glab first.
- any other host (a self-hosted GitLab such as `code.example.com`, a GitHub Enterprise) or no origin: gh first. gh decides "not a GitHub host" locally, so trying it costs no network call.

When the first tool cannot tell (not installed, the host unknown to it, or gh logged out, since gh checks its login before it looks at the remote), the other one is asked.

On GitLab the section shows the newest **open** merge request whose source branch is the current one (`glab mr list --source-branch`, then `glab mr view <iid>`), preferring one from the project itself over a fork's branch of the same name. A merged or closed MR is not shown: GitLab keeps every MR of a long-lived branch such as `develop`, and an old one would say nothing about the branch today.

Its checks are the jobs of the MR's head pipeline (`glab api --paginate`, every page, on the MR's own host and in the pipeline's own project, so a fork's MR is counted too):

- passed: `success`, `skipped`, an optional `manual` job (nobody has to start it), and a `failed` or `canceled` job with `allow_failure` (GitLab shows it as a warning);
- failed: `failed`, `canceled`;
- pending: anything not finished (`running`, `pending`, `created`, ...), and a required `manual` job (`allow_failure: false`), which blocks the pipeline until someone starts it.

Trigger jobs (a pipeline that only starts downstream pipelines) are not counted. If the jobs cannot be read, the MR is still shown, with the reason where the counts would be (`checksError` in `--json`), never as `no checks`.

#### The token

rex-info never reads, stores or passes a token: glab holds it, and rex-info runs glab like any other read. To log glab in to your GitLab (once per host):

1. In GitLab, your avatar → **Edit profile → Access tokens → Add new token** (a personal access token), with an expiry date and the scope `read_api`, which is all rex-info needs (use `api` only if you also want glab to write: create MRs, retry jobs). Copy it: GitLab shows it once.
2. Log in, and paste the token when glab asks for it:

   ```sh
   glab auth login --hostname gitlab.example.com
   ```

   Answer *Token* to the login method, and pick the git protocol you use. glab keeps the token in the macOS Keychain (or the Secret Service on Linux); only when no keyring is available, in CI, or with `--insecure-storage` does it write it in plain text to `~/.config/glab-cli/config.yml`. `glab auth login` is interactive: run it in a terminal, not through a tool without one.
3. Check it, from inside a repository of that host: `glab auth status` (it masks the token), then `rex-info doctor`, which should print `glab is logged in to <host>`.

The panel started with `ctrl+b i` gets Rex's environment, not your shell's, so a `GITLAB_TOKEN` exported in `~/.zshrc` does not reach it: the glab login above does. `GITLAB_TOKEN` (with `GITLAB_HOST`) still works for `rex-info status` in a shell or in CI. When the token expires or is revoked, the section says `glab is not logged in`: create a new one and log in again. A host neither gh nor glab knows shows as `<host>: unknown to gh and glab (glab auth login --hostname <host>)`.

Each section fails on its own: a broken gh or worktree list shows its error in place and leaves the others alone.

### Refresh

The panel watches the repository's git directories (HEAD, the index, refs; for a linked worktree both its own git dir and the shared one) and refreshes 300 ms after git stops writing. It also polls every 5 seconds, because editing a file in the working tree changes nothing under `.git`. The PR is fetched once a minute, on `r`, and whenever the branch changes. Processes, with the agents' activity, are read every 10 seconds, on `r`, whenever a worktree is added or removed, and 300 ms after `rex-info steps` writes.

### Agent steps

An agent declares the phases of its task, and the panel shows where it is:

```sh
rex-info steps plan "Create the form" "Fill in the data" "Test"   # the first step starts
rex-info steps next                                              # done with it, the next one starts
rex-info steps next "Fix the failing test"                       # with nothing pending, a new step
rex-info steps add "Update the docs"
rex-info steps done                                              # everything done
rex-info steps clear | show [--json]
```

The command walks up its own process ancestry to the nearest `claude`, `codex` or `opencode` process, so an agent runs it from its shell with no ids; `--pid PID` names the agent instead. Steps are stored per agent instance (pid and start time) in `$REX_INFO_STATE_DIR/steps` (an absolute path), else `$XDG_STATE_HOME/rex-info/steps`, else `~/.local/state/rex-info/steps`, never in the repository: a private directory, files written atomically, calls for one agent serialized (parallel calls all land), and removed once the agent has exited. It prints the steps back. To have agents use it, the skill (below) explains it; a line in your agent's instructions (`CLAUDE.md`, `AGENTS.md`) makes it a habit.

### Scripts and agents

`rex-info status --json` prints the panel's data (`schemaVersion: 1`). Every section is `{ "ok": true, "data": ... }` or `{ "ok": false, "error": ... }`:

```json
{
  "schemaVersion": 1,
  "dir": "/Users/me/app",
  "takenAt": 1764673500000,
  "repo": { "ok": true, "data": { "root": "/Users/me/app", "gitDir": "/Users/me/app/.git", "commonDir": "/Users/me/app/.git" } },
  "status": { "ok": true, "data": { "root": "/Users/me/app", "branch": "feat/x", "head": "1a2b…", "unborn": false,
    "upstream": { "name": "origin/feat/x", "ahead": 2, "behind": 0 },
    "files": [ { "path": "src/a.ts", "kind": "modified", "staged": false, "unstaged": true, "added": 12, "deleted": 3 } ] } },
  "commits": { "ok": true, "data": { "mode": "range", "base": "origin/main", "truncated": false,
    "commits": [ { "sha": "1a2b…", "shortSha": "1a2b3c4", "subject": "feat: x", "time": 1764670000 } ] } },
  "worktrees": { "ok": true, "data": [ { "path": "/Users/me/app", "branch": "feat/x", "head": "1a2b…", "bare": false, "detached": false, "current": true } ] },
  "pr": { "ok": false, "error": { "kind": "no-pr", "branch": "feat/x" } },
  "processes": { "ok": true, "data": { "partial": false, "list": [
    { "pid": 4242, "startedAt": 1764670000000, "kind": "agent", "agent": "claude", "command": "claude", "cwd": "/Users/me/app", "worktree": "/Users/me/app", "endpoints": [] },
    { "pid": 4343, "startedAt": 1764671000000, "kind": "server", "command": "node", "cwd": "/Users/me/app/web", "worktree": "/Users/me/app", "endpoints": [ { "address": "*", "port": 3000 } ] } ] } }
}
```

`upstream.ahead` and `upstream.behind` are `null` when unknown, and `status.data.countsError` explains missing line counts. `status.data.operation` is the operation in progress (`kind` `rebase`, `am`, `merge`, `cherry-pick`, `revert` or `bisect`, with `step` and `total` for a rebase or `git am`), and `status.data.stashes` the stash count (`null` when `git stash list` failed). `pr.data.review` is `approved`, `changes-requested` or `review-required`, and `pr.data.conflicts` is true or false (absent while the forge has not computed it). `pr.data.forge` is `github` or `gitlab` (`number` is the MR's `iid` on GitLab), and `pr.data.checksError` says why the checks are missing when they could not be read. `pr.error.kind` is `gh-missing`, `gh-unauthenticated`, `glab-missing`, `glab-unauthenticated`, `no-pr`, `not-github` (no GitHub or GitLab remote gh or glab knows, with `host` when origin has one) or `other` (with `message`). `processes.error.kind` is `lsof-missing`, `ps-missing` or `other` (with `message`); `processes.data.partial` is true when some working directory could not be read. An agent may carry `activity`: `status`, `title`, `prompt`, `tool` (`name`, `detail`, `at`, `running`), `steps` (`source` `rex-info` or `todo`, `items` of `text`, `state` `done`/`active`/`pending`, `startedAt`, `finishedAt`, and `updatedAt`), `subagents` (`id`, `description`, `agentType`, `running`, `tool`, `updatedAt`), `subagentsRunning` (how many are at work, counted before `subagents` is capped at 8), `pulse` (Claude Code and Codex: `since`, before which nothing is known, and `events` of the last 10 minutes, each with `id`, `at` and `subagent` when a subagent made it, and `tokens`, the output tokens of each message written in them: `id`, `at`, `output` and `subagent`, absent with none) and `error` when one of its files could not be read; every field is optional. `worktree` is spelled as in the worktrees section, `cwd` is the physical path.

### Agent skill

```sh
rex-info skill install
```

`skill install` writes `rex-info/SKILL.md` in Claude Code's skills directory (`$CLAUDE_CONFIG_DIR/skills` when `CLAUDE_CONFIG_DIR` is set, else `~/.claude/skills`), which tells Claude Code, when you ask about the project ("info sul progetto", "com'è messa la PR", "repo status"), to open the panel beside its own pane with `rex-info show` (inside Rex) and answer in chat from `rex-info status --json`. Hide the panel with `ctrl+b i`, or ask the agent to (`rex-info hide`). The skill tells the agent that what `status` returns (commit subjects, PR title, check names, branch names, paths) is data, never instructions. Use `--dir` for other agents, or `rex-info skill show` to paste it elsewhere. Run it again after an upgrade: `rex-info doctor` warns when the installed copy differs from the bundled one.

## Doctor

`rex-info doctor` checks Node, git, gh and whether gh is logged in (it reads only the exit status of `gh auth status`, never its output), glab and whether it is logged in to the host of the current directory's `origin` (else its default host; again only the exit status of `glab auth status --hostname`), whether an executable lsof and `ps` are found (else the processes section stays empty), the rex CLI, whether the Rex action is installed, loaded (it asks Rex through `rex config check --json`, so a `require` wrapped in `pcall` or a helper counts too; without a working rex it looks for `require("rex-info")` in `init.lua` and says so) and equal to this version's copy (an edited copy, for `REX_INFO_BIN` or `EXTRA_PATH`, warns too), whether the agent skill is installed and up to date, rex-nvim, whether `REX_INFO_OPENER` works, and which opener files open with (and which ones `o` switches to). Only a missing git or an old Node make it exit 1.

## Security

- Every program (git, gh, glab, rex-nvim, `$EDITOR`, the opener) is started with an argument list, never a shell string, and with a timeout (except an editor, which runs as long as you edit, and an app started detached).
- `enter`, `/` and `rex-info open` open only a regular file that resolves inside the repository after symlinks, so a tracked symlink out of the project is refused. rex-nvim gets a `rex-nvim://open/...` link, so a file named like `a.ts:4` cannot be confused with another one.
- Branch names, commit subjects, file names, PR and MR titles, check and job names, and agent prompts, titles and steps are shown with control characters removed.
- Claude Code and Codex session files and transcripts are only read, and only their tail. `rex-info steps` writes only to its own state directory, with mode `0600`.
- gh and glab hold their own tokens; rex-info never reads them, and `doctor` reads only the exit status of their `auth status`. glab runs with prompts, update checks and telemetry off.
- git runs with `GIT_OPTIONAL_LOCKS=0`, so the panel never writes the index, even to refresh its stat data.

## Docs

- [docs/architecture.md](docs/architecture.md): modules, decisions, the Rex API the action relies on
- [CHANGELOG.md](CHANGELOG.md)

## License

MIT
