#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { doctor } from './commands/doctor.js';
import { formatJson, formatText, safe } from './report/format.js';
import { anchorBlock, rexDo } from './commands/rex.js';
import { runOpen } from './commands/openCmd.js';
import { installSkill, readSkill } from './commands/skill.js';
import { snapshot } from './report/snapshot.js';
import { runSteps } from './commands/stepsCmd.js';

/** sysexits(3) usage error, as rex-nvim and rex-scry use it. */
const EX_USAGE = 64;

class UsageError extends Error {}

const HELP = `rex-info: project info for the repo you're working in, one key away.

Usage:
  rex-info ui [-C DIR]                     live panel: git status, commits, PR, worktrees, agents
  rex-info status [-C DIR] [--json]        one snapshot of the same data
                  [--no-pr]                skip the gh call (offline, scripts)
  rex-info show [-C DIR] [--block ID]      show the panel beside this Rex pane (no focus change; no-op if shown)
  rex-info hide [--block ID]               hide the panel of this Rex pane's window
  rex-info open [-C DIR] QUERY             open the repository file that best matches QUERY
                [--with CMD] [--list]      the opener to use (rex-nvim, code, zed, nvim...); print matches instead
  rex-info steps plan STEP...              (agents) declare the work plan; the first step starts
  rex-info steps add STEP...               (agents) append steps
  rex-info steps next [STEP]               (agents) close the step in progress, start the next
  rex-info steps done | clear | show       (agents) finish all, forget the plan, print it
                  [--pid PID] [--json]     the agent to act for (default: the agent this runs under)
  rex-info skill install [--dir DIR]       install the agent skill (default $CLAUDE_CONFIG_DIR/skills, else ~/.claude/skills)
  rex-info skill show                      print the agent skill
  rex-info doctor                          check the setup
  rex-info --help | --version

Options:
  -C, --cwd DIR        the directory whose repository to show (default: current directory;
                       for show, the directory the Rex pane reports)
  --block ID           the Rex pane to act for (default: $REX_BLOCK)

Panel keys: j/k or arrows move through changed files, enter opens one,
/ finds any file of the repository, o switches the opener, r refreshes
everything, p shows the processes under each worktree, q quits.

Opener: $REX_INFO_OPENER when set (rex-nvim, or a command such as code or
zed), else rex-nvim, else an IDE launcher found in PATH, else $VISUAL/$EDITOR.
`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

/** An option given explicitly but empty (`--block=`, `-C ""`) is a mistake, not a request for the default. */
function nonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === '') throw new UsageError(`${flag} needs a value`);
  return value;
}

