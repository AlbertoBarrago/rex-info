import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { safe, STEP_MARK } from '../report/format.js';
import { isMissing, readSmallFile } from '../core/files.js';
import { ensurePrivateDir } from '../core/lock.js';
import { isAgent, type PsRow } from './procs.js';
import type { AgentName, ProcessIdentity, Step } from '../core/types.js';

/**
 * Where agents' declared steps live: `$REX_INFO_STATE_DIR/steps`, else
 * `$XDG_STATE_HOME/rex-info/steps`, else `~/.local/state/rex-info/steps`.
 * Outside the repository on purpose: a file under `.git` would fire the
 * panel's git watcher on every step. A relative `REX_INFO_STATE_DIR` is an
 * error (the agent and the panel run in different directories and would
 * use different stores); a relative `XDG_STATE_HOME` is ignored, as the XDG
 * spec says.
 */
export function stepsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'steps');
}

/** rex-info's own state directory, which holds `steps` and `prefs`: see `stepsDir` for the rules. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REX_INFO_STATE_DIR) {
    if (!isAbsolute(env.REX_INFO_STATE_DIR)) throw new Error(`REX_INFO_STATE_DIR must be an absolute path: ${env.REX_INFO_STATE_DIR}`);
    return env.REX_INFO_STATE_DIR;
  }
  const xdg = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : undefined;
  const state = xdg ?? join(env.HOME || homedir(), '.local', 'state');
  return join(state, 'rex-info');
}

/**
 * Creates the steps directory private to this user (`0700`), its parents
 * as needed, and refuses one that is a symlink, belongs to someone else or
 * is open to other users (`ensurePrivateDir`): files there have
 * predictable names.
 */
export async function ensureStepsDir(dir: string): Promise<void> {
  await mkdir(dirname(dir), { recursive: true });
  await ensurePrivateDir(dir);
}

/** The lock that serializes `rex-info steps` calls for one agent instance (read, change, write). */
export function stepsLockPath(dir: string, id: ProcessIdentity): string {
  return join(dir, `${id.pid}-${id.startedAt}.lock`);
}

/** One file per agent instance: the pid alone could name a later process that reuses it. */
export function stepsFileName(id: ProcessIdentity): string {
  return `${id.pid}-${id.startedAt}.json`;
}

/** What `rex-info steps` stores for one agent. */
export interface StepsFile {
  version: 1;
  pid: number;
  startedAt: number;
  agent: AgentName;
  updatedAt: number;
  steps: Step[];
}

/** Step texts longer than this are cut: the panel shows one line per step anyway. */
export const MAX_STEP_TEXT = 200;
/** A plan longer than this is a mistake (a loop, a pasted file), not a plan. */
export const MAX_STEPS = 50;

const STATES = new Set(['done', 'active', 'pending']);

function isStep(v: unknown): v is Step {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.text === 'string' &&
    typeof s.state === 'string' &&
    STATES.has(s.state) &&
    (s.startedAt === undefined || typeof s.startedAt === 'number') &&
    (s.finishedAt === undefined || typeof s.finishedAt === 'number')
  );
}

/** Checks a parsed steps file; throws with the reason when it is not one. */
export function parseStepsFile(text: string): StepsFile {
  const v = JSON.parse(text) as Record<string, unknown>;
  if (typeof v !== 'object' || v === null || v.version !== 1) throw new Error('not a rex-info steps file (version 1)');
  if (typeof v.pid !== 'number' || typeof v.startedAt !== 'number' || typeof v.updatedAt !== 'number') throw new Error('steps file without pid, startedAt or updatedAt');
  if (typeof v.agent !== 'string' || !isAgent(v.agent)) throw new Error('steps file without a known agent');
  if (!Array.isArray(v.steps) || !v.steps.every(isStep)) throw new Error('steps file with malformed steps');
  return v as unknown as StepsFile;
}

/**
 * The steps file of one agent instance, or undefined when it declared none.
 * Unreadable or malformed files throw, and so does a file whose content
 * names another process than its file name.
 */
