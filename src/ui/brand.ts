/**
 * The panel's identity: a terminal-faced mascot beside a rounded box-drawing
 * wordmark. Pure strings, so tests check the art without Ink.
 *
 * The glyphs avoid interlocking hooked strokes on purpose: the first draft,
 * in a figlet "Calvin S" style, drew an `x` that read as a swastika.
 */

/** The mascot: a little terminal with a face. */
export const FACE = ['╭─────╮', '│ ◕ ◕ │', '╰──▽──╯'] as const;

/** The one-glyph mascot for a pane too narrow or short for the banner. */
export const FACE_COMPACT = '◕▽◕';

/** Three rows per letter, all rows of a letter the same width. */
const GLYPHS: Record<string, readonly [string, string, string]> = {
  r: ['╭─╴', '│  ', '╵  '],
  e: ['╭─╮', '├─╯', '╰─╴'],
  x: ['╲ ╱', ' ╳ ', '╱ ╲'],
  i: ['╷', '│', '╵'],
  n: ['╭─╮', '│ │', '╵ ╵'],
  f: ['╭─╴', '├─ ', '╵  '],
  o: ['╭─╮', '│ │', '╰─╯'],
};

/** A word in the wordmark font, letters one column apart. Letters outside the font throw: the art is fixed. */
export function wordmark(word: string): [string, string, string] {
  const letters = [...word].map((c) => {
    const g = GLYPHS[c];
    if (!g) throw new Error(`no glyph for ${JSON.stringify(c)}`);
    return g;
  });
  return [0, 1, 2].map((row) => letters.map((g) => g[row]).join(' ')) as [string, string, string];
}

export const WORD_REX = wordmark('rex');
export const WORD_INFO = wordmark('info');

/** Columns between the face and the wordmark, and between its two words. */
export const BANNER_GAP = 2;
export const BANNER_ROWS = FACE.length;
/** Columns the art needs, inside the panel's padding. */
export const BANNER_WIDTH = FACE[0].length + BANNER_GAP + WORD_REX[0].length + BANNER_GAP + WORD_INFO[0].length;
