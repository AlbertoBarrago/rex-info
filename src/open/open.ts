import type { Runner } from '../core/exec.js';
import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, relative, sep } from 'node:path';

/** Only a web URL from the forge may reach the system opener. */
export async function openPullRequest(url: string, cwd: string, runner: Runner): Promise<void> {
  const parsed = URL.parse(url);
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('invalid PR or MR link');
  }
  const program = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const result = await runner(program, [parsed.href], { cwd });
  if (result.code !== 0) throw new Error(result.error?.message || result.stderr.trim() || 'could not open browser');
}

/** Finds an executable in PATH without a shell. */
export function which(name: string, path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this directory: try the next one.
    }
  }
  return undefined;
}

/** True when `path` is `root` or below it. Both must already be physical paths. */
export function insideRoot(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Checks a changed file before anything opens it. The path comes from `git
 * status`, which lists whatever names are in the working tree: it must
 * exist, be a regular file, and resolve inside the repository root after
 * symlinks, so a tracked symlink pointing out of the project is refused.
 * Returns the physical path.
 */
export function validateTarget(relPath: string, root: string): string {
  if (isAbsolute(relPath)) throw new Error(`refusing to open an absolute path: ${relPath}`);
  const realRoot = realpathSync.native(root);
  const candidate = join(realRoot, relPath);
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    throw new Error(`file not found (deleted?): ${relPath}`);
  }
  if (!statSync(real).isFile()) throw new Error(`not a regular file: ${relPath}`);
  if (!insideRoot(real, realRoot)) throw new Error(`refusing to open ${relPath}: it resolves outside the repository ${realRoot}`);
  return real;
}

/**
 * The link rex-nvim reads as a path with no ambiguity:
 * `rex-nvim://open/abs/path`, percent-encoded. The plain path form is not
 * used: rex-nvim reads `FILE:LINE` suffixes, so a file named `a.ts:4` would
 * be taken for `a.ts` at line 4.
 */
export function rexNvimUrl(file: string): string {
  return `rex-nvim://open${file.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Splits $EDITOR into a program and its arguments on whitespace, without a
 * shell: `code -w` works, shell syntax does not (and is never evaluated).
 * `--` keeps a file named like an option from being read as one, for the
 * editors known to accept it.
 */
export function editorArgv(editor: string, file: string): string[] {
  const [program, ...args] = editor.trim().split(/\s+/);
  if (!program) throw new Error('$EDITOR is empty');
  return /^n?vim?$/.test(basename(program)) ? [program, ...args, '--', file] : [program, ...args, file];
}

/** The rex-nvim binary: `REX_INFO_REX_NVIM` when set (empty disables it), else the one in PATH. */
export function rexNvimBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.REX_INFO_REX_NVIM !== undefined) return env.REX_INFO_REX_NVIM || undefined;
  return which('rex-nvim', env.PATH);
}

export const REX_NVIM_TIMEOUT_MS = 10_000;
/** stderr kept from a failing program: enough for its message, bounded if it floods. */
const MAX_STDERR = 64 * 1024;

/**
 * Runs a program and waits for it. With `timeoutMs`, it is killed with
 * SIGKILL when it takes longer, and the wait ends right there: a grandchild
 * the program left behind (rex-nvim is a shell script) can hold the stderr
 * pipe open, so waiting for `close` could still hang. The interactive editor
 * gets no timeout: it runs as long as the user edits.
 */
function wait(program: string, args: string[], opts: { env: NodeJS.ProcessEnv; stdio: 'inherit' | 'ignore-stdin'; timeoutMs?: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    const name = basename(program);
    const child = spawn(program, args, { env: opts.env, stdio: opts.stdio === 'inherit' ? 'inherit' : ['ignore', 'ignore', 'pipe'] });
    let settled = false;
    const settle = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill('SIGKILL');
          child.stderr?.destroy();
          settle(new Error(`${name} timed out after ${opts.timeoutMs} ms`));
        }, opts.timeoutMs)
      : undefined;
    let stderr = '';
    child.stderr?.on('data', (b: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr = (stderr + b.toString()).slice(0, MAX_STDERR);
    });
    child.once('error', (e) => settle(new Error(`${name} failed: ${e.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) settle();
      else settle(new Error(`${name} exited with ${code ?? signal}${stderr.trim() ? `: ${stderr.trim().split('\n')[0]}` : ''}`));
    });
  });
}

/** Opens a validated file in the Neovim that rex-nvim finds (or starts) in Rex. */
export function openWithRexNvim(bin: string, file: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = REX_NVIM_TIMEOUT_MS): Promise<void> {
  return wait(bin, ['open', rexNvimUrl(file)], { env, stdio: 'ignore-stdin', timeoutMs });
}

