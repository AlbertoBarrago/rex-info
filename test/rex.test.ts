import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, tempDir } from './helpers.js';

const CLI = join(ROOT, 'src', 'cli.ts');
// Resolved here: `--import tsx` would be looked up from the child's cwd (a temp dir).
const TSX = import.meta.resolve('tsx');
const BUNDLED_SKILL = readFileSync(join(ROOT, 'skills', 'rex-info', 'SKILL.md'), 'utf8');

/**
 * A fake `rex` that writes its argv (one per line) to a log, then prints
 * `stderr` and exits with `code`.
 */
function stubRex(opts: { code?: number; stderr?: string } = {}): { bin: string; argv: () => string[] } {
  const dir = tempDir();
  const bin = join(dir, 'rex');
  const log = join(dir, 'argv.log');
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${opts.stderr ? `printf '%s\\n' ${JSON.stringify(opts.stderr)} >&2\n` : ''}exit ${opts.code ?? 0}\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argv: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : []) };
}

function cli(args: string[], env: Record<string, string | undefined>, cwd = tempDir()): SpawnSyncReturns<string> {
  const base: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete base.REX_BLOCK;
  delete base.REX_BIN;
  delete base.CLAUDE_CONFIG_DIR;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8', input: '', env: base });
}

describe('show and hide', () => {
  it('show runs rex_info_show for $REX_BLOCK without a dir by default', () => {
    const rex = stubRex();
    const r = cli(['show'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rex.argv(), ['--autostart=false', 'do', '-b', 'block:1', 'rex_info_show']);
  });

  it('show sends -C as an absolute physical path, and --block wins over $REX_BLOCK', () => {
    const rex = stubRex();
    const cwd = tempDir();
    mkdirSync(join(cwd, 'proj'));
    symlinkSync(join(cwd, 'proj'), join(cwd, 'link'));
    const r = cli(['show', '-C', 'link', '--block', 'block:2'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' }, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rex.argv(), ['--autostart=false', 'do', '-b', 'block:2', 'rex_info_show', '--args', JSON.stringify({ dir: join(cwd, 'proj') })]);
  });

  it('show rejects a missing -C directory before calling rex', () => {
    const rex = stubRex();
    const r = cli(['show', '-C', join(tempDir(), 'nope')], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no such directory/);
    assert.deepEqual(rex.argv(), []);
  });

  it('hide runs rex_info_hide for $REX_BLOCK or --block', () => {
    const rex = stubRex();
    assert.equal(cli(['hide'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' }).status, 0);
    assert.deepEqual(rex.argv(), ['--autostart=false', 'do', '-b', 'block:1', 'rex_info_hide']);
    assert.equal(cli(['hide', '--block', 'block:3'], { REX_BIN: rex.bin }).status, 0);
    assert.deepEqual(rex.argv(), ['--autostart=false', 'do', '-b', 'block:3', 'rex_info_hide']);
  });

  it('fails clearly outside a Rex pane', () => {
    const rex = stubRex();
    for (const command of ['show', 'hide']) {
      const r = cli([command], { REX_BIN: rex.bin });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /not inside a Rex pane/);
    }
    assert.deepEqual(rex.argv(), []);
  });

  it('recognizes the message rex do really prints for an unknown action', () => {
    // Captured from rex do against a live server on 2026-12-02.
    const rex = stubRex({ code: 1, stderr: 'Error: no action named "rex_info_show". Run "rex actions" to list them.' });
    const r = cli(['show'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /rex_info_show is not installed/);
    assert.match(r.stderr, /no action named/);
  });

  it('says the Lua action is not installed when rex does not know it', () => {
    const rex = stubRex({ code: 1, stderr: 'Error: not_found: action "rex_info_show" not found' });
    const r = cli(['show'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /rex_info_show is not installed/);
    assert.match(r.stderr, /rex-info doctor/);
    assert.match(r.stderr, /not_found/);
  });

  it("surfaces rex's stderr on any other failure, and a missing rex binary", () => {
    const rex = stubRex({ code: 1, stderr: 'init.lua:12: cannot open the panel: conflict' });
    const r = cli(['hide'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /rex do rex_info_hide failed: init\.lua:12: cannot open the panel: conflict/);
    const missing = cli(['hide'], { REX_BIN: join(tempDir(), 'no-rex'), REX_BLOCK: 'block:1' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /not found on PATH \(set REX_BIN\)/);
  });
});

describe('explicit empty values', () => {
  it('are usage errors, before calling rex or touching the filesystem', () => {
    const rex = stubRex();
    const env = { REX_BIN: rex.bin, REX_BLOCK: 'block:1' };
    for (const args of [['show', '--block='], ['show', '--block', ''], ['show', '-C', ''], ['show', '--cwd='], ['hide', '--block=']]) {
      const r = cli(args, env);
      assert.equal(r.status, 64, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /needs a value/);
    }
    assert.deepEqual(rex.argv(), []);

    const cwd = tempDir();
    const skill = cli(['skill', 'install', '--dir='], { CLAUDE_CONFIG_DIR: join(cwd, 'claude') }, cwd);
    assert.equal(skill.status, 64, skill.stderr);
    assert.match(skill.stderr, /--dir needs a value/);
    assert.deepEqual(readdirSync(cwd), []);
  });
});

describe('unknown action matching', () => {
  it('keeps any other not-found error as rex said it, even when it names the action', () => {
    const stderr = 'Error: not_found: block block:gone not found while running rex_info_show';
    const rex = stubRex({ code: 1, stderr });
    const r = cli(['show'], { REX_BIN: rex.bin, REX_BLOCK: 'block:gone' });
    assert.equal(r.status, 1);
    assert.equal(r.stderr, `rex-info: rex do rex_info_show failed: ${stderr}\n`);
    assert.doesNotMatch(r.stderr, /not installed/);
  });

  it('does not take another action\'s name for this one', () => {
    const stderr = 'Error: no action named "rex_info_show_old". Run "rex actions" to list them.';
    const rex = stubRex({ code: 1, stderr });
    const r = cli(['show'], { REX_BIN: rex.bin, REX_BLOCK: 'block:1' });
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stderr, /not installed/);
    assert.match(r.stderr, /rex do rex_info_show failed: Error: no action named "rex_info_show_old"/);
  });
});

describe('skill', () => {
  it('prints the bundled skill', () => {
    const r = cli(['skill', 'show'], {});
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, BUNDLED_SKILL);
    assert.match(r.stdout, /^---\nname: rex-info\ndescription: /);
  });

  it('installs into --dir, and rejects a missing subcommand', () => {
    const dir = tempDir();
    const r = cli(['skill', 'install', '--dir', dir], {});
    assert.equal(r.status, 0, r.stderr);
    const target = join(dir, 'rex-info', 'SKILL.md');
    assert.equal(r.stdout, `installed ${target}\n`);
    assert.equal(readFileSync(target, 'utf8'), BUNDLED_SKILL);
    assert.equal(cli(['skill'], {}).status, 64);
    // Only SKILL.md is left behind: the temp file was renamed over it.
    assert.deepEqual(readdirSync(join(dir, 'rex-info')), ['SKILL.md']);
  });

  it('installs into $CLAUDE_CONFIG_DIR/skills when set', () => {
    const config = tempDir();
    const r = cli(['skill', 'install'], { CLAUDE_CONFIG_DIR: config, HOME: tempDir() });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(config, 'skills', 'rex-info', 'SKILL.md'), 'utf8'), BUNDLED_SKILL);
  });

  it('removes its temp file and reports the error when the rename fails', () => {
    const dir = tempDir();
    // A non-empty directory where SKILL.md goes: the rename over it fails.
    mkdirSync(join(dir, 'rex-info', 'SKILL.md', 'x'), { recursive: true });
    const r = cli(['skill', 'install', '--dir', dir], {});
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^rex-info: .*(ENOTEMPTY|EISDIR|EEXIST|EPERM)/);
    assert.deepEqual(readdirSync(join(dir, 'rex-info')), ['SKILL.md']);
  });
});

describe('doctor skill check', () => {
  it('warns when the skill is missing or outdated, and passes when it matches', () => {
    const home = tempDir();
    const env = { HOME: home, XDG_CONFIG_HOME: undefined, CLAUDE_CONFIG_DIR: undefined };
    assert.match(cli(['doctor'], env).stdout, /^warn {2}agent skill not installed/m);

    const target = join(home, '.claude', 'skills', 'rex-info', 'SKILL.md');
    mkdirSync(join(home, '.claude', 'skills', 'rex-info'), { recursive: true });
    writeFileSync(target, 'old\n');
    assert.match(cli(['doctor'], env).stdout, /^warn {2}agent skill .* differs from this version's/m);

    writeFileSync(target, BUNDLED_SKILL);
    const r = cli(['doctor'], env);
    assert.match(r.stdout, /^ok {4}agent skill installed/m);
    assert.equal(r.status, 0, r.stdout);
  });

  it('reads the skill from $CLAUDE_CONFIG_DIR, and only warns when the path is a directory', () => {
    const config = tempDir();
    const env = { HOME: tempDir(), CLAUDE_CONFIG_DIR: config };
    mkdirSync(join(config, 'skills', 'rex-info', 'SKILL.md'), { recursive: true });
    const r = cli(['doctor'], env);
    assert.match(r.stdout, /^warn {2}cannot read the agent skill .*SKILL\.md: EISDIR/m);
    // The checks after it still ran.
    assert.match(r.stdout, /rex-nvim|editor/);
    assert.equal(r.status, 0, r.stdout);
  });
});

describe('doctor Lua check', () => {
  const BUNDLED_LUA = readFileSync(join(ROOT, 'rex', 'rex-info.lua'), 'utf8');

  /** An XDG config dir whose rex/init.lua (given text) loads the given rex-info.lua. */
  function rexConfig(lua: string, init = 'require("rex-info")\n'): string {
    const xdg = tempDir();
    mkdirSync(join(xdg, 'rex'));
    writeFileSync(join(xdg, 'rex', 'init.lua'), init);
    writeFileSync(join(xdg, 'rex', 'rex-info.lua'), lua);
    return xdg;
  }

  /**
   * A fake `rex` for `config check --json`: prints `prelude` (a config's Lua print output) and then
   * a report listing `actions`, or exits 1 when `actions` is undefined. Logs its argv.
   */
  function stubRexCheck(actions: string[] | undefined, prelude = ''): { bin: string; argv: () => string[] } {
    const dir = tempDir();
    const bin = join(dir, 'rex');
    const log = join(dir, 'argv.log');
    const report = JSON.stringify({ path: 'x', actions: (actions ?? []).map((name) => ({ name, kind: 'lua' })) }, null, 2);
    writeFileSync(join(dir, 'out.txt'), prelude + report + '\n');
    writeFileSync(
      bin,
      actions === undefined
        ? `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho 'Error: the configuration has errors' >&2\nexit 1\n`
        : `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\ncat '${join(dir, 'out.txt')}'\n`,
    );
    chmodSync(bin, 0o755);
    return { bin, argv: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : []) };
  }

  const ALL = ['rex_info_show', 'rex_info_hide', 'rex_info_toggle'];

  it('warns when the installed rex-info.lua differs from the bundled one', () => {
    const old = 'rex.action{\n  name        = "rex_info_toggle",\n}\n';
    const r = cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: rexConfig(old), REX_BIN: stubRexCheck(['rex_info_toggle']).bin });
    assert.match(r.stdout, /^warn {2}Rex action not loaded by .*init\.lua \(missing rex_info_show, rex_info_hide\)/m);
    assert.match(r.stdout, /^warn {2}.*rex-info\.lua differs from this version's: copy rex\/rex-info\.lua again/m);
    assert.equal(r.status, 0, r.stdout);
  });

  it('accepts a copy of the current rex-info.lua', () => {
    const xdg = rexConfig(BUNDLED_LUA);
    const rex = stubRexCheck(ALL);
    const r = cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: xdg, REX_BIN: rex.bin });
    assert.match(r.stdout, /^ok {4}Rex action installed \(Rex loads rex_info_show, rex_info_hide, rex_info_toggle\)$/m);
    assert.doesNotMatch(r.stdout, /differs from this version's: copy/);
    assert.deepEqual(rex.argv(), ['config', 'check', '--json', join(xdg, 'rex', 'init.lua')]);
  });

  it('asks Rex, so a module loaded without a literal require counts, and skips the config\'s print output', () => {
    const init = 'local function use(n) pcall(require, n) end\nuse("rex-info")\n';
    const r = cli(['doctor'], {
      HOME: tempDir(),
      XDG_CONFIG_HOME: rexConfig(BUNDLED_LUA, init),
      REX_BIN: stubRexCheck(ALL, 'warning: rex plugin \'other\' not loaded: {\n\tdetail\n{ not json\n{"actions": 1}\n').bin,
    });
    assert.match(r.stdout, /^ok {4}Rex action installed \(Rex loads/m);
  });

  it('checks the file in REX_CONFIG when set', () => {
    const custom = join(tempDir(), 'custom.lua');
    writeFileSync(custom, '');
    const rex = stubRexCheck(ALL);
    cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: rexConfig(BUNDLED_LUA), REX_CONFIG: custom, REX_BIN: rex.bin });
    assert.deepEqual(rex.argv(), ['config', 'check', '--json', custom]);
  });

  it('falls back to the require line, and says why, when rex config check fails', () => {
    const r = cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: rexConfig(BUNDLED_LUA), REX_BIN: stubRexCheck(undefined).bin });
    assert.match(r.stdout, /^ok {4}Rex action installed \(rex-info\.lua required from init\.lua\); rex config check could not tell: Error: the configuration has errors$/m);

    const missing = cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: rexConfig(BUNDLED_LUA, ''), REX_BIN: join(tempDir(), 'no-rex') });
    assert.match(missing.stdout, /^warn {2}Rex action not installed: see README, "Rex action"; rex config check could not tell: spawn(Sync)? .*no-rex ENOENT$/m);
  });

  it('warns without asking Rex when rex-info.lua is not installed', () => {
    const xdg = tempDir();
    const rex = stubRexCheck(ALL);
    const r = cli(['doctor'], { HOME: tempDir(), XDG_CONFIG_HOME: xdg, REX_BIN: rex.bin });
    assert.match(r.stdout, /^warn {2}Rex action not installed: see README, "Rex action"$/m);
    assert.deepEqual(rex.argv(), []);
  });
});