export async function readStepsFile(dir: string, id: ProcessIdentity): Promise<StepsFile | undefined> {
  let text: string;
  try {
    text = await readSmallFile(join(dir, stepsFileName(id)));
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
  const file = parseStepsFile(text);
  if (file.pid !== id.pid || file.startedAt !== id.startedAt) throw new Error(`steps file for pid ${file.pid} found under pid ${id.pid}`);
  return file;
}

/**
 * Writes through a temporary file and a rename, so the panel, reading at
 * any moment, sees the old list or the new one, never half of one. The
 * temporary name is random and created exclusively (`wx`, `0600`): a file
 * or symlink planted at a predictable name cannot redirect the write.
 */
export async function writeStepsFile(dir: string, file: StepsFile): Promise<void> {
  await ensureStepsDir(dir);
  const target = join(dir, stepsFileName(file));
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export async function removeStepsFile(dir: string, id: ProcessIdentity): Promise<void> {
  await rm(join(dir, stepsFileName(id)), { force: true });
}

const FILE_NAME = /^(\d+)-(\d+)\.json$/;

/**
 * Deletes the steps files of agents that are gone: their pid is no longer
 * running, or now runs a process started at another time. Only files named
 * like steps files are touched, and only those last written before
 * `listedAt`, the moment the process list was taken: an agent that started
 * after it is missing from `running` but alive, and its fresh file stays.
 * Returns how many went.
 */
export async function pruneStepsFiles(dir: string, running: readonly ProcessIdentity[], listedAt: number): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  const alive = new Set(running.map(stepsFileName));
  let removed = 0;
  for (const name of names) {
    if (!FILE_NAME.test(name) || alive.has(name)) continue;
    let written: number;
    try {
      written = (await stat(join(dir, name))).mtimeMs;
    } catch (e) {
      // Removed meanwhile by another prune: nothing left to do for it.
      if (isMissing(e)) continue;
      throw e;
    }
    if (written >= listedAt) continue;
    await rm(join(dir, name), { force: true });
    removed++;
  }
  return removed;
}

/**
 * The agent a command runs under: `pid` itself or its nearest ancestor
 * whose executable is a known agent. Steps are stored under that exact
 * process; when the processes section merges it into a same-name wrapper,
 * the reader looks at the merged processes too. Undefined when no ancestor
 * is an agent (a parent loop ends the walk).
 */
export function findAgentAncestor(rows: readonly PsRow[], pid: number): PsRow | undefined {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const seen = new Set<number>();
  for (let at = byPid.get(pid); at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
    if (isAgent(at.command)) return at;
    seen.add(at.pid);
  }
  return undefined;
}

function cleanText(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t === '') throw new Error('a step needs some text');
  return t.length > MAX_STEP_TEXT ? `${t.slice(0, MAX_STEP_TEXT - 1)}…` : t;
}

function checkCount(steps: readonly Step[]): Step[] {
  if (steps.length > MAX_STEPS) throw new Error(`at most ${MAX_STEPS} steps`);
  return [...steps];
}

/** A new plan: the first step starts now, the others wait. */
export function planSteps(texts: readonly string[], now: number): Step[] {
  if (texts.length === 0) throw new Error('plan needs at least one step');
  return checkCount(texts.map((t, i) => (i === 0 ? { text: cleanText(t), state: 'active', startedAt: now } : { text: cleanText(t), state: 'pending' })));
}

/** Appends steps; the first one starts at once when nothing is in progress and nothing else waits. */
export function addSteps(steps: readonly Step[], texts: readonly string[], now: number): Step[] {
  if (texts.length === 0) throw new Error('add needs at least one step');
  const idle = !steps.some((s) => s.state === 'active' || s.state === 'pending');
  const added: Step[] = texts.map((t, i) => (idle && i === 0 ? { text: cleanText(t), state: 'active', startedAt: now } : { text: cleanText(t), state: 'pending' }));
  return checkCount([...steps, ...added]);
}

/**
 * Closes the step in progress and starts the next pending one. With `text`
 * and nothing pending, that text becomes the new step in progress, so an
 * agent can also go step by step without a plan. Throws when there is
 * nothing to move to.
 */
export function nextStep(steps: readonly Step[], now: number, text?: string): Step[] {
  const out = steps.map((s): Step => (s.state === 'active' ? { ...s, state: 'done', finishedAt: now } : { ...s }));
  const pending = out.findIndex((s) => s.state === 'pending');
  if (pending !== -1) {
    out[pending] = { ...out[pending]!, state: 'active', startedAt: now };
    return out;
  }
  if (text !== undefined) return checkCount([...out, { text: cleanText(text), state: 'active', startedAt: now }]);
  if (steps.some((s) => s.state === 'active')) return out;
  throw new Error('no step in progress or pending (use `steps add` or `steps next TEXT`)');
}

/** Everything is done: the step in progress and the pending ones. */
export function finishSteps(steps: readonly Step[], now: number): Step[] {
  return steps.map((s): Step => (s.state === 'done' ? { ...s } : { ...s, state: 'done', finishedAt: now, ...(s.startedAt === undefined ? { startedAt: now } : {}) }));
}


/** The steps as plain lines, as `rex-info steps` prints them back to the agent: one line each, control characters removed. */
export function formatSteps(steps: readonly Step[]): string {
  if (steps.length === 0) return 'no steps\n';
  return `${steps.map((s) => `${STEP_MARK[s.state]} ${safe(s.text.replace(/\s+/g, ' ').trim())}`).join('\n')}\n`;
}
