import { Box, Text } from 'ink';
import { ago, diffStat, fileLabel, KIND_MARK, oneLine, operationLabel, safe, toolLabel } from '../report/format.js';
import type { Recap } from './recap.js';
import { attention } from './attention.js';
import { describePrError, prHeadMismatch, prLabel } from '../repo/pr.js';
import type { GitInfo } from '../report/snapshot.js';
import type { ChangedFile, PrError, Processes, ProcessesError, PullRequest, RunningProcess, Section, Subagent } from '../core/types.js';
import {
  baseName,
  budget,
  focusLimit,
  type Focus,
  clock,
  countProcesses,
  processesErrorLine,
  endpointsLabel,
  keyBar,
  keyBarText,
  noticeBudget,
  layoutProcesses,
  orderWorktrees,
  processDemand,
  processSummary,
  runningSubagents,
  activeAgents,
  agentsDemand,
  layoutAgents,
  resolveSelection,
  type AgentRow,
  viewportStart,
} from './model.js';
import { BANNER_GAP, BANNER_WIDTH, FACE, FACE_COMPACT, WORD_INFO, WORD_REX } from './brand.js';
import { AGENT_TRACE_ROWS, bpm, brailleRows, ecgTrace, lastCall, layoutPulse, MIN_TOKEN_COLS, pickTraces, pulseAxis, splitPulse, tokenRate, traceColor, type AgentTrace, type PulseHistory } from './pulse.js';

/** The rex-scry / rex-usage palette, so the Rex panels look like one family. */
export const COLOR = {
  accent: '#ff5fd7',
  accent2: '#8787ff',
  name: '#ffd75f',
  ok: 'green',
  bad: '#ff5f87',
  warn: '#ffd75f',
  info: '#87afff',
  frame: '#5f5f87',
} as const;

/** A line for the panel's status bar. */
export interface Status {
  text: string;
  tone: 'ok' | 'warn' | 'error';
}

export const TONE: Record<Status['tone'], string> = { ok: COLOR.ok, warn: COLOR.warn, error: COLOR.bad };

const KIND_COLOR: Record<ChangedFile['kind'], string> = {
  modified: COLOR.warn,
  added: COLOR.ok,
  deleted: COLOR.bad,
  renamed: COLOR.info,
  copied: COLOR.info,
  typechange: COLOR.warn,
  untracked: 'gray',
  conflicted: COLOR.bad,
};

export interface PanelProps {
  focus?: Focus;
  recap?: Recap;
  /** Undefined until the first git snapshot arrives. */
  info: GitInfo | undefined;
  /** Undefined until the first gh answer arrives. */
  pr: Section<PullRequest, PrError> | undefined;
  selected: string | undefined;
  width: number;
  height: number;
  /** A git refresh is in flight. */
  refreshing: boolean;
  /** The PR is being fetched. */
  prLoading: boolean;
  status: Status | undefined;
  now: number;
  /** Agents and servers in the worktrees. Undefined until the first read answers: nothing is shown for them meanwhile. */
  processes?: Section<Processes, ProcessesError>;
  /** The `p` detail view: one row per process under its worktree. */
  showProcesses?: boolean;
  /** Tool calls of the Claude Code agents, kept across reads. Undefined hides the pulse chart. */
  pulse?: PulseHistory;
}

/** Marks for agents and servers, in the per-worktree counts and the detail rows. */
export const PROCESS_MARK = { agent: '◆', server: '■' } as const;
const PROCESS_COLOR = { agent: COLOR.accent2, server: COLOR.info } as const;
/** Subagents at work: their own rows, and their count beside an agent's. */
export const SUBAGENT_MARK = '↳';

export function Heading({ title, extra }: { title: string; extra?: string }) {
  return (
    <Text wrap="truncate">
      <Text bold color={COLOR.accent}>
        {title}
      </Text>
      {extra ? <Text dimColor> {safe(extra)}</Text> : null}
    </Text>
  );
}

export function ErrorLine({ text }: { text: string }) {
  return (
    <Text color={COLOR.bad} wrap="truncate">
      {safe(text)}
    </Text>
  );
}

/** What the header's right corner says: a refresh in flight, else the time of the last snapshot. */
const BUSY_LABEL = 'refreshing';
/** Columns the banner row needs: the art, a space, and room for the longest corner label. */
const BANNER_ROW_WIDTH = BANNER_WIDTH + 1 + BUSY_LABEL.length;

/** The mascot and the wordmark, three rows. */
function Banner() {
  const gap = ' '.repeat(BANNER_GAP);
  return (
    <Box flexDirection="column" flexShrink={0}>
      {FACE.map((face, row) => (
        <Text key={row} wrap="truncate">
          <Text color={COLOR.accent2}>{face}</Text>
          {gap}
          <Text color={COLOR.accent}>{WORD_REX[row]}</Text>
          {gap}
          <Text color={COLOR.accent2}>{WORD_INFO[row]}</Text>
        </Text>
      ))}
    </Box>
  );
}

