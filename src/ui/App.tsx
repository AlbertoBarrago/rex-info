import { PULSE_WINDOW_MS } from '../agents/activity.js';
import { mergePulse, type PulseHistory } from './pulse.js';
import { type Key, useApp, useInput, useWindowSize } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { execRunner, type Runner } from '../core/exec.js';
import { rankPaths } from '../open/fuzzy.js';
import { readProjectFiles } from '../repo/git.js';
import { openerCandidates, openFile, openPullRequest, validateTarget } from '../open/open.js';
import { readSavedOpener, saveOpener } from '../open/openerStore.js';
import { gitSnapshot, prSnapshot, processesSnapshot, type GitInfo } from '../report/snapshot.js';
import { stepsDir } from '../agents/steps.js';
import type { ChangedFile, PrError, Processes, ProcessesError, PullRequest, Section } from '../core/types.js';
import { diffRecap, isEmptyRecap, watchPlacement, type Recap, type RecapSnapshot } from './recap.js';
import { Diff } from './Diff.js';
import { Finder } from './Finder.js';
import { finderKey, type FinderState } from './finderModel.js';
import { focusLimit, moveSelection, resolveSelection, type Focus } from './model.js';
import { Panel, type Status } from './Panel.js';
import { watchRepo, watchSteps } from './watch.js';

/**
 * Safety-net poll. It runs even while the watcher works: edits to files in
 * the working tree never touch `.git`, so only a poll notices a file that
 * became dirty without any git command running.
 */
export const POLL_MS = 5_000;
/** gh goes to the network: once a minute, plus on `r` and on a branch switch. */
export const PR_POLL_MS = 60_000;
/**
 * Processes have their own cadence, apart from the git poll: `ps` and
 * `lsof` cost more than `git status`, and nothing under `.git` tells when
 * an agent or a server starts or stops. Also read after a git refresh that
 * changed the worktree paths, and on `r`.
 */
export const PROCS_POLL_MS = 10_000;
/** Clock for the relative commit dates and process ages. */
const TICK_MS = 15_000;
/** Clock while the pulse chart is shown: its trace moves one dot per second, and the heart beats. */
const PULSE_TICK_MS = 1_000;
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

const FOCUS_KEYS = new Map<string, Focus['section']>([['a', 'agents'], ['w', 'worktrees'], ['f', 'files'], ['c', 'commits']]);

/** Identifies the repository and branch (or detached sha) a PR belongs to. */
function branchKeyOf(info: GitInfo): string {
  const root = info.repo.ok ? info.repo.data.root : '';
  const branch = info.status.ok ? (info.status.data.branch ?? info.status.data.head ?? '') : '';
  return `${root}\0${branch}`;
}

/** The worktree paths a process read depends on: a new read is due when they change. */
function worktreesKeyOf(info: GitInfo): string {
  return info.worktrees.ok ? info.worktrees.data.map((w) => w.path).sort().join('\0') : '';
}

/** The openers, the saved choice among them (read before the first frame), and why it was refused, if it was. */
function initialOpeners(): { openers: ReturnType<typeof openerCandidates>; warning?: Status } {
  try {
    return { openers: openerCandidates(process.env, readSavedOpener()) };
  } catch (e) {
    return { openers: openerCandidates(), warning: { text: `saved opener ignored: ${(e as Error).message}`, tone: 'warn' } };
  }
}

export type ProcessesReader = (info: GitInfo, runner: Runner) => Promise<Section<Processes, ProcessesError>>;

export interface AppProps {
  /** The panel's own Rex block, to notice when it is hidden and shown. Absent outside Rex: no recap. */
  block?: string;
  dir: string;
  /** Replaces git, gh, ps and lsof in tests; the panel itself always uses the real one. */
  runner?: Runner;
  /** Replaces the processes reader in tests, to hold or count its reads. */
  readProcesses?: ProcessesReader;
  /** Replaces the watched steps directory in tests. The processes reader resolves `stepsDir()` itself. */
  stepsDir?: string;
}

