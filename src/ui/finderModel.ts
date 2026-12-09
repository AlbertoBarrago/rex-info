import type { Key } from 'ink';

/** The `/` finder while it is open. */
export interface FinderState {
  query: string;
  /** Index of the selected result in the ranked list. */
  sel: number;
  /** The repository's files; undefined while they are being listed. */
  files?: string[];
  /** More files exist than were listed. */
  truncated?: boolean;
  /** Why the files could not be listed. */
  error?: string;
}

/** What a key asks the app to do besides changing the finder. */
export type FinderAction = 'none' | 'close' | 'submit';

/** Queries longer than this are cut: a paste of a whole file must not freeze the ranking. */
export const MAX_QUERY = 200;

/**
 * Applies one key (or a batch of typed characters: a paste, `rex send`) to
 * the finder. `count` is the number of results for the current query, to
 * keep the selection on one. A carriage return inside a batch submits what
 * was typed before it, so `rex send "app\r"` opens the best match for `app`.
 * Pure: the app runs the action.
 */
export function finderKey(state: FinderState, input: string, key: Key, count: number): { state: FinderState; action: FinderAction } {
  if (key.escape) return { state, action: 'close' };
  if (key.return) return { state, action: 'submit' };
  if (key.upArrow || (key.ctrl && input === 'p')) return { state: { ...state, sel: Math.max(0, state.sel - 1) }, action: 'none' };
  if (key.downArrow || (key.ctrl && input === 'n')) return { state: { ...state, sel: Math.max(0, Math.min(count - 1, state.sel + 1)) }, action: 'none' };
  if (key.backspace || key.delete) return { state: { ...state, query: [...state.query].slice(0, -1).join(''), sel: 0 }, action: 'none' };
  if (key.ctrl && input === 'u') return { state: { ...state, query: '', sel: 0 }, action: 'none' };
  if (key.ctrl || key.meta || key.tab) return { state, action: 'none' };
  const cr = input.indexOf('\r');
  // Control characters (escape sequences Ink did not parse, newlines) never land in the query.
  const typed = (cr === -1 ? input : input.slice(0, cr)).replace(/[\x00-\x1f\x7f]/g, '');
  const query = (state.query + typed).slice(0, MAX_QUERY);
  const next = query === state.query ? state : { ...state, query, sel: 0 };
  return { state: next, action: cr === -1 ? 'none' : 'submit' };
}
