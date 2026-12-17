import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PULSE_WINDOW_MS, readActivity, TRANSCRIPT_TAIL_BYTES } from '../src/agents/activity.js';
import { codexToolDetail, findRollout, parseOpenRollouts, parseRollout, planSteps } from '../src/agents/codex.js';
import { planSteps as declaredSteps, writeStepsFile } from '../src/agents/steps.js';
import type { ExecResult, Runner } from '../src/core/exec.js';
import type { RunningProcess } from '../src/core/types.js';
import { tempDir, write } from './helpers.js';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
/** Local wall time, as `ps -o lstart` prints it: `Wed Dec  2 10:00:00 2026`. */
const START = new Date(2026, 11, 2, 10, 0, 0).getTime();
const LSTART = 'Wed Dec  2 10:00:00 2026';
const ROLLOUT = 'sessions/2026/12/02/rollout-2026-12-02T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000.jsonl';

const codex = (pid: number, extra: Partial<RunningProcess> = {}): RunningProcess => ({
  pid,
  startedAt: START,
  kind: 'agent',
  agent: 'codex',
  command: 'codex',
  cwd: '/work/app',
  worktree: '/work/app',
  endpoints: [],
  ...extra,
});

const line = (type: string, payload: object, ts = '2026-12-02T11:59:00.000Z') => JSON.stringify({ timestamp: ts, type, payload });
const call = (id: string, name: string, args: object, ts?: string) => line('response_item', { type: 'function_call', name, arguments: JSON.stringify(args), call_id: id }, ts);
const output = (id: string) => line('response_item', { type: 'function_call_output', call_id: id, output: 'ok' });
const event = (type: string, extra: object = {}, ts?: string) => line('event_msg', { type, ...extra }, ts);

/** lsof `-Fpfn0` output: per pid, its (fd, name) files. */
const lsofOut = (procs: Record<number, Array<[string, string]>>): string =>
  Object.entries(procs)
    .map(([pid, files]) => `p${pid}\0` + files.map(([fd, n]) => `\nf${fd}\0n${n}\0`).join(''))
    .join('\n');

interface Fake {
  runner: Runner;
  calls: Array<{ program: string; args: readonly string[] }>;
}

/** A runner answering lsof and ps from fixed outputs; `ps` lists the given pids with the given start time. */
function fake(lsof: Partial<ExecResult> | string, ps: Array<[number, string]> = []): Fake {
  const calls: Fake['calls'] = [];
  const runner: Runner = async (program, args) => {
    calls.push({ program, args });
    if (program === 'lsof') return typeof lsof === 'string' ? { code: 0, stdout: lsof, stderr: '' } : { code: 0, stdout: '', stderr: '', ...lsof };
    if (program === 'ps') {
      const rows = ps.map(([pid, lstart]) => `  ${pid}     1   501 ${lstart} /usr/local/bin/codex`);
      return rows.length ? { code: 0, stdout: rows.join('\n') + '\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
    }
    return { code: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: `${program}: not found`, timedOut: false } };
  };
  return { runner, calls };
}