export function App({ dir, block, runner = execRunner, readProcesses = processesSnapshot, stepsDir: stepsOverride }: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns: width, rows: height } = useWindowSize();
  const [git, setGit] = useState<GitInfo | undefined>();
  /** The PR with the branch it was fetched for: shown only while that is still the branch on screen. */
  const [pr, setPr] = useState<{ branch: string; section: Section<PullRequest, PrError> } | undefined>();
  const [diff, setDiff] = useState<{ root: string; file: ChangedFile }>();
  const [focus, setFocus] = useState<Focus>();
  const [selected, setSelected] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [prLoading, setPrLoading] = useState(false);
  const [status, setStatusState] = useState<Status | undefined>();
  const [now, setNow] = useState(() => Date.now());
  const [procs, setProcs] = useState<Section<Processes, ProcessesError> | undefined>();
  const [showProcs, setShowProcs] = useState(false);
  /** The agents' tool calls kept across process reads: one read's transcript tail may cover less than the chart. */
  const [pulse, setPulse] = useState<PulseHistory | undefined>();
  const [finder, setFinder] = useState<FinderState | undefined>();
  /** `o` cycles through them and saves its choice, which leads them at the next start (D15). */
  const [openerInit] = useState(initialOpeners);
  const openers = openerInit.openers;
  const [openerAt, setOpenerAt] = useState(0);
  /** The current index without waiting for a render: a batch `oo` must move twice. */
  const openerAtNow = useRef(0);
  const opener = openers[openerAt];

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

  /**
   * Single-flight like the git refresh: never two reads at once, and any
   * number of requests during a read become one more read, of the newest
   * git snapshot. Kept out of `GitInfo` so the 5 s git poll never waits on
   * `ps` and `lsof`.
   */
  const procsRun = useRef<Promise<void> | undefined>(undefined);
  const procsAgain = useRef(false);
  const refreshProcs = useCallback((): Promise<void> => {
    // No git snapshot yet (the 10 s poll can fire before a slow first read): nothing to attribute to.
    // Returning here, not inside `run`, matters: a `run` that returns before its first await would clear
    // `procsRun` in its `finally` before the assignment below, leaving a settled promise that blocks every later read.
    // The first read starts once the worktrees are known (the effect on `worktreesKey`).
    if (!latestGit.current) return Promise.resolve();
    if (procsRun.current) {
      procsAgain.current = true;
      return procsRun.current;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          procsAgain.current = false;
          const info = latestGit.current;
          if (!info) return;
          let result: Section<Processes, ProcessesError>;
          try {
            result = await readProcesses(info, runner);
          } catch (e) {
            // The reader turns failures into section errors; reaching here is a bug, shown in the section.
            result = { ok: false, error: { kind: 'other', message: (e as Error).message } };
          }
          if (!alive.current) return;
          setProcs(result);
          setPulse((prev) => mergePulse(prev, result, Date.now(), PULSE_WINDOW_MS));
        } while (procsAgain.current);
      } finally {
        procsRun.current = undefined;
      }
    };
    procsRun.current = run();
    return procsRun.current;
  }, [readProcesses, runner]);

  useEffect(() => {
    alive.current = true;
    void refreshGit();
    const poll = setInterval(() => void refreshGit(), POLL_MS);
    const prPoll = setInterval(() => void refreshPr(), PR_POLL_MS);
    const procsPoll = setInterval(() => void refreshProcs(), PROCS_POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(poll);
      clearInterval(prPoll);
      clearInterval(procsPoll);
      clearTimeout(statusTimer.current);
    };
  }, [refreshGit, refreshPr, refreshProcs]);

  // One clock, whose pace depends on the pulse: its trace scrolls by the second, the rest needs far less.
  const pulseShown = pulse !== undefined;
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), pulseShown ? PULSE_TICK_MS : TICK_MS);
    return () => clearInterval(clock);
  }, [pulseShown]);

  // A saved opener that was refused is said once, at start.
  useEffect(() => {
    if (openerInit.warning) setStatus(openerInit.warning);
  }, [openerInit, setStatus]);

  /** Saves run one after the other, so the file ends with the last choice even when `o` is pressed fast. */
  const saving = useRef<Promise<void>>(Promise.resolve());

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

  // A step declared with `rex-info steps` shows at once: the processes read also reads the steps.
  useEffect(() => {
    let steps: string;
    try {
      steps = stepsOverride ?? stepsDir();
    } catch (e) {
      // A relative REX_INFO_STATE_DIR: the readers report it per agent too.
      setStatus({ text: `steps: ${(e as Error).message}`, tone: 'warn' });
      return;
    }
    const warn = (message: string): void => setStatus({ text: `cannot watch steps: ${message}`, tone: 'warn' });
    const w = watchSteps(steps, () => void refreshProcs(), warn);
    if (w.error) warn(w.error);
    return () => w.close();
  }, [stepsOverride, refreshProcs, setStatus]);

  // The PR belongs to the branch: fetch it again on every switch (and on the first snapshot).
  const branchKey = git ? branchKeyOf(git) : undefined;
  useEffect(() => {
    if (branchKey !== undefined) void refreshPr();
  }, [branchKey, refreshPr]);

  // Processes are matched to worktrees: read them again as soon as the set of worktrees changes (and on the first snapshot).
  const worktreesKey = git ? worktreesKeyOf(git) : undefined;
  useEffect(() => {
    if (worktreesKey !== undefined) void refreshProcs();
  }, [worktreesKey, refreshProcs]);

  const visiblePr = pr && pr.branch === branchKey ? pr.section : undefined;
  const known = useRef<Omit<RecapSnapshot, 'at'>>({ git, pr: visiblePr, processes: procs });
  const [recap, setRecap] = useState<Recap>();
  /**
   * Set once the refresh that follows a show is over: the snapshot taken at hide, when the panel came back, and
   * git as first read then. The forge can take seconds more, and what changes meanwhile did not happen while away.
   */
  const [returned, setReturned] = useState<{ before: RecapSnapshot; shownAt: number; git: RecapSnapshot['git'] }>();
  useEffect(() => {
    known.current = { git, pr: visiblePr, processes: procs };
  }, [git, visiblePr, procs]);

  useEffect(() => {
    let hidden: RecapSnapshot | undefined;
    const watcher = watchPlacement({
      block,
      run: runner,
      onHide() {
        hidden = { ...known.current, at: Date.now() };
        setReturned(undefined);
        setRecap(undefined);
      },
      onShow() {
        const before = hidden;
        if (!before) return;
        const shownAt = Date.now();
        void refreshGit().then(async () => {
          if (hidden !== before) return;
          const git = latestGit.current;
          await Promise.all([refreshPr(), refreshProcs()]);
          if (hidden === before) setReturned({ before, shownAt, git });
        });
      },
      onError: (message) => setStatus({ text: `recap: ${message}`, tone: 'warn' }),
    });
    return () => {
      hidden = undefined;
      watcher.close();
    };
  }, [block, runner, refreshGit, refreshPr, refreshProcs, setStatus]);

  // Read after React commits the refresh results, including a possible branch switch.
  useEffect(() => {
    if (!returned || prLoading || refreshing) return;
    // A branch switched after the show brings its own PR: not the one to compare.
    const sameBranch = known.current.git && returned.git && branchKeyOf(known.current.git) === branchKeyOf(returned.git);
    const pr = sameBranch ? known.current.pr : undefined;
    const changes = diffRecap(returned.before, { ...known.current, git: returned.git, pr, at: returned.shownAt });
    setRecap(isEmptyRecap(changes) ? undefined : changes);
    setReturned(undefined);
  }, [returned, prLoading, refreshing]);

  const files: ChangedFile[] = git?.status.ok ? git.status.data.files : [];
  const cursor = resolveSelection(files, selected);
  const current = cursor === undefined ? undefined : files[cursor];

  /** Opens a path from `git status` or the finder with the chosen opener, after checking it stays inside the repository. */
  const open = async (path: string, root: string): Promise<void> => {
    let real: string;
    try {
      real = validateTarget(path, root);
    } catch (e) {
      setStatus({ text: (e as Error).message, tone: 'error' });
      return;
    }
    if (!opener) {
      setStatus({ text: `no rex-nvim, IDE or $EDITOR found: ${real}`, tone: 'warn' });
      return;
    }
    let terminal = false;
    try {
      // A terminal editor needs the terminal: Ink hands it over and redraws when it exits.
      await openFile(opener, real, (run) => {
        terminal = true;
        return suspendTerminal(run);
      });
      setStatus(terminal ? undefined : { text: `opened ${path} with ${opener.label}`, tone: 'ok' });
    } catch (e) {
      setStatus({ text: `${(e as Error).message}: ${real}`, tone: terminal ? 'error' : 'warn' });
    }
    if (terminal) void refreshGit();
  };

  /** Opens the finder and lists the files anew: files appear and go between two uses. */
  const finderSeq = useRef(0);
  const startFinder = (root: string): void => {
    const seq = ++finderSeq.current;
    setFinder({ query: '', sel: 0 });
    void readProjectFiles(root, runner).then(
      (r) => alive.current && seq === finderSeq.current && setFinder((f) => f && { ...f, files: r.paths, truncated: r.truncated }),
      (e: Error) => alive.current && seq === finderSeq.current && setFinder((f) => f && { ...f, files: [], error: `cannot list files: ${e.message}` }),
    );
  };

  const ranked = useMemo(() => (finder?.files ? rankPaths(finder.files, finder.query) : []), [finder?.files, finder?.query]);

  const onFinderKey = (input: string, key: Key): void => {
    if (!finder) return;
    if (key.ctrl && input === 'c') return exit();
    const { state, action } = finderKey(finder, input, key, ranked.length);
    if (action === 'close') {
      finderSeq.current++;
      setFinder(undefined);
      return;
    }
    if (action === 'submit') {
      // The query may have changed in this same batch: rank it again rather than trust `ranked`.
      const pick = state.files ? rankPaths(state.files, state.query, state.sel + 1)[state.sel] : undefined;
      if (!pick || !repo) {
        setFinder(state);
        return;
      }
      finderSeq.current++;
      setFinder(undefined);
      void open(pick.path, repo.root);
      return;
    }
    setFinder(state);
  };

  /**
   * Handles one key against the selection `sel` and returns the new one. The
   * selection is threaded through instead of read from state, so a batch of
   * keys (`jj`, `j` then enter) sees each move before the next key.
   */
  const onKey = (input: string, key: Key, sel: string | undefined, batch: { view?: Focus; left?: boolean }): string | undefined => {
    const view = batch.view;
    const section = FOCUS_KEYS.get(input);
    if (input === 'q' || (key.ctrl && input === 'c')) exit();
    else if (key.escape) {
      if (!view) setRecap(undefined);
      batch.view = undefined;
    } else if (!key.ctrl && !key.meta && section && repo) {
      batch.view = { section, offset: 0 };
      setStatus(undefined);
    } else if (key.downArrow || key.upArrow || input === 'j' || input === 'k') {
      const delta = key.downArrow || input === 'j' ? 1 : -1;
      if (!view || view.section === 'files') return moveSelection(files, sel, delta);
      const max = focusLimit(view.section, height, git, procs, showProcs);
      const start = Math.min(max, view.offset);
      batch.view = { ...view, offset: Math.max(0, Math.min(max, start + delta)) };
    } else if (input === 'd' && !key.ctrl && !key.meta && repo && (!view || view.section === 'files')) {
      const index = resolveSelection(files, sel);
      if (index !== undefined) {
        setDiff({ root: repo.root, file: files[index]! });
        batch.left = true;
      } else setStatus({ text: 'no changed file selected', tone: 'warn' });
    } else if (input === 'b' && !key.ctrl && !key.meta) {
      if (!visiblePr?.ok || !repo) setStatus({ text: 'no PR or MR available', tone: 'warn' });
      else void openPullRequest(visiblePr.data.url, repo.root, runner).catch((e: Error) => {
        if (alive.current) setStatus({ text: e.message, tone: 'error' });
      });
    } else if (input === 'r') {
      setStatus(undefined);
      void refreshGit().then(() => {
        void refreshPr();
        void refreshProcs();
      });
    } else if (input === 'p') setShowProcs((v) => !v);
    else if (input === '/' && repo) startFinder(repo.root);
    else if (input === 'o') {
      const next = openers.length ? (openerAtNow.current + 1) % openers.length : 0;
      const chosen = openers[next];
      openerAtNow.current = next;
      setOpenerAt(next);
      if (!chosen) setStatus({ text: 'no rex-nvim, IDE or $EDITOR found', tone: 'warn' });
      else {
        setStatus({ text: `opens with ${chosen.label} (${next + 1}/${openers.length})`, tone: 'ok' });
        saving.current = saving.current
          .then(() => saveOpener(chosen))
          .catch((e: Error) => {
            if (alive.current) setStatus({ text: `opens with ${chosen.label}, not saved: ${e.message}`, tone: 'warn' });
          });
      }
    } else if (key.return && repo && (!view || view.section === 'files')) {
      const at = resolveSelection(files, sel);
      if (at !== undefined) void open(files[at]!.path, repo.root);
    }
    return sel;
  };

  useInput((input, key) => {
    if (diff) return;
    if (finder) return onFinderKey(input, key);
    const batch: { view?: Focus; left?: boolean } = { view: focus };
    let sel = selected;
    // Key repeat and `rex send jjj` deliver several characters at once: replay them one by one.
    // A carriage return in the batch (`rex send "j\r"`) is replayed as enter.
    if (input.length > 1 && !key.ctrl && !key.meta && /^[jkrpoqawfcbd\r]+$/.test(input)) {
      for (const ch of input) {
        sel = onKey(ch === '\r' ? '' : ch, ch === '\r' ? { ...NO_KEY, return: true } : NO_KEY, sel, batch);
        // The diff took the screen: the keys after `d` were not meant for the panel.
        if (batch.left) break;
      }
    } else {
      sel = onKey(input, key, sel, batch);
    }
    if (batch.view !== focus) setFocus(batch.view);
    if (sel !== selected) setSelected(sel);
  });

  if (diff) {
    return <Diff dir={diff.root} file={diff.file} width={width} height={height} runner={runner} onClose={() => setDiff(undefined)} />;
  }
  if (finder) {
    return <Finder state={finder} results={ranked} total={ranked.length} opener={opener?.label} width={width} height={height} status={status} />;
  }

  return (
    <Panel
      info={git}
      // Another branch's PR is never shown, not even for the one frame before a refetch starts: "loading" instead.
      pr={visiblePr}
      focus={focus}
      recap={recap}
      selected={current?.path}
      width={width}
      height={height}
      refreshing={refreshing}
      prLoading={prLoading}
      status={status}
      now={now}
      processes={procs}
      showProcesses={showProcs}
      pulse={pulse}
    />
  );
}
