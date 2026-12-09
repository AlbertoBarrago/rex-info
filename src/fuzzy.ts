/** A path that matched a query, with where it matched. */
export interface FuzzyMatch {
  path: string;
  score: number;
  /** Indexes (UTF-16) of the matched characters in `path`, ascending: the view highlights them. */
  positions: number[];
}

const SCORE_MATCH = 16;
/** A character matched right after the previous one: `app` in `App.tsx` beats `a…p…p`. */
const BONUS_CONSECUTIVE = 24;
/** A match at the start of a word (after `/`, `-`, `_`, `.`, a space, or a lower-to-upper case change). */
const BONUS_BOUNDARY = 12;
/** A match inside the file name, where people usually aim, rather than in its directories. */
const BONUS_BASENAME = 8;
/** Breaking a run costs more than its length: `app` in a directory beats `a-p-p` scattered in a file name. */
const PENALTY_GAP_START = 6;
/** Characters skipped before or between matches cost a little each. */
const PENALTY_GAP = 1;

function isBoundary(path: string, i: number): boolean {
  if (i === 0) return true;
  const prev = path[i - 1]!;
  if ('/-_. '.includes(prev)) return true;
  const cur = path[i]!;
  return prev === prev.toLowerCase() && prev !== prev.toUpperCase() && cur === cur.toUpperCase() && cur !== cur.toLowerCase();
}

/**
 * Scores `path` against `query` as an ordered subsequence: every query
 * character must appear in the path, in order. Smart case: a query with an
 * upper-case letter matches case-sensitively, otherwise case is ignored.
 * Whitespace in the query is ignored. Undefined when it does not match.
 *
 * The match is greedy from the end of the path backwards
 * (`basename first`), then refined forward: good enough for file names, and
 * linear, so ranking a large repository on every key stays fast.
 */
export function fuzzyMatch(path: string, query: string): FuzzyMatch | undefined {
  const q = query.replace(/\s+/g, '');
  if (!q) return { path, score: 0, positions: [] };
  const sensitive = q !== q.toLowerCase();
  const hay = sensitive ? path : path.toLowerCase();
  const needle = sensitive ? q : q.toLowerCase();

  // Backward pass: the latest possible start, so matches lean toward the file name.
  let qi = needle.length - 1;
  let start = -1;
  for (let i = hay.length - 1; i >= 0 && qi >= 0; i--) {
    if (hay[i] === needle[qi]) {
      if (qi === 0) start = i;
      qi--;
    }
  }
  if (qi >= 0 || start < 0) return undefined;

  // Forward pass from there: the earliest positions after `start`, which keeps runs together.
  const positions: number[] = [];
  qi = 0;
  for (let i = start; i < hay.length && qi < needle.length; i++) {
    if (hay[i] === needle[qi]) {
      positions.push(i);
      qi++;
    }
  }

  const baseStart = path.lastIndexOf('/') + 1;
  let score = 0;
  let prev = -1;
  for (const p of positions) {
    score += SCORE_MATCH;
    if (p === prev + 1 && prev >= 0) score += BONUS_CONSECUTIVE;
    else if (prev >= 0) score -= PENALTY_GAP_START + PENALTY_GAP * (p - prev - 1);
    else score -= PENALTY_GAP * p;
    if (isBoundary(path, p)) score += BONUS_BOUNDARY;
    if (p >= baseStart) score += BONUS_BASENAME;
    prev = p;
  }
  // Shorter paths win ties: `App.tsx` before `src/ui/App.tsx.snap`.
  score -= Math.floor(path.length / 8);
  return { path, score, positions };
}

/**
 * The paths that match `query`, best first, at most `limit`. Ties keep the
 * input order (git lists paths sorted), so the list does not jump around
 * while typing. An empty query keeps every path in input order.
 */
export function rankPaths(paths: readonly string[], query: string, limit = Infinity): FuzzyMatch[] {
  const out: FuzzyMatch[] = [];
  for (const p of paths) {
    const m = fuzzyMatch(p, query);
    if (m) out.push(m);
  }
  if (query.trim()) out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}