describe('codex rollout reading', () => {
  it('takes the last prompt, status, running tool and plan, skipping lines that do not parse', () => {
    const r = parseRollout(
      [
        line('session_meta', { id: 'x', cwd: '/work/app' }),
        event('user_message', { message: 'old prompt' }),
        event('task_complete'),
        event('user_message', { message: 'fix the tests' }),
        event('task_started'),
        call('c1', 'update_plan', { plan: [{ step: 'read', status: 'completed' }, { step: 'fix', status: 'in_progress' }, { step: 'ship', status: 'pending' }, { step: 'odd', status: 'constructor' }] }),
        output('c1'),
        call('c2', 'shell', { command: ['bash', '-lc', 'npm test\necho done'] }),
        '{"half written',
      ].join('\n'),
    );
    assert.equal(r.prompt, 'fix the tests');
    assert.equal(r.status, 'busy');
    assert.deepEqual(r.tool, { name: 'shell', detail: 'npm test', at: Date.parse('2026-12-02T11:59:00.000Z'), running: true });
    assert.deepEqual(r.plan?.items, [
      { text: 'read', state: 'done' },
      { text: 'fix', state: 'active' },
      { text: 'ship', state: 'pending' },
    ]);
    assert.equal(r.plan?.source, 'todo');
  });

  it('prefers a call of the current turn still open, and does not take an interrupted one for running', () => {
    const interrupted = parseRollout([event('user_message', { message: 'a' }), call('c1', 'exec_command', { cmd: 'sleep 100' }), event('turn_aborted'), event('user_message', { message: 'b' })].join('\n'));
    assert.equal(interrupted.tool?.running, false);
    assert.equal(interrupted.status, 'idle');
    const parallel = parseRollout([event('user_message', { message: 'a' }), call('c1', 'exec_command', { cmd: 'slow' }), call('c2', 'exec_command', { cmd: 'fast' }), output('c2')].join('\n'));
    assert.deepEqual([parallel.tool?.detail, parallel.tool?.running], ['slow', true]);
  });

  it('describes the common tools by what they act on', () => {
    assert.equal(codexToolDetail('apply_patch', '*** Begin Patch\n*** Update File: src/a/b.ts\n@@\n'), 'b.ts');
    assert.equal(codexToolDetail('shell', { command: ['git', 'status'] }), 'git status');
    assert.equal(codexToolDetail('exec_command', { cmd: 'ls -la' }), 'ls -la');
    assert.equal(codexToolDetail('view_image', { path: '/tmp/x/shot.png' }), 'shot.png');
    assert.equal(codexToolDetail('unknown', { anything: 1 }), undefined);
    const custom = parseRollout(line('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Add File: README.md\n+hi' }));
    assert.deepEqual([custom.tool?.name, custom.tool?.detail], ['apply_patch', 'README.md']);
    assert.equal(planSteps({ plan: 'nope' }, 0), undefined);
  });

  it('collects the calls since the pulse window start, and says when the text does not reach it', () => {
    const since = Date.parse('2026-12-02T11:55:00.000Z');
    const text = [call('old', 'shell', {}, '2026-12-02T11:50:00.000Z'), call('a', 'shell', {}, '2026-12-02T11:56:00.000Z'), call('b', 'shell', {}, '2026-12-02T11:58:00.000Z')].join('\n');
    assert.deepEqual(parseRollout(text, { since }).pulse, {
      events: [
        { id: 'a', at: Date.parse('2026-12-02T11:56:00.000Z') },
        { id: 'b', at: Date.parse('2026-12-02T11:58:00.000Z') },
      ],
    });
    assert.equal(parseRollout(text.split('\n').slice(1).join('\n'), { since }).pulse?.earliest, Date.parse('2026-12-02T11:56:00.000Z'));
  });
});

