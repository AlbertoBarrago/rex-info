import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/core/exec.js';
import type { AgentSteps, ChangedFile, CheckSummary, Commit, PrError, Processes, PullRequest, Section } from '../src/core/types.js';
import { which } from '../src/open/open.js';
import { gitSnapshot, type GitInfo } from '../src/report/snapshot.js';
import { diffRecap, isEmptyRecap, readPlacement, watchPlacement, type RecapSnapshot } from '../src/ui/recap.js';
import { commit, git, repo, ROOT, write } from './helpers.js';

const HIDDEN_AT = 1_700_000_000_000;
const SECOND = HIDDEN_AT / 1000;

const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({ path, kind: 'modified', staged: false, unstaged: true, added: 1, deleted: 0, ...over });
const made = (sha: string, time = SECOND + 10): Commit => ({ sha, shortSha: sha, subject: `commit ${sha}`, time });

function gitInfo(o: { files?: ChangedFile[]; branch?: string; head?: string; commits?: Commit[]; truncated?: boolean } = {}): GitInfo {
  return {
    schemaVersion: 1,
    dir: '/r',
    takenAt: 0,
    repo: { ok: true, data: { root: '/r', gitDir: '/r/.git', commonDir: '/r/.git' } },
    status: { ok: true, data: { root: '/r', branch: o.branch ?? 'main', head: o.head ?? 'a', unborn: false, files: o.files ?? [] } as never },
    commits: { ok: true, data: { mode: 'recent', commits: o.commits ?? [made('a', SECOND - 100)], truncated: o.truncated ?? false } },
    worktrees: { ok: true, data: [] },
  };
}

const steps = (items: AgentSteps['items'], source: AgentSteps['source'] = 'rex-info'): AgentSteps => ({ source, items, updatedAt: 0 });
const agents = (...list: { pid: number; steps?: AgentSteps }[]): Section<Processes, never> => ({
  ok: true,
  data: {
    partial: false,
    list: list.map((p) => ({ pid: p.pid, startedAt: 1, kind: 'agent', agent: 'claude', command: 'claude', cwd: '/r', worktree: '/r', endpoints: [], activity: p.steps ? { steps: p.steps } : {} })),
  },
});
const pull = (checks: Partial<CheckSummary>, over: Partial<PullRequest> = {}): Section<PullRequest, PrError> => ({
  ok: true,
  data: { forge: 'github', number: 7, title: 't', state: 'OPEN', url: 'u', isDraft: false, checks: { pass: 0, fail: 0, pending: 0, failing: [], ...checks }, ...over },
});
const NO_PR: Section<PullRequest, PrError> = { ok: false, error: { kind: 'no-pr' } };

const snap = (o: Partial<RecapSnapshot> = {}): RecapSnapshot => ({ at: HIDDEN_AT, git: gitInfo(), pr: NO_PR, processes: agents(), ...o });
const later = (o: Partial<RecapSnapshot> = {}): RecapSnapshot => snap({ at: HIDDEN_AT + 60_000, ...o });

