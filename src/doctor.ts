import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gitEnv, remoteHost } from './git.js';
import { openerCandidates, openerFrom, rexNvimBin, which } from './open.js';
import { readSavedOpener } from './openerStore.js';
import { findLsof } from './procs.js';
import { SKILL_SOURCE, skillTarget } from './skill.js';

type Level = 'ok' | 'warn' | 'fail';

function versionOf(bin: string, args: string[]): string | undefined {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0];
  } catch (e) {
    return `(version unknown: ${(e as Error).message.split('\n')[0]})`;
  }
}

/** A file's text, or why it cannot be read (a directory, no permission), to report as a warning. */
/** True when `path` exists and this user may execute it, as the processes reader needs. */
function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    // Missing or not executable: both mean "not this candidate".
    return false;
  }
}

function readText(path: string): string | { error: string } {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    return { error: (e as NodeJS.ErrnoException).code ?? (e as Error).message };
  }
}

/**
 * Reports what works and what is missing. Only `fail` (the panel cannot work
 * at all: old Node, no git) exits non-zero; gh, lsof, Rex and rex-nvim are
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

  // glab only matters for GitLab remotes: its absence is a warning, like gh's.
  const glab = which('glab');
  if (!glab) {
    check('warn', 'glab not in PATH: no merge requests for GitLab remotes (brew install glab)');
  } else {
    check('ok', `${versionOf(glab, ['--version'])} (${glab})`);
    // Only the exit status is read: `glab auth status` can print token details. It is asked about one
    // host: origin's in the current directory when that is not github.com, else glab's default. Without
    // `--hostname` it may check every configured host, and one stale or unreachable login among them
    // makes it slow and fail.
    const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5_000, env: gitEnv() });
    const host = origin.status === 0 ? remoteHost(origin.stdout) : undefined;
    const target = host !== undefined && host !== 'github.com' ? host : undefined;
    const auth = spawnSync(glab, ['auth', 'status', ...(target ? ['--hostname', target] : [])], {
      stdio: 'ignore',
      timeout: 15_000,
      env: { ...process.env, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false', GLAB_SEND_TELEMETRY: 'false' },
    });
    if (auth.error) check('warn', `glab auth status could not run: ${auth.error.message}`);
    else
      check(
        auth.status === 0 ? 'ok' : 'warn',
        auth.status === 0 ? `glab is logged in to ${target ?? 'its default host'}` : `glab is not logged in to ${target ?? 'its default host'}: run glab auth login --hostname ${target ?? '<host>'} for GitLab merge requests`,
      );
  }

  const lsof = findLsof((name) => which(name), isExecutable);
  check(lsof ? 'ok' : 'warn', lsof ? `lsof ${lsof}: agents and servers in the worktrees` : 'lsof not found (PATH, /usr/sbin, /usr/bin): the processes section stays empty');
  const ps = which('ps');
  check(ps ? 'ok' : 'warn', ps ? `ps ${ps}` : 'ps not in PATH: the processes section stays empty');

  const rex = which('rex');
  check(rex ? 'ok' : 'warn', rex ? `rex CLI ${rex}` : 'rex CLI not in PATH (needed only for the Rex action)');
  check(
    process.env.REX_BLOCK ? 'ok' : 'warn',
    process.env.REX_BLOCK ? `inside a Rex pane (${process.env.REX_BLOCK})` : 'not inside a Rex pane',
  );

  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'rex');
  const luaFile = join(config, 'rex-info.lua');
  const luaInstalled = existsSync(luaFile);
  let required = false;
  const init = join(config, 'init.lua');
  if (existsSync(init)) required = /require\s*\(?\s*["']rex-info["']/.test(readFileSync(init, 'utf8'));
  check(
    luaInstalled && required ? 'ok' : 'warn',
    luaInstalled && required ? 'Rex action installed (rex-info.lua required from init.lua)' : 'Rex action not installed: see README, "Rex action"',
  );
  if (luaInstalled && required) {
    const lua = readText(luaFile);
    if (typeof lua !== 'string') check('warn', `cannot read ${luaFile}: ${lua.error}`);
    else if (!['rex_info_show', 'rex_info_hide'].every((name) => new RegExp(`name\\s*=\\s*["']${name}["']`).test(lua))) {
      // rex-info show/hide need these two actions; a copy from before them only has the toggle.
      check('warn', 'installed rex-info.lua is older than this CLI, copy rex/rex-info.lua again');
    }
  }

  const skill = skillTarget();
  if (!existsSync(skill)) {
    check('warn', `agent skill not installed (${skill}): run rex-info skill install`);
  } else {
    const installed = readText(skill);
    const bundled = readText(SKILL_SOURCE);
    if (typeof installed !== 'string') check('warn', `cannot read the agent skill ${skill}: ${installed.error}`);
    else if (typeof bundled !== 'string') check('warn', `cannot read the bundled agent skill ${SKILL_SOURCE}: ${bundled.error}`);
    else if (installed !== bundled) check('warn', `agent skill ${skill} differs from this version's: run rex-info skill install`);
    else check('ok', `agent skill installed (${skill})`);
  }

  const rexNvim = rexNvimBin();
  check(rexNvim ? 'ok' : 'warn', rexNvim ? `rex-nvim ${rexNvim}: files can open in Neovim in Rex` : 'rex-nvim not in PATH');
  const wanted = process.env.REX_INFO_OPENER;
  if (wanted?.trim()) {
    let problem: string | undefined;
    try {
      const o = openerFrom(wanted);
      if (o.kind !== 'rex-nvim' && !which(wanted.trim().split(/\s+/)[0]!)) problem = `${o.label} not found in PATH`;
    } catch (e) {
      problem = (e as Error).message;
    }
    if (problem) check('warn', `REX_INFO_OPENER=${wanted}: ${problem}`);
  }
  let saved: string | undefined;
  try {
    saved = readSavedOpener();
  } catch (e) {
    check('warn', `saved opener ignored: ${(e as Error).message}`);
  }
  const openers = openerCandidates(process.env, saved);
  check(
    openers.length ? 'ok' : 'warn',
    openers.length ? `files open with ${openers[0]!.label}${openers.length > 1 ? ` (o switches to ${openers.slice(1).map((o) => o.label).join(', ')})` : ''}` : 'no opener (rex-nvim, IDE launcher, $VISUAL/$EDITOR): opening a file only shows its path',
  );

  for (const [level, text] of results) process.stdout.write(`${level.padEnd(4)}  ${text}\n`);
  return results.some(([l]) => l === 'fail') ? 1 : 0;
}
