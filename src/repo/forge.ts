import { execRunner, type Runner } from '../core/exec.js';
import { readOriginHost } from './git.js';
import { readMr } from './gitlab.js';
import { readPr } from './pr.js';
import type { PrError, PullRequest, Section } from '../core/types.js';

type Answer = Section<PullRequest, PrError>;
type Reader = (root: string, branch: string, runner: Runner) => Promise<Answer>;

/**
 * Errors that mean "this tool cannot tell, ask the other one": not installed,
 * no such host, or (gh) not logged in, since gh checks its login before it
 * looks at the remote, so a logged-out gh says nothing about the host.
 */
const UNDECIDED = new Set<PrError['kind']>(['not-github', 'gh-missing', 'gh-unauthenticated', 'glab-missing']);

/**
 * The pull request (GitHub) or merge request (GitLab) of the branch, picked
 * by origin's host with no configuration:
 *
 * - `github.com`: gh only.
 * - a host whose name contains `gitlab` (gitlab.com, gitlab.example.com): glab first.
 * - any other host (a GitHub Enterprise or a self-hosted GitLab with another
 *   name) or no origin: gh first. gh decides "not a GitHub host" locally, so
 *   trying it costs no network call.
 *
 * When the first tool cannot tell (UNDECIDED), the other one is asked; when
 * that one cannot tell either, the first answer stands, with origin's host on
 * a `not-github` so the panel can name the `glab auth login --hostname` to run.
 */
export async function readChangeRequest(root: string, branch: string | undefined, runner: Runner = execRunner): Promise<Answer> {
  // On a detached HEAD there is no branch to look up: no call, and no remote read either.
  if (branch === undefined) return { ok: false, error: { kind: 'no-pr' } };
  const origin = await readOriginHost(root, runner);
  if (origin.error !== undefined) return { ok: false, error: { kind: 'other', message: `cannot read the origin remote: ${origin.error}` } };
  const { host } = origin;
  if (host === 'github.com') return readPr(root, branch, runner);
  const order: Reader[] = host !== undefined && /gitlab/.test(host) ? [readMr, readPr] : [readPr, readMr];
  const first = await order[0]!(root, branch, runner);
  if (first.ok || !UNDECIDED.has(first.error.kind)) return first;
  const second = await order[1]!(root, branch, runner);
  if (second.ok || !UNDECIDED.has(second.error.kind)) return second;
  const notFound = [first.error, second.error].find((e) => e.kind === 'not-github');
  if (notFound && host !== undefined) return { ok: false, error: { kind: 'not-github', host } };
  return first;
}
