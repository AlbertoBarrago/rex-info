/** Version of the `status --json` output. Bump it on any breaking change. */
export const SCHEMA_VERSION = 1;

/**
 * One section of the snapshot. A failing section carries its error instead of
 * data, so one broken source (gh offline, a corrupt worktree) never hides the
 * others.
 */
export type Section<T, E = string> = { ok: true; data: T } | { ok: false; error: E };

/** Where a repository lives on disk, as `git rev-parse` reports it. */
export interface RepoPaths {
  /** Top of the working tree. */
  root: string;
  /** This worktree's git directory (`.git`, or `.git/worktrees/<name>` for a linked worktree). */
  gitDir: string;
  /** The directory shared by all worktrees (holds `refs`, `packed-refs`). */
  commonDir: string;
}

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'untracked' | 'conflicted';

export interface ChangedFile {
  /** Path relative to the repository root, as git prints it. */
  path: string;
  /** Previous path, for a rename or copy. */
  origPath?: string;
  kind: ChangeKind;
  /** Has changes in the index. */
  staged: boolean;
  /** Has changes in the working tree that are not staged (always true for untracked files). */
  unstaged: boolean;
  /** Lines added against HEAD (staged and unstaged together). Absent for untracked and binary files. */
  added?: number;
  /** Lines deleted against HEAD. Absent for untracked and binary files. */
  deleted?: number;
  binary?: boolean;
}

export interface GitStatus {
  root: string;
  /** Branch name, or undefined on a detached HEAD. */
  branch?: string;
  /** Full sha of HEAD, or undefined before the first commit. */
  head?: string;
  /** True when HEAD points at a branch with no commits yet. */
  unborn: boolean;
  /**
   * `ahead` and `behind` are null when git did not report them (an upstream
   * that is gone, or a count it could not compute): unknown, not zero.
   */
  upstream?: { name: string; ahead: number | null; behind: number | null };
  files: ChangedFile[];
  /** Why the line counts are missing, when `git diff --numstat` failed. The file list is still valid. */
  countsError?: string;
  /** A merge, rebase, cherry-pick, revert, `git am` or bisect left in progress in this worktree. */
  operation?: GitOperation;
  /** How many stash entries the repository holds; null when `git stash list` failed (unknown, not zero). */
  stashes?: number | null;
}

/**
 * An operation git stopped in the middle of, read from the marker files it
 * leaves in the worktree's git dir. `step` and `total` are set for a rebase
 * or `git am` (`3/7`: on the third of seven steps; a rebase counts every
 * todo command, `exec` and `break` included).
 */
export interface GitOperation {
  kind: 'rebase' | 'am' | 'merge' | 'cherry-pick' | 'revert' | 'bisect';
  step?: number;
  total?: number;
}

export interface Commit {
  sha: string;
  shortSha: string;
  subject: string;
  /** Committer date, seconds since the epoch. */
  time: number;
}

export interface Commits {
  /**
   * `range`: the commits on this branch that the base lacks (`base..HEAD`).
   * `recent`: the last commits of HEAD, because the branch is the base itself or no base was found.
   */
  mode: 'range' | 'recent';
  base?: string;
  commits: Commit[];
  /** More commits exist than were listed. */
  truncated: boolean;
}

export interface Worktree {
  path: string;
  /** Branch name without `refs/heads/`, or undefined when detached or bare. */
  branch?: string;
  head?: string;
  bare: boolean;
  detached: boolean;
  current: boolean;
  locked?: string;
  prunable?: string;
}

export interface CheckSummary {
  pass: number;
  fail: number;
  pending: number;
  /** Names of the failing checks (GitLab: jobs), in the order gh or glab reported them. */
  failing: string[];
}

/** Where the pull request lives: GitHub (read with gh) or GitLab (a merge request, read with glab). */
export type Forge = 'github' | 'gitlab';

