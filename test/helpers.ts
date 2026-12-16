import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const TMP = realpathSync.native(tmpdir());

// Tests must not depend on the developer's git setup (signing, hooks, default
// branch) nor ever write to it: the global and system config are replaced by
// nothing for this process and every git it starts, including the code under
// test. GIT_CEILING_DIRECTORIES keeps a temp dir from being found inside some
// repository above it.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = TMP;
delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;

// Keep agent activity isolated from the developer's own session files.
process.env.CODEX_HOME = realpathSync.native(mkdtempSync(join(TMP, 'rex-info-codex-')));
process.env.CLAUDE_CONFIG_DIR = realpathSync.native(mkdtempSync(join(TMP, 'rex-info-claude-')));
process.env.REX_INFO_STATE_DIR = realpathSync.native(mkdtempSync(join(TMP, 'rex-info-state-')));

/** A fresh temp dir (physical path), with the given files created in it. */
export function tempDir(files: Record<string, string> = {}): string {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'rex-info-')));
  write(dir, files);
  return dir;
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

/** Runs git in `cwd` and returns its trimmed stdout; throws with stderr on failure. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Identity and settings for one repository, set in its own config only. */
export function configure(dir: string): void {
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

/** A new repository on branch `main`, with the files committed when `commit` is set. */
export function repo(files: Record<string, string> = {}, opts: { commit?: boolean; branch?: string } = {}): string {
  const dir = tempDir(files);
  git(dir, 'init', '-q', '-b', opts.branch ?? 'main');
  configure(dir);
  if (opts.commit !== false && Object.keys(files).length > 0) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial');
  }
  return dir;
}

/** Writes files and commits them. */
export function commit(dir: string, message: string, files: Record<string, string>): void {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

/** A bare repository to act as `origin`. */
export function bare(): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '--bare', '-b', 'main');
  return dir;
}