describe('diffRecap', () => {
  it('is empty when nothing changed', () => {
    const r = diffRecap(snap(), later());
    assert.equal(isEmptyRecap(r), true);
    assert.deepEqual(r.unknown, []);
    assert.equal(r.hiddenMs, 60_000);
  });

  it('tells new, updated and cleared files apart', () => {
    const before = snap({ git: gitInfo({ files: [file('same'), file('grown'), file('gone')] }) });
    const r = diffRecap(before, later({ git: gitInfo({ files: [file('same'), file('grown', { added: 9 }), file('new')] }) }));
    assert.deepEqual(r.files.added.map((f) => f.path), ['new']);
    assert.deepEqual(r.files.updated.map((f) => f.path), ['grown']);
    assert.deepEqual(r.files.cleared, ['gone']);
  });

  it('lists the commits above the old HEAD, whatever their date', () => {
    const r = diffRecap(snap(), later({ git: gitInfo({ head: 'c', commits: [made('c'), made('b', SECOND - 50), made('a', SECOND - 100)] }) }));
    assert.deepEqual(r.commits.map((c) => c.sha), ['c', 'b']);
    assert.equal(r.moreCommits, false);
  });

  it('counts only commits made since the hide when the old HEAD is not listed', () => {
    const r = diffRecap(snap(), later({ git: gitInfo({ branch: 'feat', head: 'z', commits: [made('z'), made('y', SECOND - 500)] }) }));
    assert.deepEqual(r.commits.map((c) => c.sha), ['z']);
    assert.deepEqual(r.branch, { from: 'main', to: 'feat' });
  });

  it('does not call new what a branch switched to already held', () => {
    const before = snap({ pr: pull({ pass: 1 }) });
    const commits = [made('c', SECOND - 50), made('b', SECOND - 60), made('a', SECOND - 100)];
    const r = diffRecap(before, later({ git: gitInfo({ branch: 'ahead', head: 'c', commits }), pr: pull({ pass: 5 }, { number: 9 }) }));
    assert.deepEqual(r.commits, []);
    assert.equal(r.checks, undefined);
    assert.deepEqual(r.branch, { from: 'main', to: 'ahead' });
    assert.deepEqual(r.unknown, []);
  });

  it('says when more new commits may exist than were listed', () => {
    const r = diffRecap(snap(), later({ git: gitInfo({ head: 'z', commits: [made('z'), made('y')], truncated: true }) }));
    assert.equal(r.moreCommits, true);
  });

  it('reports steps done meanwhile, once each, repeated texts included', () => {
    const before = agents({ pid: 1, steps: steps([{ text: 'test', state: 'done', finishedAt: HIDDEN_AT - 5 }, { text: 'code', state: 'active' }, { text: 'test', state: 'pending' }]) });
    const after = agents({ pid: 1, steps: steps([{ text: 'test', state: 'done', finishedAt: HIDDEN_AT - 5 }, { text: 'code', state: 'done' }, { text: 'test', state: 'done', finishedAt: HIDDEN_AT + 5 }]) });
    const r = diffRecap(snap({ processes: before }), later({ processes: after }));
    assert.deepEqual(r.steps, [{ pid: 1, agent: 'claude', text: 'code' }, { pid: 1, agent: 'claude', text: 'test' }]);
  });

  it('does not report old completions of a new agent or of another step source', () => {
    const before = agents({ pid: 1, steps: steps([], 'todo') });
    const items: AgentSteps['items'] = [{ text: 'old', state: 'done', finishedAt: HIDDEN_AT - 1 }, { text: 'undated', state: 'done' }, { text: 'fresh', state: 'done', finishedAt: HIDDEN_AT + 1 }];
    const r = diffRecap(snap({ processes: before }), later({ processes: agents({ pid: 1, steps: steps(items) }, { pid: 2, steps: steps(items) }) }));
    assert.deepEqual(r.steps.map((s) => [s.pid, s.text]), [[1, 'fresh'], [2, 'fresh']]);
    assert.deepEqual(r.unknown, ['steps'], 'an undated completion cannot be told from an old one');
  });

  it('counts undated steps of an agent that had none, and says when its steps can no longer be read', () => {
    const plan = steps([{ text: 'code', state: 'done' }], 'todo');
    const r = diffRecap(snap({ processes: agents({ pid: 1 }) }), later({ processes: agents({ pid: 1, steps: plan }) }));
    assert.deepEqual([r.steps.map((s) => s.text), r.unknown], [['code'], []]);
    const broken = agents({ pid: 1 });
    if (broken.ok) broken.data.list[0]!.activity = { error: 'steps: boom' };
    assert.deepEqual(diffRecap(snap({ processes: agents({ pid: 1, steps: plan }) }), later({ processes: broken })).unknown, ['steps']);
  });

  it('reports checks that moved, with the newly failing names', () => {
    const r = diffRecap(snap({ pr: pull({ pass: 1, fail: 1, pending: 2, failing: ['lint'] }) }), later({ pr: pull({ pass: 2, fail: 2, failing: ['lint', 'test'] }) }));
    assert.equal(r.checks?.before?.pending, 2);
    assert.deepEqual(r.checks?.newlyFailing, ['test']);
    assert.equal(diffRecap(snap({ pr: pull({ pass: 1 }) }), later({ pr: pull({ pass: 1 }) })).checks, undefined);
  });

  it('reports the checks of a pull request opened meanwhile, without a "before"', () => {
    const r = diffRecap(snap(), later({ pr: pull({ pending: 3 }) }));
    assert.equal(r.checks?.before, undefined);
    assert.equal(r.checks?.after.pending, 3);
  });

  it('marks what it cannot compare as unknown instead of unchanged', () => {
    const r = diffRecap(snap({ git: undefined, pr: undefined, processes: undefined }), later({ pr: pull({ pass: 1 }) }));
    assert.deepEqual(r.unknown, ['files', 'commits', 'steps', 'checks']);
    assert.equal(isEmptyRecap(r), false, 'a recap that compared nothing must not pass for "no change"');
    const offline: Section<PullRequest, PrError> = { ok: false, error: { kind: 'other', message: 'offline' } };
    assert.deepEqual(diffRecap(snap(), later({ pr: offline })).unknown, ['checks']);
    assert.deepEqual(diffRecap(snap({ pr: offline }), later({ pr: offline })).unknown, []);
    const unread = diffRecap(snap({ pr: pull({ pass: 3 }) }), later({ pr: pull({}, { checksError: 'boom' }) }));
    assert.deepEqual([unread.unknown, unread.checks], [['checks'], undefined]);
  });

  it('compares real git snapshots: a dirty file committed, another one touched', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(dir, { 'a.txt': 'a\na\n' });
    const before = await gitSnapshot(dir);
    commit(dir, 'feat: a', {});
    write(dir, { 'b.txt': 'b\nb\n' });
    const r = diffRecap(snap({ git: before }), later({ git: await gitSnapshot(dir) }));
    assert.deepEqual(r.files.cleared, ['a.txt']);
    assert.deepEqual(r.files.added.map((f) => f.path), ['b.txt']);
    assert.deepEqual(r.commits.map((c) => c.sha), [git(dir, 'rev-parse', 'HEAD')]);
  });
});

