import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { RepoPaths } from '../types.js';

export const DEBOUNCE_MS = 300;

export interface RepoWatch {
  /** False when no watcher could be started: the caller relies on polling alone. */
  watching: boolean;
  /** Why some watchers failed, for the status line. */
  errors: string[];
  close(): void;
}

/**
 * Watches what git changes on every operation that matters to the panel:
 * HEAD and the index (this worktree's git dir), refs and packed-refs (the
 * common dir, shared by all worktrees). Events are debounced into one call
 * of `onChange`, since a commit or a rebase touches many files in a burst.
 * Lock files are ignored: git creates and renames them around every write,
 * and the rename itself already reports the final name.
 */
export function watchRepo(repo: RepoPaths, onChange: () => void, debounceMs = DEBOUNCE_MS): RepoWatch {
  const watchers: FSWatcher[] = [];
  const errors: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  const fire = (_event: string, name: string | Buffer | null): void => {
    if (typeof name === 'string' && name.endsWith('.lock')) return;
    clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
  };
  const add = (path: string, recursive: boolean): void => {
    if (!existsSync(path)) return;
    try {
      const w = watch(path, { recursive, persistent: false }, fire);
      // A watched directory that disappears (worktree removed) reports an error; polling carries on.
      w.on('error', (e) => errors.push(`${path}: ${e.message}`));
      watchers.push(w);
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`);
    }
  };
  add(repo.gitDir, false);
  if (repo.commonDir !== repo.gitDir) add(repo.commonDir, false);
  add(join(repo.commonDir, 'refs'), true);
  return {
    watching: watchers.length > 0,
    errors,
    close() {
      clearTimeout(timer);
      for (const w of watchers) w.close();
    },
  };
}
