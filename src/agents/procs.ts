import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { execRunner, type ExecResult, type Runner } from '../core/exec.js';
import { physical } from '../repo/git.js';
import type { AgentName, Endpoint, ProcessIdentity, Processes, ProcessesError, RunningProcess, Section, Worktree } from '../core/types.js';

/** Executable basenames recognized as coding agents. */
export const AGENT_NAMES: readonly AgentName[] = ['claude', 'codex', 'opencode'];

/** Short on purpose: the section is a side note and must never hold a refresh back. */
export const PROCS_TIMEOUT_MS = 3_000;

/**
 * Where lsof lives when it is not on PATH. macOS keeps it in `/usr/sbin`,
 * which a GUI app's or Rex's PATH often lacks; some Linux distributions use
 * `/usr/bin`.
 */
export const LSOF_FALLBACKS = ['/usr/sbin/lsof', '/usr/bin/lsof'];

/**
 * `LC_ALL=C`: `ps -o lstart` and lsof's messages in a fixed format and in
 * English. `COLUMNS` is dropped: procps `ps` honors it even with its output
 * piped, and a narrow terminal would truncate `comm` (`opencode` stops
 * matching an agent name).
 */
export function procsEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { COLUMNS: _columns, ...rest } = env;
  return { ...rest, LC_ALL: 'C' };
}

/** One row of `ps -axo pid=,ppid=,uid=,lstart=,comm=`. */
export interface PsRow {
  pid: number;
  ppid: number;
  uid: number;
  /** Milliseconds since the epoch, local time, whole seconds. */
  startedAt: number;
  /** Basename of `comm` (a full path on macOS, a truncated name on Linux). */
  command: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** pid, ppid, uid, then `lstart` in the C locale (`Wed Dec  2 17:07:01 2026`), then comm, which may contain spaces. */
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.+?)\s*$/;

const LSTART = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/;

/**
 * `Wed Dec  2 17:07:01 2026` (`ps -o lstart` in the C locale) as
 * milliseconds since the epoch, in local time (`ps`) or UTC; undefined when
 * it is not one. Claude Code stores its own start time in this format, in UTC.
 */
export function parseLstart(text: string, utc = false): number | undefined {
  const m = LSTART.exec(text.trim());
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!);
  if (month === -1) return undefined;
  const parts = [Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])] as const;
  return utc ? Date.UTC(...parts) : new Date(...parts).getTime();
}

/** Parses `ps` output; rows that do not match the format (none expected) are skipped. */
export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split('\n')) {
    const m = PS_ROW.exec(line);
    if (!m) continue;
    const month = MONTHS.indexOf(m[4]!);
    if (month === -1) continue;
    const comm = m[10]!;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      uid: Number(m[3]),
      startedAt: new Date(Number(m[9]), month, Number(m[5]), Number(m[6]), Number(m[7]), Number(m[8])).getTime(),
      command: comm.slice(comm.lastIndexOf('/') + 1),
    });
  }
  return rows;
}

/** One process set of lsof's `-F` output: the pid and its file sets in order. */
interface LsofProcess {
  pid: number;
  files: Array<{ fd?: string; name?: string }>;
}

/**
 * Parses lsof's `-F...0` output: every field is `<letter><value>` ended by
 * NUL, and a newline separates one set (process or file) from the next. A
 * `p` field opens a process set, an `f` field a file set within it; an `n`
 * before any `f` still belongs to a (nameless) file set.
 */
export function parseLsofFields(text: string): LsofProcess[] {
  const out: LsofProcess[] = [];
  let proc: LsofProcess | undefined;
  for (const raw of text.split('\0')) {
    const field = raw.replace(/^\n+/, '');
    if (field === '') continue;
    const tag = field[0];
    const value = field.slice(1);
    if (tag === 'p') {
      proc = { pid: Number(value), files: [] };
      out.push(proc);
    } else if (!proc) {
      continue;
    } else if (tag === 'f') {
      proc.files.push({ fd: value });
    } else if (tag === 'n') {
      const last = proc.files[proc.files.length - 1];
      if (last && last.name === undefined) last.name = value;
      else proc.files.push({ name: value });
    }
  }
  return out;
}

