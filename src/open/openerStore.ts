import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isMissing } from '../core/files.js';
import { ensurePrivateDir } from '../core/lock.js';
import type { Opener } from './open.js';
import { stateDir } from '../agents/steps.js';

/** A saved opener is one command line: anything longer is not one rex-info wrote. */
const MAX_SAVED = 4096;

/**
 * Where `o` saves the chosen opener: `<state dir>/prefs/opener`, in a
 * directory private to this user, since what it holds is run as a program.
 * Saved rather than kept in memory because the panel starts with Rex's
 * environment, not the shell's: a `REX_INFO_OPENER` exported in a shell
 * profile never reaches it.
 */
export function savedOpenerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'prefs', 'opener');
}

/**
 * The opener command line `o` saved, or undefined when none was. What it
 * holds is run, so it is read only from where `saveOpener` writes: `prefs`
 * must be a real directory of this user closed to others, and `opener` a
 * regular file in it (a symlink is refused, not followed). Once the
 * directory is private nobody else can swap the file between the check and
 * the read. Synchronous, so the panel knows its opener on its first frame
 * and `o` never races the read.
 *
 * @throws when the directory or the file fails those checks.
 */
export function readSavedOpener(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = savedOpenerPath(env);
  const dir = dirname(file);
  try {
    const d = lstatSync(dir);
    const uid = process.getuid?.();
    if (!d.isDirectory()) throw new Error(`${dir} is not a directory`);
    if (uid !== undefined && d.uid !== uid) throw new Error(`${dir} is owned by another user (uid ${d.uid})`);
    if ((d.mode & 0o077) !== 0) throw new Error(`${dir} is accessible to other users (mode ${(d.mode & 0o777).toString(8)})`);
    const f = lstatSync(file);
    if (!f.isFile()) throw new Error(`${file} is not a regular file`);
    if (f.size > MAX_SAVED) throw new Error(`${file}: larger than ${MAX_SAVED} bytes`);
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/** The command line that gives `opener` back through `openerFrom`. */
export function openerCommand(opener: Opener): string {
  return opener.kind === 'rex-nvim' ? 'rex-nvim' : opener.command;
}

/** Saves `opener` atomically (temporary file, then rename), `0600`. */
export async function saveOpener(opener: Opener, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const target = savedOpenerPath(env);
  await mkdir(dirname(dirname(target)), { recursive: true });
  await ensurePrivateDir(dirname(target));
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${openerCommand(opener)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