function Header({ info, refreshing, prLoading, banner }: Pick<PanelProps, 'info' | 'refreshing' | 'prLoading'> & { banner: boolean }) {
  const name = info?.repo.ok ? baseName(info.repo.data.root) : baseName(info?.dir ?? '');
  const st = info?.status.ok ? info.status.data : undefined;
  const branch = st ? (st.branch ?? `detached ${st.head?.slice(0, 7) ?? ''}`) : undefined;
  const busy = refreshing || prLoading || !info;
  const corner = (
    <Box flexShrink={0} marginLeft={1}>
      <Text dimColor>{busy ? BUSY_LABEL : info ? clock(info.takenAt) : ''}</Text>
    </Box>
  );
  // The repository's name, labeled so it does not read as the panel's title.
  const repo = (
    <Text wrap="truncate">
      {banner ? null : <Text color={COLOR.accent2}>{FACE_COMPACT} </Text>}
      {/* No name before the first snapshot: the panel's own name stands in, unlabeled. */}
      {name ? <Text dimColor>repo </Text> : null}
      <Text bold color={name ? COLOR.name : COLOR.accent}>
        {safe(name || 'rex-info')}
      </Text>
    </Text>
  );
  return (
    <Box flexDirection="column" marginBottom={1}>
      {/* With the banner the clock moves beside the art; without it the mascot shrinks to one glyph before the name. */}
      {banner ? (
        <>
          <Box justifyContent="space-between">
            <Banner />
            {corner}
          </Box>
          {repo}
        </>
      ) : (
        <Box justifyContent="space-between">
          {repo}
          {corner}
        </Box>
      )}
      <Text wrap="truncate">
        {branch !== undefined ? (
          <>
            {/* The operation first: a long branch name truncates the end of the line, never this. */}
            {st?.operation ? (
              <Text color={COLOR.warn} bold>
                {operationLabel(st.operation)}{' '}
              </Text>
            ) : null}
            <Text color={COLOR.accent2} bold>
              {safe(branch)}
            </Text>
            {st?.unborn ? <Text dimColor> no commits yet</Text> : null}
            {st?.stashes ? <Text dimColor> ≡{st.stashes}</Text> : st?.stashes === null ? <Text dimColor> ≡?</Text> : null}
            {st?.upstream ? (
              <Text dimColor>
                {' '}
                {safe(st.upstream.name)}
                {st.upstream.ahead === null || st.upstream.behind === null ? (
                  ' ahead/behind unknown'
                ) : (
                  <>
                    {st.upstream.ahead > 0 ? <Text color={COLOR.ok}> ↑{st.upstream.ahead}</Text> : null}
                    {st.upstream.behind > 0 ? <Text color={COLOR.warn}> ↓{st.upstream.behind}</Text> : null}
                    {st.upstream.ahead === 0 && st.upstream.behind === 0 ? ' up to date' : ''}
                  </>
                )}
              </Text>
            ) : st?.branch ? (
              <Text dimColor> no upstream</Text>
            ) : null}
          </>
        ) : (
          <Text dimColor>{info ? '' : 'loading'}</Text>
        )}
      </Text>
    </Box>
  );
}

/**
 * Rows are a Box of fixed parts (flexShrink 0) around one flexible text:
 * a fixed part allowed to shrink wraps onto a second line and breaks the
 * layout, so only the path or subject gives way, truncated.
 */
function FileRow({ file, selected }: { file: ChangedFile; selected: boolean }) {
  const stat = diffStat(file);
  return (
    <Box>
      <Box flexShrink={0}>
        <Text color={COLOR.accent}>{selected ? '▸ ' : '  '}</Text>
        <Text color={KIND_COLOR[file.kind]} bold>
          {KIND_MARK[file.kind]}
          {file.staged && file.unstaged ? '* ' : '  '}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} minWidth={1}>
        <Text wrap="truncate-start" bold={selected} color={selected ? COLOR.accent : undefined}>
          {safe(fileLabel(file))}
        </Text>
      </Box>
      {stat ? (
        <Box flexShrink={0}>
          {file.added !== undefined ? (
            <Text>
              {' '}
              <Text color={COLOR.ok}>+{file.added}</Text> <Text color={COLOR.bad}>-{file.deleted}</Text>
            </Text>
          ) : (
            <Text dimColor> {stat}</Text>
          )}
        </Box>
      ) : null}
    </Box>
  );
}

