import { describePrError, prHeadMismatch, prLabel } from '../repo/pr.js';
import { describeProcessesError } from '../agents/procs.js';
import type { AgentActivity, AgentTool, ChangedFile, Endpoint, GitOperation, ProjectInfo, PullRequest, Step } from '../core/types.js';

/** The mark of a step, in the text output, `rex-info steps` and the panel. */
export const STEP_MARK: Record<Step['state'], string> = { done: '✓', active: '▸', pending: '·' };

/**
 * Removes terminal control sequences and control characters. Branch names,
 * commit subjects, file names and PR titles are untrusted text: printed raw,
 * an escape sequence in a subject could retitle the terminal or worse.
 */
export function safe(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** A compact relative time: `now`, `45s`, `12m`, `3h`, `5d`, `7w`, `2y`. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 5) return 'now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 14) return `${d}d`;
  if (d < 365) return `${Math.floor(d / 7)}w`;
  return `${Math.floor(d / 365)}y`;
}

/** The one-letter mark of a change, as `git status -s` would show it. */
export const KIND_MARK: Record<ChangedFile['kind'], string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  untracked: '?',
  conflicted: 'U',
};

/** `+12 -3`, `bin`, `new` (untracked) or empty. */
export function diffStat(f: ChangedFile): string {
  if (f.kind === 'untracked') return 'new';
  if (f.binary) return 'bin';
  if (f.added === undefined || f.deleted === undefined) return '';
  return `+${f.added} -${f.deleted}`;
}

export function fileLabel(f: ChangedFile): string {
  return f.origPath ? `${f.origPath} -> ${f.path}` : f.path;
}

/** `*:3000`, `127.0.0.1:5173`, `[::1]:8080`: an IPv6 address gets its brackets back. */
export function formatEndpoint(e: Endpoint): string {
  return e.address.includes(':') ? `[${e.address}]:${e.port}` : `${e.address}:${e.port}`;
}

const OPERATION_WORD: Record<GitOperation['kind'], string> = {
  rebase: 'REBASING',
  am: 'APPLYING',
  merge: 'MERGING',
  'cherry-pick': 'CHERRY-PICKING',
  revert: 'REVERTING',
  bisect: 'BISECTING',
};

/** `REBASING 3/7`, `MERGING`: the operation git left in progress, shared by the text output and the panel. */
export function operationLabel(op: GitOperation): string {
  return op.step !== undefined && op.total !== undefined ? `${OPERATION_WORD[op.kind]} ${op.step}/${op.total}` : OPERATION_WORD[op.kind];
}

const REVIEW_WORD: Record<NonNullable<PullRequest['review']>, string> = {
  approved: 'approved',
  'changes-requested': 'changes requested',
  'review-required': 'review required',
};

/** The review and conflict state of an open PR, in words: `conflicts, changes requested`. Empty when there is nothing to say. */
export function prStanding(pr: PullRequest): string[] {
  if (pr.state !== 'OPEN') return [];
  return [...(pr.conflicts ? ['conflicts'] : []), ...(pr.review ? [REVIEW_WORD[pr.review]] : [])];
}

