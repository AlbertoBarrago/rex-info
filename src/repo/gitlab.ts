import { execRunner, type ExecResult, type Runner } from '../core/exec.js';
import { describePrError, GH_TIMEOUT_MS, sourceHead } from './pr.js';
import type { CheckSummary, PrError, PullRequest, Section } from '../core/types.js';

/** glab talks to the network like gh: the same timeout. */
export const GLAB_TIMEOUT_MS = GH_TIMEOUT_MS;

/** Jobs per API page; `--paginate` reads every page. */
export const JOBS_PER_PAGE = 100;

/**
 * glab must never prompt, check for updates, send telemetry or print skill
 * notices into our output.
 */
function glabEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    GLAB_NO_PROMPT: '1',
    GLAB_CHECK_UPDATE: 'false',
    GLAB_SEND_TELEMETRY: 'false',
    GLAB_NOTIFY_SKILL_UPDATES: 'false',
    NO_COLOR: '1',
    LC_ALL: 'C',
  };
}

/** GitLab merge request states, in the words the panel uses for GitHub. Anything else shows as `UNKNOWN`. */
const STATE: Record<string, string> = { opened: 'OPEN', merged: 'MERGED', closed: 'CLOSED', locked: 'LOCKED' };

/** Job statuses that count as passed. `manual` only when the job is optional (see summarizeJobs). */
const PASSED = new Set(['success', 'skipped']);
/** Job statuses that count as failed, unless the job is allowed to fail. */
const FAILED = new Set(['failed', 'canceled']);

/**
 * Counts a pipeline's jobs (GitLab API `GET /projects/:id/pipelines/:id/jobs`,
 * latest attempt of each), or throws when `jobs` is not a list of jobs.
 *
 * - Passed: `success`, `skipped`, an optional `manual` job (`allow_failure`,
 *   the default for manual jobs outside `rules`: nobody has to start it), and
 *   a `failed` or `canceled` job with `allow_failure` (GitLab shows it as a
 *   warning that does not fail the pipeline).
 * - Failed: `failed`, `canceled`.
 * - Pending: anything not finished (`created`, `pending`, `running`,
 *   `scheduled`, ...), and a required `manual` job, which blocks the
 *   pipeline until someone starts it.
 */
export function summarizeJobs(jobs: unknown): CheckSummary {
  if (!Array.isArray(jobs)) throw new Error('not a list of jobs');
  const summary: CheckSummary = { pass: 0, fail: 0, pending: 0, failing: [] };
  for (const job of jobs as unknown[]) {
    if (typeof job !== 'object' || job === null || typeof (job as Record<string, unknown>).status !== 'string') throw new Error('a job without a status');
    const { status, allow_failure: allowed, name } = job as Record<string, unknown>;
    if (PASSED.has(status as string) || ((FAILED.has(status as string) || status === 'manual') && allowed === true)) summary.pass++;
    else if (FAILED.has(status as string)) {
      summary.fail++;
      summary.failing.push(String(name ?? '?'));
    } else summary.pending++;
  }
  return summary;
}

/**
 * glab's `--paginate --output ndjson`: one JSON value per line, each element
 * of a list on its own line. A line that is itself a list (an empty page
 * printed as `[]`) is spread, so the result is always the flat list.
 */
export function parseNdjson(text: string): unknown[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const value = JSON.parse(line) as unknown;
      return Array.isArray(value) ? (value as unknown[]) : [value];
    });
}

/** The merge request fields the panel needs, and where its head pipeline lives. */
export interface ParsedMr {
  pr: PullRequest;
  /** Project and id of the head pipeline: a fork's MR runs in the fork's project. */
  pipeline?: { projectId: number; id: number };
  /** Set when the MR names a head pipeline that cannot be used (no id or project). */
  pipelineError?: string;
  /** The GitLab host the MR lives on, from its `web_url`, so the jobs call asks the same instance. */
  host?: string;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host || undefined;
  } catch {
    // Not a URL: the jobs call then lets glab resolve the host from the repository, like the MR calls.
    return undefined;
  }
}

/** `detailed_merge_status` values while GitLab is still computing mergeability. */
const CHECKING = new Set(['unchecked', 'checking', 'preparing', 'approvals_syncing']);

