import { Box, Text } from 'ink';
import { ago, diffStat, fileLabel, KIND_MARK, safe } from '../format.js';
import { describePrError } from '../pr.js';
import type { GitInfo } from '../snapshot.js';
import type { ChangedFile, PrError, PullRequest, Section } from '../types.js';
import { baseName, budget, clock, resolveSelection, viewportStart } from './model.js';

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

const TONE: Record<Status['tone'], string> = { ok: COLOR.ok, warn: COLOR.warn, error: COLOR.bad };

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
}

function Heading({ title, extra }: { title: string; extra?: string }) {
  return (
    <Text wrap="truncate">
      <Text bold color={COLOR.accent}>
        {title}
      </Text>
      {extra ? <Text dimColor> {safe(extra)}</Text> : null}
    </Text>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <Text color={COLOR.bad} wrap="truncate">
      {safe(text)}
    </Text>
  );
}

function Header({ info, refreshing, prLoading }: Pick<PanelProps, 'info' | 'refreshing' | 'prLoading'>) {
  const name = info?.repo.ok ? baseName(info.repo.data.root) : baseName(info?.dir ?? '');
  const st = info?.status.ok ? info.status.data : undefined;
  const branch = st ? (st.branch ?? `detached ${st.head?.slice(0, 7) ?? ''}`) : undefined;
  const busy = refreshing || prLoading || !info;
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box justifyContent="space-between">
        <Text bold color={COLOR.name} wrap="truncate">
          {safe(name || 'rex-info')}
        </Text>
        <Box flexShrink={0} marginLeft={1}>
          <Text dimColor>{busy ? 'refreshing' : info ? clock(info.takenAt) : ''}</Text>
        </Box>
      </Box>
      <Text wrap="truncate">
        {branch !== undefined ? (
          <>
            <Text color={COLOR.accent2} bold>
              {safe(branch)}
            </Text>
            {st?.unborn ? <Text dimColor> no commits yet</Text> : null}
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

function Files({ info, selected, limit }: { info: GitInfo; selected: string | undefined; limit: number }) {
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
        </Text>
      ) : null}
    </Box>
  );
}

function Commits({ info, limit, now }: { info: GitInfo; limit: number; now: number }) {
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
  const cut = c.commits.length > limit || c.truncated;
  const shown = c.commits.slice(0, cut ? Math.max(1, limit - 1) : limit);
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

function prStateColor(pr: PullRequest): string {
  if (pr.isDraft) return 'gray';
  if (pr.state === 'MERGED') return COLOR.accent2;
  if (pr.state === 'CLOSED') return COLOR.bad;
  return COLOR.ok;
}

function Pr({ pr, failingLimit }: { pr: Section<PullRequest, PrError> | undefined; failingLimit: number }) {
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
  return (
    <Box flexDirection="column">
      <Heading title="PR" extra={`#${p.number}`} />
      <Text wrap="truncate">{safe(p.title)}</Text>
      <Text wrap="truncate">
        <Text color={prStateColor(p)} bold>
          {p.isDraft ? 'DRAFT' : p.state}
        </Text>
        {total === 0 ? <Text dimColor> no checks</Text> : null}
        {ch.pass > 0 ? <Text color={COLOR.ok}> ✔{ch.pass}</Text> : null}
        {ch.fail > 0 ? <Text color={COLOR.bad}> ✖{ch.fail}</Text> : null}
        {ch.pending > 0 ? <Text color={COLOR.warn}> ●{ch.pending}</Text> : null}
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

function Worktrees({ info, limit }: { info: GitInfo; limit: number }) {
  if (!info.worktrees.ok) {
    return (
      <Box flexDirection="column">
        <Heading title="WORKTREES" />
        <ErrorLine text={info.worktrees.error} />
      </Box>
    );
  }
  const all = info.worktrees.data;
  // The current worktree first, so it is never the one cut off.
  const ordered = [...all.filter((w) => w.current), ...all.filter((w) => !w.current)];
  const shown = ordered.slice(0, all.length > limit ? Math.max(1, limit - 1) : limit);
  return (
    <Box flexDirection="column">
      <Heading title="WORKTREES" extra={String(all.length)} />
      {shown.map((w) => (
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
          {w.locked || w.prunable ? (
            <Box flexShrink={0}>
              <Text color={COLOR.warn}> {[w.locked ? 'locked' : '', w.prunable ? 'prunable' : ''].filter(Boolean).join(' ')}</Text>
            </Box>
          ) : null}
        </Box>
      ))}
      {all.length > shown.length ? <Text dimColor>… {all.length - shown.length} more</Text> : null}
    </Box>
  );
}

function KeyBar({ status }: { status: Status | undefined }) {
  return (
    <Text wrap="truncate">
      {status ? (
        <Text color={TONE[status.tone]}>{safe(status.text)}</Text>
      ) : (
        <Text dimColor>
          <Text color={COLOR.accent}>j/k</Text> <Text color={COLOR.accent}>enter</Text> open <Text color={COLOR.accent}>r</Text> refresh{' '}
          <Text color={COLOR.accent}>q</Text> quit
        </Text>
      )}
    </Text>
  );
}

/**
 * The whole panel, from data alone: no state, no effects, so tests render it
 * with `renderToString`. Sections stack top to bottom; each one shows its
 * own error instead of disappearing.
 */
export function Panel({ info, pr, selected, width, height, refreshing, prLoading, status, now }: PanelProps) {
  const b = budget(height, info, pr);
  return (
    <Box flexDirection="column" paddingX={1} width={width} height={height}>
      <Header info={info} refreshing={refreshing} prLoading={prLoading} />
      {info && !info.repo.ok ? (
        <Box flexDirection="column" flexGrow={1}>
          <ErrorLine text={info.repo.error} />
          <Text dimColor wrap="wrap">
            The panel refreshes by itself once the directory becomes a git repository.
          </Text>
        </Box>
      ) : info ? (
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          <Files info={info} selected={selected} limit={b.files} />
          <Box marginTop={1}>
            <Commits info={info} limit={b.commits} now={now} />
          </Box>
          <Box marginTop={1}>
            <Pr pr={pr} failingLimit={b.failing} />
          </Box>
          <Box marginTop={1}>
            <Worktrees info={info} limit={b.worktrees} />
          </Box>
        </Box>
      ) : (
        <Box flexGrow={1} />
      )}
      <KeyBar status={status} />
    </Box>
  );
}
