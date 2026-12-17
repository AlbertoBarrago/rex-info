import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isMissing, readSmallFile, readTailInfo } from '../core/files.js';
import type { Runner } from '../core/exec.js';
import { codexHome, readCodexActivity } from './codex.js';
import { isSettled, openCall } from './requests.js';
import { parseLstart } from './procs.js';
import { readStepsFile, stepsDir } from './steps.js';
import type { AgentActivity, AgentSteps, AgentTool, ProcessIdentity, PulseEvent, RunningProcess, Step, Subagent, TokenEvent } from '../core/types.js';

/**
 * How much of a Claude Code transcript, a session's or a subagent's, is
 * read from its end. Transcripts grow to megabytes; the latest title,
 * prompt and tool call are always near the end, and the panel reads them
 * every 10 s.
 */
export const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export interface ActivityOptions {
  /** Claude Code's config dir: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeDir?: string;
  /** Where `rex-info steps` writes (`stepsDir()`). */
  stepsDir?: string;
  /** The clock subagents' ages are measured against. */
  now?: () => number;
  /** Codex's home: `$CODEX_HOME`, else `~/.codex`. */
  codexHome?: string;
  /** Runs lsof and ps to find the rollout a Codex agent holds open. */
  runner?: Runner;
}

export function claudeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}

/** The fields of `~/.claude/sessions/<pid>.json` this reader uses. Not a public format: every field is checked. */
export interface ClaudeSession {
  sessionId: string;
  cwd?: string;
  status?: string;
  /** Start time as `ps -o lstart` prints it. */
  procStart?: string;
}

/** Parses a Claude Code session file; throws when it lacks a session id. */
export function parseClaudeSession(text: string): ClaudeSession {
  const v = JSON.parse(text) as Record<string, unknown>;
  if (typeof v !== 'object' || v === null || typeof v.sessionId !== 'string' || !/^[\w-]+$/.test(v.sessionId)) throw new Error('session file without a session id');
  return {
    sessionId: v.sessionId,
    ...(typeof v.cwd === 'string' ? { cwd: v.cwd } : {}),
    ...(typeof v.status === 'string' ? { status: v.status } : {}),
    ...(typeof v.procStart === 'string' ? { procStart: v.procStart } : {}),
  };
}

/** Claude Code names a project's transcript directory after its cwd, every character outside `[A-Za-z0-9]` turned into `-`. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * The transcript of a session: first in the directory named after the
 * session's cwd, else in any project directory (the naming is Claude
 * Code's and may change). Undefined when there is none yet.
 */