/**
 * Review and conflicts from the MR's merge status fields. GitLab names one
 * blocking reason at a time in `detailed_merge_status`, with no "approved"
 * state, so the review is set only when that reason is `not_approved` or
 * `requested_changes`: another blocker (a failing pipeline, open threads)
 * hides it. Conflicts:
 *
 * - `detailed_merge_status` `conflict`: yes;
 * - else `has_conflicts`, only once GitLab has finished checking: not while
 *   `detailed_merge_status` is still `unchecked`, `checking`, `preparing` or
 *   `approvals_syncing`, nor when the deprecated `merge_status` (absent from
 *   glab's JSON, read when present) says a recheck runs; and not with
 *   `commits_status`, where `has_conflicts` is also set for a missing or
 *   empty source branch;
 * - else unknown: absent, never "no conflicts".
 */
function reviewAndConflicts(raw: Record<string, unknown>): Pick<PullRequest, 'review' | 'conflicts'> {
  const detailed = String(raw.detailed_merge_status ?? '');
  const review = detailed === 'not_approved' ? 'review-required' : detailed === 'requested_changes' ? 'changes-requested' : undefined;
  const legacy = raw.merge_status;
  const checked = detailed !== '' && !CHECKING.has(detailed) && detailed !== 'commits_status' && (legacy === undefined || legacy === 'can_be_merged' || legacy === 'cannot_be_merged');
  const conflicts =
    detailed === 'conflict' ? true : checked && typeof raw.has_conflicts === 'boolean' ? raw.has_conflicts : undefined;
  return { ...(review ? { review } : {}), ...(conflicts !== undefined ? { conflicts } : {}) };
}

/** Turns `glab mr view --output json` into a PullRequest with no checks yet, or throws on unexpected JSON. */
export function parseMr(json: string): ParsedMr {
  const raw = JSON.parse(json) as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || typeof raw.iid !== 'number') {
    throw new Error('unexpected output from glab mr view');
  }
  const state = String(raw.state ?? '');
  const url = String(raw.web_url ?? '');
  const host = hostOf(url);
  const hp = raw.head_pipeline as unknown;
  let pipeline: ParsedMr['pipeline'];
  let pipelineError: string | undefined;
  if (hp !== null && hp !== undefined) {
    const p = hp as Record<string, unknown>;
    if (typeof p === 'object' && typeof p.id === 'number' && typeof p.project_id === 'number') pipeline = { projectId: p.project_id, id: p.id };
    else pipelineError = 'the head pipeline has no id or project';
  }
  return {
    pr: {
      forge: 'gitlab',
      number: raw.iid,
      title: String(raw.title ?? ''),
      state: STATE[state] ?? 'UNKNOWN',
      url,
      isDraft: raw.draft === true || raw.work_in_progress === true,
      checks: { pass: 0, fail: 0, pending: 0, failing: [] },
      ...sourceHead(raw.sha),
      ...reviewAndConflicts(raw),
    },
    ...(pipeline ? { pipeline } : {}),
    ...(pipelineError ? { pipelineError } : {}),
    ...(host ? { host } : {}),
  };
}

/**
 * glab's error message: with `--output json` it prints `{"error":{"message"}}`
 * on stdout, and a boxed copy on stderr.
 */
function glabMessage(r: ExecResult): string {
  try {
    const parsed = JSON.parse(r.stdout) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === 'string') return parsed.error.message.trim();
  } catch {
    // Not JSON: older glab, or a failure before glab formatted its output. stderr below.
  }
  return r.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && l !== 'ERROR')
    .join(' ');
}

/**
 * Sorts a failed glab call into the cases the panel tells apart, by its
 * (English, `LC_ALL=C`) messages, like `classifyGhFailure`.
 */
