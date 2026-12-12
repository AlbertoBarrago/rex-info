import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { which } from '../src/open/open.js';
import { ROOT } from './helpers.js';

/**
 * The Rex action runs `test/lua/rex-info_spec.lua` against a fake `rex`
 * global. Rex embeds its own Lua, so a standalone interpreter is only a test
 * tool: without one on PATH this test is reported as skipped, with the reason.
 */
const LUA = ['luajit', 'lua', 'lua5.4', 'lua5.1'].map((name) => which(name)).find(Boolean);

describe('Rex action (Lua)', () => {
  it('shows idempotently, tracks starting panels, hides, and toggles as before', { skip: LUA ? false : 'no Lua interpreter on PATH (luajit or lua)' }, () => {
    const r = spawnSync(LUA as string, [join(ROOT, 'test', 'lua', 'rex-info_spec.lua'), join(ROOT, 'rex', 'rex-info.lua')], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ok');
  });
});
