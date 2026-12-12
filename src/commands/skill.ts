/**
 * The agent skill ships inside the package (`skills/rex-info/SKILL.md`) and
 * is installed from there, so it always matches the installed CLI.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolves the same way from `src/commands/` (dev) and `dist/commands/` (installed). */
export const SKILL_SOURCE = fileURLToPath(new URL('../../skills/rex-info/SKILL.md', import.meta.url));

/** Claude Code's skills dir: `$CLAUDE_CONFIG_DIR/skills`, else `~/.claude/skills`. */
export function defaultSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills');
}

export function skillTarget(dir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(dir ?? defaultSkillsDir(env), 'rex-info', 'SKILL.md');
}

export function readSkill(): Promise<string> {
  return readFile(SKILL_SOURCE, 'utf8');
}

/**
 * Writes `<dir>/rex-info/SKILL.md` (default: `defaultSkillsDir()`) and
 * returns its path. The content goes to a uniquely named temp file in the
 * same directory, created with `wx` (never through an existing file or
 * symlink), then renamed over the target, so an agent never reads half a
 * file. The temp file is removed if anything fails.
 */
export async function installSkill(dir?: string): Promise<string> {
  const target = skillTarget(dir);
  const content = await readSkill();
  await mkdir(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.SKILL.md.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    await rename(tmp, target);
  } catch (e) {
    // EEXIST: the name belongs to someone else's file, which is not ours to remove.
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await rm(tmp, { force: true });
    throw e;
  }
  return target;
}
