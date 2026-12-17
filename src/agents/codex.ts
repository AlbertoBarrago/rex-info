import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isSettled, openCall } from './requests.js';
import { basename, join } from 'node:path';
import { execRunner, type ExecResult, type Runner } from '../core/exec.js';
import { isMissing, readTailInfo } from '../core/files.js';
import { isInside, LSOF_FALLBACKS, lsofAnswered, parseLsofFields, parsePs, PROCS_TIMEOUT_MS, procsEnv, unescapeLsofName } from './procs.js';
import type { AgentActivity, AgentSteps, AgentTool, ProcessIdentity, PulseEvent, Step, TokenEvent } from '../core/types.js';

/** Codex's home: `$CODEX_HOME`, else `~/.codex`. Its live sessions write `sessions/YYYY/MM/DD/rollout-*.jsonl`. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
}

/** A rollout's base name. Loose on purpose: the real check is that the file resolves under `<home>/sessions/`. */
const ROLLOUT_FILE = /^rollout-.+\.jsonl$/;

/**
 * The files named like a Codex rollout that each pid holds open, from
 * `lsof -Fpfn0`, names unescaped. Only numeric descriptors count: `cwd`,
 * `txt` and memory maps are not files the process writes.
 */
export function parseOpenRollouts(text: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const p of parseLsofFields(text)) {
    const names: string[] = [];
    for (const f of p.files) {
      if (f.fd === undefined || !/^\d+/.test(f.fd) || f.name === undefined) continue;
      const name = unescapeLsofName(f.name);
      if (name.startsWith('/') && ROLLOUT_FILE.test(basename(name)) && !names.includes(name)) names.push(name);
    }
    if (names.length) out.set(p.pid, names);
  }
  return out;
}

/** lsof from PATH, then the fallbacks, as the process reader looks for it. Throws when none starts. */
async function runLsof(runner: Runner, args: string[]): Promise<ExecResult> {
  for (const bin of ['lsof', ...LSOF_FALLBACKS]) {
    const r = await runner(bin, args, { cwd: '/', timeout: PROCS_TIMEOUT_MS, env: procsEnv() });
    if (r.error?.code === 'ENOENT' || r.error?.code === 'EACCES') continue;
    return r;
  }
  throw new Error('lsof not found');
}

function why(r: ExecResult): string {
  return r.error ? r.error.message : r.stderr.trim().split('\n')[0] || `exited with ${r.code}`;
}

/** The physical path, or undefined when it does not resolve (the file went away meanwhile). */
function physical(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/**
 * The pids among `ids` that are still the same process: `ps` reports the
 * start time each was identified by. Asked after lsof, so a pid reused
 * before or during the lsof query does not pass.
 */
async function stillAlive(runner: Runner, ids: readonly ProcessIdentity[]): Promise<Set<number>> {
  const r = await runner('ps', ['-o', 'pid=,ppid=,uid=,lstart=,comm=', '-p', ids.map((i) => i.pid).join(',')], { cwd: '/', timeout: PROCS_TIMEOUT_MS, env: procsEnv() });
  // Exit 1 with no output: none of the pids exists any more.
  const none = r.code === 1 && !r.error && r.stdout.trim() === '' && r.stderr.trim() === '';
  if (!none && (r.error || r.code !== 0)) throw new Error(`ps: ${why(r)}`);
  const rows = new Map(parsePs(r.stdout).map((row) => [row.pid, row.startedAt]));
  return new Set(ids.filter((i) => rows.get(i.pid) === i.startedAt).map((i) => i.pid));
}

/**
 * The rollout file this agent (or a process merged into it) is writing: the
 * one it holds open, under `<home>/sessions/`, its pid's identity checked
 * again after lsof. Undefined when none holds one (Codex creates it lazily).
 * Throws when several distinct ones are open: which one is this agent's
 * work would be a guess.
 */
export async function findRollout(home: string, ids: readonly ProcessIdentity[], runner: Runner = execRunner): Promise<string | undefined> {
  if (ids.length === 0) return undefined;
  const sessions = physical(join(home, 'sessions'));
  if (sessions === undefined) return undefined;
  // -n -P: sockets listed without DNS or port lookups, which could stall the query.
  const r = await runLsof(runner, ['-nP', '-p', ids.map((i) => i.pid).join(','), '-Fpfn0']);
  if (!lsofAnswered(r)) throw new Error(`lsof: ${why(r)}`);
  const open = parseOpenRollouts(r.stdout);
  const found = new Map<string, number[]>();
  for (const { pid } of ids) {
    for (const name of open.get(pid) ?? []) {
      const path = physical(name);
      if (path === undefined || !isInside(path, sessions)) continue;
      found.set(path, [...(found.get(path) ?? []), pid]);
    }
  }
  if (found.size === 0) return undefined;
  const alive = await stillAlive(runner, ids);
  const paths = [...found].filter(([, pids]) => pids.some((p) => alive.has(p))).map(([path]) => path);
  if (paths.length > 1) throw new Error(`${paths.length} rollout files open, none read`);
  return paths[0];
}

/** What a rollout tail tells about its session. */
export interface RolloutActivity {
  /** `busy` from a turn's start to its end, then `idle`: the words Claude Code uses. */
  status?: string;
  prompt?: string;
  tool?: AgentTool;
  /** The last plan Codex wrote with its `update_plan` tool. */
  plan?: AgentSteps;
  /** As `TranscriptActivity.pulse`. */
  pulse?: { events: PulseEvent[]; tokens?: TokenEvent[]; earliest?: number };
}

type Json = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function obj(v: unknown): Json | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
}