export function classifyGlabFailure(r: ExecResult): PrError {
  if (r.error?.code === 'ENOENT') return { kind: 'glab-missing' };
  if (r.error) return { kind: 'other', message: r.error.message };
  const msg = glabMessage(r);
  // Before the auth check: the "no known GitLab host" message also suggests `glab auth login`.
  if (/none of the git remotes|no git remotes found/i.test(msg)) return { kind: 'not-github' };
  // The HTTP status as glab prints it (`: 401 {message: ...}`, `401 Unauthorized`), not any 401 in a URL or id.
  if (/glab auth login|\b401 (?:\{|unauthorized)|invalid[_ ]token|token .*(?:expired|revoked)/i.test(msg)) return { kind: 'glab-unauthenticated' };
  return { kind: 'other', message: msg.split('\n')[0] || `glab exited with ${r.code}` };
}

/** One merge request of `glab mr list --output json`, as far as picking one needs. */
interface ListedMr {
  iid: number;
  sameProject: boolean;
}

/**
 * The iid of the open merge request from `branch` to show, from
 * `glab mr list --output json`, or undefined when there is none. An MR whose
 * source branch lives in the project itself comes before one from a fork
 * with a branch of the same name (the checkout is of this project); among
 * those, the newest (largest iid).
 */
export function pickOpenMr(json: string): number | undefined {
  const list = JSON.parse(json) as unknown;
  if (!Array.isArray(list)) throw new Error('unexpected output from glab mr list');
  const mrs: ListedMr[] = [];
  for (const item of list as unknown[]) {
    const m = item as Record<string, unknown> | null;
    if (typeof m?.iid !== 'number') continue;
    mrs.push({ iid: m.iid, sameProject: m.source_project_id !== undefined && m.source_project_id === m.target_project_id });
  }
  const pool = mrs.some((m) => m.sameProject) ? mrs.filter((m) => m.sameProject) : mrs;
  return pool.length ? Math.max(...pool.map((m) => m.iid)) : undefined;
}

/**
 * The open GitLab merge request from the branch, with its head pipeline's
 * jobs counted as checks. Three glab calls:
 *
 * 1. `mr list --source-branch`: open merge requests only. Not
 *    `mr view <branch>`, which also weighs closed and merged ones and stops
 *    with "you must select a merge request" on a long-lived branch such as
 *    `develop` with many merged ones behind it.
 * 2. `mr view <iid>`: the list has no head pipeline.
 * 3. every page of the pipeline's jobs through the API, on the MR's own host
 *    and in the pipeline's own project (`glab ci get` looks in the target
 *    project and misses a fork's pipeline).
 *
 * Checks that cannot be read keep the MR, with the reason in `checksError`.
 */
export async function readMr(cwd: string, branch: string | undefined, runner: Runner = execRunner): Promise<Section<PullRequest, PrError>> {
  if (branch === undefined) return { ok: false, error: { kind: 'no-pr' } };
  const opts = { cwd, timeout: GLAB_TIMEOUT_MS, env: glabEnv() };
  const list = await runner('glab', ['mr', 'list', '--source-branch', branch, '--per-page', '20', '--output', 'json'], opts);
  if (list.code !== 0 || list.error) return { ok: false, error: classifyGlabFailure(list) };
  let parsed: ParsedMr;
  try {
    const iid = pickOpenMr(list.stdout);
    if (iid === undefined) return { ok: false, error: { kind: 'no-pr', branch } };
    const r = await runner('glab', ['mr', 'view', String(iid), '--output', 'json'], opts);
    if (r.code !== 0 || r.error) return { ok: false, error: classifyGlabFailure(r) };
    parsed = parseMr(r.stdout);
  } catch (e) {
    return { ok: false, error: { kind: 'other', message: `cannot read glab output: ${(e as Error).message}` } };
  }
  const unknown = (why: string): Section<PullRequest, PrError> => ({ ok: true, data: { ...parsed.pr, checksError: `cannot read the pipeline jobs: ${why}` } });
  if (parsed.pipelineError) return unknown(parsed.pipelineError);
  if (!parsed.pipeline) return { ok: true, data: parsed.pr };
  const { projectId, id } = parsed.pipeline;
  const args = ['api', ...(parsed.host ? ['--hostname', parsed.host] : []), '--paginate', '--output', 'ndjson', `projects/${projectId}/pipelines/${id}/jobs?per_page=${JOBS_PER_PAGE}`];
  const jobs = await runner('glab', args, opts);
  if (jobs.code !== 0 || jobs.error) return unknown(describePrError(classifyGlabFailure(jobs)));
  try {
    return { ok: true, data: { ...parsed.pr, checks: summarizeJobs(parseNdjson(jobs.stdout)) } };
  } catch (e) {
    return unknown((e as Error).message);
  }
}
