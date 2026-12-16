import type { AgentTool } from '../core/types.js';

/** Tools with which an agent stops to ask the user something, Claude Code's and Codex's, and what they wait for. */
const REQUESTS = new Map<string, string>([
  ['AskUserQuestion', 'question pending'],
  ['request_user_input', 'question pending'],
  ['request_user_input_async', 'question pending'],
  ['ExitPlanMode', 'plan approval requested'],
  ['request_permissions', 'permission requested'],
]);

/** What a call of `tool` waits for from the user; undefined for a tool that works on its own. */
export function userRequest(tool: string): string | undefined {
  return REQUESTS.get(tool);
}

/**
 * The open call to show of two read newest first: the newest, unless only
 * the older one waits for the user. Calls run in parallel, and a request
 * hidden behind a command would go unanswered.
 */
export function openCall(newer: AgentTool | undefined, older: AgentTool): AgentTool {
  return newer && (userRequest(newer.name) || !userRequest(older.name)) ? newer : older;
}

/** Whether an older open call could still replace `open`. */
export function isSettled(open: AgentTool | undefined): boolean {
  return open !== undefined && userRequest(open.name) !== undefined;
}
