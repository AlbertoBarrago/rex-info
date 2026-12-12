import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensurePrivateDir, withLock } from '../src/core/lock.js';
import { paneLockPath, rexDo } from '../src/commands/rex.js';
import type { Runner } from '../src/core/exec.js';
import { tempDir } from './helpers.js';

/** A pid that is certainly not running: a child that has already exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '']);
  assert.ok(r.pid);
  return r.pid;
}

describe('withLock', () => {
  it('runs two holders one after the other and removes the file', async () => {
    const path = join(tempDir(), 'x.lock');
    const events: string[] = [];
    const job = (name: string) =>
      withLock(
        path,
        async () => {
          events.push(`${name} in`);
          await sleep(30);
          events.push(`${name} out`);
        },
        { timeoutMs: 2_000, pollMs: 5 },
      );
    await Promise.all([job('a'), job('b')]);
    // Either may win; each must leave before the other enters.
    assert.equal(events.length, 4);
    assert.equal(events[0].split(' ')[0], events[1].split(' ')[0]);
    assert.deepEqual([events[0].endsWith(' in'), events[1].endsWith(' out'), events[2].endsWith(' in'), events[3].endsWith(' out')], [true, true, true, true]);
    assert.equal(existsSync(path), false);
  });

  it('releases the lock when fn throws', async () => {
    const path = join(tempDir(), 'x.lock');
    await assert.rejects(withLock(path, async () => Promise.reject(new Error('boom')), { timeoutMs: 100 }), /boom/);
    assert.equal(existsSync(path), false);
  });

  it('takes over a lock whose holder is no longer running', async () => {
    const path = join(tempDir(), 'x.lock');
    writeFileSync(path, `${deadPid()}\n`);
    assert.equal(await withLock(path, async () => 'ran', { timeoutMs: 100 }), 'ran');
  });

  it('takes over a lock file without a pid', async () => {
    const path = join(tempDir(), 'x.lock');
    writeFileSync(path, '');
    assert.equal(await withLock(path, async () => 'ran', { timeoutMs: 100 }), 'ran');
  });

  it('times out on a lock held by a live process, and leaves it in place', async () => {
    const path = join(tempDir(), 'x.lock');
    writeFileSync(path, `${process.pid}\n`);
    await assert.rejects(withLock(path, async () => 'ran', { timeoutMs: 50, pollMs: 5 }), new RegExp(`held by pid ${process.pid}`));
    assert.equal(existsSync(path), true);
  });
});

describe('rexDo pane lock', () => {
  it('runs concurrent actions for the same pane one at a time', async () => {
    const env = { ...process.env, TMPDIR: tempDir() };
    let running = 0;
    let most = 0;
    const run: Runner = async () => {
      running++;
      most = Math.max(most, running);
      await sleep(30);
      running--;
      return { code: 0, stdout: '', stderr: '' };
    };
    await Promise.all([rexDo('rex_info_show', 'block:1', undefined, run, env), rexDo('rex_info_show', 'block:1', undefined, run, env)]);
    assert.equal(most, 1);
    assert.equal(existsSync(paneLockPath('block:1', env)), false);
  });

  it('names the lock by a hash of the block id, in a per-user directory', () => {
    const path = paneLockPath('block:01a2/../x', { TMPDIR: '/tmp/t' });
    assert.equal(dirname(path), `/tmp/t/rex-info-${process.getuid?.() ?? 'user'}`);
    assert.match(path.slice(dirname(path).length + 1), /^[0-9a-f]{32}\.lock$/);
    assert.notEqual(paneLockPath('a/b', { TMPDIR: '/tmp/t' }), paneLockPath('a_b', { TMPDIR: '/tmp/t' }));
  });
});

describe('ensurePrivateDir', () => {
  it('creates the directory with no group or other access, and accepts it again', async () => {
    const dir = join(tempDir(), 'locks');
    await ensurePrivateDir(dir);
    await ensurePrivateDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it('refuses a directory other users can access', async () => {
    const dir = join(tempDir(), 'locks');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    await assert.rejects(ensurePrivateDir(dir), /accessible to other users \(mode 755\)/);
  });

  it('refuses a symlink, even to a private directory', async () => {
    const base = tempDir();
    const real = join(base, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(base, 'locks'));
    await assert.rejects(ensurePrivateDir(join(base, 'locks')), /is not a directory/);
  });
});
