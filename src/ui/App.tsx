import { type Key, useApp, useInput, useWindowSize } from 'ink';
import { useCallback, useEffect, useRef, useState } from 'react';
import { execRunner, type Runner } from '../exec.js';
import { editorOf, openWithEditor, openWithRexNvim, rexNvimBin, validateTarget } from '../open.js';
import { gitSnapshot, prSnapshot, type GitInfo } from '../snapshot.js';
import type { ChangedFile, PrError, PullRequest, Section } from '../types.js';
import { moveSelection, resolveSelection } from './model.js';
import { Panel, type Status } from './Panel.js';
import { watchRepo } from './watch.js';

/**
 * Safety-net poll. It runs even while the watcher works: edits to files in
 * the working tree never touch `.git`, so only a poll notices a file that
 * became dirty without any git command running.
 */
export const POLL_MS = 5_000;
/** gh goes to the network: once a minute, plus on `r` and on a branch switch. */
export const PR_POLL_MS = 60_000;
/** Clock for the relative commit dates. */
const TICK_MS = 15_000;
/** How long a status message stays before the key bar comes back. */
const STATUS_MS = 6_000;

/** A plain printable key, used when replaying batched input. Typed as `Key` so new Ink fields fail the build. */
const NO_KEY: Key = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
};

/** `runner` replaces git and gh in tests; the panel itself always uses the real one. */
/** Identifies the repository and branch (or detached sha) a PR belongs to. */
function branchKeyOf(info: GitInfo): string {
  const root = info.repo.ok ? info.repo.data.root : '';
  const branch = info.status.ok ? (info.status.data.branch ?? info.status.data.head ?? '') : '';
  return `${root}\0${branch}`;
}