/** The -C directory, checked and made physical so it compares equal to git's paths. */
function directory(cwd: string | undefined): string {
  nonEmpty(cwd, '-C');
  const dir = resolve(cwd ?? process.cwd());
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch (e) {
    throw new Error(`no such directory: ${dir} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
  if (!isDir) throw new Error(`not a directory: ${dir}`);
  return realpathSync.native(dir);
}

async function cmdStatus(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { cwd: { type: 'string', short: 'C' }, json: { type: 'boolean' }, 'no-pr': { type: 'boolean' } },
    strict: true,
  });
  const info = await snapshot(directory(values.cwd), { pr: !values['no-pr'] });
  process.stdout.write(values.json ? formatJson(info) : formatText(info));
  // Not a repository is an answer for the panel, but a failure for a script.
  return info.repo.ok ? 0 : 1;
}

async function cmdUi(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { cwd: { type: 'string', short: 'C' } }, strict: true });
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new UsageError('ui needs a terminal (use status --json in scripts)');
  const dir = directory(values.cwd);
  // Ink and React load only here, so `status` and `doctor` stay fast.
  const { runPanel } = await import('./ui/run.js');
  return runPanel({ dir });
}

async function cmdShow(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { cwd: { type: 'string', short: 'C' }, block: { type: 'string' } }, strict: true });
  // Every explicit value is checked before anything else (the block, the filesystem, rex).
  nonEmpty(values.cwd, '-C');
  const block = anchorBlock(nonEmpty(values.block, '--block'));
  // Absolute and physical: Rex runs the action with its own working directory.
  const dir = values.cwd === undefined ? undefined : directory(values.cwd);
  await rexDo('rex_info_show', block, dir === undefined ? undefined : { dir });
  return 0;
}

async function cmdHide(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { block: { type: 'string' } }, strict: true });
  await rexDo('rex_info_hide', anchorBlock(nonEmpty(values.block, '--block')), undefined);
  return 0;
}

async function cmdOpen(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { cwd: { type: 'string', short: 'C' }, with: { type: 'string' }, list: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  const [query, ...extra] = positionals;
  if (!query || extra.length) throw new UsageError('usage: rex-info open [-C DIR] [--with CMD] [--list] QUERY (quote a query with spaces)');
  const opener = nonEmpty(values.with, '--with');
  const out = await runOpen({ dir: directory(values.cwd), query, list: values.list === true, tty: process.stdin.isTTY === true, ...(opener !== undefined ? { with: opener } : {}) });
  process.stdout.write(safe(out));
  return 0;
}

async function cmdSkill(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: { dir: { type: 'string' } }, allowPositionals: true, strict: true });
  const [sub, ...extra] = positionals;
  nonEmpty(values.dir, '--dir');
  if (extra.length) throw new UsageError('usage: rex-info skill install [--dir DIR] | skill show');
  if (sub === 'show' && values.dir === undefined) {
    process.stdout.write(await readSkill());
    return 0;
  }
  if (sub === 'install') {
    process.stdout.write(`installed ${await installSkill(values.dir)}\n`);
    return 0;
  }
  throw new UsageError('usage: rex-info skill install [--dir DIR] | skill show');
}

async function cmdSteps(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: { pid: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true, strict: true });
  const [action, ...texts] = positionals;
  const pidText = nonEmpty(values.pid, '--pid');
  if (pidText !== undefined && !/^[1-9]\d*$/.test(pidText)) throw new UsageError('--pid needs a process id');
  const known = ['plan', 'add', 'next', 'done', 'clear', 'show'] as const;
  if (!known.includes(action as (typeof known)[number])) throw new UsageError('usage: rex-info steps plan|add|next|done|clear|show [STEP...] [--pid PID] [--json]');
  const kind = action as (typeof known)[number];
  if ((kind === 'done' || kind === 'clear' || kind === 'show') && texts.length) throw new UsageError(`steps ${kind} takes no text`);
  if (kind === 'next' && texts.length > 1) throw new UsageError('steps next takes one step at most (quote it)');
  const out = await runSteps({ action: kind, texts, ...(pidText ? { pid: Number(pidText) } : {}) });
  process.stdout.write(values.json ? `${JSON.stringify(out, null, 2)}\n` : out.text);
  if (out.warning) process.stderr.write(`rex-info: ${safe(out.warning)}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  ignoreEpipe();
  try {
    switch (command) {
      case 'ui':
        return await cmdUi(rest);
      case 'status':
        return await cmdStatus(rest);
      case 'show':
        return await cmdShow(rest);
      case 'hide':
        return await cmdHide(rest);
      case 'open':
        return await cmdOpen(rest);
      case 'skill':
        return await cmdSkill(rest);
      case 'steps':
        return await cmdSteps(rest);
      case 'doctor':
        if (rest.length) throw new UsageError('doctor takes no arguments');
        return doctor();
      case '--version':
      case '-V':
      case 'version':
        process.stdout.write(`${version()}\n`);
        return 0;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP);
        return command === undefined ? EX_USAGE : 0;
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (e) {
    const err = e as Error & { code?: string };
    const usage = e instanceof UsageError || (typeof err.code === 'string' && err.code.startsWith('ERR_PARSE_ARGS'));
    process.stderr.write(`rex-info: ${safe(err.message)}\n`);
    if (usage) process.stderr.write('Run `rex-info help` for usage.\n');
    return usage ? EX_USAGE : 1;
  }
}

/** `rex-info status | head`: the reader left, nothing to report. */
function ignoreEpipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EPIPE') process.exit(0);
      throw e;
    });
  }
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
