import { execRunner, type Runner } from '../core/exec.js';
import { rankPaths } from '../open/fuzzy.js';
import { findRepo, readProjectFiles } from '../repo/git.js';
import { type Opener, openerCandidates, openerFrom, openFile, validateTarget } from '../open/open.js';
import { readSavedOpener } from '../open/openerStore.js';

/** How many matches `--list` prints. */
export const LIST_LIMIT = 20;

/**
 * The opener `rex-info open` uses: `--with`, else `REX_INFO_OPENER`, else
 * the first one found (the one `o` saved leads them). Unlike the panel, an
 * explicit choice that does not work is an error here, not skipped: the
 * user asked for it by name.
 */
export function cliOpener(withCommand: string | undefined, env: NodeJS.ProcessEnv = process.env, saved?: string): Opener {
  if (withCommand !== undefined) return openerFrom(withCommand, env);
  if (env.REX_INFO_OPENER?.trim()) return openerFrom(env.REX_INFO_OPENER, env);
  const first = openerCandidates(env, saved)[0];
  if (!first) throw new Error('no opener found: install rex-nvim or an IDE launcher, or set REX_INFO_OPENER or $EDITOR');
  return first;
}

/** The paths `query` picks, best first: an exact path alone, else the fuzzy matches. */
export function matchFiles(paths: readonly string[], query: string, limit: number): string[] {
  if (paths.includes(query)) return [query];
  return rankPaths(paths, query, limit).map((m) => m.path);
}

export interface OpenOptions {
  dir: string;
  query: string;
  with?: string;
  list?: boolean;
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
  /** Whether stdin is a terminal: a terminal editor needs one. */
  tty?: boolean;
}

/**
 * `rex-info open QUERY`: finds the repository's file that best matches and
 * opens it, or with `--list` prints the best matches. Returns what to print;
 * throws when nothing matches or the file cannot be opened.
 */
export async function runOpen(opts: OpenOptions): Promise<string> {
  const runner = opts.runner ?? execRunner;
  const env = opts.env ?? process.env;
  const repo = await findRepo(opts.dir, runner);
  const { paths } = await readProjectFiles(repo.root, runner);
  const matches = matchFiles(paths, opts.query, opts.list ? LIST_LIMIT : 1);
  if (!matches.length) throw new Error(`no file matches "${opts.query}"`);
  if (opts.list) return matches.map((p) => `${p}\n`).join('');
  // Resolved after the match, so `--list` works on a machine with no editor at all.
  const opener = cliOpener(opts.with, env, opts.with === undefined ? readSavedOpener(env) : undefined);
  if (opener.kind === 'terminal' && !opts.tty) throw new Error(`${opener.label} runs in a terminal, and stdin is not one`);
  const path = matches[0]!;
  await openFile(opener, validateTarget(path, repo.root), (run) => run(), env);
  return opener.kind === 'terminal' ? '' : `opened ${path} with ${opener.label}\n`;
}
