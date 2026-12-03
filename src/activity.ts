import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isMissing, readSmallFile, readTail } from './files.js';
import { parseLstart } from './procs.js';
import { readStepsFile, stepsDir } from './steps.js';
import type { AgentActivity, AgentSteps, AgentTool, ProcessIdentity, RunningProcess, Step } from './types.js';

/**
 * How much of a Claude Code transcript is read, from its end. Transcripts
 * grow to megabytes; the latest title, prompt and tool call are always near
 * the end, and the panel reads them every 10 s.
 */
export const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export interface ActivityOptions {
  /** Claude Code's config dir: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeDir?: string;
  /** Where `rex-info steps` writes (`stepsDir()`). */
  stepsDir?: string;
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
 * not what the session itself is doing. The tool is the newest call of the
 * current turn still waiting for its result (with parallel calls, a later
 * one can finish first), else the newest call.
 */
export function parseTranscript(text: string): TranscriptActivity {
  const out: TranscriptActivity = {};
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
    if (typeof rec !== 'object' || rec === null || rec.isSidechain === true) continue;
    const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    if (rec.type === 'ai-title' && out.title === undefined) out.title = str(rec.aiTitle);
    else if (rec.type === 'last-prompt' && out.prompt === undefined) out.prompt = str(rec.lastPrompt);
    if (rec.type === 'user' && isHumanTurn(rec)) turnStart = true;
    const content = (rec.message as Json | undefined)?.content;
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
        latest ??= tool;
        if (open && !turnStart) running ??= tool;
      }
    }
    // Earlier records cannot change the tool once the turn's start (or a call still running) is behind.
    const toolSettled = latest !== undefined && (running !== undefined || turnStart);
    if (out.title !== undefined && out.prompt !== undefined && out.todos !== undefined && toolSettled) break;
  }
  const tool = running ?? latest;
  if (tool) out.tool = tool;
  return out;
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

type ClaudeActivity = Omit<AgentActivity, 'steps'> & { todos?: AgentSteps };

/**
 * The activity Claude Code records for this agent (or a process merged
 * into it): its session file (status), then that session's transcript
 * (title, prompt, tool, todos). Undefined when none has a session file of
 * its own. A transcript that cannot be read leaves the status in place and
 * says why in `error`.
 */
export async function readClaudeActivity(dir: string, ids: readonly ProcessIdentity[]): Promise<ClaudeActivity | undefined> {
  const session = await findSession(dir, ids);
  if (session === undefined) return undefined;
  const out: ClaudeActivity = session.status ? { status: session.status } : {};
  let t: TranscriptActivity;
  try {
    const transcript = await findTranscript(dir, session);
    if (transcript === undefined) return out;
    t = parseTranscript(await readTail(transcript, TRANSCRIPT_TAIL_BYTES));
  } catch (e) {
    return { ...out, error: `transcript: ${(e as Error).message}` };
  }
  return {
    ...out,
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
      const claude = await readClaudeActivity(opts.claudeDir ?? claudeDir(), ids);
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
