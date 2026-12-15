import { render } from 'ink';
import { hostname } from 'node:os';
import { App } from './App.js';

/**
 * OSC 7, the sequence shells use to report their working directory. The
 * panel runs no shell, so it reports the directory itself: the Rex action
 * reads it back (`pwd` on the block) to tell whether a hidden panel still
 * belongs to the focused pane's repository.
 */
export function osc7(dir: string, host = hostname()): string {
  return `\x1b]7;file://${host}${dir.split('/').map(encodeURIComponent).join('/')}\x07`;
}

/**
 * Starts the panel in the terminal's alternate screen, so quitting gives the
 * scrollback back untouched. Loaded by `rex-info ui` only, through a dynamic
 * import: Ink and React never load for `status` or `doctor`.
 */
export async function runPanel(opts: { dir: string }): Promise<number> {
  process.stdout.write(osc7(opts.dir));
  const app = render(<App dir={opts.dir} block={process.env.REX_BLOCK} />, { alternateScreen: true });
  await app.waitUntilExit();
  return 0;
}
