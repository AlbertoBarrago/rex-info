import { execRunner, type Runner } from './exec.js';
import { findRepo, readCommits, readStatus, readWorktrees } from './git.js';
import { readPr } from './pr.js';
import { SCHEMA_VERSION, type PrError, type ProjectInfo, type PullRequest, type Section } from './types.js';

/** Runs one section's reader and turns a thrown error into that section's error state. */
async function section<T>(read: () => Promise<T>): Promise<Section<T>> {
  try {
    return { ok: true, data: await read() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function failed<T>(error: string): Section<T> {
  return { ok: false, error };
}

export type GitInfo = Omit<ProjectInfo, 'pr' | 'processes'>;

/**
 * Everything that comes from git alone: cheap and local, so the panel
 * re-reads it on every change under `.git`. Status, commits and worktrees
 * are read in parallel and fail independently.
 */
export async function gitSnapshot(dir: string, runner: Runner = execRunner, now: () => number = Date.now): Promise<GitInfo> {
  const repo = await section(() => findRepo(dir, runner));
  if (!repo.ok) {
    return { schemaVersion: SCHEMA_VERSION, dir, takenAt: now(), repo, status: failed(repo.error), commits: failed(repo.error), worktrees: failed(repo.error) };
  }
  const [status, worktrees] = await Promise.all([section(() => readStatus(repo.data, runner)), section(() => readWorktrees(repo.data, runner))]);
  const commits = status.ok ? await section(() => readCommits(repo.data, status.data, runner)) : failed<never>(status.error);
  return { schemaVersion: SCHEMA_VERSION, dir, takenAt: now(), repo, status, commits, worktrees };
}

/** The PR section for a git snapshot: needs the branch, and the network. */
export async function prSnapshot(info: GitInfo, runner: Runner = execRunner): Promise<Section<PullRequest, PrError>> {
  if (!info.repo.ok) return { ok: false, error: { kind: 'other', message: info.repo.error } };
  if (!info.status.ok) return { ok: false, error: { kind: 'other', message: info.status.error } };
  return readPr(info.repo.data.root, info.status.data.branch, runner);
}

/** The whole snapshot, as `rex-info status` prints it. */
export async function snapshot(dir: string, opts: { runner?: Runner; pr?: boolean; now?: () => number } = {}): Promise<ProjectInfo> {
  const runner = opts.runner ?? execRunner;
  const info = await gitSnapshot(dir, runner, opts.now);
  const pr: Section<PullRequest, PrError> = opts.pr === false ? { ok: false, error: { kind: 'other', message: 'skipped (--no-pr)' } } : await prSnapshot(info, runner);
  // Placeholder until the processes reader lands (feat/agents-and-servers).
  return { ...info, pr, processes: { ok: false, error: { kind: 'other', message: 'not implemented' } } };
}
