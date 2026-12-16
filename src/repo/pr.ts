import { execRunner, type ExecOptions, type ExecResult, type Runner } from '../core/exec.js';
import type { CheckSummary, PrError, PullRequest, Section } from '../core/types.js';

/** gh talks to the network: give it longer than git. */
export const GH_TIMEOUT_MS = 20_000;

export const PR_FIELDS = 'number,title,state,url,isDraft,statusCheckRollup,reviewDecision,mergeable,headRefOid';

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

/** gh's `reviewDecision`; an empty one means no review is required. */
const REVIEW: Record<string, NonNullable<PullRequest['review']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  REVIEW_REQUIRED: 'review-required',
};

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Both forges can omit the source commit. Ignore invalid values and abbreviated IDs. */
export function sourceHead(value: unknown): Pick<PullRequest, 'headSha'> {
  return typeof value === 'string' && FULL_SHA.test(value) ? { headSha: value.toLowerCase() } : {};
}

/** A mismatch alone cannot distinguish local commits from a remote update or rebase. */
export function prHeadMismatch(pr: PullRequest, localHead: string | undefined): boolean {
  return pr.state === 'OPEN' && !!pr.headSha && !!localHead && FULL_SHA.test(localHead) && pr.headSha !== localHead.toLowerCase();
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
    ...sourceHead(raw.headRefOid),
    checks: summarizeChecks(raw.statusCheckRollup),
    ...(REVIEW[String(raw.reviewDecision)] ? { review: REVIEW[String(raw.reviewDecision)] } : {}),
    // MERGEABLE or CONFLICTING; UNKNOWN while GitHub computes it, which says nothing.
    ...(raw.mergeable === 'CONFLICTING' || raw.mergeable === 'MERGEABLE' ? { conflicts: raw.mergeable === 'CONFLICTING' } : {}),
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

/** Branch names `gh pr view` would take for a PR number: gh strips a leading `#` and reads a signed integer. */
const NUMERIC_BRANCH = /^#?[+-]?[0-9]+$/;

/** What `gh pr list --head` needs to say to pick a PR. */
const HEAD_FIELDS = 'number,state,isCrossRepository';

/**
 * The number of the PR to show for a head branch, from `gh pr list --head
 * --state all` (newest first), or undefined when there is none. An open PR
 * before a closed or merged one, and within each, one from this repository
 * before a fork's branch of the same name (the checkout is of this
 * repository). Close to what `gh pr view <branch>` picks, not identical:
 * gh also skips closed history when the head is the default branch.
 */
export function pickHeadPr(json: string): number | undefined {
  const list = JSON.parse(json) as unknown;
  if (!Array.isArray(list)) throw new Error('unexpected output from gh pr list');
  const prs = (list as Array<Record<string, unknown> | null>).filter((p): p is Record<string, unknown> => typeof p?.number === 'number');
  const rank = (p: Record<string, unknown>): number => (p.state === 'OPEN' ? 0 : 2) + (p.isCrossRepository === true ? 1 : 0);
  // A stable sort keeps gh's newest-first order within each rank.
  const best = [...prs].sort((a, b) => rank(a) - rank(b))[0];
  return best?.number as number | undefined;
}

/**
 * A branch named like a PR number: picked by head with `gh pr list`, then read
 * by number with `gh pr view`, which, unlike the list, pages through every
 * check.
 */
async function readPrByHead(branch: string, opts: ExecOptions, runner: Runner): Promise<Section<PullRequest, PrError>> {
  const list = await runner('gh', ['pr', 'list', `--head=${branch}`, '--state', 'all', '--limit', '50', '--json', HEAD_FIELDS], opts);
  if (list.code !== 0 || list.error) return { ok: false, error: classifyGhFailure(list, branch) };
  let number: number | undefined;
  try {
    number = pickHeadPr(list.stdout);
  } catch (e) {
    return { ok: false, error: { kind: 'other', message: `cannot read gh output: ${(e as Error).message}` } };
  }
  if (number === undefined) return { ok: false, error: { kind: 'no-pr', branch } };
  const r = await runner('gh', ['pr', 'view', String(number), '--json', PR_FIELDS], opts);
  if (r.code !== 0 || r.error) return { ok: false, error: classifyGhFailure(r, branch) };
  try {
    return { ok: true, data: parsePr(r.stdout) };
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