/** `*:3000`, `127.0.0.1:5173`, `[::1]:8080` → `{ address, port }`, brackets stripped. Undefined when the name has no numeric port. */
export function parseEndpoint(name: string): Endpoint | undefined {
  const colon = name.lastIndexOf(':');
  if (colon <= 0) return undefined;
  const port = Number(name.slice(colon + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535 || name.slice(colon + 1) === '') return undefined;
  let address = name.slice(0, colon);
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  return { address, port };
}

/** Listening endpoints per pid from `lsof -iTCP -sTCP:LISTEN -Fpn0`, deduplicated (IPv4 and IPv6 sockets, several fds). */
export function parseListeners(text: string): Map<number, Endpoint[]> {
  const out = new Map<number, Endpoint[]>();
  for (const p of parseLsofFields(text)) {
    const endpoints = out.get(p.pid) ?? [];
    for (const f of p.files) {
      const e = f.name === undefined ? undefined : parseEndpoint(f.name);
      if (e && !endpoints.some((x) => x.address === e.address && x.port === e.port)) endpoints.push(e);
    }
    if (endpoints.length) out.set(p.pid, endpoints);
  }
  return out;
}

/**
 * Linux lsof reports a cwd it may not read as `/proc/<pid>/cwd (readlink:
 * Permission denied)`: that is no directory, so it counts as missing.
 */
const UNREADABLE_NAME = / \((?:readlink|stat): [^)]*\)$/;

const LSOF_ESCAPES: Readonly<Record<string, number>> = { '\\': 0x5c, n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, f: 0x0c };

/**
 * Undoes lsof's escaping of a name. Under `LC_ALL=C` every byte outside
 * printable ASCII comes out as `\xNN` (`caffè` is `caff\xc3\xa8`) and a
 * backslash as `\\`; left as is, such a path never resolves and its process
 * is silently dropped. The bytes are decoded as UTF-8, like the paths git
 * reports. Control characters shown as `^X` are kept as printed.
 */
