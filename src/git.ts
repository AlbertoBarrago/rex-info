import { realpathSync } from 'node:fs';
import { execRunner, type ExecResult, type Runner } from './exec.js';
import type { ChangedFile, ChangeKind, Commit, Commits, GitStatus, RepoPaths, Worktree } from './types.js';

/** Raised when the directory is not inside a git working tree. */
export class NotARepoError extends Error {
  constructor(dir: string) {
    super(`not a git repository: ${dir}`);
  }
}

/**
 * The environment every git call gets. `GIT_OPTIONAL_LOCKS=0` keeps `git
 * status` from rewriting the index to refresh stat data: the panel watches
 * `.git`, and its own refresh must not trigger the next one. `LC_ALL=C` keeps
 * the messages we match in English. `GIT_NO_LAZY_FETCH=1` keeps a partial
 * clone from downloading missing blobs on every refresh.
 */
export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
}

async function git(runner: Runner, cwd: string, args: string[]): Promise<ExecResult> {
  const r = await runner('git', args, { cwd, env: gitEnv() });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'git is not installed' : `git ${args[0]}: ${r.error.message}`);
  return r;
}

/** Runs git and returns stdout, throwing with git's own message on a non-zero exit. */
async function gitOut(runner: Runner, cwd: string, args: string[]): Promise<string> {
  const r = await git(runner, cwd, args);
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || `git ${args[0]} exited with ${r.code}`);
  return r.stdout;
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.replace(/^(fatal|error): /, '') ?? '';
}

/** A hostname, an IPv4 address or a bracketed IPv6 one, with an optional port: nothing a shell or a terminal would read. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::[0-9]+)?$/;

/**
 * The host of a remote URL: `https://host/...`, `ssh://user@host:22/...` or
 * scp-like `user@host:path` (`user@[::1]:path` for IPv6). Undefined for a
 * local path, a file:// URL, or a host with characters no hostname has: the
 * host ends up in a `glab auth login --hostname` line the user may paste.
 */
export function remoteHost(url: string): string | undefined {
  const u = url.trim().toLowerCase();
  let host: string | undefined;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(u);
  if (scheme) host = u.startsWith('file:') ? undefined : scheme[1];
  else {
    // scp-like syntax: no scheme, a colon before the first slash.
    const scp = /^(?:[^@/]+@)?(\[[^\]]+\]|[^:/[]+):(?!\/)/.exec(u);
    host = scp?.[1];
  }
  return host !== undefined && HOST.test(host) ? host : undefined;
}

/**
 * The host of the `origin` remote: `host` undefined when there is no origin
 * (git exits 2) or it is local, `error` when git could not answer (a timeout,
 * a broken config). Never throws: the PR section shows the error.
 */
export async function readOriginHost(root: string, runner: Runner = execRunner): Promise<{ host?: string; error?: string }> {
  const r = await runner('git', ['remote', 'get-url', 'origin'], { cwd: root, env: gitEnv() });
  if (r.error) return { error: r.error.code === 'ENOENT' ? 'git is not installed' : `git remote: ${r.error.message}` };
  if (r.code === 2) return {};
  if (r.code !== 0) return { error: firstLine(r.stderr) || `git remote exited with ${r.code}` };
  const host = remoteHost(r.stdout);
  return host ? { host } : {};
}

/** Resolves symlinks so paths from git and from the user compare equal; keeps the path when it is gone. */
export function physical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    // A worktree whose directory was deleted (prunable) has no physical path: compare it as written.
    return path;
  }
}

/**
 * Finds the repository around `dir`. `--git-dir` and `--git-common-dir`
 * differ in a linked worktree, and the panel watches both: HEAD and the index
 * live in the first, refs in the second.
 */
