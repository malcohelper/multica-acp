import type * as acp from "@agentclientprotocol/sdk";

export const CHAT_COMMANDS: readonly acp.AvailableCommand[] = [
  {
    name: "mc",
    description:
      "Show Multica ACP command reference or run a /mc subcommand",
    input: { hint: "status | issue KEY | handoff | sync | files | ..." },
  },
  {
    name: "mc:status",
    description:
      "Show agent status, stream mode, memory, handoff, context, and linked issue",
  },
  {
    name: "mc:expose",
    description: "List T3 session MCP servers or enable one for approved calls",
    input: { hint: "SERVER on | off (optional)" },
  },
  {
    name: "mc:bridge",
    description: "Review a tracked cloud task’s local tool request and approve sharing separately",
    input: { hint: "TASK_ID" },
  },
  {
    name: "mc:local",
    description: "Discover local MCP tools or run a check. Put tool and arguments as JSON on the next line.",
    input: { hint: "SERVER [TASK_ID] (optional)" },
  },
  {
    name: "mc:tasks",
    description: "List up to ten tracked tasks across agents or refresh their status",
    input: { hint: "refresh | active | failed (optional)" },
  },
  {
    name: "mc:track",
    description: "Share the last chat task with MCP clients after approval",
  },
  {
    name: "mc:untrack",
    description: "Remove a shared ACP task from this chat’s local registry",
    input: { hint: "TASK_ID" },
  },
  {
    name: "mc:result",
    description: "Read a tracked task reply without sending a message",
    input: { hint: "TASK_ID" },
  },
  {
    name: "mc:issue",
    description:
      "Bind this thread to a Multica issue and enable Issue Mode",
    input: { hint: "ISSUE-KEY" },
  },
  {
    name: "mc:resume",
    description: "Reconnect to the active Multica chat task without sending another message",
  },
  {
    name: "mc:sync",
    description:
      "Fetch unseen messages and attachments from the current Multica chat",
    input: { hint: "all (optional)" },
  },
  {
    name: "mc:files",
    description: "List and preview recent attachments in this chat",
  },
  {
    name: "mc:download",
    description: "Download a chat attachment by ID (requests approval)",
    input: { hint: "ATTACHMENT_ID" },
  },
  {
    name: "mc:handoff",
    description:
      "Inspect or configure T3 cross-provider context handoff",
    input: { hint: "status | preview | compact | on | off" },
  },
  {
    name: "mc:context",
    description:
      "List, add, remove, or clear pinned local workspace context files",
    input: { hint: "list | add PATH... | rm PATH... | clear" },
  },
  {
    name: "mc:file",
    description:
      "Share local file(s) with approval (put instruction on the next line)",
    input: { hint: "PATH..." },
  },
  {
    name: "mc:review",
    description: "Preview the pending unified diff patch from /mc:file",
  },
  {
    name: "mc:apply",
    description:
      "Apply the pending unified diff patch to workspace (requests approval)",
  },
  {
    name: "mc:memory",
    description:
      "Show or toggle local session recovery memory (for 404 fallback)",
    input: { hint: "on | off" },
  },
  {
    name: "mc:forget",
    description:
      "Clear local memory and transcript cache, and disable handoff",
  },
  {
    name: "mc:usage",
    description: "Show reported token usage for the last chat run",
  },
  {
    name: "mc:link",
    description:
      "Link a Multica issue for /mc:runs and /mc:post (stays in Chat Mode)",
    input: { hint: "ISSUE-KEY" },
  },
  {
    name: "mc:runs",
    description:
      "Show task runs and aggregate token usage for the linked issue",
  },
  {
    name: "mc:post",
    description:
      "Post a task comment mentioning this agent on the linked issue",
    input: { hint: "TASK" },
  },
  {
    name: "mc:unlink",
    description: "Clear the linked Multica issue association",
  },
];

export const ISSUE_COMMANDS: readonly acp.AvailableCommand[] = [
  {
    name: "mc:status",
    description: "Show current Issue Mode binding and tracked run status",
  },
  {
    name: "mc:resume",
    description:
      "Reconnect to and stream the pending issue run after stop or restart",
  },
  {
    name: "mc:steer",
    description:
      "Send a steering comment to supplement the active issue run",
    input: { hint: "TEXT" },
  },
  {
    name: "mc:cancel",
    description:
      "Request cancellation of the active dedicated issue run",
  },
  {
    name: "mc:history",
    description: "Show up to 10 recent comments on the bound issue",
  },
  {
    name: "mc:runs",
    description: "Show task runs and aggregate token usage on this issue",
  },
  {
    name: "mc:usage",
    description: "Show token usage report for the bound issue",
  },
  {
    name: "mc:files",
    description: "List or preview attachments on the bound issue",
  },
  {
    name: "mc:download",
    description: "Download an issue attachment by ID (requests approval)",
    input: { hint: "ATTACHMENT_ID" },
  },
  {
    name: "mc:detach",
    description:
      "Stop tracking the pending turn locally while staying in Issue Mode",
  },
  {
    name: "mc:chat",
    description: "Exit Issue Mode and return to Multica Chat Mode",
  },
  {
    name: "mc:unlink",
    description: "Exit Issue Mode and clear any tracked issue link",
  },
  {
    name: "mc",
    description: "Show Multica ACP command reference",
  },
];

export function commandsForMode(isIssueMode: boolean): acp.AvailableCommand[] {
  const source = isIssueMode ? ISSUE_COMMANDS : CHAT_COMMANDS;
  return source.map((cmd) =>
    cmd.input ? { ...cmd, input: { ...cmd.input } } : { ...cmd },
  );
}

/**
 * Normalize Multica ACP command syntax into canonical `/mc` form:
 * - `/mc:status`       -> `/mc status`
 * - `/mc:issue DEV-1`  -> `/mc issue DEV-1`
 * - `mc: status`       -> `/mc status`
 * - `/mc status`       -> `/mc status`
 *
 * Bare `mc:word` without a leading slash or space is intentionally left
 * untouched so ordinary prose and delegate checks stay unchanged.
 */
export function normalizeCommand(text: string): string {
  return text
    .replace(/^mc:(?=\s|$)/, "/mc")
    .replace(/^\/mc:([a-z]+)(?=\s|$)/, "/mc $1");
}

export function isCommandText(text: string): boolean {
  return /^(?:mc:|\/mc(?::[a-z]+)?)(?:\s|$)/.test(text);
}
