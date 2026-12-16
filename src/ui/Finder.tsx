import { Box, Text } from 'ink';
import { oneLine, safe } from '../report/format.js';
import type { FuzzyMatch } from '../open/fuzzy.js';
import type { FinderState } from './finderModel.js';
import { viewportStart } from './model.js';
import { COLOR, ErrorLine, Heading, type Status, TONE } from './Panel.js';

export interface FinderProps {
  state: FinderState;
  /** The ranked matches for `state.query`, at most as many as fit. */
  results: readonly FuzzyMatch[];
  /** How many files match in all (the results are capped). */
  total: number;
  /** The opener's label, shown in the heading; undefined when none was found. */
  opener: string | undefined;
  width: number;
  height: number;
  status: Status | undefined;
}

/** Rows that are not results: heading, prompt, key bar. */
export const FINDER_FIXED_ROWS = 3;

/** Result rows that fit a panel `height` rows tall. */
export function finderRows(height: number): number {
  return Math.max(1, height - FINDER_FIXED_ROWS);
}

/** A path with its matched characters in the accent color. */
function Highlighted({ match, selected }: { match: FuzzyMatch; selected: boolean }) {
  const hit = new Set(match.positions);
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < match.path.length; i++) {
    const h = hit.has(i);
    const last = parts.at(-1);
    if (last && last.hit === h) last.text += match.path[i];
    else parts.push({ text: match.path[i]!, hit: h });
  }
  return (
    <Text wrap="truncate-start" bold={selected}>
      {parts.map((p, i) => (
        <Text key={i} color={p.hit ? COLOR.accent : selected ? COLOR.accent2 : undefined}>
          {safe(p.text)}
        </Text>
      ))}
    </Text>
  );
}

/**
 * The `/` finder over the repository's files, drawn in place of the panel.
 * Stateless like `Panel`: the app owns the query and the selection.
 */
export function Finder({ state, results, total, opener, width, height, status }: FinderProps) {
  const rows = finderRows(height);
  const start = viewportStart(results.length, rows, state.sel);
  const shown = results.slice(start, start + rows);
  const count = state.files === undefined ? 'listing…' : `${total}/${state.files.length}${state.truncated ? '+' : ''}`;
  return (
    <Box flexDirection="column" paddingX={1} width={width} height={height}>
      <Heading title="FIND" extra={`${count} · ${opener ? `opens with ${opener}` : 'no opener found'}`} />
      <Text wrap="truncate-start">
        <Text color={COLOR.accent}>/ </Text>
        {safe(state.query)}
        <Text color={COLOR.accent}>▏</Text>
      </Text>
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {state.error ? (
          <ErrorLine text={state.error} />
        ) : state.files !== undefined && results.length === 0 ? (
          <Text dimColor>no file matches</Text>
        ) : (
          shown.map((m, i) => (
            <Box key={m.path}>
              <Box flexShrink={0}>
                <Text color={COLOR.accent}>{start + i === state.sel ? '▸ ' : '  '}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1} minWidth={1}>
                <Highlighted match={m} selected={start + i === state.sel} />
              </Box>
            </Box>
          ))
        )}
      </Box>
      <Text wrap="truncate">
        {status ? (
          <Text color={TONE[status.tone]}>{safe(oneLine(status.text))}</Text>
        ) : (
          <Text dimColor>
            <Text color={COLOR.accent}>↑↓</Text> move <Text color={COLOR.accent}>enter</Text> open <Text color={COLOR.accent}>esc</Text> close
          </Text>
        )}
      </Text>
    </Box>
  );
}
