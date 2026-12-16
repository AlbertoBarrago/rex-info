import { useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type { Runner } from '../core/exec.js';
import type { ChangedFile } from '../core/types.js';
import { safe } from '../report/format.js';
import { readDiff } from '../repo/git.js';
import { COLOR, ErrorLine, Heading } from './Panel.js';

interface DiffProps {
  dir: string;
  file: ChangedFile;
  width: number;
  height: number;
  runner?: Runner;
  onClose: () => void;
}

function lineColor(line: string): string | undefined {
  if (line.startsWith('+')) return COLOR.ok;
  if (line.startsWith('-')) return COLOR.bad;
  if (line.startsWith('@@')) return COLOR.info;
  if (line === 'STAGED' || line === 'UNSTAGED' || line === 'UNTRACKED') return COLOR.name;
  return undefined;
}

/** Reads once on entry so a live refresh cannot move the hunk being reviewed. */
export function Diff({ dir, file, width, height, runner, onClose }: DiffProps) {
  const { exit } = useApp();
  const [lines, setLines] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [offset, setOffset] = useState(0);
  const rows = Math.max(1, height - 2);
  const max = Math.max(0, lines.length - rows);
  const start = Math.min(offset, max);

  useEffect(() => {
    let active = true;
    setLines([]);
    setError(undefined);
    setOffset(0);
    void readDiff(dir, file, runner).then(
      (result) => active && setLines(result),
      (e: Error) => active && setError(e.message),
    );
    return () => { active = false; };
  }, [dir, file, runner]);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return exit();
    if (key.escape || input === 'q') return onClose();
    const move = (delta: number) => setOffset((at) => Math.min(max, Math.max(0, Math.min(at, max) + delta)));
    if (key.pageDown) move(rows);
    else if (key.pageUp) move(-rows);
    else if (key.downArrow || input === 'j') move(1);
    else if (key.upArrow || input === 'k') move(-1);
    else if (key.home) setOffset(0);
    else if (key.end) setOffset(max);
  });

  return (
    <Box flexDirection="column" paddingX={1} width={width} height={height}>
      <Heading title="DIFF" extra={file.path.replace(/[\n\t]/g, ' ')} />
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {error ? <ErrorLine text={error.replace(/[\n\t]/g, ' ')} /> : !lines.length ? <Text dimColor>loading…</Text> :
          lines.slice(start, start + rows).map((line, i) => (
            <Text key={start + i} color={lineColor(line)} wrap="truncate">
              {safe(line.slice(0, 4096)).replace(/\t/g, '    ') || ' '}
            </Text>
          ))}
      </Box>
      <Text wrap="truncate" dimColor>
        esc close · j/k scroll {lines.length > 0 && '· ' + Math.min(lines.length, start + rows) + '/' + lines.length}
      </Text>
    </Box>
  );
}