export function unescapeLsofName(name: string): string {
  if (!name.includes('\\')) return name;
  const bytes: number[] = [];
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    if (c === '\\') {
      const hex = /^x([0-9a-fA-F]{2})/.exec(name.slice(i + 1));
      if (hex) {
        bytes.push(parseInt(hex[1]!, 16));
        i += 3;
        continue;
      }
      const esc = LSOF_ESCAPES[name[i + 1] ?? ''];
      if (esc !== undefined) {
        bytes.push(esc);
        i += 1;
        continue;
      }
    }
    bytes.push(...Buffer.from(c, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The `cwd` of each pid from `lsof -d cwd -Fpfn0`, unescaped; a set without an `fcwd` file is ignored. */
export function parseCwds(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const p of parseLsofFields(text)) {
    const cwd = p.files.find((f) => f.fd === 'cwd' && f.name !== undefined && f.name.startsWith('/') && !UNREADABLE_NAME.test(f.name));
    if (cwd?.name !== undefined) out.set(p.pid, unescapeLsofName(cwd.name));
  }
  return out;
}

/**
 * lsof exits 1 both for a real error and when nothing matched (no listener,
 * or a pid that exited between `ps` and the cwd query). It is an answer when
 * stderr holds nothing but lsof's warnings (Linux prints `WARNING: can't
 * stat() ...` and `Output information may be incomplete.` for unreadable
 * mounts even on success).
 */
export function lsofAnswered(r: ExecResult): boolean {
  if (r.error) return false;
  if (r.code === 0) return true;
  if (r.code !== 1) return false;
  return r.stderr
    .split('\n')
    .map((l) => l.trim())
    .every((l) => l === '' || /^lsof: WARNING\b/.test(l) || /^Output information may be incomplete\.?$/.test(l) || /^assuming "dev=/.test(l));
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: ProcessesError };

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

/**
 * Runs lsof: `lsof` from PATH, then the fallbacks. The first one that starts
 * is remembered in `program` so the second query does not search again.
 */
async function lsof(runner: Runner, program: { path?: string }, args: string[]): Promise<Outcome<string>> {
  const candidates = program.path ? [program.path] : ['lsof', ...LSOF_FALLBACKS];
  for (const bin of candidates) {
    const r = await runner(bin, args, { cwd: '/', timeout: PROCS_TIMEOUT_MS, env: procsEnv() });
    // Missing, or present but not executable (EACCES): try the next one.
    if (r.error?.code === 'ENOENT' || r.error?.code === 'EACCES') continue;
    program.path = bin;
    if (lsofAnswered(r)) return { ok: true, value: r.stdout };
    const why = r.error ? r.error.message : firstLine(r.stderr) || `exited with ${r.code}`;
    return { ok: false, error: { kind: 'other', message: `lsof: ${why}` } };
  }
  return { ok: false, error: { kind: 'lsof-missing' } };
}

/** Every process, as `ps` reports it. Shared with `rex-info steps`, which walks up from itself to its agent. */
export async function readPs(runner: Runner): Promise<Outcome<PsRow[]>> {
  const r = await runner('ps', ['-axo', 'pid=,ppid=,uid=,lstart=,comm='], { cwd: '/', timeout: PROCS_TIMEOUT_MS, env: procsEnv() });
  if (r.error?.code === 'ENOENT') return { ok: false, error: { kind: 'ps-missing' } };
  if (r.error || r.code !== 0) return { ok: false, error: { kind: 'other', message: `ps: ${r.error ? r.error.message : firstLine(r.stderr) || `exited with ${r.code}`}` } };
  return { ok: true, value: parsePs(r.stdout) };
}

/** The physical path, or undefined when it does not resolve (deleted, no permission). */
function resolved(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    // Unresolvable is the answer here: the caller skips this worktree.
    return undefined;
  }
}

/** True when `path` is `dir` or below it, by whole path segments (`/x/app-old` is not inside `/x/app`). */
export function isInside(path: string, dir: string): boolean {
  if (path === dir) return true;
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  return path.startsWith(prefix);
}

/** The worktrees processes are matched against: physical path, and the path as git spells it. */
interface Target {
  physical: string;
  path: string;
}

/** Usable worktrees only: bare ones have no files, prunable and unresolvable ones no directory. */
function targets(worktrees: Worktree[]): Target[] {
  const out: Target[] = [];
  for (const w of worktrees) {
    if (w.bare || w.prunable) continue;
    const p = resolved(w.path);
    if (p !== undefined) out.push({ physical: p, path: w.path });
  }
  return out;
}

/** The deepest worktree containing `cwd` (a worktree nested in another wins), as `Worktree.path` spells it. */
export function attribute(cwd: string, worktrees: Array<{ physical: string; path: string }>): string | undefined {
  let best: { physical: string; path: string } | undefined;
  for (const t of worktrees) {
    if (isInside(cwd, t.physical) && (!best || t.physical.length > best.physical.length)) best = t;
  }
  return best?.path;
}

export function isAgent(name: string): name is AgentName {
  return (AGENT_NAMES as readonly string[]).includes(name);
}

/** Agents first, then servers; each by worktree, then pid. */
export function compareProcesses(a: RunningProcess, b: RunningProcess): number {
  if (a.kind !== b.kind) return a.kind === 'agent' ? -1 : 1;
  if (a.worktree !== b.worktree) return a.worktree < b.worktree ? -1 : 1;
  return a.pid - b.pid;
}

export interface ReadProcessesOptions {
  /** Whose processes to list; defaults to this process's user. */
  uid?: number;
}

/**
 * This user's coding agents and TCP listeners whose working directory is
 * inside one of `worktrees`. Three subprocesses at most: `ps` and the
 * listener query in parallel, then one cwd query for every candidate. A
 * missing tool or a failing query is a typed error value; a candidate whose
 * cwd cannot be read (exited, not permitted) is left out and marks the list
 * `partial`.
 */
export async function readProcesses(worktrees: Worktree[], runner: Runner = execRunner, opts: ReadProcessesOptions = {}): Promise<Section<Processes, ProcessesError>> {
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) return { ok: false, error: { kind: 'other', message: 'no user id on this platform' } };
  const dirs = targets(worktrees);
  if (dirs.length === 0) return { ok: true, data: { list: [], partial: false } };

  const program: { path?: string } = {};
  // -a: without it lsof ORs the selectors and lists every user's TCP files.
  const [rows, listening] = await Promise.all([readPs(runner), lsof(runner, program, ['-nP', '-a', '-u', String(uid), '-iTCP', '-sTCP:LISTEN', '-Fpn0'])]);
  if (!rows.ok) return { ok: false, error: rows.error };
  if (!listening.ok) return { ok: false, error: listening.error };
  const listeners = parseListeners(listening.value);

  const byPid = new Map(rows.value.map((r) => [r.pid, r]));
  const agents = rows.value.filter((r) => r.uid === uid && isAgent(r.command));
  // Every agent and every listener still known to ps: a listener that exited before `ps` ran has no start time to identify it by.
  const candidates = new Map<number, PsRow>(agents.map((a) => [a.pid, a]));
  for (const pid of listeners.keys()) {
    const row = byPid.get(pid);
    if (row) candidates.set(pid, row);
  }
  if (candidates.size === 0) return { ok: true, data: { list: [], partial: false } };

  // One cwd query for all of them, wrapper children included: whether a child is merged depends on where it runs.
  const pids = [...candidates.keys()].sort((a, b) => a - b);
  const cwdOut = await lsof(runner, program, ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpfn0']);
  if (!cwdOut.ok) return { ok: false, error: cwdOut.error };
  const cwds = parseCwds(cwdOut.value);
  const located = new Map<number, { cwd: string; worktree: string | undefined }>();
  for (const [pid, raw] of cwds) {
    const cwd = physical(raw);
    located.set(pid, { cwd, worktree: attribute(cwd, dirs) });
  }

  /**
   * A wrapper and its child with the same agent name are one agent: the
   * child is merged into its topmost same-name ancestor in the same worktree.
   * A child whose cwd could not be read is assumed to run where its parent
   * does. One started in another worktree, or under a parent outside the
   * repository, stays an agent of its own.
   */
  const ownerOf = (a: PsRow): PsRow => {
    let top = a;
    const where = located.get(a.pid)?.worktree;
    for (let parent = byPid.get(top.ppid); parent && parent.uid === uid && parent.command === a.command && parent.pid !== top.pid; parent = byPid.get(top.ppid)) {
      const parentWhere = located.get(parent.pid)?.worktree;
      if (located.has(a.pid) && parentWhere !== where) break;
      top = parent;
    }
    return top;
  };
  const kept = new Map<number, { row: PsRow; endpoints: Endpoint[]; merged: ProcessIdentity[] }>();
  for (const pid of pids) {
    const row = candidates.get(pid)!;
    const top = isAgent(row.command) ? ownerOf(row) : row;
    const entry = kept.get(top.pid) ?? { row: top, endpoints: [], merged: [] };
    if (top.pid !== pid) entry.merged.push({ pid, startedAt: row.startedAt });
    for (const e of listeners.get(pid) ?? []) if (!entry.endpoints.some((x) => x.address === e.address && x.port === e.port)) entry.endpoints.push(e);
    kept.set(top.pid, entry);
  }

  let partial = false;
  const list: RunningProcess[] = [];
  for (const [pid, { row, endpoints, merged }] of kept) {
    const at = located.get(pid);
    if (at === undefined) {
      partial = true;
      continue;
    }
    const { cwd, worktree } = at;
    if (worktree === undefined) continue;
    list.push({
      pid,
      startedAt: row.startedAt,
      kind: isAgent(row.command) ? 'agent' : 'server',
      ...(isAgent(row.command) ? { agent: row.command } : {}),
      command: row.command,
      cwd,
      worktree,
      endpoints,
      ...(merged.length ? { merged } : {}),
    });
  }
  list.sort(compareProcesses);
  return { ok: true, data: { list, partial } };
}

/** One line describing a processes error, shared by the text output and the panel. */
export function describeProcessesError(e: ProcessesError): string {
  switch (e.kind) {
    case 'lsof-missing':
      return 'lsof not found (looked in PATH, /usr/sbin, /usr/bin)';
    case 'ps-missing':
      return 'ps not found in PATH';
    case 'other':
      return e.message;
  }
}

/** The lsof the reader would run: PATH first, then the fallbacks it can execute. For `doctor`. */
export function findLsof(which: (name: string) => string | undefined, executable: (path: string) => boolean): string | undefined {
  return which('lsof') ?? LSOF_FALLBACKS.find(executable);
}
