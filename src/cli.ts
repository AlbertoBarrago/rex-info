#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { doctor } from './doctor.js';
import { formatJson, formatText, safe } from './format.js';
import { snapshot } from './snapshot.js';

/** sysexits(3) usage error, as rex-nvim and rex-scry use it. */
const EX_USAGE = 64;

class UsageError extends Error {}

const HELP = `rex-info: project info for the repo you're working in, one key away.

Usage:
  rex-info ui [-C DIR]                     live panel: git status, commits, PR, worktrees
  rex-info status [-C DIR] [--json]        one snapshot of the same data
                  [--no-pr]                skip the gh call (offline, scripts)
  rex-info doctor                          check the setup
  rex-info --help | --version

Options:
  -C, --cwd DIR        the directory whose repository to show (default: current directory)

Panel keys: j/k or arrows move through changed files, enter opens one
(rex-nvim, else $VISUAL/$EDITOR), r refreshes everything, q quits.
`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

/** The -C directory, checked and made physical so it compares equal to git's paths. */
function directory(cwd: string | undefined): string {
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

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  ignoreEpipe();
  try {
    switch (command) {
      case 'ui':
        return await cmdUi(rest);
      case 'status':
        return await cmdStatus(rest);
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