const BLOCK = 'block:me';
const listing = (placement: string): ExecResult => ({ code: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:x', placement: 'placed' }, { block_id: BLOCK, placement }] }), stderr: '' });

describe('readPlacement', () => {
  it('lists the session of its own block, read-only, and reads its placement', async () => {
    const calls: string[][] = [];
    const run: Runner = async (program, args) => {
      calls.push([program, ...args]);
      return listing('detached');
    };
    assert.equal(await readPlacement(BLOCK, run, { REX_BIN: '/x/rex' }), 'hidden');
    assert.deepEqual(calls, [['/x/rex', '--autostart=false', 'block', 'ls', '-s', BLOCK, '--json']]);
    assert.equal(await readPlacement(BLOCK, async () => listing('placed'), {}), 'shown');
  });

  it('fails rather than guess when the answer does not tell', async () => {
    const answer = (r: Partial<ExecResult>): Runner => async () => ({ code: 0, stdout: '', stderr: '', ...r });
    await assert.rejects(readPlacement(BLOCK, answer({ stdout: '{"blocks":[]}' }), {}), /does not list block:me/);
    await assert.rejects(readPlacement(BLOCK, answer({ stdout: 'null' }), {}), /does not list/);
    await assert.rejects(readPlacement(BLOCK, answer({ stdout: 'oops' }), {}), /invalid JSON/);
    await assert.rejects(readPlacement(BLOCK, answer({ code: 3, stderr: 'no server\n' }), {}), /no server/);
    await assert.rejects(readPlacement(BLOCK, answer({ code: null, error: { code: 'ENOENT', message: 'x', timedOut: false } }), {}), /'rex' not found on PATH/);
  });
});

describe('watchPlacement', () => {
  /** Feeds the answers one per poll and resolves with the events once they are used up. */
  function follow(answers: ExecResult[]): Promise<string[]> {
    return new Promise((resolve) => {
      const events: string[] = [];
      let at = 0;
      const w = watchPlacement({
        block: BLOCK,
        pollMs: 1,
        env: {},
        run: async () => {
          const next = answers[at++];
          if (next) return next;
          w.close();
          resolve(events);
          return listing('detached');
        },
        onHide: () => events.push('hide'),
        onShow: () => events.push('show'),
        onError: () => events.push('error'),
      });
    });
  }

  it('reports each transition once', async () => {
    assert.deepEqual(await follow([listing('placed'), listing('detached'), listing('detached'), listing('placed')]), ['hide', 'show']);
  });

  it('reports a run of failures once and keeps the last placement through it', async () => {
    const down: ExecResult = { code: 3, stdout: '', stderr: 'down' };
    assert.deepEqual(await follow([listing('detached'), down, down, listing('detached'), down, listing('placed')]), ['hide', 'error', 'error', 'show']);
  });

  it('runs nothing outside Rex', async () => {
    let ran = false;
    const fail = (): void => assert.fail('no event expected');
    const run: Runner = async () => {
      ran = true;
      return listing('placed');
    };
    watchPlacement({ block: undefined, run, onHide: fail, onShow: fail, onError: fail }).close();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(ran, false);
  });
});

const LUA = ['luajit', 'lua', 'lua5.4', 'lua5.1'].map((name) => which(name)).find(Boolean);

describe('Rex action (Lua)', () => {
  it("puts rex's own directory on the panel's PATH", { skip: LUA ? false : 'no Lua interpreter on PATH (luajit or lua)' }, () => {
    const script = `
      local actions = {}
      rex = {
        log = function() end, bind = function() end,
        action = function(d) actions[d.name] = d end,
        exec = function(argv) return { ok = true, stdout = argv[3] .. "\\n" } end,
        call = function() return {} end,
        layout = { block = function(d) return d end },
        session = {
          list_blocks = function() return { blocks = {} } end,
          new_split = function(p) print(p.layout.options.command[2]) return {} end,
        },
      }
      dofile(os.getenv("LUA_FILE"))
      actions.rex_info_show.run({ session_id = "s", block_id = "b" }, { dir = "/r" })`;
    const r = spawnSync(LUA as string, ['-e', script], { encoding: 'utf8', timeout: 10_000, env: { HOME: '/h', PATH: '/usr/bin', LUA_FILE: join(ROOT, 'rex', 'rex-info.lua') } });
    assert.equal(r.status, 0, r.stderr);
    const dirs = r.stdout.trim().replace(/^PATH=/, '').split(':');
    assert.ok(dirs.includes('/h/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS'), r.stdout);
  });
});