/** A function call's `arguments`, a JSON string in the rollout; undefined when it does not parse to an object. */
function args(v: unknown): Json | undefined {
  if (typeof v !== 'string') return obj(v);
  try {
    return obj(JSON.parse(v));
  } catch {
    // A call whose arguments did not parse still counts as a call, with no detail.
    return undefined;
  }
}

function firstLine(text: string | undefined): string | undefined {
  return text?.split('\n').find((l) => l.trim() !== '')?.trim();
}

/** A command given as an argv: the script of `bash -lc <script>`, else the words joined. */
function commandText(v: unknown): string | undefined {
  if (typeof v === 'string') return firstLine(v);
  if (!Array.isArray(v) || !v.every((w) => typeof w === 'string')) return undefined;
  const words = v as string[];
  if (words.length === 3 && /^-\w*c$/.test(words[1]!)) return firstLine(words[2]);
  return firstLine(words.join(' '));
}

/** The first file a patch touches, by base name. */
function patchFile(patch: unknown): string | undefined {
  const m = typeof patch === 'string' ? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(patch) : null;
  return m ? basename(m[1]!.trim()) : undefined;
}

/** How much of an `exec` script is searched for its first call: the longest seen is 4.5 KB. */
const MAX_SCRIPT_CHARS = 8 * 1024;

/**
 * What an `exec` script does: the first command it runs, else the first tool
 * it calls. Codex writes its calls as JavaScript (`await
 * tools.exec_command({cmd: "npm test"})`), read here by pattern, never run.
 */