export async function findRepo(dir: string, runner: Runner = execRunner): Promise<RepoPaths> {
  const r = await git(runner, dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
  if (r.code !== 0) {
    if (/not a git repository/i.test(r.stderr)) throw new NotARepoError(dir);
    throw new Error(firstLine(r.stderr) || `git rev-parse exited with ${r.code}`);
  }
  const [root, gitDir, commonDir] = r.stdout.split('\n');
  if (!root || !gitDir || !commonDir) throw new Error(`no working tree in ${dir} (bare repository?)`);
  return { root: physical(root), gitDir: physical(gitDir), commonDir: physical(commonDir) };
}

const KIND_BY_CODE: Record<string, ChangeKind> = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange' };

/** The kind of an ordinary entry from its XY code: the index side wins, the working tree side fills in. */
function kindOf(xy: string): ChangeKind {
  const [x = '.', y = '.'] = xy;
  return KIND_BY_CODE[x] ?? KIND_BY_CODE[y] ?? 'modified';
}

/** Splits off `n` space-separated fields; the rest of the entry is the path, which may contain spaces. */
function fields(entry: string, n: number): { head: string[]; path: string } {
  const head: string[] = [];
  let rest = entry;
  for (let i = 0; i < n; i++) {
    const sp = rest.indexOf(' ');
    if (sp === -1) throw new Error(`unexpected git status entry: ${entry}`);
    head.push(rest.slice(0, sp));
    rest = rest.slice(sp + 1);
  }
  return { head, path: rest };
}

/**
 * Parses `git status --porcelain=v2 -z --branch`. Entries are NUL-terminated;
 * a rename or copy entry (`2`) is followed by one more NUL-terminated field,
 * the original path.
 */
export function parseStatus(text: string, root: string): GitStatus {
  const status: GitStatus = { root, unborn: false, files: [] };
  const entries = text.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e === '') continue;
    if (e.startsWith('# ')) {
      const [key, ...rest] = e.slice(2).split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') {
        if (value === '(initial)') status.unborn = true;
        else status.head = value;
      } else if (key === 'branch.head') {
        if (value !== '(detached)') status.branch = value;
      } else if (key === 'branch.upstream') {
        status.upstream = { name: value, ahead: null, behind: null };
      } else if (key === 'branch.ab' && status.upstream) {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          status.upstream.ahead = Number(m[1]);
          status.upstream.behind = Number(m[2]);
        }
      }
      continue;
    }
    const type = e[0];
    if (type === '1') {
      const { head, path } = fields(e, 8);
      const xy = head[1]!;
      status.files.push({ path, kind: kindOf(xy), staged: xy[0] !== '.', unstaged: xy[1] !== '.' });
    } else if (type === '2') {
      const { head, path } = fields(e, 9);
      const xy = head[1]!;
      const origPath = entries[++i] ?? '';
      status.files.push({ path, origPath, kind: kindOf(xy), staged: xy[0] !== '.', unstaged: xy[1] !== '.' });
    } else if (type === 'u') {
      const { path } = fields(e, 10);
      status.files.push({ path, kind: 'conflicted', staged: false, unstaged: true });
    } else if (type === '?') {
      status.files.push({ path: e.slice(2), kind: 'untracked', staged: false, unstaged: true });
    }
    // '!' (ignored) is never requested.
  }
  return status;
}

export interface NumstatEntry {
  added?: number;
  deleted?: number;
  binary: boolean;
}

/**
 * Parses `git diff --numstat -z`, keyed by the (new) path. A rename is
 * `added\tdeleted\t` followed by two NUL-terminated paths, old then new;
 * a binary file has `-` for both counts.
 */
export function parseNumstat(text: string): Map<string, NumstatEntry> {
  const out = new Map<string, NumstatEntry>();
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === '') continue;
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(p);
    if (!m) continue;
    let path = m[3]!;
    if (path === '') {
      // Rename: the old path, then the new one, follow as separate fields.
      i += 2;
      path = parts[i] ?? '';
    }
    const binary = m[1] === '-' && m[2] === '-';
    out.set(path, binary ? { binary } : { added: Number(m[1]), deleted: Number(m[2]), binary });
  }
  return out;
}

/**
 * The `git status` arguments. `--untracked-files=normal` and `--ahead-behind`
 * override the user's `status.showUntrackedFiles` and `status.aheadBehind`,
 * which would otherwise make a dirty or diverged repository look clean.
 */
export const STATUS_ARGS = ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal', '--ahead-behind'];

/**
 * Reads branch, upstream and changed files, with line counts against the
 * commit `git status` saw. When the counts cannot be read, the file list is
 * kept and the failure goes into `countsError`.
 */
export async function readStatus(repo: RepoPaths, runner: Runner = execRunner): Promise<GitStatus> {
  const status = parseStatus(await gitOut(runner, repo.root, STATUS_ARGS), repo.root);
  if (status.files.length === 0) return status;
  let stats: Map<string, NumstatEntry>;
  try {
    stats = await readNumstat(repo, status, runner);
  } catch (e) {
    return { ...status, countsError: (e as Error).message };
  }
  status.files = status.files.map((f): ChangedFile => {
    const s = f.kind === 'untracked' ? undefined : stats.get(f.path);
    if (!s) return f;
    return { ...f, ...(s.binary ? { binary: true } : { added: s.added!, deleted: s.deleted! }) };
  });
  return status;
}

/**
 * Line counts against the oid `git status` reported, not `HEAD`: a checkout
 * between the two commands must not mix two commits in one snapshot. Staged
 * and unstaged changes count together. Before the first commit, against the
 * empty tree (asked from git, since its id depends on the hash algorithm).
 * External diff drivers and textconv filters are turned off: they can be
 * slow, and they change what is counted.
 */