async function findTranscript(dir: string, session: ClaudeSession): Promise<string | undefined> {
  const file = `${session.sessionId}.jsonl`;
  const projects = join(dir, 'projects');
  if (session.cwd) {
    const guess = join(projects, projectDirName(session.cwd), file);
    if (await exists(guess)) return guess;
  }
  let dirs: string[];
  try {
    dirs = await readdir(projects);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
  for (const d of dirs) {
    const candidate = join(projects, d, file);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/** `stat`, not `open`: looking must never block, whatever sits at the path. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

/** What a transcript tail tells about its session. */
export interface TranscriptActivity {
  title?: string;
  prompt?: string;
  tool?: AgentTool;
  /** The last todo list Claude Code wrote with its TodoWrite tool. */
  todos?: AgentSteps;
  /**
   * With `since`: the tool calls made from `since` on, oldest first, the
   * output tokens of the messages written since then (absent when none), and
   * `earliest`, the oldest timestamp the text holds when it does not reach
   * back to `since` (undefined when it does).
   */
  pulse?: { events: PulseEvent[]; tokens?: TokenEvent[]; earliest?: number };
}

type Json = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** A short hint of what a tool call acts on, from the inputs of Claude Code's common tools. */
export function toolDetail(name: string, input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const i = input as Json;
  const path = str(i.file_path) ?? str(i.notebook_path) ?? str(i.path);
  switch (name) {
    case 'Bash':
      return str(i.description) ?? str(i.command);
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return path === undefined ? undefined : basename(path);
    case 'Grep':
    case 'Glob':
      return str(i.pattern);
    case 'Agent':
    case 'Task':
      return str(i.description);
    case 'Skill':
      return str(i.skill);
    case 'WebFetch':
      return str(i.url);
    case 'WebSearch':
      return str(i.query);
    default:
      return str(i.description) ?? (path === undefined ? undefined : basename(path));
  }
}

const TODO_STATE = new Map<unknown, Step['state']>([
  ['completed', 'done'],
  ['in_progress', 'active'],
  ['pending', 'pending'],
]);

/** A TodoWrite input as steps; undefined when it is not a todo list. */
export function todoSteps(input: unknown, at: number): AgentSteps | undefined {
  const todos = (input as Json | null)?.todos;
  if (!Array.isArray(todos)) return undefined;
  const items: Step[] = [];
  for (const t of todos as Array<Json | null>) {
    if (typeof t !== 'object' || t === null) continue;
    // A Map lookup, so a status like `constructor` is not found on a prototype.
    const state = TODO_STATE.get(t.status);
    // The present-tense form ("Running tests") reads better for the step in progress.
    const text = state === 'active' ? (str(t.activeForm) ?? str(t.content)) : str(t.content);
    if (state && text) items.push({ text, state });
  }
  return { source: 'todo', items, updatedAt: at };
}

/** A user record the human typed (not a tool result): calls before it belong to an earlier turn. */
function isHumanTurn(rec: Json): boolean {
  const content = (rec.message as Json | undefined)?.content;
  if (typeof content === 'string') return true;
  return Array.isArray(content) && content.some((p) => (p as Json | null)?.type === 'text');
}

/**
 * Reads the latest title, prompt, tool call and todo list from the JSONL
 * records of a transcript tail. Lines that do not parse are skipped: the
 * file is written while it is read, and its format is Claude Code's own,
 * not a public one. Subagent records (`isSidechain`) are ignored: they are
 * not what the session itself is doing; `sidechain` reads a subagent's own
 * transcript instead, where every record is one. The tool is the newest
 * call of the current turn still waiting for its result (with parallel
 * calls, a later one can finish first), else the newest call.
 */
export function parseTranscript(text: string, { sidechain = false, since }: { sidechain?: boolean; since?: number } = {}): TranscriptActivity {
  const out: TranscriptActivity = {};
  const events: PulseEvent[] = [];
  /** By message: Claude Code writes one record per content block, each with the whole message's usage. */
  const tokens = new Map<string, TokenEvent>();
  /** A record older than `since` was seen: the pulse needs nothing earlier. Always true without `since`. */
  let pulseDone = since === undefined;
  let earliest: number | undefined;
  const results = new Set<string>();
  let latest: AgentTool | undefined;
  let running: AgentTool | undefined;
  let turnStart = false;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    let rec: Json;
    try {
      rec = JSON.parse(line) as Json;
    } catch {
      // A record half written, or a format change: one line less to learn from, not an error.
      continue;
    }
    if (typeof rec !== 'object' || rec === null || (!sidechain && rec.isSidechain === true)) continue;
    const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    if (!Number.isNaN(at)) {
      if (since !== undefined && at < since) pulseDone = true;
      earliest = earliest === undefined ? at : Math.min(earliest, at);
    }
    if (rec.type === 'ai-title' && out.title === undefined) out.title = str(rec.aiTitle);
    else if (rec.type === 'last-prompt' && out.prompt === undefined) out.prompt = str(rec.lastPrompt);
    if (rec.type === 'user' && isHumanTurn(rec)) turnStart = true;
    const msg = rec.message as Json | undefined;
    if (rec.type === 'assistant' && since !== undefined && !pulseDone && at >= since) {
      const id = str(msg?.id);
      const output = (msg?.usage as Json | undefined)?.output_tokens;
      if (id && !tokens.has(id) && typeof output === 'number' && output > 0) tokens.set(id, { id, at, output });
    }
    const content = msg?.content;
    if (Array.isArray(content)) {
      for (let j = content.length - 1; j >= 0; j--) {
        const part = content[j] as Json | null;
        if (typeof part !== 'object' || part === null) continue;
        if (rec.type === 'user' && part.type === 'tool_result' && typeof part.tool_use_id === 'string') results.add(part.tool_use_id);
        if (rec.type !== 'assistant' || part.type !== 'tool_use' || typeof part.name !== 'string') continue;
        const when = Number.isNaN(at) ? 0 : at;
        if (part.name === 'TodoWrite' && out.todos === undefined) out.todos = todoSteps(part.input, when);
        const open = typeof part.id !== 'string' || !results.has(part.id);
        const detail = toolDetail(part.name, part.input);
        const tool: AgentTool = { name: part.name, ...(detail ? { detail } : {}), at: when, running: open };
        // A call without a timestamp cannot be placed on the chart; one without an id gets a stable stand-in.
        if (since !== undefined && !pulseDone && !Number.isNaN(at) && at >= since) {
          events.push({ id: typeof part.id === 'string' ? part.id : `${at}:${i}:${j}`, at });
        }
        latest ??= tool;
        if (open && !turnStart) running = openCall(running, tool);
      }
    }
    // Earlier records cannot change the tool once the turn's start (or an open request to the user) is behind.
    const toolSettled = latest !== undefined && (turnStart || isSettled(running));
    if (out.title !== undefined && out.prompt !== undefined && out.todos !== undefined && toolSettled && pulseDone) break;
  }
  const tool = running ?? latest;
  if (tool) out.tool = tool;
  if (since !== undefined) {
    events.reverse();
    // Not reaching `since` with no timestamp at all: nothing in the text is known to be recent.
    out.pulse = {
      events,
      ...(tokens.size > 0 ? { tokens: [...tokens.values()].reverse() } : {}),
      ...(pulseDone ? {} : { earliest: earliest ?? Number.POSITIVE_INFINITY }),
    };
  }
  return out;
}

/**
 * A subagent that has not written for this long, with no tool call open, is
 * taken as ended: workflow agents never get `finished` in their meta file,
 * and an interrupted one keeps whatever it last had. Also how long an ended
 * subagent stays listed.
 */
export const SUBAGENT_QUIET_MS = 60_000;
/** A subagent waiting on a tool call is still at work for this long (Bash's own limit is 10 minutes). */
export const SUBAGENT_TOOL_MS = 10 * 60_000;
/** At most this many subagents per agent: the panel has no room for more, and each one costs a read. */
export const MAX_SUBAGENTS = 8;
/**
 * At most this many subagent files are read per refresh, the most recently
 * written: whether one is at work is only known once read, so the cap on
 * what is shown cannot bound the reads, and a workflow can start dozens.
 */
export const MAX_SUBAGENT_READS = 32;
/**
 * How far back the pulse chart's tool calls are collected. Equal to
 * `SUBAGENT_TOOL_MS`: subagent files written before it are not read, so
 * their calls could not be counted anyway.
 */
export const PULSE_WINDOW_MS = SUBAGENT_TOOL_MS;

const SUBAGENT_FILE = /^agent-([\w-]+)\.jsonl$/;

/** `agent-<id>.jsonl` files in `dir`; none when it does not exist. */
async function agentFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => SUBAGENT_FILE.test(f)).map((f) => join(dir, f));
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

/** The fields of `agent-<id>.meta.json` this reader uses; an unexpected shape gives none. */
function parseSubagentMeta(text: string): { description?: string; agentType?: string; finished: boolean } {
  const v = JSON.parse(text) as Json | null;
  if (typeof v !== 'object' || v === null) return { finished: false };
  return {
    ...(str(v.description) ? { description: str(v.description) } : {}),
    ...(str(v.agentType) ? { agentType: str(v.agentType) } : {}),
    finished: v.finished === true,
  };
}

/**
 * One subagent from its transcript and meta file (`sub`, undefined when it ended too long ago to
 * list), and its tool calls and output tokens since the pulse window's start, whether listed or not.
 */
async function readSubagent(file: string, mtime: number, now: number): Promise<{ sub?: Subagent; events: PulseEvent[]; tokens: TokenEvent[] }> {
  const id = SUBAGENT_FILE.exec(basename(file))![1]!;
  let meta: ReturnType<typeof parseSubagentMeta> = { finished: false };
  try {
    meta = parseSubagentMeta(await readSmallFile(file.replace(/\.jsonl$/, '.meta.json')));
  } catch (e) {
    if (!isMissing(e)) throw new Error(`${id}: ${message(e)}`);
  }
  const t = parseTranscript((await readTailInfo(file, TRANSCRIPT_TAIL_BYTES)).text, { sidechain: true, since: now - PULSE_WINDOW_MS });
  const events = (t.pulse?.events ?? []).map((e) => ({ id: `${id}:${e.id}`, at: e.at, subagent: true }));
  const tokens = (t.pulse?.tokens ?? []).map((e) => ({ ...e, id: `${id}:${e.id}`, subagent: true }));
  const age = now - mtime;
  const running = !meta.finished && age <= (t.tool?.running ? SUBAGENT_TOOL_MS : SUBAGENT_QUIET_MS);
  if (!running && age > SUBAGENT_QUIET_MS) return { events, tokens };
  const description = meta.description ?? meta.agentType;
  const sub: Subagent = {
    id,
    ...(description ? { description } : {}),
    ...(meta.agentType ? { agentType: meta.agentType } : {}),
    running,
    ...(t.tool ? { tool: running ? t.tool : { ...t.tool, running: false } } : {}),
    updatedAt: mtime,
  };
  return { sub, events, tokens };
}

/**
 * The subagents of the session whose transcript is `transcript`: Claude
 * Code keeps them beside it, in `<sessionId>/subagents/` (workflow agents
 * one level deeper, under `workflows/<run>/`). Only files written in the
 * last `SUBAGENT_TOOL_MS` are read, the newest `MAX_SUBAGENT_READS` of them. The ones at work first, then by last
 * write, at most `MAX_SUBAGENTS`. A file that cannot be read is skipped and
 * named in `error`, the others still listed.
 */
export async function readSubagents(transcript: string, now: number): Promise<{ list: Subagent[]; running?: number; events: PulseEvent[]; tokens?: TokenEvent[]; error?: string }> {
  const root = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const files = await agentFiles(root);
  let runs: string[] = [];
  try {
    runs = await readdir(join(root, 'workflows'));
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  for (const run of runs) files.push(...(await agentFiles(join(root, 'workflows', run))));
  const recent: Array<{ file: string; mtime: number }> = [];
  for (const file of files) {
    try {
      const mtime = (await stat(file)).mtimeMs;
      if (now - mtime <= SUBAGENT_TOOL_MS) recent.push({ file, mtime });
    } catch (e) {
      // Gone between the listing and the stat: nothing to show.
      if (!isMissing(e)) throw e;
    }
  }
  recent.sort((a, b) => b.mtime - a.mtime);
  const errors: string[] = [];
  const list: Subagent[] = [];
  const events: PulseEvent[] = [];
  const tokens: TokenEvent[] = [];
  for (const { file, mtime } of recent.slice(0, MAX_SUBAGENT_READS)) {
    try {
      const { sub, events: calls, tokens: written } = await readSubagent(file, mtime, now);
      if (sub) list.push(sub);
      events.push(...calls);
      tokens.push(...written);
    } catch (e) {
      if (!isMissing(e)) errors.push(message(e));
    }
  }
  list.sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt);
  // Counted before the cap: the panel's `↳N` must not stop at the rows it has room for.
  const running = list.filter((s) => s.running).length;
  return { list: list.slice(0, MAX_SUBAGENTS), ...(running > 0 ? { running } : {}), events, ...(tokens.length ? { tokens } : {}), ...(errors.length ? { error: errors.join('; ') } : {}) };
}

/** The session file of the first of `ids` that has one and whose start time matches, or undefined. */
async function findSession(dir: string, ids: readonly ProcessIdentity[]): Promise<ClaudeSession | undefined> {
  for (const id of ids) {
    let text: string;
    try {
      text = await readSmallFile(join(dir, 'sessions', `${id.pid}.json`));
    } catch (e) {
      if (isMissing(e)) continue;
      throw e;
    }
    const session = parseClaudeSession(text);
    // Without a start time the file cannot be told from one left by an earlier process with this pid: not used.
    // Claude Code writes `procStart` in UTC (2.1.335), `ps` prints local time: either reading may match.
    if (session.procStart === undefined) continue;
    const local = parseLstart(session.procStart);
    const utc = parseLstart(session.procStart, true);
    if (local === id.startedAt || utc === id.startedAt) return session;
  }
  return undefined;
}

/**
 * Each message once, oldest first. A forked subagent's transcript starts
 * with copies of the messages it was forked from, under the same message
 * id: the session keeps its own, and between subagents the order is fixed,
 * so a message does not change owner from one read to the next.
 */
function uniqueMessages(tokens: readonly TokenEvent[]): TokenEvent[] {
  const owner = (e: TokenEvent): number => (e.subagent ? 1 : 0);
  const ranked = [...tokens].sort((a, b) => owner(a) - owner(b) || a.at - b.at || (a.id < b.id ? -1 : 1));
  const seen = new Set<string>();
  const unique = ranked.filter((e) => {
    // Without the subagent prefix: neither part of the id holds a colon.
    const message = e.id.slice(e.id.indexOf(':') + 1);
    if (seen.has(message)) return false;
    seen.add(message);
    return true;
  });
  return unique.sort((a, b) => a.at - b.at);
}

type ClaudeActivity = Omit<AgentActivity, 'steps'> & { todos?: AgentSteps };

/**
 * The activity Claude Code records for this agent (or a process merged
 * into it): its session file (status), then that session's transcript
 * (title, prompt, tool, todos). Undefined when none has a session file of
 * its own. A transcript that cannot be read leaves the status in place and
 * says why in `error`.
 */
export async function readClaudeActivity(dir: string, ids: readonly ProcessIdentity[], now: number = Date.now()): Promise<ClaudeActivity | undefined> {
  const session = await findSession(dir, ids);
  if (session === undefined) return undefined;
  const out: ClaudeActivity = session.status ? { status: session.status } : {};
  let t: TranscriptActivity;
  let transcript: string | undefined;
  let whole: boolean;
  const since = now - PULSE_WINDOW_MS;
  try {
    transcript = await findTranscript(dir, session);
    if (transcript === undefined) return out;
    const tail = await readTailInfo(transcript, TRANSCRIPT_TAIL_BYTES);
    whole = tail.whole;
    t = parseTranscript(tail.text, { since });
  } catch (e) {
    return { ...out, error: `transcript: ${(e as Error).message}` };
  }
  // Read on their own: a broken subagent file must not hide the session's own activity.
  let subs: Awaited<ReturnType<typeof readSubagents>>;
  try {
    subs = await readSubagents(transcript, now);
  } catch (e) {
    subs = { list: [], events: [], error: message(e) };
  }
  // A whole transcript that starts after `since` is a session that did nothing before it: known, not missing.
  const known = whole || t.pulse?.earliest === undefined ? since : Math.min(now, t.pulse.earliest);
  const tokens = uniqueMessages([...(t.pulse?.tokens ?? []), ...(subs.tokens ?? [])]);
  const pulse = {
    since: known,
    events: [...(t.pulse?.events ?? []), ...subs.events].sort((a, b) => a.at - b.at),
    ...(tokens.length > 0 ? { tokens } : {}),
  };
  return {
    ...out,
    pulse,
    ...(subs.list.length > 0 ? { subagents: subs.list } : {}),
    ...(subs.running ? { subagentsRunning: subs.running } : {}),
    ...(subs.error ? { error: `subagents: ${subs.error}` } : {}),
    ...(t.title ? { title: t.title } : {}),
    ...(t.prompt ? { prompt: t.prompt } : {}),
    // An idle session's last call is over, whatever the transcript says (an interrupted call never gets a result).
    ...(t.tool ? { tool: session.status === 'idle' ? { ...t.tool, running: false } : t.tool } : {}),
    ...(t.todos && t.todos.items.length > 0 ? { todos: t.todos } : {}),
  };
}

function message(e: unknown): string {
  return (e as Error).message;
}

/**
 * The activity of one agent: the steps it declared with `rex-info steps`,
 * and for Claude Code what its session files say. Each source fails on its
 * own: an error in one is reported in `error` and the other still shows.
 * Undefined when there is nothing to say.
 */
export async function readActivity(proc: RunningProcess, opts: ActivityOptions = {}): Promise<AgentActivity | undefined> {
  const errors: string[] = [];
  let activity: AgentActivity = {};
  // The agent and the processes merged into it: steps and session files may belong to any of them.
  const ids: ProcessIdentity[] = [proc, ...(proc.merged ?? [])];
  try {
    const dir = opts.stepsDir ?? stepsDir();
    let newest: AgentSteps | undefined;
    for (const id of ids) {
      const file = await readStepsFile(dir, id);
      if (file && (!newest || file.updatedAt > newest.updatedAt)) newest = { source: 'rex-info', items: file.steps, updatedAt: file.updatedAt };
    }
    if (newest) activity.steps = newest;
  } catch (e) {
    errors.push(`steps: ${message(e)}`);
  }
  if (proc.agent === 'claude') {
    try {
      const claude = await readClaudeActivity(opts.claudeDir ?? claudeDir(), ids, (opts.now ?? Date.now)());
      if (claude) {
        const { todos, error, ...rest } = claude;
        if (error) errors.push(`claude session: ${error}`);
        activity = { ...activity, ...rest };
        // Declared steps win: they are what the agent chose to report.
        if (!activity.steps && todos) activity.steps = todos;
      }
    } catch (e) {
      errors.push(`claude session: ${message(e)}`);
    }
  } else if (proc.agent === 'codex') {
    try {
      const now = (opts.now ?? Date.now)();
      const codex = await readCodexActivity(opts.codexHome ?? codexHome(), ids, {
        ...(opts.runner ? { runner: opts.runner } : {}),
        now,
        since: now - PULSE_WINDOW_MS,
        tailBytes: TRANSCRIPT_TAIL_BYTES,
      });
      if (codex) {
        const { plan, error, ...rest } = codex;
        if (error) errors.push(`codex session: ${error}`);
        activity = { ...activity, ...rest };
        // Declared steps win, as over Claude Code's todo list.
        if (!activity.steps && plan) activity.steps = plan;
      }
    } catch (e) {
      errors.push(`codex session: ${message(e)}`);
    }
  }
  if (errors.length) activity.error = errors.join('; ');
  return Object.keys(activity).length > 0 ? activity : undefined;
}

/** The process list with every agent's activity attached, read in parallel. Servers are left as they are. */
export async function withActivity(list: readonly RunningProcess[], opts: ActivityOptions = {}): Promise<RunningProcess[]> {
  return Promise.all(
    list.map(async (p) => {
      if (p.kind !== 'agent') return p;
      const activity = await readActivity(p, opts);
      return activity ? { ...p, activity } : p;
    }),
  );
}