function scriptDetail(source: string): string | undefined {
  // The first call is near the start. The bound also keeps the pattern fast on a script built to slow it down.
  const script = source.slice(0, MAX_SCRIPT_CHARS);
  const cmd = /\btools\.exec_command\(\s*\{[^"'`]*?["']?\bcmd["']?\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/.exec(script);
  const text = cmd?.[1] ?? cmd?.[2] ?? cmd?.[3];
  if (text !== undefined) return firstLine(text.replace(/\\(?:\r?\n|[\s\S])/g, (e) => (e === '\\n' ? '\n' : e === '\\t' ? ' ' : e.slice(1))));
  return /\btools\.(\w+)/.exec(script)?.[1];
}

/** The text of a `UserMessage` item: its text parts, one per line. */
function messageText(item: Json | undefined): string | undefined {
  if (item?.type !== 'UserMessage' || !Array.isArray(item.content)) return undefined;
  return str(item.content.map((c) => str(obj(c)?.text)).filter((t) => t !== undefined).join('\n'));
}

/** A short hint of what a Codex tool call acts on. */
export function codexToolDetail(name: string, input: Json | string | undefined): string | undefined {
  if (typeof input === 'string') return name === 'apply_patch' ? patchFile(input) : name === 'exec' ? scriptDetail(input) : undefined;
  if (input === undefined) return undefined;
  switch (name) {
    case 'shell':
    case 'container.exec':
    case 'local_shell':
      return commandText(input.command);
    case 'exec_command':
      return commandText(input.cmd);
    case 'apply_patch':
      return patchFile(input.input);
    case 'view_image':
      return str(input.path) === undefined ? undefined : basename(input.path as string);
    default:
      return undefined;
  }
}

const PLAN_STATE = new Map<unknown, Step['state']>([
  ['completed', 'done'],
  ['in_progress', 'active'],
  ['pending', 'pending'],
]);

/** An `update_plan` call's arguments as steps; undefined when they hold no plan. */
export function planSteps(input: Json | undefined, at: number): AgentSteps | undefined {
  const plan = input?.plan;
  if (!Array.isArray(plan)) return undefined;
  const items: Step[] = [];
  for (const p of plan) {
    const item = obj(p);
    // A Map lookup, so a status like `constructor` is not found on a prototype.
    const state = PLAN_STATE.get(item?.status);
    const text = str(item?.step);
    if (state && text) items.push({ text, state });
  }
  return { source: 'todo', items, updatedAt: at };
}

/** The output tokens of a `token_count` event: the session's `total` so far and the last message's; undefined when either is missing (Codex also sends rate limits alone). */
function tokenCount(payload: Json): { total: number; output: number } | undefined {
  const info = obj(payload.info);
  const total = obj(info?.total_token_usage)?.output_tokens;
  const output = obj(info?.last_token_usage)?.output_tokens;
  return typeof total === 'number' && typeof output === 'number' ? { total, output } : undefined;
}

/**
 * Reads the latest status, prompt, tool call and plan from the JSONL
 * records of a rollout tail, newest first. The format is Codex's own, not a
 * public one: every field is checked and a line that does not parse is
 * skipped. The tool is the newest call of the current turn still waiting for
 * its output, else the newest call; `since` collects the pulse as
 * `parseTranscript` does, and `whole` says the text is the whole rollout, not
 * a tail with records cut off before it.
 */
export function parseRollout(text: string, { since, whole = false }: { since?: number; whole?: boolean } = {}): RolloutActivity {
  const out: RolloutActivity = {};
  const events: PulseEvent[] = [];
  const tokens: TokenEvent[] = [];
  /**
   * The oldest token count seen so far, counted only once the one before it
   * is known: Codex repeats the last count, hours later when a session is
   * resumed, and only an unchanged total tells a repeat from a new message.
   */
  let pending: { total: number; output: number; at: number } | undefined;
  const countPending = (): void => {
    if (pending && pending.output > 0) tokens.push({ id: `tokens:${pending.total}`, at: pending.at, output: pending.output });
  };
  let pulseDone = since === undefined;
  let earliest: number | undefined;
  const outputs = new Set<string>();
  let latest: AgentTool | undefined;
  let running: AgentTool | undefined;
  let pastTurnBoundary = false;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    let rec: Json | undefined;
    try {
      rec = obj(JSON.parse(line));
    } catch {
      // A record half written, or a format change: one line less to learn from, not an error.
      continue;
    }
    const payload = obj(rec?.payload);
    if (rec === undefined || payload === undefined) continue;
    const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    if (!Number.isNaN(at)) {
      if (since !== undefined && at < since) pulseDone = true;
      earliest = earliest === undefined ? at : Math.min(earliest, at);
    }
    const when = Number.isNaN(at) ? 0 : at;
    if (rec.type === 'event_msg') {
      if (payload.type === 'user_message') {
        out.prompt ??= str(payload.message);
        pastTurnBoundary = true;
      } else if (payload.type === 'item_completed') {
        // Where newer versions write the prompt. Not a turn boundary: a message sent mid-turn leaves its calls open.
        out.prompt ??= messageText(obj(payload.item));
      } else if (payload.type === 'task_started' || payload.type === 'task_complete' || payload.type === 'turn_aborted') {
        out.status ??= payload.type === 'task_started' ? 'busy' : 'idle';
        pastTurnBoundary = true;
      } else if (payload.type === 'token_count' && since !== undefined) {
        const count = tokenCount(payload);
        if (count) {
          if (count.total !== pending?.total) countPending();
          pending = !pulseDone && at >= since ? { ...count, at } : undefined;
        }
      }
    } else if (rec.type === 'response_item') {
      const callId = str(payload.call_id);
      if ((payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') && callId) outputs.add(callId);
      let name: string | undefined;
      let input: Json | string | undefined;
      if (payload.type === 'function_call') {
        name = str(payload.name);
        input = args(payload.arguments);
      } else if (payload.type === 'custom_tool_call') {
        name = str(payload.name);
        input = typeof payload.input === 'string' ? payload.input : undefined;
      } else if (payload.type === 'local_shell_call') {
        name = 'local_shell';
        input = obj(payload.action);
      }
      if (name !== undefined) {
        if (name === 'update_plan' && out.plan === undefined) out.plan = planSteps(obj(input), when);
        const open = callId === undefined || !outputs.has(callId);
        const detail = codexToolDetail(name, input);
        const tool: AgentTool = { name, ...(detail ? { detail } : {}), at: when, running: open && !pastTurnBoundary };
        if (since !== undefined && !pulseDone && !Number.isNaN(at) && at >= since) events.push({ id: callId ?? `${at}:${i}`, at });
        latest ??= tool;
        if (tool.running) running = openCall(running, tool);
      }
    }
    const toolSettled = latest !== undefined && (pastTurnBoundary || isSettled(running));
    if (out.prompt !== undefined && out.status !== undefined && out.plan !== undefined && toolSettled && pulseDone && pending === undefined) break;
  }
  const tool = running ?? latest;
  if (tool) out.tool = tool;
  if (since !== undefined) {
    events.reverse();
    // Nothing before it in the text: counted only when it is the session's first message, else it may repeat one that was cut off.
    if (whole && pending?.total === pending?.output) countPending();
    out.pulse = {
      events,
      ...(tokens.length > 0 ? { tokens: tokens.reverse() } : {}),
      ...(pulseDone ? {} : { earliest: earliest ?? Number.POSITIVE_INFINITY }),
    };
  }
  return out;
}

export type CodexActivity = Omit<AgentActivity, 'steps'> & { plan?: AgentSteps };

export interface CodexReadOptions {
  runner?: Runner;
  now: number;
  /** Start of the pulse window. */
  since: number;
  /** How much of the rollout is read from its end. */
  tailBytes: number;
}

/**
 * The activity Codex records for this agent: the rollout file it holds open
 * (`findRollout`), read from its end. Undefined when it holds none. A
 * rollout that cannot be read says why in `error`.
 */
export async function readCodexActivity(home: string, ids: readonly ProcessIdentity[], opts: CodexReadOptions): Promise<CodexActivity | undefined> {
  const rollout = await findRollout(home, ids, opts.runner);
  if (rollout === undefined) return undefined;
  let tail: { text: string; whole: boolean };
  try {
    tail = await readTailInfo(rollout, opts.tailBytes);
  } catch (e) {
    // Closed and moved between lsof and the read: nothing to show yet.
    if (isMissing(e)) return undefined;
    return { error: `rollout: ${(e as Error).message}` };
  }
  const r = parseRollout(tail.text, { since: opts.since, whole: tail.whole });
  // A whole rollout that starts after `since` is a session that did nothing before it: known, not missing.
  const known = tail.whole || r.pulse?.earliest === undefined ? opts.since : Math.min(opts.now, r.pulse.earliest);
  // A long turn starts before the tail. Codex calls tools only inside a turn, so calls with no start or end
  // after them belong to one still open.
  const status = r.status ?? (!tail.whole && r.tool ? 'busy' : undefined);
  return {
    ...(status ? { status } : {}),
    ...(r.prompt ? { prompt: r.prompt } : {}),
    // An idle session's last call is over, whatever the rollout says (an interrupted call never gets an output).
    ...(r.tool ? { tool: status === 'idle' ? { ...r.tool, running: false } : r.tool } : {}),
    ...(r.plan && r.plan.items.length > 0 ? { plan: r.plan } : {}),
    pulse: { since: known, events: r.pulse?.events ?? [], ...(r.pulse?.tokens ? { tokens: r.pulse.tokens } : {}) },
  };
}