async function readNumstat(repo: RepoPaths, status: GitStatus, runner: Runner): Promise<Map<string, NumstatEntry>> {
  const base = status.unborn || !status.head ? (await gitOut(runner, repo.root, ['hash-object', '-t', 'tree', '/dev/null'])).trim() : status.head;
  return parseNumstat(await gitOut(runner, repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', base, '--']));
}

/** Bases tried in order: the remote's default branch, then the usual names. */
const BASE_CANDIDATES = ['origin/main', 'origin/master', 'main', 'master'];

async function refExists(runner: Runner, cwd: string, ref: string): Promise<boolean> {
  const r = await git(runner, cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.code === 0;
}

/**
 * The branch this one is compared with: what `origin/HEAD` points at (set by
 * `git clone` or `git remote set-head`), else the first of origin/main,
 * origin/master, main, master that exists.
 */
export async function findBase(repo: RepoPaths, runner: Runner = execRunner): Promise<string | undefined> {
  const head = await git(runner, repo.root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const candidates = head.code === 0 && head.stdout.trim() ? [head.stdout.trim(), ...BASE_CANDIDATES] : BASE_CANDIDATES;
  for (const ref of candidates) if (await refExists(runner, repo.root, ref)) return ref;
  return undefined;
}

const FIELD = '\x1f';
const RECORD = '\x1e';
const LOG_FORMAT = `--format=%H${FIELD}%h${FIELD}%ct${FIELD}%s${RECORD}`;

export function parseLog(text: string): Commit[] {
  return text
    .split(RECORD)
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [sha = '', shortSha = '', time = '0', subject = ''] = r.split(FIELD);
      return { sha, shortSha, time: Number(time), subject };
    });
}

/** How many commits a range lists before it is cut. */
export const RANGE_LIMIT = 30;
/** How many commits are shown when there is no range to show. */
export const RECENT_LIMIT = 10;

/**
 * The commits of this branch that its base lacks, or the last commits when
 * the branch is the base itself (or no base exists).
 */
export async function readCommits(repo: RepoPaths, status: GitStatus, runner: Runner = execRunner): Promise<Commits> {
  if (status.unborn || !status.head) return { mode: 'recent', commits: [], truncated: false };
  const base = await findBase(repo, runner);
  const baseBranch = base?.replace(/^origin\//, '');
  const onBase = base === undefined || (status.branch !== undefined && status.branch === baseBranch);
  const limit = onBase ? RECENT_LIMIT : RANGE_LIMIT;
  // One more than shown, to know whether the list was cut.
  // The oid from the same `git status` as the files, not HEAD (see readNumstat).
  const args = ['log', LOG_FORMAT, '-n', String(limit + 1), onBase ? status.head : `${base}..${status.head}`, '--'];
  const commits = parseLog(await gitOut(runner, repo.root, args));
  return {
    mode: onBase ? 'recent' : 'range',
    ...(base ? { base } : {}),
    commits: commits.slice(0, limit),
    truncated: commits.length > limit,
  };
}

/**
 * Parses `git worktree list --porcelain -z`: attributes are NUL-terminated
 * and an empty field ends each worktree. `locked` and `prunable` may carry a
 * reason after a space.
 */
export function parseWorktrees(text: string, currentRoot: string): Worktree[] {
  const out: Worktree[] = [];
  let wt: Worktree | undefined;
  const current = physical(currentRoot);
  for (const field of text.split('\0')) {
    if (field === '') {
      if (wt) out.push(wt);
      wt = undefined;
      continue;
    }
    const sp = field.indexOf(' ');
    const key = sp === -1 ? field : field.slice(0, sp);
    const value = sp === -1 ? '' : field.slice(sp + 1);
    if (key === 'worktree') {
      if (wt) out.push(wt);
      wt = { path: value, bare: false, detached: false, current: physical(value) === current };
      continue;
    }
    if (!wt) continue;
    if (key === 'HEAD') wt.head = value;
    else if (key === 'branch') wt.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'bare') wt.bare = true;
    else if (key === 'detached') wt.detached = true;
    else if (key === 'locked') wt.locked = value || 'locked';
    else if (key === 'prunable') wt.prunable = value || 'prunable';
  }
  if (wt) out.push(wt);
  return out;
}

export async function readWorktrees(repo: RepoPaths, runner: Runner = execRunner): Promise<Worktree[]> {
  return parseWorktrees(await gitOut(runner, repo.root, ['worktree', 'list', '--porcelain', '-z']), repo.root);
}

/** More than this many files and the finder lists only the first ones (git's order), and says so. */
export const MAX_PROJECT_FILES = 100_000;

/** The repository's files a person may want to open. */
export interface ProjectFiles {
  /** Paths relative to the root, as git prints them, in its order, each once. */
  paths: string[];
  /** More files exist than `MAX_PROJECT_FILES`. */
  truncated: boolean;
}

/**
 * Tracked files plus untracked ones that are not ignored
 * (`ls-files -co --exclude-standard`), as the finder and `rex-info open`
 * offer them. A conflicted path is listed once per stage by git, so paths are
 * deduplicated here (`--deduplicate` needs git 2.31). A tracked file deleted
 * from the working tree is still listed; opening it reports it as deleted.
 */
export async function readProjectFiles(root: string, runner: Runner = execRunner, max = MAX_PROJECT_FILES): Promise<ProjectFiles> {
  const out = await gitOut(runner, root, ['ls-files', '-co', '--exclude-standard', '-z']);
  const seen = new Set<string>();
  for (const p of out.split('\0')) {
    if (!p) continue;
    seen.add(p);
    if (seen.size > max) break;
  }
  const paths = [...seen];
  const truncated = paths.length > max;
  return { paths: truncated ? paths.slice(0, max) : paths, truncated };
}