describe('codex output tokens', () => {
  const at = (hms: string) => `2026-12-02T${hms}.000Z`;
  const ms = (hms: string) => Date.parse(at(hms));
  const count = (total: number, last: number, hms: string) =>
    event('token_count', { info: { total_token_usage: { input_tokens: 9000, output_tokens: total }, last_token_usage: { input_tokens: 900, output_tokens: last } } }, at(hms));
  const since = ms('11:55:00');
  const tokens = (...lines: string[]) => parseRollout(lines.join('\n'), { since }).pulse?.tokens;

  it('counts each message once, when first reported, leaving input out', () => {
    assert.deepEqual(tokens(count(100, 100, '11:50:00'), count(150, 50, '11:56:00'), count(150, 50, '11:56:31'), count(170, 20, '11:58:00')), [
      { id: 'tokens:150', at: ms('11:56:00'), output: 50 },
      { id: 'tokens:170', at: ms('11:58:00'), output: 20 },
    ]);
  });

  it('does not count a resumed session repeating a count from before the window', () => {
    assert.equal(tokens(count(100, 100, '10:00:00'), call('x', 'shell', {}, at('10:01:00')), count(100, 100, '11:58:00')), undefined);
  });

  it('counts the first message of a session, not one that may repeat a count the tail cut off', () => {
    const first = count(100, 100, '11:58:00');
    assert.deepEqual(parseRollout(first, { since, whole: true }).pulse?.tokens, [{ id: 'tokens:100', at: ms('11:58:00'), output: 100 }]);
    assert.equal(parseRollout(count(500, 100, '11:58:00'), { since, whole: true }).pulse?.tokens, undefined);
    // In a cut tail even the first message's count may be a repeat.
    assert.equal(tokens(first), undefined);
  });

  it('reads past the window start to the count before, when all the rest is known', () => {
    const lines = [
      count(80, 80, '11:53:00'),
      call('old', 'shell', {}, at('11:54:00')),
      count(100, 20, '11:58:00'),
      event('user_message', { message: 'fix' }, at('11:59:50')),
      event('task_started', {}, at('11:59:51')),
      call('p', 'update_plan', { plan: [{ step: 'a', status: 'in_progress' }] }, at('11:59:52')),
      output('p'),
    ];
    assert.deepEqual(tokens(...lines), [{ id: 'tokens:100', at: ms('11:58:00'), output: 20 }]);
  });

  it('reaches the activity from the rollout the agent holds open, whole or cut', async () => {
    const read = async (text: string) => {
      const home = tempDir({ [ROLLOUT]: text });
      const f = fake(lsofOut({ 300: [['23', join(home, ROLLOUT)]] }), [[300, LSTART]]);
      return (await readActivity(codex(300), { codexHome: home, runner: f.runner, stepsDir: tempDir(), now: () => NOW }))?.pulse?.tokens;
    };
    const repeat = count(100, 100, '11:58:00');
    assert.deepEqual(await read(repeat + '\n'), [{ id: 'tokens:100', at: ms('11:58:00'), output: 100 }]);
    const filler = line('response_item', { type: 'function_call_output', call_id: 'z', output: 'x'.repeat(TRANSCRIPT_TAIL_BYTES) });
    assert.equal(await read([count(100, 100, '10:00:00'), filler, repeat].join('\n') + '\n'), undefined);
  });

  it('skips events without counts', () => {
    assert.equal(tokens(event('token_count', { info: null }, at('11:58:00')), event('token_count', { info: { total_token_usage: {} } }, at('11:59:00'))), undefined);
  });
});

describe('codex rollout association', () => {
  it('lists only rollout files held on numeric descriptors, names unescaped', () => {
    const out = parseOpenRollouts(lsofOut({ 7: [['cwd', '/work/app'], ['txt', '/x/rollout-a.jsonl'], ['23', '/h/sessions/rollout-caff\\xc3\\xa8.jsonl'], ['24', '/h/other.jsonl']] }));
    assert.deepEqual([...out], [[7, ['/h/sessions/rollout-caffè.jsonl']]]);
  });

  it("finds the rollout a live agent's merged child holds open, its identity checked after lsof", async () => {
    const home = tempDir({ [ROLLOUT]: '' });
    const f = fake(lsofOut({ 201: [['23', join(home, ROLLOUT)]] }), [[201, LSTART]]);
    assert.equal(await findRollout(home, [{ pid: 200, startedAt: START }, { pid: 201, startedAt: START }], f.runner), join(home, ROLLOUT));
    assert.deepEqual(
      f.calls.map((c) => c.program),
      ['lsof', 'ps'],
    );
    assert.deepEqual(f.calls[0]!.args, ['-nP', '-p', '200,201', '-Fpfn0']);
  });

  it('reads nothing for a reused pid, a file outside the sessions dir, or no sessions dir at all', async () => {
    const home = tempDir({ [ROLLOUT]: '' });
    const ids = [{ pid: 200, startedAt: START }];
    const reused = fake(lsofOut({ 200: [['23', join(home, ROLLOUT)]] }), [[200, 'Wed Dec  2 11:00:00 2026']]);
    assert.equal(await findRollout(home, ids, reused.runner), undefined);
    const exited = fake(lsofOut({ 200: [['23', join(home, ROLLOUT)]] }));
    assert.equal(await findRollout(home, ids, exited.runner), undefined);
    const elsewhere = tempDir({ 'rollout-x.jsonl': '' });
    const outside = fake(lsofOut({ 200: [['23', join(elsewhere, 'rollout-x.jsonl')]] }), [[200, LSTART]]);
    assert.equal(await findRollout(home, ids, outside.runner), undefined);
    // A link inside the sessions dir to a file outside it is resolved, then refused.
    symlinkSync(join(elsewhere, 'rollout-x.jsonl'), join(home, 'sessions', 'rollout-link.jsonl'));
    const linked = fake(lsofOut({ 200: [['23', join(home, 'sessions', 'rollout-link.jsonl')]] }), [[200, LSTART]]);
    assert.equal(await findRollout(home, ids, linked.runner), undefined);
    const none = fake('');
    assert.equal(await findRollout(tempDir(), ids, none.runner), undefined);
    assert.equal(none.calls.length, 0);
  });

  it('refuses to guess between several open rollouts, and reports a failing lsof', async () => {
    const other = 'sessions/2026/12/02/rollout-2026-12-02T11-00-00-other.jsonl';
    const home = tempDir({ [ROLLOUT]: '', [other]: '' });
    const two = fake(lsofOut({ 200: [['23', join(home, ROLLOUT)], ['24', join(home, other)]] }), [[200, LSTART]]);
    await assert.rejects(findRollout(home, [{ pid: 200, startedAt: START }], two.runner), /2 rollout files open/);
    const broken = fake({ code: 2, stderr: 'lsof: boom\n' });
    await assert.rejects(findRollout(home, [{ pid: 200, startedAt: START }], broken.runner), /^Error: lsof: lsof: boom$/);
  });
});

