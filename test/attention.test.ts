import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentTool, PullRequest, RunningProcess } from '../src/core/types.js';
import { attention } from '../src/ui/attention.js';

const agent: RunningProcess = {
  pid: 12, startedAt: 0, kind: 'agent', agent: 'claude', command: 'claude', cwd: '/repo', worktree: '/repo', endpoints: [],
};
const pr: PullRequest = {
  forge: 'github', number: 2, state: 'OPEN', title: 'test', url: '', isDraft: false,
  checks: { fail: 1, failing: ['lint'], pass: 1, pending: 0 },
};
const call = (name: string): AgentTool => ({ name, at: 1, running: true, detail: 'private prompt' });

describe('attention', () => {
  it('prioritizes live questions and approvals and distinguishes sessions by PID', () => {
    assert.deepEqual(attention([
      { ...agent, activity: { tool: call('AskUserQuestion') } },
      { ...agent, pid: 13, activity: { tool: call('ExitPlanMode') } },
      { ...agent, pid: 14, agent: 'codex', activity: { tool: call('request_user_input') } },
      { ...agent, pid: 15, agent: 'codex', activity: { tool: call('request_permissions') } },
    ], pr), [
      'claude #12 · question pending',
      'claude #13 · plan approval requested',
      'codex #14 · question pending',
      'codex #15 · permission requested',
      'PR #2 · 1 failed check',
    ]);
  });

  it('ignores idle sessions, other tools, completed requests and ended subagents', () => {
    assert.deepEqual(attention([
      { ...agent, activity: { status: 'idle' } },
      { ...agent, activity: { tool: call('Bash') } },
      { ...agent, activity: { status: 'busy', tool: { ...call('request_user_input'), running: false } } },
      { ...agent, activity: { subagents: [{ id: 'a', running: false, updatedAt: 1, tool: call('AskUserQuestion') }] } },
    ]), []);
  });

  it('keeps a subagent request on one safe line', () => {
    const sub = { id: 'a', running: true, updatedAt: 1, description: 'review\n\x1b[31mchanges', tool: call('AskUserQuestion') };
    assert.deepEqual(attention([{ ...agent, activity: { subagents: [sub] } }]), ['claude #12 ↳ question pending · review changes']);
  });

  it('keeps open MR blockers distinct and skips stale or unavailable results', () => {
    const mr: PullRequest = { ...pr, forge: 'gitlab', conflicts: true, review: 'changes-requested', checks: { ...pr.checks, fail: 2, failing: ['lint', 'build'] } };
    assert.deepEqual(attention([], mr), ['MR !2 · 2 failed checks', 'MR !2 · merge conflicts', 'MR !2 · changes requested']);
    assert.deepEqual(attention([], { ...mr, state: 'MERGED' }), []);
    assert.deepEqual(attention([], { ...pr, checksError: 'offline', review: 'review-required' }), []);
  });
});
