import type { GitInfo } from '../snapshot.js';
import type { ChangedFile, PrError, PullRequest, Section } from '../types.js';

/**
 * The path the cursor is on. The cursor is anchored to the path, not the
 * index, because every refresh rebuilds the list: a file staged or fixed
 * above the cursor must not move it to a different file. When the selected
 * file is gone, the cursor falls back to the first one.
 */
export function resolveSelection(files: readonly ChangedFile[], selected: string | undefined): number | undefined {
  if (files.length === 0) return undefined;
  const at = selected === undefined ? -1 : files.findIndex((f) => f.path === selected);
  return at === -1 ? 0 : at;
}

/** The path the cursor lands on after moving by `delta`, stopping at both ends. */
export function moveSelection(files: readonly ChangedFile[], selected: string | undefined, delta: number): string | undefined {
  const current = resolveSelection(files, selected);
  if (current === undefined) return undefined;
  return files[Math.max(0, Math.min(files.length - 1, current + delta))]!.path;
}

/**
 * First visible row for a viewport of `limit` rows that keeps `selected`
 * centered: stateless, so a refresh that reorders rows never leaves the
 * cursor off screen (the rex-scry and rex-usage pattern).
 */
export function viewportStart(total: number, limit: number, selected: number | undefined): number {
  if (selected === undefined || total <= limit) return 0;
  return Math.max(0, Math.min(total - limit, selected - Math.floor(limit / 2)));
}

/** Rows each list gets. Headings, the header and the key bar are counted separately. */
export interface Budget {
  files: number;
  commits: number;
  worktrees: number;
  /** Failing check names shown under the PR. */
  failing: number;
}

/** Rows outside the lists: header (2) and its margin, four section headings, three gaps, the key bar. */
export const FIXED_ROWS = 3 + 4 + 3 + 1;
export const MAX_WORKTREES = 4;
export const MAX_FAILING = 3;
export const MAX_COMMITS = 10;

/**
 * Splits the pane's height between the sections. The PR and worktrees take
 * the few rows they need first; the changed files (the only list you act
 * on) get most of the rest, with a minimum of 3; commits get what the files
 * leave, up to MAX_COMMITS. "more" lines are part of each list's rows.
 */
export function budget(height: number, info: GitInfo | undefined, pr: Section<PullRequest, PrError> | undefined): Budget {
  const files = info?.status.ok ? info.status.data.files.length : 0;
  const commits = info?.commits.ok ? info.commits.data.commits.length : 0;
  const worktrees = info?.worktrees.ok ? info.worktrees.data.length : 0;
  const failingCount = pr?.ok ? pr.data.checks.failing.length : 0;
  // The PR block is 2 rows when there is one (title, state), 1 otherwise; worktrees 1 when there is an error.
  const prRows = pr?.ok ? 2 : 1;
  const failing = Math.min(failingCount, MAX_FAILING);
  const wt = info?.worktrees.ok ? Math.min(worktrees, MAX_WORKTREES) : 1;
  const warning = info?.status.ok && info.status.data.countsError ? 1 : 0;
  const free = Math.max(0, height - FIXED_ROWS - prRows - failing - wt - warning);
  const commitShare = Math.min(commits, MAX_COMMITS, Math.max(2, Math.floor(free * 0.35)));
  // Files first, but never below 3 rows; commits take whatever the files leave.
  const fileRows = Math.min(Math.max(files, 1), Math.max(3, free - commitShare));
  const commitRows = Math.min(commits, MAX_COMMITS, Math.max(1, free - fileRows));
  return { files: fileRows, commits: commitRows, worktrees: wt, failing };
}

/** `12:03:44` in local time. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** The last path segment, for a header that has little room. */
export function baseName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}
