import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { editorOf, rexNvimBin, which } from './open.js';

type Level = 'ok' | 'warn' | 'fail';

function versionOf(bin: string, args: string[]): string | undefined {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0];
  } catch (e) {
    return `(version unknown: ${(e as Error).message.split('\n')[0]})`;
  }
}

/**
 * Reports what works and what is missing. Only `fail` (the panel cannot work
 * at all: old Node, no git) exits non-zero; gh, Rex and rex-nvim are
 * optional and each one only turns a feature off.
 */
export function doctor(): number {
  const results: Array<[Level, string]> = [];
  const check = (level: Level, text: string): void => {
    results.push([level, text]);
  };

  const major = Number(process.versions.node.split('.')[0]);
  check(major >= 22 ? 'ok' : 'fail', `node ${process.versions.node}${major >= 22 ? '' : ' (needs 22 or later)'}`);

  const git = which('git');
  check(git ? 'ok' : 'fail', git ? `${versionOf(git, ['--version'])} (${git})` : 'git not in PATH: nothing to show without it');

  const gh = which('gh');
  if (!gh) {
    check('warn', 'gh not in PATH: the PR section stays empty (brew install gh)');
  } else {
    check('ok', `${versionOf(gh, ['--version'])} (${gh})`);
    // Only the exit status is read: `gh auth status` can print token details.
    const auth = spawnSync(gh, ['auth', 'status'], { stdio: 'ignore', timeout: 10_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    if (auth.error) check('warn', `gh auth status could not run: ${auth.error.message}`);
    else check(auth.status === 0 ? 'ok' : 'warn', auth.status === 0 ? 'gh is logged in' : 'gh is not logged in: run gh auth login for the PR section');
  }

  const rex = which('rex');
  check(rex ? 'ok' : 'warn', rex ? `rex CLI ${rex}` : 'rex CLI not in PATH (needed only for the Rex action)');
  check(
    process.env.REX_BLOCK ? 'ok' : 'warn',
    process.env.REX_BLOCK ? `inside a Rex pane (${process.env.REX_BLOCK})` : 'not inside a Rex pane',
  );

  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'rex');
  const luaInstalled = existsSync(join(config, 'rex-info.lua'));
  let required = false;
  const init = join(config, 'init.lua');
  if (existsSync(init)) required = /require\s*\(?\s*["']rex-info["']/.test(readFileSync(init, 'utf8'));
  check(
    luaInstalled && required ? 'ok' : 'warn',
    luaInstalled && required ? 'Rex action installed (rex-info.lua required from init.lua)' : 'Rex action not installed: see README, "Rex action"',
  );

  const rexNvim = rexNvimBin();
  check(rexNvim ? 'ok' : 'warn', rexNvim ? `rex-nvim ${rexNvim}: enter opens files in Neovim in Rex` : 'rex-nvim not in PATH: enter falls back to $VISUAL/$EDITOR');
  const editor = editorOf();
  if (!rexNvim) check(editor ? 'ok' : 'warn', editor ? `editor fallback: ${editor}` : 'no $VISUAL/$EDITOR: enter can only show the path');

  for (const [level, text] of results) process.stdout.write(`${level.padEnd(4)}  ${text}\n`);
  return results.some(([l]) => l === 'fail') ? 1 : 0;
}