describe('codex agent activity', () => {
  const rollout = [
    event('user_message', { message: 'make it green' }, '2026-12-02T11:58:00.000Z'),
    event('task_started', {}, '2026-12-02T11:58:00.000Z'),
    call('p1', 'update_plan', { plan: [{ step: 'plan step', status: 'in_progress' }] }, '2026-12-02T11:58:10.000Z'),
    output('p1'),
    call('c1', 'exec_command', { cmd: 'npm test' }, '2026-12-02T11:59:00.000Z'),
  ].join('\n');

  it('reads status, prompt, tool, pulse and plan from the rollout the agent holds open', async () => {
    const home = tempDir({ [ROLLOUT]: rollout + '\n' });
    const f = fake(lsofOut({ 300: [['23', join(home, ROLLOUT)]] }), [[300, LSTART]]);
    const a = await readActivity(codex(300), { codexHome: home, runner: f.runner, stepsDir: tempDir(), now: () => NOW });
    assert.equal(a?.status, 'busy');
    assert.equal(a?.prompt, 'make it green');
    assert.deepEqual(a?.tool, { name: 'exec_command', detail: 'npm test', at: Date.parse('2026-12-02T11:59:00.000Z'), running: true });
    assert.deepEqual(a?.steps?.items, [{ text: 'plan step', state: 'active' }]);
    // The whole file was read: nothing came before it, so the window is known from its start.
    assert.deepEqual(a?.pulse, {
      since: NOW - PULSE_WINDOW_MS,
      events: [
        { id: 'p1', at: Date.parse('2026-12-02T11:58:10.000Z') },
        { id: 'c1', at: Date.parse('2026-12-02T11:59:00.000Z') },
      ],
    });
    assert.equal(a?.error, undefined);
  });

  it('prefers declared steps to the plan, and marks an idle session\'s last tool as over', async () => {
    const home = tempDir({ [ROLLOUT]: rollout + '\n' + event('task_complete') + '\n' });
    const steps = tempDir();
    await writeStepsFile(steps, { version: 1, pid: 300, startedAt: START, agent: 'codex', updatedAt: NOW, steps: declaredSteps(['declared'], NOW) });
    const f = fake(lsofOut({ 300: [['23', join(home, ROLLOUT)]] }), [[300, LSTART]]);
    const a = await readActivity(codex(300), { codexHome: home, runner: f.runner, stepsDir: steps, now: () => NOW });
    assert.equal(a?.steps?.source, 'rex-info');
    assert.equal(a?.status, 'idle');
    assert.equal(a?.tool?.running, false);
  });

  it('keeps declared steps when the rollout cannot be found, and says why', async () => {
    const steps = tempDir();
    await writeStepsFile(steps, { version: 1, pid: 300, startedAt: START, agent: 'codex', updatedAt: NOW, steps: declaredSteps(['declared'], NOW) });
    const home = tempDir();
    write(home, { 'sessions/.keep': '' });
    const f = fake({ code: 2, stderr: 'lsof: boom\n' });
    const a = await readActivity(codex(300), { codexHome: home, runner: f.runner, stepsDir: steps, now: () => NOW });
    assert.equal(a?.steps?.items[0]?.text, 'declared');
    assert.match(a?.error ?? '', /^codex session: lsof: /);
  });

  it('shows nothing for a codex agent with no rollout open and no steps', async () => {
    const home = tempDir({ [ROLLOUT]: rollout });
    const f = fake(lsofOut({ 300: [['cwd', '/work/app']] }));
    assert.equal(await readActivity(codex(300), { codexHome: home, runner: f.runner, stepsDir: tempDir(), now: () => NOW }), undefined);
  });
});