/** `focusHint` names the key that shows the whole list, on the line that says some of it is hidden. */
function Files({ info, selected, limit, focusHint = false }: { info: GitInfo; selected: string | undefined; limit: number; focusHint?: boolean }) {
  if (!info.status.ok) {
    return (
      <Box flexDirection="column">
        <Heading title="CHANGES" />
        <ErrorLine text={info.status.error} />
      </Box>
    );
  }
  const files = info.status.data.files;
  const cursor = resolveSelection(files, selected);
  // One row goes to the "more" line when the list does not fit.
  const rows = files.length > limit ? Math.max(1, limit - 1) : limit;
  const start = viewportStart(files.length, rows, cursor);
  const visible = files.slice(start, start + rows);
  const above = start;
  const below = files.length - start - visible.length;
  return (
    <Box flexDirection="column">
      <Heading title="CHANGES" extra={files.length ? String(files.length) : undefined} />
      {info.status.data.countsError ? (
        <Text color={COLOR.warn} wrap="truncate">
          no line counts: {safe(info.status.data.countsError)}
        </Text>
      ) : null}
      {files.length === 0 ? <Text dimColor>clean</Text> : null}
      {visible.map((f, j) => (
        <FileRow key={f.path} file={f} selected={start + j === cursor} />
      ))}
      {above + below > 0 ? (
        <Text dimColor wrap="truncate">
          {above > 0 ? `▲ ${above}` : ''}
          {above > 0 && below > 0 ? ' · ' : ''}
          {below > 0 ? `▼ ${below} more` : ''}
          {focusHint ? ' · f all' : ''}
        </Text>
      ) : null}
    </Box>
  );
}

function Commits({ info, limit, now, offset }: { offset?: number; info: GitInfo; limit: number; now: number }) {
  if (!info.commits.ok) {
    return (
      <Box flexDirection="column">
        <Heading title="COMMITS" />
        <ErrorLine text={info.commits.error} />
      </Box>
    );
  }
  const c = info.commits.data;
  // One row goes to the "more" line when the list is cut, here or by git.
  const cut = (offset === undefined && c.commits.length > limit) || c.truncated;
  const start = offset ?? 0;
  const shown = c.commits.slice(start, start + (cut ? Math.max(1, limit - 1) : limit));
  const hidden = c.commits.length - shown.length;
  const title = c.mode === 'range' ? `COMMITS` : 'RECENT';
  const extra = c.mode === 'range' ? `since ${c.base} · ${c.commits.length}${c.truncated ? '+' : ''}` : c.base ? `on ${c.base}` : undefined;
  return (
    <Box flexDirection="column">
      <Heading title={title} extra={extra} />
      {shown.length === 0 ? <Text dimColor>{c.mode === 'range' ? `none ahead of ${safe(c.base ?? '')}` : 'no commits yet'}</Text> : null}
      {shown.map((cm) => (
        <Box key={cm.sha}>
          <Box flexShrink={0}>
            <Text color={COLOR.info}>{cm.shortSha} </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1} minWidth={1}>
            <Text wrap="truncate">{safe(cm.subject)}</Text>
          </Box>
          <Box flexShrink={0}>
            <Text dimColor> {ago(now - cm.time * 1000)}</Text>
          </Box>
        </Box>
      ))}
      {cut ? <Text dimColor>… {c.truncated ? 'more' : `${hidden} more`}</Text> : null}
    </Box>
  );
}

/** Short words for the review, so the state line keeps room for the checks in a narrow pane. */
const REVIEW_STYLE: Record<NonNullable<PullRequest['review']>, { word: string; color: string }> = {
  approved: { word: 'approved', color: COLOR.ok },
  'changes-requested': { word: 'changes', color: COLOR.bad },
  'review-required': { word: 'review', color: COLOR.warn },
};

function prStateColor(pr: PullRequest): string {
  if (pr.isDraft) return 'gray';
  if (pr.state === 'MERGED') return COLOR.accent2;
  if (pr.state === 'CLOSED') return COLOR.bad;
  return COLOR.ok;
}

function Pr({ pr, failingLimit, head }: { head?: string; pr: Section<PullRequest, PrError> | undefined; failingLimit: number }) {
  if (!pr) {
    return (
      <Box flexDirection="column">
        <Heading title="PR" />
        <Text dimColor>loading…</Text>
      </Box>
    );
  }
  if (!pr.ok) {
    const quiet = pr.error.kind === 'no-pr' || pr.error.kind === 'not-github';
    return (
      <Box flexDirection="column">
        <Heading title="PR" />
        <Text wrap="truncate" color={quiet ? undefined : COLOR.warn} dimColor={quiet}>
          {safe(describePrError(pr.error))}
        </Text>
      </Box>
    );
  }
  const p = pr.data;
  const ch = p.checks;
  const total = ch.pass + ch.fail + ch.pending;
  const label = prLabel(p);
  return (
    <Box flexDirection="column">
      <Heading title={label.kind} extra={prHeadMismatch(p, head) ? label.ref + ' · HEAD differs' : label.ref} />
      <Text wrap="truncate">{safe(p.title)}</Text>
      <Text wrap="truncate">
        <Text color={prStateColor(p)} bold>
          {p.isDraft ? 'DRAFT' : safe(p.state)}
        </Text>
        {p.checksError ? <Text color={COLOR.warn}> {safe(p.checksError)}</Text> : null}
        {total === 0 && !p.checksError ? <Text dimColor> no checks</Text> : null}
        {ch.pass > 0 ? <Text color={COLOR.ok}> ✔{ch.pass}</Text> : null}
        {ch.fail > 0 ? <Text color={COLOR.bad}> ✖{ch.fail}</Text> : null}
        {ch.pending > 0 ? <Text color={COLOR.warn}> ●{ch.pending}</Text> : null}
        {/* After the checks: in a narrow pane the line truncates these words, never a failed check. */}
        {p.state === 'OPEN' && p.conflicts ? <Text color={COLOR.bad}> conflicts</Text> : null}
        {p.state === 'OPEN' && p.review ? <Text color={REVIEW_STYLE[p.review].color}> {REVIEW_STYLE[p.review].word}</Text> : null}
      </Text>
      {ch.failing.slice(0, failingLimit).map((name, i) => (
        <Text key={`${i}:${name}`} color={COLOR.bad} wrap="truncate">
          {'  ✖ '}
          {safe(name)}
        </Text>
      ))}
    </Box>
  );
}

