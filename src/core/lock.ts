import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export interface LockOptions {
  /** How long to wait for another holder before giving up. */
  timeoutMs: number;
  /** How often to look again while another holder has the lock. */
  pollMs?: number;
}

/** Whether a process with this pid is running (EPERM: running, as another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/**
 * The pid in an existing lock file, or undefined when the file is gone or
 * does not hold one. A lock file is published complete (see `tryCreate`),
 * so one without a pid was damaged, never caught halfway through a write.
 */
async function holder(path: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (errno(err) === 'ENOENT') return undefined;
    throw err;
  }
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if (errno(err) !== 'ENOENT') throw err;
  }
}

/**
 * Creates `dir` readable by this user only, or checks that an existing one
 * is a real directory (not a symlink) owned by this user with no group or
 * other access. In a temp dir shared between users (`/tmp` on Linux), this
 * keeps another user from planting or holding our lock files.
 *
 * @throws when `dir` exists but fails one of those checks.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if (errno(err) !== 'EEXIST') throw err;
  }
  const st = await lstat(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (uid !== undefined && st.uid !== uid) throw new Error(`${dir} is owned by another user (uid ${st.uid})`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${dir} is accessible to other users (mode ${(st.mode & 0o777).toString(8)})`);
}

/**
 * Creates `path` holding this process's pid, or returns false if it exists.
 * The pid is written to a uniquely named file first and published with
 * link(), which is atomic and fails with EEXIST: readers never see the lock
 * file empty.
 */
async function tryCreate(path: string): Promise<boolean> {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}`;
  await writeFile(tmp, `${process.pid}\n`, { flag: 'wx' });
  try {
    await link(tmp, path);
    return true;
  } catch (err) {
    if (errno(err) === 'EEXIST') return false;
    throw err;
  } finally {
    await removeIfPresent(tmp);
  }
}

/**
 * Runs `fn` while holding the lock file at `path`, so two processes doing
 * the same thing run one after the other. The file holds the holder's pid;
 * a file whose pid is no longer running (its holder crashed), or that holds
 * no pid, is stale and is taken over. Two waiters that find the
 * same stale file at the same moment could both take it over: that needs a
 * crash first, and the worst outcome is the race this lock prevents.
 *
 * @throws when another live process keeps the lock past `timeoutMs`, or on
 * any file system error other than the ones handled above.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions): Promise<T> {
  const pollMs = opts.pollMs ?? 50;
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    if (await tryCreate(path)) break;
    const pid = await holder(path);
    if (pid === undefined || !alive(pid)) {
      await removeIfPresent(path);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${path} (held by pid ${pid})`);
    }
    await sleep(pollMs);
  }
  try {
    return await fn();
  } finally {
    await removeIfPresent(path);
  }
}