export function App({ dir, runner = execRunner }: { dir: string; runner?: Runner }) {
  const { exit, suspendTerminal } = useApp();
  const { columns: width, rows: height } = useWindowSize();
  const [git, setGit] = useState<GitInfo | undefined>();
  /** The PR with the branch it was fetched for: shown only while that is still the branch on screen. */
  const [pr, setPr] = useState<{ branch: string; section: Section<PullRequest, PrError> } | undefined>();
  const [selected, setSelected] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [prLoading, setPrLoading] = useState(false);
  const [status, setStatusState] = useState<Status | undefined>();
  const [now, setNow] = useState(() => Date.now());

  const alive = useRef(true);
  const latestGit = useRef<GitInfo | undefined>(undefined);
  const statusTimer = useRef<NodeJS.Timeout | undefined>(undefined);

  const setStatus = useCallback((s: Status | undefined) => {
    clearTimeout(statusTimer.current);
    setStatusState(s);
    if (s) statusTimer.current = setTimeout(() => alive.current && setStatusState(undefined), STATUS_MS);
  }, []);

  /**
   * One git refresh at a time; a change arriving meanwhile schedules exactly
   * one more. A caller that arrives during a refresh gets the in-flight
   * promise, which settles only after that extra pass, so `await
   * refreshGit()` always ends with a snapshot taken after the call (`r`
   * relies on it to fetch the PR of the current branch).
   */
  const gitRun = useRef<Promise<void> | undefined>(undefined);
  const gitAgain = useRef(false);
  const refreshGit = useCallback((): Promise<void> => {
    if (gitRun.current) {
      gitAgain.current = true;
      return gitRun.current;
    }
    const run = async (): Promise<void> => {
      setRefreshing(true);
      try {
        do {
          gitAgain.current = false;
          const info = await gitSnapshot(dir, runner);
          if (!alive.current) return;
          latestGit.current = info;
          setGit(info);
        } while (gitAgain.current);
      } catch (e) {
        // gitSnapshot turns git failures into section errors; reaching here is a bug, shown rather than swallowed.
        if (alive.current) setStatus({ text: `refresh failed: ${(e as Error).message}`, tone: 'error' });
      } finally {
        gitRun.current = undefined;
        if (alive.current) setRefreshing(false);
      }
    };
    gitRun.current = run();
    return gitRun.current;
  }, [dir, runner, setStatus]);

  // Answers that arrive after a newer request (a branch switch mid-fetch) are dropped.
  const prSeq = useRef(0);
  const refreshPr = useCallback(async () => {
    const info = latestGit.current;
    if (!info) return;
    const branch = branchKeyOf(info);
    const seq = ++prSeq.current;
    setPrLoading(true);
    try {
      const result = await prSnapshot(info, runner);
      if (alive.current && seq === prSeq.current) setPr({ branch, section: result });
    } catch (e) {
      if (alive.current && seq === prSeq.current) setPr({ branch, section: { ok: false, error: { kind: 'other', message: (e as Error).message } } });
    } finally {
      if (alive.current && seq === prSeq.current) setPrLoading(false);
    }
  }, [runner]);

  useEffect(() => {
    alive.current = true;
    void refreshGit();
    const poll = setInterval(() => void refreshGit(), POLL_MS);
    const prPoll = setInterval(() => void refreshPr(), PR_POLL_MS);
    const clock = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      alive.current = false;
      clearInterval(poll);
      clearInterval(prPoll);
      clearInterval(clock);
      clearTimeout(statusTimer.current);
    };
  }, [refreshGit, refreshPr]);

  // Re-watch when the repository's git dirs change (a `git init` in the directory, a worktree moved).
  const repo = git?.repo.ok ? git.repo.data : undefined;
  const watchKey = repo ? `${repo.gitDir}\0${repo.commonDir}` : '';
  useEffect(() => {
    if (!repo) return;
    const w = watchRepo(repo, () => void refreshGit());
    if (!w.watching) setStatus({ text: `cannot watch ${repo.gitDir}: polling every ${POLL_MS / 1000}s`, tone: 'warn' });
    else if (w.errors.length) setStatus({ text: `watch: ${w.errors[0]}`, tone: 'warn' });
    return () => w.close();
    // watchKey stands for `repo`, which is a new object on every refresh.
  }, [watchKey, refreshGit, setStatus]);

  // The PR belongs to the branch: fetch it again on every switch (and on the first snapshot).
  const branchKey = git ? branchKeyOf(git) : undefined;
  useEffect(() => {
    if (branchKey !== undefined) void refreshPr();
  }, [branchKey, refreshPr]);

  const files: ChangedFile[] = git?.status.ok ? git.status.data.files : [];
  const cursor = resolveSelection(files, selected);
  const current = cursor === undefined ? undefined : files[cursor];

  const open = async (file: ChangedFile, root: string): Promise<void> => {
    let real: string;
    try {
      real = validateTarget(file.path, root);
    } catch (e) {
      setStatus({ text: (e as Error).message, tone: 'error' });
      return;
    }
    const rexNvim = rexNvimBin();
    if (rexNvim) {
      try {
        await openWithRexNvim(rexNvim, real);
        setStatus({ text: `opened ${file.path}`, tone: 'ok' });
      } catch (e) {
        setStatus({ text: `${(e as Error).message}: ${real}`, tone: 'warn' });
      }
      return;
    }
    const editor = editorOf();
    if (!editor) {
      setStatus({ text: `no rex-nvim or $EDITOR: ${real}`, tone: 'warn' });
      return;
    }
    // The editor needs the terminal: Ink hands it over and redraws when it exits.
    try {
      await suspendTerminal(() => openWithEditor(editor, real));
      setStatus(undefined);
    } catch (e) {
      setStatus({ text: (e as Error).message, tone: 'error' });
    }
    void refreshGit();
  };

  /**
   * Handles one key against the selection `sel` and returns the new one. The
   * selection is threaded through instead of read from state, so a batch of
   * keys (`jj`, `j` then enter) sees each move before the next key.
   */
  const onKey = (input: string, key: Key, sel: string | undefined): string | undefined => {
    if (input === 'q' || (key.ctrl && input === 'c')) exit();
    else if (key.downArrow || input === 'j') return moveSelection(files, sel, 1);
    else if (key.upArrow || input === 'k') return moveSelection(files, sel, -1);
    else if (input === 'r') {
      setStatus(undefined);
      void refreshGit().then(() => refreshPr());
    } else if (key.return && repo) {
      const at = resolveSelection(files, sel);
      if (at !== undefined) void open(files[at]!, repo.root);
    }
    return sel;
  };

  useInput((input, key) => {
    let sel = selected;
    // Key repeat and `rex send jjj` deliver several characters at once: replay them one by one.
    // A carriage return in the batch (`rex send "j\r"`) is replayed as enter.
    if (input.length > 1 && !key.ctrl && !key.meta && /^[jkrq\r]+$/.test(input)) {
      for (const ch of input) sel = onKey(ch === '\r' ? '' : ch, ch === '\r' ? { ...NO_KEY, return: true } : NO_KEY, sel);
    } else {
      sel = onKey(input, key, sel);
    }
    if (sel !== selected) setSelected(sel);
  });

  return (
    <Panel
      info={git}
      // Another branch's PR is never shown, not even for the one frame before a refetch starts: "loading" instead.
      pr={pr && pr.branch === branchKey ? pr.section : undefined}
      selected={current?.path}
      width={width}
      height={height}
      refreshing={refreshing}
      prLoading={prLoading}
      status={status}
      now={now}
    />
  );
}
