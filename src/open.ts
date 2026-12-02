import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, relative, sep } from 'node:path';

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