/** A GitHub pull request or a GitLab merge request, in the same shape. */
export interface PullRequest {
  forge: Forge;
  /** The PR number, or the merge request's `iid` (`!12`) on GitLab. */
  number: number;
  title: string;
  /** `OPEN`, `CLOSED` or `MERGED`. */
  state: string;
  url: string;
  isDraft: boolean;
  /** Full source branch commit SHA at the last forge refresh, when available. */
  headSha?: string;
  checks: CheckSummary;
  /** Why the checks could not be read (GitLab: the pipeline's jobs). `checks` is then empty, not "no checks". */
  checksError?: string;
  /**
   * Where the review stands, when the forge says: GitHub's `reviewDecision`;
   * GitLab's `detailed_merge_status` (`not_approved`, `requested_changes`),
   * which never says `approved`. Absent when no review is required or unknown.
   */
  review?: 'approved' | 'changes-requested' | 'review-required';
  /** True when the branch conflicts with its base; absent while the forge has not computed it. */
  conflicts?: boolean;
}

/** Why the PR section has no PR to show. Each case is shown differently. */
export type PrError =
  | { kind: 'gh-missing' }
  | { kind: 'gh-unauthenticated' }
  | { kind: 'no-pr'; branch?: string }
  | { kind: 'glab-missing' }
  | { kind: 'glab-unauthenticated' }
  /** No GitHub or GitLab remote that gh or glab knows; `host` is origin's host when there is one. */
  | { kind: 'not-github'; host?: string }
  | { kind: 'other'; message: string };

/** The coding agents recognized by their executable name. Best effort: one run through `node` is not seen. */
export type AgentName = 'claude' | 'codex' | 'opencode';

/** A TCP socket in LISTEN state, as lsof names it: `127.0.0.1`, `::1`, `*` (any address). */
export interface Endpoint {
  address: string;
  port: number;
}

/**
 * What tells one process instance from a later one that reuses its pid:
 * `stop` acts only when both still match.
 */
export interface ProcessIdentity {
  pid: number;
  /** Start time, milliseconds since the epoch (from `ps -o lstart`, so whole seconds). */
  startedAt: number;
}

/** A process of this user whose working directory is inside one of the repository's worktrees. */
export interface RunningProcess extends ProcessIdentity {
  /** `agent` when its executable is a known agent (even if it also listens), else `server`. */
  kind: 'agent' | 'server';
  /** Set when kind is `agent`. */
  agent?: AgentName;
  /** Executable name (basename of `ps -o comm`). */
  command: string;
  /** Physical working directory. */
  cwd: string;
  /** The worktree it belongs to: the deepest one containing `cwd`, as `Worktree.path` spells it. */
  worktree: string;
  /** Listening TCP sockets, deduplicated; empty for an agent that does not listen. */
  endpoints: Endpoint[];
  /**
   * Agent processes merged into this one (a wrapper's same-name children in
   * the same worktree). Their activity is this agent's activity: Claude
   * Code's session file or declared steps may belong to the child.
   */
  merged?: ProcessIdentity[];
  /** What an agent is doing, when anything about it could be read. Never set on a server. */
  activity?: AgentActivity;
}

/** `done` steps are behind, one `active` step at most is in progress, `pending` ones are ahead. */
export type StepState = 'done' | 'active' | 'pending';

export interface Step {
  text: string;
  state: StepState;
  /** When the step became active, milliseconds since the epoch. */
  startedAt?: number;
  /** When it was marked done. */
  finishedAt?: number;
}

/**
 * An agent's work plan. `rex-info`: declared by the agent itself with
 * `rex-info steps`. `todo`: a native todo list or plan, read from the agent's
 * transcript, used only when the agent declared nothing.
 */
export interface AgentSteps {
  source: 'rex-info' | 'todo';
  items: Step[];
  /** Last change, milliseconds since the epoch. */
  updatedAt: number;
}

/** The tool call an agent made last. */
export interface AgentTool {
  /** Tool name as the agent calls it (`Bash`, `Edit`, ...). */
  name: string;
  /** A short hint of what it acts on: a command's description, a file name, a pattern. */
  detail?: string;
  /** When the call was made, milliseconds since the epoch. */
  at: number;
  /** No result recorded for it yet. */
  running: boolean;
}

