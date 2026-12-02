import { execFile } from 'node:child_process';

/** What a finished subprocess left behind. */
export interface ExecResult {
  /** Exit status, or null when the process died from a signal or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the program could not be started (`ENOENT`) or was killed by the timeout. */
  error?: { code?: string; message: string; timedOut: boolean };
}

export interface ExecOptions {
  cwd: string;
  /** Milliseconds before the process is killed. */
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs a program with an argument list, never through a shell. Injected into
 * the git and gh readers so tests can replace it.
 */
export type Runner = (program: string, args: readonly string[], opts: ExecOptions) => Promise<ExecResult>;

export const DEFAULT_TIMEOUT_MS = 10_000;

/** Large enough for `git status` of a big monorepo with many untracked files. */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The real runner. A non-zero exit is not an error here: callers read the
 * code and stderr, because "no PR" or "not a repository" are answers, not
 * failures.
 */
export const execRunner: Runner = (program, args, opts) =>
  new Promise((resolve) => {
    execFile(
      program,
      [...args],
      // SIGKILL: a wrapper script that ignores SIGTERM must not hang a refresh.
      { cwd: opts.cwd, timeout: opts.timeout ?? DEFAULT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER, env: opts.env ?? process.env, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean; signal?: string | null };
        // execFile reports a non-zero exit as an error with a numeric code.
        if (typeof e.code === 'number') {
          resolve({ code: e.code, stdout, stderr });
          return;
        }
        const timedOut = e.killed === true && e.signal === 'SIGKILL';
        resolve({
          code: null,
          stdout,
          stderr,
          error: {
            ...(typeof e.code === 'string' ? { code: e.code } : {}),
            message: timedOut ? `${program} timed out after ${opts.timeout ?? DEFAULT_TIMEOUT_MS} ms` : e.message,
            timedOut,
          },
        });
      },
    );
  });