/**
 * Opens a validated file with $VISUAL/$EDITOR in this terminal, and waits
 * for the editor to exit. The caller must hand the terminal over first.
 */
export function openWithEditor(editor: string, file: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [program, ...args] = editorArgv(editor, file);
  return wait(program!, args, { env, stdio: 'inherit' });
}

export function editorOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.VISUAL || env.EDITOR || undefined;
}

/**
 * What opens a file. `rex-nvim` hands it to the Neovim of the Rex session;
 * `gui` starts an editor or IDE detached (it has its own window, the panel
 * stays); `terminal` runs an editor in the caller's terminal, which it takes
 * over until it exits.
 */
export type Opener = { kind: 'rex-nvim'; label: string; bin: string } | { kind: 'gui' | 'terminal'; label: string; command: string };

/** Editors that draw inside the terminal. Any other command is taken for an app with its own window. */
const TERMINAL_EDITORS = new Set(['vi', 'vim', 'nvim', 'nano', 'pico', 'hx', 'helix', 'micro', 'kak', 'emacs', 'emacsclient', 'ne', 'joe', 'mg', 'ed']);

/** Editors and IDEs that `o` offers when their command-line launcher is in PATH. */
export const KNOWN_IDES = ['code', 'cursor', 'windsurf', 'zed', 'subl', 'idea', 'webstorm', 'pycharm', 'goland', 'fleet'] as const;

/**
 * An opener from a command line as `REX_INFO_OPENER`, `$EDITOR` or `--with`
 * give it: `rex-nvim`, or a program with arguments split on whitespace
 * (`code -r`), never through a shell.
 */
export function openerFrom(command: string, env: NodeJS.ProcessEnv = process.env): Opener {
  const program = command.trim().split(/\s+/)[0];
  if (!program) throw new Error('the opener command is empty');
  if (program === 'rex-nvim') {
    const bin = rexNvimBin(env);
    if (!bin) throw new Error('rex-nvim not found in PATH');
    return { kind: 'rex-nvim', label: 'rex-nvim', bin };
  }
  const name = basename(program);
  return { kind: TERMINAL_EDITORS.has(name) ? 'terminal' : 'gui', label: name, command: command.trim() };
}

/**
 * Every opener available, the default first: `REX_INFO_OPENER` when set,
 * then the one `o` saved (`saved`), rex-nvim, the known IDEs found in PATH,
 * and `$VISUAL`/`$EDITOR`. One per label, so `code` set in two places is
 * offered once. An invalid `REX_INFO_OPENER` or saved opener is left out
 * here; `doctor` and `rex-info open` report the first.
 */
export function openerCandidates(env: NodeJS.ProcessEnv = process.env, saved?: string): Opener[] {
  const out: Opener[] = [];
  const add = (o: Opener | undefined): void => {
    if (o && !out.some((x) => x.label === o.label)) out.push(o);
  };
  const tryFrom = (command: string | undefined): Opener | undefined => {
    if (!command?.trim()) return undefined;
    try {
      return openerFrom(command, env);
    } catch {
      return undefined;
    }
  };
  add(tryFrom(env.REX_INFO_OPENER));
  add(tryFrom(saved));
  const rexNvim = rexNvimBin(env);
  if (rexNvim) add({ kind: 'rex-nvim', label: 'rex-nvim', bin: rexNvim });
  for (const ide of KNOWN_IDES) if (which(ide, env.PATH)) add({ kind: 'gui', label: ide, command: ide });
  add(tryFrom(editorOf(env)));
  return out;
}

/**
 * Starts an app with its own window on a validated file and returns once it
 * has started: the process is detached, so it outlives the panel and never
 * holds the terminal. Its exit status is not watched (an IDE launcher may run
 * as long as the IDE); only a failure to start is reported.
 */
export function openDetached(command: string, file: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [program, ...args] = editorArgv(command, file);
  return new Promise((resolve, reject) => {
    const child = spawn(program!, args, { env, stdio: 'ignore', detached: true });
    child.once('error', (e) => reject(new Error(`${basename(program!)} failed: ${e.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Opens a validated file with `opener`. `inTerminal` runs a terminal editor:
 * the panel passes Ink's `suspendTerminal`, which hands the terminal over and
 * redraws when the editor exits; the CLI runs it directly.
 */
export function openFile(opener: Opener, file: string, inTerminal: (run: () => Promise<void>) => Promise<void>, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  switch (opener.kind) {
    case 'rex-nvim':
      return openWithRexNvim(opener.bin, file, env);
    case 'gui':
      return openDetached(opener.command, file, env);
    case 'terminal':
      return inTerminal(() => openWithEditor(opener.command, file, env));
  }
}