/**
 * What an agent is doing. Best effort: every field is optional, because
 * each comes from a different file and session formats vary by agent.
 */
export interface AgentActivity {
  /** `busy` while it works, `idle` while it waits for the user (Claude Code's own words). */
  status?: string;
  /** The session's title, as Claude Code names it. */
  title?: string;
  /** The user's last prompt. */
  prompt?: string;
  tool?: AgentTool;
  steps?: AgentSteps;
  /**
   * Claude Code subagents (Agent tool, forks, workflow agents) of this
   * session: the ones at work, then the ones that ended in the last minute,
   * newest first. Additive: schema version 1 still holds.
   */
  subagents?: Subagent[];
  /**
   * How many of the session's subagents are at work, counted before
   * `subagents` is capped (at most as many as the reader opens per refresh).
   * Absent when none is. Additive: schema version 1 still holds.
   */
  subagentsRunning?: number;
  /**
   * The tool calls of the last minutes, for the panel's pulse chart, and
   * their output tokens. Claude Code and Codex. Additive: schema version 1 still holds.
   */
  pulse?: AgentPulse;
  /** Why some of the activity could not be read (a file present but unreadable or malformed). */
  error?: string;
}

/** One tool call, as the pulse chart counts it. */
export interface PulseEvent {
  /** The call's id in the transcript (`toolu_...`), prefixed with the subagent's id for a subagent's call. */
  id: string;
  /** When the call was made, milliseconds since the epoch. */
  at: number;
  /** Made by one of the session's subagents, not the session itself. */
  subagent?: boolean;
}

/**
 * Tool calls made since `since`. Before `since` nothing is known: the
 * transcript tail read did not reach that far back (a busy session can
 * write more than the tail in a few minutes). Calls of subagents are best
 * effort: `since` does not account for their tails, and only recent files are read.
 */
export interface AgentPulse {
  since: number;
  events: PulseEvent[];
  /** The output tokens of the messages written since `since`. Absent when none is known. Additive: schema version 1 still holds. */
  tokens?: TokenEvent[];
}

/**
 * The output tokens of one model message (reasoning included, input and
 * cache never), known only once the message is written: there is no live
 * rate in the agents' files.
 */
export interface TokenEvent {
  /** Stable across reads, prefixed with the subagent's id for a subagent's message. */
  id: string;
  /** When the message was written, milliseconds since the epoch. */
  at: number;
  output: number;
  /** Written by one of the session's subagents, not the session itself. */
  subagent?: boolean;
}

/** A subagent a Claude Code session started, read from its own transcript under the session's directory. */
export interface Subagent {
  /** Claude Code's agent id (the `agent-<id>` file name). */
  id: string;
  /** The short description the session gave it, else its type. */
  description?: string;
  /** `general-purpose`, `Explore`, `fork`, `workflow-subagent`, ... */
  agentType?: string;
  /** Still at work, as far as its files tell (see D14 in docs/architecture.md). */
  running: boolean;
  /** Its latest tool call. */
  tool?: AgentTool;
  /** Last write to its transcript, milliseconds since the epoch. */
  updatedAt: number;
}

export interface Processes {
  /** Agents first, then servers; each group by worktree, then pid. */
  list: RunningProcess[];
  /**
   * True when some candidate's working directory could not be read
   * (permissions, or it exited between the calls): the list may miss processes.
   */
  partial: boolean;
}

/** Why the processes section is empty. */
export type ProcessesError = { kind: 'lsof-missing' } | { kind: 'ps-missing' } | { kind: 'other'; message: string };

export interface ProjectInfo {
  schemaVersion: typeof SCHEMA_VERSION;
  /** The directory the snapshot was asked for. */
  dir: string;
  /** Milliseconds since the epoch. */
  takenAt: number;
  repo: Section<RepoPaths>;
  status: Section<GitStatus>;
  commits: Section<Commits>;
  worktrees: Section<Worktree[]>;
  pr: Section<PullRequest, PrError>;
  /** Agents and servers running in the worktrees. Additive: schema version 1 still holds. */
  processes: Section<Processes, ProcessesError>;
}