function ProcessRow({ proc, now }: { proc: RunningProcess; now: number }) {
  return (
    <Text wrap="truncate">
      {'    '}
      <Text color={PROCESS_COLOR[proc.kind]}>{PROCESS_MARK[proc.kind]}</Text> {safe(proc.agent ?? proc.command)}
      <Text dimColor>
        {proc.kind === 'server' && proc.endpoints.length ? `  ${endpointsLabel(proc.endpoints)}` : ''}
        {`  pid ${proc.pid}`}
        {proc.kind === 'agent' ? `  ${ago(now - proc.startedAt)}` : ''}
      </Text>
    </Text>
  );
}

function Worktrees({
  viewport,
  info,
  limit,
  processes,
  showProcesses,
  processRows,
  noteRows,
  now,
}: {
  viewport?: { start: number; end: number };
  info: GitInfo;
  limit: number;
  processes: Section<Processes, ProcessesError> | undefined;
  showProcesses: boolean;
  processRows: number;
  noteRows: number;
  now: number;
}) {
  if (!info.worktrees.ok) {
    return (
      <Box flexDirection="column">
        <Heading title="WORKTREES" />
        <ErrorLine text={info.worktrees.error} />
      </Box>
    );
  }
  const all = info.worktrees.data;
  const shown = orderWorktrees(all).slice(0, all.length > limit ? Math.max(1, limit - 1) : limit);
  const list = processes?.ok ? processes.data.list : [];
  const summary = processSummary(countProcesses(list));
  // With the detail view off, a failed read still says why the counts are missing, in the heading: no extra row.
  const headingNote = processes && !processes.ok && !showProcesses ? processesErrorLine(processes.error) : summary;
  const layout = showProcesses ? layoutProcesses(list, shown, processRows) : undefined;
  const rows = shown.flatMap((w) => {
    const counts = countProcesses(list.filter((p) => p.worktree === w.path));
    const flags = [w.locked ? 'locked' : '', w.prunable ? 'prunable' : ''].filter(Boolean).join(' ');
    return [
      <Box key={w.path}>
        <Box flexShrink={0}>
          <Text color={COLOR.accent}>{w.current ? '● ' : '  '}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1} minWidth={1}>
          <Text wrap="truncate" bold={w.current}>
            {safe(baseName(w.path))}
            <Text dimColor> {safe(w.branch ?? (w.bare ? 'bare' : `detached ${w.head?.slice(0, 7) ?? ''}`))}</Text>
          </Text>
        </Box>
        {flags ? (
          <Box flexShrink={0}>
            <Text color={COLOR.warn}> {flags}</Text>
          </Box>
        ) : null}
        {counts.agents + counts.servers > 0 ? (
          <Box flexShrink={0}>
            <Text>
              {counts.agents > 0 ? <Text color={PROCESS_COLOR.agent}> {PROCESS_MARK.agent}{counts.agents}</Text> : null}
              {counts.subagents ? <Text color={COLOR.accent2}>{SUBAGENT_MARK}{counts.subagents}</Text> : null}
              {counts.servers > 0 ? <Text color={PROCESS_COLOR.server}> {PROCESS_MARK.server}{counts.servers}</Text> : null}
            </Text>
          </Box>
        ) : null}
      </Box>,
      ...(layout?.byWorktree.get(w.path) ?? []).map((p) => (
        <ProcessRow key={`${p.pid}:${p.startedAt}`} proc={p} now={now} />
      )),
    ];
  });
  if (all.length > shown.length) rows.push(<Text key="more" dimColor>… {all.length - shown.length} more</Text>);
  if (layout && layout.hidden > 0 && processRows > 0) rows.push(<Text key="hidden" dimColor>{`    +${layout.hidden} more`}</Text>);
  if (showProcesses && processes && noteRows > 0) rows.push(<ProcessNote key="note" processes={processes} />);
  return (
    <Box flexDirection="column">
      <Heading title="WORKTREES" extra={headingNote ? `${all.length} · ${headingNote}` : String(all.length)} />
      {viewport ? rows.slice(viewport.start, viewport.end) : rows}
    </Box>
  );
}