/** Plain text for `rex-info status`: the same sections the panel shows. */
export function formatText(info: ProjectInfo, now = Date.now()): string {
  const out: string[] = [];
  const line = (s = ''): void => {
    out.push(safe(s));
  };
  if (!info.repo.ok) {
    line(`rex-info: ${info.repo.error}`);
    return `${out.join('\n')}\n`;
  }
  const repo = info.repo.data;
  line(`repo      ${repo.root}`);

  if (info.status.ok) {
    const st = info.status.data;
    const branch = st.branch ?? `(detached ${st.head?.slice(0, 7) ?? '?'})`;
    line(`branch    ${branch}${st.unborn ? ' (no commits yet)' : ''}`);
    if (st.operation) line(`state     ${operationLabel(st.operation)}`);
    line(`stashes   ${st.stashes === null ? 'unknown (git stash list failed)' : (st.stashes ?? 0)}`);
    if (st.upstream) {
      const { ahead, behind } = st.upstream;
      line(`upstream  ${st.upstream.name}  ${ahead === null || behind === null ? 'ahead/behind unknown' : `ahead ${ahead}, behind ${behind}`}`);
    }
    else if (st.branch) line('upstream  none');
    line('');
    line(`CHANGES (${st.files.length})`);
    if (st.countsError) line(`  (line counts unavailable: ${st.countsError})`);
    if (st.files.length === 0) line('  clean');
    for (const f of st.files) {
      const stage = f.staged && f.unstaged ? 'staged+unstaged' : f.staged ? 'staged' : f.kind === 'untracked' ? '' : 'unstaged';
      line(`  ${KIND_MARK[f.kind]} ${fileLabel(f)}  ${diffStat(f)}${stage ? `  (${stage})` : ''}`.trimEnd());
    }
  } else {
    line(`status    error: ${info.status.error}`);
  }

  line('');
  if (info.commits.ok) {
    const c = info.commits.data;
    line(c.mode === 'range' ? `COMMITS since ${c.base} (${c.commits.length}${c.truncated ? '+' : ''})` : `RECENT COMMITS${c.base ? ` (on ${c.base})` : ''}`);
    if (c.commits.length === 0) line(c.mode === 'range' ? `  none ahead of ${c.base}` : '  none yet');
    for (const cm of c.commits) line(`  ${cm.shortSha} ${cm.subject}  ${ago(now - cm.time * 1000)}`);
    if (c.truncated) line('  ...');
  } else {
    line(`COMMITS   error: ${info.commits.error}`);
  }

  line('');
  if (info.pr.ok) {
    const pr = info.pr.data;
    const label = prLabel(pr);
    line(`${label.kind} ${label.ref} ${pr.title}`);
    line(`  ${pr.isDraft ? 'DRAFT' : pr.state}  ${pr.url}`);
    if (info.status.ok && prHeadMismatch(pr, info.status.data.head)) line(`  local HEAD differs from ${label.kind} head`);
    const standing = prStanding(pr);
    if (standing.length) line(`  ${standing.join(', ')}`);
    const ch = pr.checks;
    if (pr.checksError) line(`  checks: ${pr.checksError}`);
    else line(`  checks: ${ch.pass} pass, ${ch.fail} fail, ${ch.pending} pending`);
    for (const name of ch.failing) line(`    failing: ${name}`);
  } else {
    line(`PR        ${describePrError(info.pr.error)}`);
  }

  line('');
  if (info.worktrees.ok) {
    line(`WORKTREES (${info.worktrees.data.length})`);
    for (const w of info.worktrees.data) {
      const flags = [w.locked ? 'locked' : '', w.prunable ? 'prunable' : '', w.bare ? 'bare' : ''].filter(Boolean).join(', ');
      line(`  ${w.current ? '*' : ' '} ${w.path}  ${w.branch ?? (w.detached ? `(detached ${w.head?.slice(0, 7) ?? ''})` : '')}${flags ? `  [${flags}]` : ''}`.trimEnd());
    }
  } else {
    line(`WORKTREES error: ${info.worktrees.error}`);
  }

  line('');
  if (info.processes.ok) {
    const { list, partial } = info.processes.data;
    line(`PROCESSES (${list.length})`);
    if (list.length === 0) line('  none');
    // Grouped by worktree; within one, the list's order (agents first, then by pid).
    for (const wt of [...new Set(list.map((p) => p.worktree))].sort()) {
      line(`  ${wt}`);
      for (const p of list.filter((x) => x.worktree === wt)) {
        const where = p.endpoints.length ? `  ${p.endpoints.map(formatEndpoint).join(', ')}` : '';
        if (p.kind === 'agent') {
          line(`    agent   ${p.command}  pid ${p.pid}  ${ago(now - p.startedAt)}${where}`);
          if (p.activity) for (const l of activityLines(p.activity, now)) line(`            ${l}`);
        } else line(`    server  ${p.command}${where}  pid ${p.pid}`);
      }
    }
    if (partial) line('  (partial: some working directories could not be read)');
  } else {
    line(`PROCESSES error: ${describeProcessesError(info.processes.error)}`);
  }
  return `${out.join('\n')}\n`;
}

/** An agent's activity as indented text lines, for `rex-info status`. */
export function activityLines(a: AgentActivity, now: number): string[] {
  const out: string[] = [];
  const head = [a.status, a.title].filter(Boolean).join(' · ');
  if (head) out.push(head);
  if (a.prompt) out.push(`prompt: ${oneLine(a.prompt)}`);
  if (a.steps) {
    out.push(`steps${a.steps.source === 'todo' ? ' (Claude todo list)' : ''}:`);
    for (const s of a.steps.items) {
      const took = s.state === 'active' && s.startedAt !== undefined ? `  (${ago(now - s.startedAt)})` : '';
      out.push(`  ${STEP_MARK[s.state]} ${oneLine(s.text)}${took}`);
    }
  }
  if (a.tool) out.push(`tool: ${toolLabel(a.tool)}  (${a.tool.running ? 'running, ' : ''}${ago(now - a.tool.at)})`);
  if (a.subagents?.length) {
    out.push('subagents:');
    for (const s of a.subagents) {
      const label = oneLine(s.description ?? s.agentType ?? s.id);
      const tool = s.running && s.tool ? `  ${toolLabel(s.tool)}` : '';
      out.push(`  ${s.running ? '↳' : '✓'} ${label}${tool}  (${s.running ? 'running, ' : 'ended, '}${ago(now - s.updatedAt)})`);
    }
  }
  if (a.error) out.push(`(activity: ${a.error})`);
  return out;
}

/** `Bash: run the tests`, or the bare tool name. */
export function toolLabel(t: AgentTool): string {
  return t.detail ? `${t.name}: ${oneLine(t.detail)}` : t.name;
}

/** Multi-line text (a prompt, a command) on one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** `status --json`: the snapshot as is, stable key order, two-space indent. */
export function formatJson(info: ProjectInfo): string {
  return `${JSON.stringify(info, null, 2)}\n`;
}
