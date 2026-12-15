import type { AgentTool, PullRequest, RunningProcess } from '../core/types.js';
import { prLabel } from '../repo/pr.js';
import { oneLine, safe } from '../report/format.js';

/** Only a live, explicit request is actionable. A quiet session or a slow command is not evidence. */
function pendingRequest(tool?: AgentTool): string | undefined {
  if (!tool?.running) return undefined;
  switch (tool.name) {
    case 'AskUserQuestion':
    case 'request_user_input':
    case 'request_user_input_async':
      return 'question pending';
    case 'ExitPlanMode':
      return 'plan approval requested';
    case 'request_permissions':
      return 'permission requested';
    default:
      return undefined;
  }
}

/** Put human requests first so they survive a short panel. Never echo prompts or tool arguments. */
export function attention(list: readonly RunningProcess[], pr?: PullRequest): string[] {
  const rows: string[] = [];
  for (const p of list) {
    if (p.kind !== 'agent' || !p.activity) continue;
    const label = `${p.agent ?? 'agent'} #${p.pid}`;
    const request = pendingRequest(p.activity.tool);
    if (request) rows.push(`${label} · ${request}`);
    for (const sub of p.activity.subagents ?? []) {
      if (!sub.running) continue;
      const pending = pendingRequest(sub.tool);
      if (pending) rows.push(`${label} ↳ ${pending} · ${safe(oneLine(sub.description ?? sub.id))}`);
    }
  }

  if (pr?.state !== 'OPEN') return rows;
  const { kind, ref } = prLabel(pr);
  const label = `${kind} ${ref}`;
  if (!pr.checksError && pr.checks.fail > 0) {
    const count = pr.checks.fail;
    rows.push(`${label} · ${count} failed ${count === 1 ? 'check' : 'checks'}`);
  }
  if (pr.conflicts) rows.push(`${label} · merge conflicts`);
  if (pr.review === 'changes-requested') rows.push(`${label} · changes requested`);
  return rows;
}