const STEP_STYLE = {
  done: { mark: '✓', color: COLOR.ok },
  active: { mark: '▸', color: COLOR.accent2 },
  pending: { mark: '·', color: 'gray' },
} as const;

/** `text` cut to `max` characters, the last one an ellipsis when cut. */
function clip(text: string, max: number): string {
  return [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text;
}

/** A row with a fixed indent and mark, a text that truncates, and an optional age on the right. */
function AgentLine({ mark, markColor, text, dim, bold, right }: { mark: string; markColor?: string; text: string; dim?: boolean; bold?: boolean; right?: string }) {
  return (
    <Box>
      <Box flexShrink={0}>
        <Text color={markColor} dimColor={!markColor}>{`  ${mark} `}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} minWidth={1}>
        <Text wrap="truncate" dimColor={dim} bold={bold}>
          {safe(oneLine(text))}
        </Text>
      </Box>
      {right ? (
        <Box flexShrink={0}>
          <Text dimColor> {right}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

/** What a subagent is called, in its row and beside its heart. */
function subagentLabel(sub: Subagent): string {
  return sub.description ?? sub.agentType ?? sub.id;
}

function AgentRowView({ row, now, current }: { row: AgentRow; now: number; current: string | undefined }) {
  switch (row.kind) {
    case 'agent': {
      const p = row.proc;
      const a = p.activity;
      const busy = a?.status === 'busy';
      // Both sit in fixed-width boxes: capped, so a long worktree name or an odd status never crowds out the title.
      const where = p.worktree !== current ? clip(baseName(p.worktree), 16) : '';
      const status = a?.status ? clip(oneLine(a.status), 10) : '';
      // On the agent's own row, since the subagent rows below may not fit. It leads the title,
      // the part that shrinks, so it never pushes the fixed status and age out of a narrow pane.
      const subs = runningSubagents(p);
      return (
        <Box>
          <Box flexShrink={0}>
            <Text>
              <Text color={PROCESS_COLOR.agent}>{PROCESS_MARK.agent}</Text> {safe(p.agent ?? p.command)}
              {where ? <Text dimColor> {safe(where)}</Text> : null}{' '}
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1} minWidth={1}>
            <Text wrap="truncate">
              {subs > 0 ? <Text color={COLOR.accent2}>{`${SUBAGENT_MARK}${subs} `}</Text> : null}
              {safe(oneLine(a?.title ?? a?.prompt ?? ''))}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text>
              {status ? <Text color={busy ? COLOR.warn : undefined} dimColor={!busy}> {safe(status)}</Text> : null}
              <Text dimColor> {ago(now - p.startedAt)}</Text>
            </Text>
          </Box>
        </Box>
      );
    }
    case 'prompt':
      return <AgentLine mark="›" text={row.text} dim />;
    case 'step': {
      const st = STEP_STYLE[row.step.state];
      const took = row.step.state === 'active' && row.step.startedAt !== undefined ? ago(now - row.step.startedAt) : undefined;
      return <AgentLine mark={st.mark} markColor={st.color} text={row.step.text} dim={row.step.state !== 'active'} bold={row.step.state === 'active'} right={took} />;
    }
    case 'stepsDone':
      return <AgentLine mark="✓" markColor={COLOR.ok} text={`${row.count} done`} dim />;
    case 'stepsMore':
      return <AgentLine mark="·" text={`+${row.count} more`} dim />;
    case 'tool':
      return <AgentLine mark="└" markColor={COLOR.info} text={toolLabel(row.tool)} dim={!row.tool.running} right={ago(now - row.tool.at)} />;
    case 'subagent': {
      const sub = row.sub;
      const label = subagentLabel(sub);
      // The tool only while it works: an ended subagent's last call is history.
      const text = sub.running && sub.tool ? `${label} · ${toolLabel(sub.tool)}` : label;
      return (
        <AgentLine
          mark={sub.running ? SUBAGENT_MARK : '✓'}
          markColor={sub.running ? COLOR.accent2 : COLOR.ok}
          text={text}
          dim={!sub.running}
          right={ago(now - (sub.running && sub.tool ? sub.tool.at : sub.updatedAt))}
        />
      );
    }
    case 'subagentsMore':
      return <AgentLine mark={SUBAGENT_MARK} text={`+${row.count} ${row.count === 1 ? 'subagent' : 'subagents'}`} dim />;
    case 'error':
      return <AgentLine mark="!" markColor={COLOR.warn} text={row.text} dim />;
    case 'more':
      return <Text dimColor>{`  +${row.count} more`}</Text>;
  }
}

/** What each agent is doing: title, steps in progress, current tool. Drawn only in rows the budget gives it. */
function Agents({ info, processes, rows, now, viewport }: { viewport?: { start: number; end: number }; info: GitInfo; processes: Section<Processes, ProcessesError> | undefined; rows: number; now: number }) {
  if (viewport && (!processes?.ok || !rows)) {
    return (
      <Box flexDirection="column">
        <Heading title="AGENTS" />
        {!processes ? <Text dimColor>loading…</Text> : !processes.ok ? <ErrorLine text={processesErrorLine(processes.error)} /> : <Text dimColor>no agent activity</Text>}
      </Box>
    );
  }
  if (rows <= 0 || !processes?.ok) return null;
  const layout = layoutAgents(processes.data.list, rows);
  if (layout.length === 0) return null;
  const current = info.worktrees.ok ? info.worktrees.data.find((w) => w.current)?.path : undefined;
  // Every agent of the section, drawn or folded into `+N more`: the totals must not change with the pane's height.
  const agents = activeAgents(processes.data.list);
  const subs = agents.reduce((n, p) => n + runningSubagents(p), 0);
  return (
    <Box marginTop={viewport ? 0 : 1} flexDirection="column">
      <Heading title="AGENTS" extra={subs > 0 ? `${agents.length} ${SUBAGENT_MARK}${subs}` : String(agents.length)} />
      {(viewport ? layout.slice(viewport.start, viewport.end) : layout).map((row, i) => (
        <AgentRowView key={i} row={row} now={now} current={current} />
      ))}
    </Box>
  );
}

/**
 * The agents' tool calls as a heart monitor's trace, newest on the right:
 * one beat per call, one dot column per second, coloured by height and
 * faded on the older side, blank where nothing is known. The heart beats
 * while there were calls in the last minute; the output tokens of that minute
 * stand beside its rate when they fit; the axis under the traces
 * says how far back they reach and what a beat is. One chart for a single agent
 * (or when blocks do not fit); with several, or with subagents at work, a
 * block each, with its own heart and rate, in the agents section's order, and
 * with `gaps` an empty row above it. `columns` is the room inside the
 * panel's padding.
 */
function Pulse({ history, traces, rows, axis, gaps, columns, now, current }: { history: PulseHistory; traces: AgentTrace[]; rows: number; axis: boolean; gaps: boolean; columns: number; now: number; current: string | undefined }) {
  const cols = Math.max(1, columns);
  const axisLine = axis ? pulseAxis(cols) : undefined;
  const rate = bpm(history, now);
  const last = lastCall(history, now);
  const lastText = last !== undefined ? ` · last ${ago(now - last)}` : '';
  const tokens = tokenRate(history, now);
  // Dropped rather than pushing the last call out of a narrow pane.
  const tokenText = tokens && `♥ PULSE ${rate} bpm · ${tokens}${lastText}`.length <= cols ? ` · ${tokens}` : '';
  const layout = layoutPulse(traces.length, rows);
  return (
    <Box marginTop={1} flexDirection="column">
      <Text wrap="truncate">
        <Heart beating={rate > 0} now={now} />{' '}
        <Text bold color={COLOR.accent}>
          PULSE
        </Text>{' '}
        <Text color={COLOR.name}>
          {rate} bpm{tokenText}
        </Text>
        <Text dimColor>{lastText}</Text>
      </Text>
      {layout.kind === 'one' ? (
        <Trace history={history} rows={layout.rows} cols={cols} now={now} />
      ) : (
        <>
          {pickTraces(traces, layout.shown).map((t) => (
            <AgentTraceView key={`${t.proc.pid}:${t.sub?.id ?? ''}`} pulse={t} gap={gaps} cols={cols} now={now} current={current} />
          ))}
          {layout.more > 0 ? <Text dimColor>{`  +${layout.more} more`}</Text> : null}
        </>
      )}
      {axisLine ? <Text color={COLOR.frame}>{axisLine}</Text> : null}
    </Box>
  );
}

/** Red on every other second while there were calls in the last minute, else the frame colour. */
function Heart({ beating, now }: { beating: boolean; now: number }) {
  return <Text color={beating && Math.floor(now / 1000) % 2 === 0 ? COLOR.bad : COLOR.frame}>♥</Text>;
}

/** One agent's or subagent's block: its own heart, name and title (like its row in the agents section), its rate, then its trace. */
function AgentTraceView({ pulse, gap, cols, now, current }: { pulse: AgentTrace; gap: boolean; cols: number; now: number; current: string | undefined }) {
  const { proc: p, sub } = pulse;
  const rate = bpm(pulse.history, now);
  const tokens = cols >= MIN_TOKEN_COLS ? tokenRate(pulse.history, now) : undefined;
  const where = p.worktree !== current ? clip(baseName(p.worktree), 16) : '';
  return (
    <Box marginTop={gap ? 1 : 0} flexDirection="column">
      <Box>
        <Box flexShrink={0}>
          <Text>
            <Heart beating={rate > 0} now={now} /> {sub ? <Text color={COLOR.accent2}>{SUBAGENT_MARK}</Text> : safe(p.agent ?? p.command)}
            {where && !sub ? <Text dimColor> {safe(where)}</Text> : null}{' '}
          </Text>
        </Box>
        <Box flexGrow={1} flexShrink={1} minWidth={1}>
          <Text wrap="truncate" dimColor>
            {safe(oneLine(sub ? subagentLabel(sub) : (p.activity?.title ?? p.activity?.prompt ?? '')))}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text color={COLOR.name}> {rate} bpm{tokens ? ` · ${tokens}` : ''}</Text>
        </Box>
      </Box>
      <Trace history={pulse.history} rows={AGENT_TRACE_ROWS} cols={cols} now={now} />
    </Box>
  );
}

/** The trace itself: `rows` braille rows across `cols` characters. */
function Trace({ history, rows, cols, now }: { history: PulseHistory; rows: number; cols: number; now: number }) {
  const lines = brailleRows(ecgTrace(history, now, cols * 2, rows * 4), rows);
  return (
    <>
      {lines.map((line, r) => (
        <Text key={r} wrap="truncate">
          {runs(line, (col) => traceColor(r, rows, col, cols)).map((run, i) => (
            <Text key={i} color={run.color}>
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
    </>
  );
}

/** Adjacent characters of one colour joined, so a row is a handful of Text nodes, not one per column. */
function runs(line: string, colorAt: (col: number) => string): Array<{ text: string; color: string | undefined }> {
  const out: Array<{ text: string; color: string | undefined }> = [];
  [...line].forEach((ch, col) => {
    const color = ch === ' ' ? undefined : colorAt(col);
    const prev = out[out.length - 1];
    if (prev && prev.color === color) prev.text += ch;
    else out.push({ text: ch, color });
  });
  return out;
}

/** The one line about the processes section itself in the detail view: its error, a partial read, or nothing running. */
function ProcessNote({ processes }: { processes: Section<Processes, ProcessesError> }) {
  const text = !processes.ok
    ? processesErrorLine(processes.error)
    : processes.data.partial
      ? '(some processes not readable)'
      : processes.data.list.length === 0
        ? 'no agents or servers running'
        : '';
  return text ? (
    <Text dimColor wrap="truncate">
      {safe(text)}
    </Text>
  ) : null;
}

/** `columns` is the room inside the panel's padding: the bar drops words to fit it rather than cutting a key off. */
function KeyBar({ status, columns }: { status: Status | undefined; columns: number }) {
  const hints = keyBar(columns);
  const room = columns - keyBarText(hints).length;
  const extra = [' · d diff · awfc focus · b PR', ' · awfc focus · b PR'].find((text) => text.length <= room);
  return (
    <Text wrap="truncate">
      {status ? (
        <Text color={TONE[status.tone]}>{safe(oneLine(status.text))}</Text>
      ) : (
        <Text dimColor>
          {hints.map((h, i) => (
            <Text key={h.key}>
              {i > 0 ? ' ' : ''}
              <Text color={COLOR.accent}>{h.key}</Text>
              {h.label ? ` ${h.label}` : ''}
            </Text>
          ))}
          {extra}
        </Text>
      )}
    </Text>
  );
}

/** One line per kind of change, each readable on its own: a short pane joins them on one row. */
function recapLines(r: Recap): string[] {
  const lines: string[] = [];
  const plural = (n: number, word: string): string => `${word}${n === 1 ? '' : 's'}`;
  if (r.branch) lines.push(`branch → ${safe(oneLine(r.branch.to ?? 'detached'))}`);
  if (r.commits.length) lines.push(`${r.commits.length}${r.moreCommits ? '+' : ''} new ${plural(r.moreCommits ? 2 : r.commits.length, 'commit')}`);
  const changed = r.files.added.length + r.files.updated.length;
  const cleared = r.files.cleared.length;
  const files = [changed ? `${changed} ${plural(changed, 'file')} changed` : '', cleared ? `${cleared} ${changed ? '' : `${plural(cleared, 'file')} `}cleared` : ''].filter(Boolean);
  if (files.length) lines.push(files.join(', '));
  if (r.steps.length) lines.push(`${r.steps.length} ${plural(r.steps.length, 'step')} completed`);
  if (r.checks) {
    const { pass, fail, pending } = r.checks.after;
    lines.push(`checks ✔${pass} ✖${fail} ●${pending}`);
  }
  if (r.unknown.length) lines.push(`not compared: ${r.unknown.join(', ')}`);
  return lines;
}

/**
 * The whole panel, from data alone: no state, no effects, so tests render it
 * with `renderToString`. Sections stack top to bottom; each one shows its
 * own error instead of disappearing.
 */
export function Panel({ info, pr, focus, recap, selected, width, height, refreshing, prLoading, status, now, processes, showProcesses = false, pulse }: PanelProps) {
  if (focus && info?.repo.ok) {
    const rows = Math.max(1, height - 2);
    const max = focusLimit(focus.section, height, info, processes, showProcesses);
    const start = Math.min(max, focus.offset);
    const viewport = { start, end: start + rows };
    const demand = processDemand(processes, showProcesses);
    return (
      <Box flexDirection="column" paddingX={1} width={width} height={height}>
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          {focus.section === 'files' && <Files info={info} selected={selected} limit={Math.max(1, rows - Number(info.status.ok && !!info.status.data.countsError))} />}
          {focus.section === 'commits' && <Commits info={info} now={now} limit={rows} offset={start} />}
          {focus.section === 'agents' && <Agents info={info} processes={processes} rows={agentsDemand(processes)} now={now} viewport={viewport} />}
          {focus.section === 'worktrees' && <Worktrees info={info} limit={Infinity} processes={processes} showProcesses={showProcesses} processRows={demand.rows} noteRows={demand.notes} now={now} viewport={viewport} />}
        </Box>
        {status ? <KeyBar status={status} columns={width - 2} /> : (
          <Text dimColor wrap="truncate">esc back · j/k{max ? ` ${start + 1}/${max + 1}` : ''} · a w f c · b PR{focus.section === 'files' ? ' · d diff' : ''}</Text>
        )}
      </Box>
    );
  }
  // Split in the agents section's order, so a block sits where its agent's row does.
  const traces = pulse && processes?.ok ? splitPulse(pulse, activeAgents(processes.data.list)) : [];
  const alerts = attention(processes?.ok ? processes.data.list : [], pr?.ok ? pr.data : undefined);
  const summary = recap ? recapLines(recap) : [];
  const notices = noticeBudget(height, info, pr, alerts.length, summary.length);
  const b = budget(height - notices.rows, info, pr, processDemand(processes, showProcesses), agentsDemand(processes), pulse !== undefined, traces.length);
  const current = info?.worktrees.ok ? info.worktrees.data.find((w) => w.current)?.path : undefined;
  return (
    <Box flexDirection="column" paddingX={1} width={width} height={height}>
      {/* paddingX takes one column on each side. */}
      <Header info={info} refreshing={refreshing} prLoading={prLoading} banner={b.banner && width - 2 >= BANNER_ROW_WIDTH} />
      {info && !info.repo.ok ? (
        <Box flexDirection="column" flexGrow={1}>
          <ErrorLine text={info.repo.error} />
          <Text dimColor wrap="wrap">
            The panel refreshes by itself once the directory becomes a git repository.
          </Text>
        </Box>
      ) : info ? (
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          {notices.rows > 0 && (
            <Box flexDirection="column" flexShrink={0} marginBottom={notices.gap ? 1 : 0}>
              {alerts.slice(0, notices.alerts).map((message, index) => (
                <Text key={index} color={COLOR.warn} wrap="truncate">
                  {index === 0 ? <Text bold>ATTENTION {alerts.length} </Text> : '  '}{message}
                </Text>
              ))}
              {recap && notices.recap === 'full' && <Heading title="SINCE YOU LEFT" extra={`${ago(recap.hiddenMs)} · esc dismiss`} />}
              {recap && notices.recap === 'full' && summary.map((line) => <Text key={line} wrap="truncate">{line}</Text>)}
              {recap && notices.recap === 'line' && <Heading title="SINCE YOU LEFT" extra={[ago(recap.hiddenMs), ...summary].join(' · ')} />}
            </Box>
          )}
          <Files info={info} selected={selected} limit={b.files} focusHint />
          <Box marginTop={notices.tight ? 0 : 1}>
            <Commits info={info} limit={b.commits} now={now} />
          </Box>
          <Box marginTop={1}>
            <Pr pr={pr} head={info.status.ok ? info.status.data.head : undefined} failingLimit={b.failing} />
          </Box>
          <Box marginTop={1}>
            <Worktrees info={info} limit={b.worktrees} processes={processes} showProcesses={showProcesses} processRows={b.processes} noteRows={b.processNotes} now={now} />
          </Box>
          <Agents info={info} processes={processes} rows={b.agents} now={now} />
          {pulse && b.pulse > 0 ? <Pulse history={pulse} traces={traces} rows={b.pulse} axis={b.pulseAxis} gaps={b.pulseGaps} columns={Math.max(0, width - 2)} now={now} current={current} /> : null}
        </Box>
      ) : (
        <Box flexGrow={1} />
      )}
      {/* paddingX takes one column on each side. */}
      <KeyBar status={status} columns={Math.max(0, width - 2)} />
    </Box>
  );
}
