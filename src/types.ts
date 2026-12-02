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
  /** Names of the failing checks, in the order gh reported them. */
  failing: string[];
}

export interface PullRequest {
  number: number;
  title: string;
  /** `OPEN`, `CLOSED` or `MERGED`. */
  state: string;
  url: string;
  isDraft: boolean;
  checks: CheckSummary;
}

/** Why the PR section has no PR to show. Each case is shown differently. */
export type PrError =
  | { kind: 'gh-missing' }
  | { kind: 'gh-unauthenticated' }
  | { kind: 'no-pr'; branch?: string }
  | { kind: 'not-github' }
  | { kind: 'other'; message: string };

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
}
