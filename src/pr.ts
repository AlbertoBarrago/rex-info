import { execRunner, type ExecOptions, type ExecResult, type Runner } from './exec.js';
import type { CheckSummary, PrError, PullRequest, Section } from './types.js';

/** gh talks to the network: give it longer than git. */
export const GH_TIMEOUT_MS = 20_000;

export const PR_FIELDS = 'number,title,state,url,isDraft,statusCheckRollup';

/** gh must never wait for input or print update notices into our output. */
function ghEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', LC_ALL: 'C' };
}

/** CheckRun conclusions (GitHub Actions and apps) that count as passed. */
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** CheckRun conclusions and StatusContext states that count as failed. */
const FAILED = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

/**
 * Counts the entries of gh's `statusCheckRollup`. It mixes two shapes:
 * CheckRun (`name`, `status`, `conclusion`) and the older commit
 * StatusContext (`context`, `state`). Anything not finished, or finished
 * with a result that is neither a pass nor a failure (`STALE`), is pending.
 */
export function summarizeChecks(rollup: unknown): CheckSummary {
  const summary: CheckSummary = { pass: 0, fail: 0, pending: 0, failing: [] };
  if (!Array.isArray(rollup)) return summary;
  for (const item of rollup as Array<Record<string, unknown>>) {
    if (typeof item !== 'object' || item === null) continue;
    const isStatus = item.__typename === 'StatusContext' || (item.state !== undefined && item.status === undefined);
    const name = String((isStatus ? item.context : item.name) ?? item.name ?? item.context ?? '?');
    let result: string;
    if (isStatus) result = String(item.state ?? '');
    else result = item.status === 'COMPLETED' ? String(item.conclusion ?? '') : 'PENDING';
    if (PASSED.has(result)) summary.pass++;
    else if (FAILED.has(result)) {
      summary.fail++;
      summary.failing.push(name);
    } else summary.pending++;
  }
  return summary;
}

/** Turns `gh pr view --json` output into a PullRequest, or throws on unexpected JSON. */
export function parsePr(json: string): PullRequest {
  const raw = JSON.parse(json) as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || typeof raw.number !== 'number') {
    throw new Error('unexpected output from gh pr view');
  }
  return {
    forge: 'github',
    number: raw.number,
    title: String(raw.title ?? ''),
    state: String(raw.state ?? ''),
    url: String(raw.url ?? ''),
    isDraft: raw.isDraft === true,
    checks: summarizeChecks(raw.statusCheckRollup),
  };
}

/**
 * Sorts a failed gh call into the cases the panel tells apart. gh has no
 * machine-readable error codes, so this matches its (English, `LC_ALL=C`)
 * messages; anything unrecognised is shown as is.
 */
export function classifyGhFailure(r: ExecResult, branch: string | undefined): PrError {
  if (r.error?.code === 'ENOENT') return { kind: 'gh-missing' };
  if (r.error) return { kind: 'other', message: r.error.message };
  const err = r.stderr.trim();
  if (/no pull requests found/i.test(err)) return { kind: 'no-pr', ...(branch ? { branch } : {}) };
  // Before the auth check: gh's "no GitHub host" message also suggests `gh auth login`.
  if (/none of the git remotes|no git remotes|could not determine base repo/i.test(err)) return { kind: 'not-github' };
  if (/gh auth login|not logged in|authentication required|bad credentials|HTTP 401/i.test(err)) return { kind: 'gh-unauthenticated' };
  return { kind: 'other', message: err.split('\n')[0] || `gh exited with ${r.code}` };
}

/**
 * The GitHub pull request of the checked-out branch, through gh. The PR
 * section reads it through `readChangeRequest` (`forge.ts`), which picks
 * GitHub or GitLab. Every failure, including a
 * missing gh, becomes an error value: the panel shows it and carries on.
 */
export async function readPr(cwd: string, branch: string | undefined, runner: Runner = execRunner): Promise<Section<PullRequest, PrError>> {
  // On a detached HEAD gh has no branch to look up; say so instead of asking it.
  if (branch === undefined) return { ok: false, error: { kind: 'no-pr' } };
  const opts = { cwd, timeout: GH_TIMEOUT_MS, env: ghEnv() };
  // `gh pr view 42` (or `#42`) means PR number 42, not the branch named `42`: such a branch is
  // looked up by head instead. Every other name cannot be read as anything but a branch (git
  // refuses names starting with `-` or holding `:`), and keeps the plain view.
  if (NUMERIC_BRANCH.test(branch)) return readPrByHead(branch, opts, runner);
  // The branch is named, not left to gh: the PR must match the branch the git snapshot saw,
  // even if a checkout happened since.
  const r = await runner('gh', ['pr', 'view', branch, '--json', PR_FIELDS], opts);
  if (r.code !== 0 || r.error) return { ok: false, error: classifyGhFailure(r, branch) };
  try {
    return { ok: true, data: parsePr(r.stdout) };
  } catch (e) {
    return { ok: false, error: { kind: 'other', message: `cannot read gh output: ${(e as Error).message}` } };
  }
}

/** Branch names `gh pr view` would take for a PR number. */
const NUMERIC_BRANCH = /^#?[0-9]+$/;

/**
 * Picks what `gh pr view <branch>` would show from `gh pr list --head
 * --state all` (newest first): the open PR, else the newest.
 */
export function pickHeadPr(json: string): string | undefined {
  const list = JSON.parse(json) as unknown;
  if (!Array.isArray(list)) throw new Error('unexpected output from gh pr list');
  const prs = list as Array<Record<string, unknown>>;
  const pick = prs.find((p) => p?.state === 'OPEN') ?? prs[0];
  return pick === undefined ? undefined : JSON.stringify(pick);
}

async function readPrByHead(branch: string, opts: ExecOptions, runner: Runner): Promise<Section<PullRequest, PrError>> {
  const r = await runner('gh', ['pr', 'list', `--head=${branch}`, '--state', 'all', '--limit', '20', '--json', PR_FIELDS], opts);
  if (r.code !== 0 || r.error) return { ok: false, error: classifyGhFailure(r, branch) };
  try {
    const pick = pickHeadPr(r.stdout);
    return pick === undefined ? { ok: false, error: { kind: 'no-pr', branch } } : { ok: true, data: parsePr(pick) };
  } catch (e) {
    return { ok: false, error: { kind: 'other', message: `cannot read gh output: ${(e as Error).message}` } };
  }
}

/** How the forge names its change request: `PR #12` on GitHub, `MR !12` on GitLab. */
export function prLabel(pr: PullRequest): { kind: 'PR' | 'MR'; ref: string } {
  return pr.forge === 'gitlab' ? { kind: 'MR', ref: `!${pr.number}` } : { kind: 'PR', ref: `#${pr.number}` };
}

/** One line describing a PR error, shared by the text output and the panel. */
export function describePrError(e: PrError): string {
  switch (e.kind) {
    case 'gh-missing':
      return 'gh is not installed (brew install gh)';
    case 'gh-unauthenticated':
      return 'gh is not logged in (gh auth login)';
    case 'glab-missing':
      return 'glab is not installed (brew install glab)';
    case 'glab-unauthenticated':
      return 'glab is not logged in (glab auth login)';
    case 'no-pr':
      return e.branch ? `no pull request for ${e.branch}` : 'detached HEAD: no branch to look up';
    case 'not-github':
      return e.host ? `${e.host}: unknown to gh and glab (glab auth login --hostname ${e.host})` : 'no GitHub or GitLab remote';
    case 'other':
      return e.message;
  }
}
