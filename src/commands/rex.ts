import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execRunner, type Runner } from '../core/exec.js';
import { ensurePrivateDir, withLock } from '../core/lock.js';

/**
 * A Lua action runs for up to 30 s before Rex gives up on it; a few seconds
 * more so Rex's own timeout message is the one reported.
 */
const REX_DO_TIMEOUT_MS = 35_000;

/**
 * Lock file serializing the actions run for one pane. Two `rex-info show`
 * started together for the same pane would otherwise both find no panel and
 * open two: Rex runs concurrent actions without sharing the Lua state the
 * idempotency relies on, so the guard has to be here, before `rex do`.
 */
export function paneLockPath(block: string, env: NodeJS.ProcessEnv = process.env): string {
  // A per-user directory (the temp dir is shared between users on Linux), and
  // a hash of the block id: any id maps to a safe name, and distinct ids never collide.
  const dir = join(env.TMPDIR || tmpdir(), `rex-info-${process.getuid?.() ?? 'user'}`);
  return join(dir, `${createHash('sha256').update(block).digest('hex').slice(0, 32)}.lock`);
}

export function rexBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.REX_BIN || 'rex';
}

/** The pane to act for: `--block`, else the pane this process runs in. */
export function anchorBlock(block: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const id = block ?? env.REX_BLOCK;
  if (!id) throw new Error('not inside a Rex pane ($REX_BLOCK is unset); pass --block');
  return id;
}

/**
 * Whether rex's error says it does not know `action` itself. `rex do` prints
 * `no action named "<action>"`; the API code `not_found` counts only with the
 * quoted action name in the same message, so a missing block that happens to
 * mention the action is reported as rex said it.
 */
export function isUnknownAction(message: string, action: string): boolean {
  const quoted = `"${action}"`;
  if (message.includes(`no action named ${quoted}`)) return true;
  return /\bnot_found\b/.test(message) && message.includes(quoted);
}

/**
 * Runs an action from `rex/rex-info.lua` for `block` through `rex do`, with
 * `--autostart=false` so it can never start a server as a side effect, one
 * at a time per pane (`paneLockPath`).
 * An unknown action (`isUnknownAction`) means the Lua file is not installed,
 * or not reloaded; any other failure carries rex's stderr as is.
 */
export async function rexDo(
  action: string,
  block: string,
  args: Record<string, string> | undefined,
  run: Runner = execRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const bin = rexBin(env);
  const argv = ['--autostart=false', 'do', '-b', block, action];
  if (args) argv.push('--args', JSON.stringify(args));
  const lock = paneLockPath(block, env);
  await ensurePrivateDir(dirname(lock));
  const r = await withLock(lock, () => run(bin, argv, { cwd: process.cwd(), timeout: REX_DO_TIMEOUT_MS, env }), {
    // One rex do ahead of this one at most, in practice: wait as long as it can take.
    timeoutMs: REX_DO_TIMEOUT_MS + 5_000,
  });
  if (r.error?.code === 'ENOENT') throw new Error(`'${bin}' not found on PATH (set REX_BIN)`);
  if (r.error) throw new Error(`rex do ${action} failed: ${r.error.message}`);
  if (r.code === 0) return;
  const detail = r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`;
  if (isUnknownAction(detail, action)) {
    throw new Error(
      `the Rex action ${action} is not installed: copy rex/rex-info.lua to ~/.config/rex/ and reload (README, "Rex action"), then run rex-info doctor (rex said: ${detail})`,
    );
  }
  throw new Error(`rex do ${action} failed: ${detail}`);
}
