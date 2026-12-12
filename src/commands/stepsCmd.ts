import { execRunner, type Runner } from '../core/exec.js';
import { withLock } from '../core/lock.js';
import { describeProcessesError, isAgent, readPs } from '../agents/procs.js';
import {
  addSteps,
  ensureStepsDir,
  findAgentAncestor,
  finishSteps,
  formatSteps,
  nextStep,
  planSteps,
  pruneStepsFiles,
  readStepsFile,
  removeStepsFile,
  stepsDir,
  stepsLockPath,
  writeStepsFile,
} from '../agents/steps.js';
import type { AgentName, Step } from '../core/types.js';

export type StepsAction = 'plan' | 'add' | 'next' | 'done' | 'clear' | 'show';

/** How long a `steps` call waits for another one of the same agent. They take milliseconds. */
export const STEPS_LOCK_TIMEOUT_MS = 5_000;

export interface StepsRequest {
  action: StepsAction;
  texts: readonly string[];
  /** The agent to act for; by default the agent this process runs under. */
  pid?: number;
  /** Seams for tests. */
  runner?: Runner;
  dir?: string;
  now?: () => number;
  /** The process to walk up from (default: this one). */
  self?: number;
}

export interface StepsResult {
  agent: AgentName;
  pid: number;
  steps: Step[];
  /** The steps as lines, for the agent that ran the command. */
  text: string;
  /** Something failed after the change was saved (pruning old files): worth saying, not worth retrying. */
  warning?: string;
}

/**
 * `rex-info steps`: finds the agent this command runs under (or the one
 * `--pid` names), applies the action to its stored steps and writes them
 * back. The read, the change and the write run under a per-agent lock, so
 * two calls at once (parallel tool calls) both land. `plan` and `clear`
 * never read the old file, so they also recover from a damaged one. Steps
 * of agents no longer running are pruned after every write.
 */
export async function runSteps(req: StepsRequest): Promise<StepsResult> {
  const runner = req.runner ?? execRunner;
  const dir = req.dir ?? stepsDir();
  const clock = req.now ?? Date.now;
  // Taken before `ps`: a steps file written after this moment may belong to an agent `ps` did not list yet.
  const listedAt = Date.now();
  const ps = await readPs(runner);
  if (!ps.ok) throw new Error(`cannot list processes: ${describeProcessesError(ps.error)}`);
  const rows = ps.value;

  let owner;
  if (req.pid !== undefined) {
    owner = rows.find((r) => r.pid === req.pid);
    if (!owner) throw new Error(`no process with pid ${req.pid}`);
    if (!isAgent(owner.command)) throw new Error(`pid ${req.pid} is ${owner.command}, not a coding agent (claude, codex, opencode)`);
  } else {
    owner = findAgentAncestor(rows, req.self ?? process.pid);
    if (!owner) throw new Error('not running under a coding agent (claude, codex, opencode): pass --pid');
  }
  const agent = owner.command as AgentName;
  const id = { pid: owner.pid, startedAt: owner.startedAt };
  const result = (steps: Step[]): StepsResult => ({ agent, pid: id.pid, steps, text: formatSteps(steps) });

  const action = req.action;
  if (action === 'show') return result((await readStepsFile(dir, id))?.steps ?? []);

  await ensureStepsDir(dir);
  const steps = await withLock(
    stepsLockPath(dir, id),
    async (): Promise<Step[]> => {
      // The time of the change is taken inside the lock, so transitions are ordered like the writes.
      const now = clock();
      const current = async (): Promise<Step[]> => (await readStepsFile(dir, id))?.steps ?? [];
      let next: Step[];
      switch (action) {
        case 'clear':
          await removeStepsFile(dir, id);
          return [];
        case 'plan':
          next = planSteps(req.texts, now);
          break;
        case 'add':
          next = addSteps(await current(), req.texts, now);
          break;
        case 'next':
          next = nextStep(await current(), now, req.texts[0]);
          break;
        case 'done': {
          const old = await current();
          if (old.length === 0) throw new Error('no steps to finish');
          next = finishSteps(old, now);
          break;
        }
      }
      await writeStepsFile(dir, { version: 1, ...id, agent, updatedAt: now, steps: next });
      return next;
    },
    { timeoutMs: STEPS_LOCK_TIMEOUT_MS },
  );

  try {
    await pruneStepsFiles(dir, rows, listedAt);
  } catch (e) {
    return { ...result(steps), warning: `saved, but could not prune old steps: ${(e as Error).message}` };
  }
  return result(steps);
}
