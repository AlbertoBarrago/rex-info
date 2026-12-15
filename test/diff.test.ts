import assert from 'node:assert/strict';
import { symlinkSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readDiff } from '../src/repo/git.js';
import { git, repo, write } from './helpers.js';

describe('diff preview', () => {
  it('keeps cancelling changes separate and treats wildcard names literally', async () => {
    const dir = repo({ '*': 'original\n', other: 'other\n' });
    write(dir, { '*': 'staged\n', other: 'unrelated\n' });
    git(dir, 'add', '-A');
    write(dir, { '*': 'original\n' });
    const lines = await readDiff(dir, { kind: 'modified', path: '*', staged: true, unstaged: true });
    const boundary = lines.indexOf('UNSTAGED');
    assert.equal(lines[0], 'STAGED');
    assert.ok(boundary > 0);
    assert.ok(lines.slice(0, boundary).includes('+staged'));
    assert.ok(lines.slice(boundary).includes('+original'));
    assert.ok(!lines.includes('+unrelated'));
  });

  it('handles new files before the first commit and avoids untracked directories and links', async () => {
    const dir = repo({ '-a': 'new\n', 'folder/file': 'inside\n' }, { commit: false });
    symlinkSync('-a', join(dir, 'link'));
    const untracked = (path: string) => readDiff(dir, { kind: 'untracked', path, staged: false, unstaged: true });
    assert.ok((await untracked('-a')).includes('+new'));
    assert.deepEqual(await untracked('folder/'), ['Untracked directory']);
    assert.deepEqual(await untracked('link'), ['Cannot preview this untracked path']);
    git(dir, 'add', '--', '-a');
    assert.ok((await readDiff(dir, { kind: 'added', path: '-a', staged: true, unstaged: false })).includes('+new'));
  });

  it('previews an untracked name stored decomposed, and refuses a huge file without reading it', async () => {
    const dir = repo({ 'e\u0300.txt': 'accent\n', 'huge.log': '' }, { commit: false });
    truncateSync(join(dir, 'huge.log'), 17 * 1024 * 1024);
    const untracked = (path: string) => readDiff(dir, { kind: 'untracked', path, staged: false, unstaged: true });
    assert.ok((await untracked(process.platform === 'darwin' ? '\u00e8.txt' : 'e\u0300.txt')).includes('+accent'));
    assert.deepEqual(await untracked('huge.log'), ['File too large to preview']);
  });

  it('limits oversized previews and surfaces git errors', async () => {
    const file = { kind: 'modified', path: 'a', staged: false, unstaged: true } as const;
    const lines = await readDiff('/', file, async () => ({ code: 0, stdout: '+a\n'.repeat(5000), stderr: '' }));
    assert.equal(lines.at(-1), '… preview truncated');
    assert.equal(lines.length, 4002);
    await assert.rejects(readDiff('/', file, async () => ({ code: 2, stdout: '', stderr: 'fatal: bad index' })), /bad index/);
  });
});