describe('codex: the records current versions write', () => {
  const user = (...text: string[]) => event('item_completed', { item: { type: 'UserMessage', id: 'u', content: text.map((t) => ({ type: 'text', text: t, text_elements: [] })) } });
  const exec = (id: string, input: string, ts?: string) => line('response_item', { type: 'custom_tool_call', name: 'exec', input, call_id: id }, ts);

  it('reads the prompt from a UserMessage item, and the command from an exec script', () => {
    const r = parseRollout([event('task_started'), user('fix the parser', 'and its tests'), exec('c1', 'const r = await tools.exec_command({cmd:"npm test -- \\"a b\\"\\nls",workdir:"/w"}); text(r.output)')].join('\n'));
    assert.equal(r.status, 'busy');
    assert.equal(r.prompt, 'fix the parser\nand its tests');
    assert.deepEqual([r.tool?.name, r.tool?.detail, r.tool?.running], ['exec', 'npm test -- "a b"', true]);
  });

  it('names what an exec script runs, or the tool it calls', () => {
    assert.equal(codexToolDetail('exec', "await tools.exec_command({ 'cmd': 'git status' })"), 'git status');
    assert.equal(codexToolDetail('exec', 'await Promise.all([tools.exec_command({cmd:`ls -a`}),tools.exec_command({cmd:"pwd"})])'), 'ls -a');
    assert.equal(codexToolDetail('exec', 'await tools.web__run({find:[{pattern:"cmd"}]})'), 'web__run');
    assert.equal(codexToolDetail('exec', 'text("hi")'), undefined);
    const started = Date.now();
    codexToolDetail('exec', 'tools.exec_command({'.repeat(13_000));
    assert.ok(Date.now() - started < 500, 'a hostile script must not stall the panel');
  });

  it('keeps a call open through a message sent in the middle of the turn', () => {
    const r = parseRollout([event('task_started'), exec('c1', 'await tools.exec_command({cmd:"sleep 9"})'), user('hurry up')].join('\n'));
    assert.equal(r.tool?.running, true);
    assert.equal(r.prompt, 'hurry up');
  });

  it('shows the question an agent waits on, not the command it runs beside it', () => {
    const r = parseRollout([event('task_started'), call('q', 'request_user_input', {}), exec('c1', 'await tools.exec_command({cmd:"npm test"})')].join('\n'));
    assert.equal(r.tool?.name, 'request_user_input');
  });

  it('is busy when the turn began before the tail, and says nothing of a whole file without turns', async () => {
    const home = tempDir();
    const path = join(home, ROLLOUT);
    const read = async (text: string) => {
      write(home, { [ROLLOUT]: text });
      const { runner } = fake(lsofOut({ 200: [['12', path]] }), [[200, LSTART]]);
      return readActivity(codex(200), { codexHome: home, stepsDir: tempDir(), runner, now: () => NOW });
    };
    const filler = line('response_item', { type: 'message', role: 'assistant', content: 'x'.repeat(300 * 1024) });
    const long = await read([event('task_started'), filler, exec('c1', 'await tools.exec_command({cmd:"npm test"})')].join('\n') + '\n');
    assert.equal(long?.status, 'busy');
    assert.equal(long?.tool?.running, true);
    const whole = await read(exec('c1', 'await tools.exec_command({cmd:"npm test"})') + '\n');
    assert.equal(whole?.status, undefined);
  });
});
