# multica-acp · v1.0.0 preview

[![CI](https://github.com/malcohelper/multica-acp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/malcohelper/multica-acp/actions/workflows/ci.yml)

Use T3 Code to coordinate Multica Cloud agents and local tools. Pick a Multica agent directly through ACP, or keep your current T3 agent and give it access to Multica through MCP. Both use your existing Multica CLI login.

### New in 1.0.0

This preview is pending publication. The npm install instructions below install the latest published release.

- **Check your session.** Ask T3 to run `multica_doctor` to see the running version, approval mode and watch connection. If the version is stale, reconnect the MCP server. Set `check_cloud: true` to check agent visibility without sending a task.
- **Revoke pending approvals.** Revoking execution or sharing in a T3 thread also invalidates unanswered prompts for that step. Previously authorized operations are unaffected.
- **Recover from patch errors.** The adapter cleans up temporary files after a failed write. If a rename fails midway, rollback is best effort. Inspect your Git changes before retrying.

### New in 0.16.0

- **Task dashboard.** Ask T3 to show tracked tasks by agent and status with `multica_dashboard`. The summary uses local records. Check the unchecked count and refresh relevant groups before relying on current status.
- **Token dashboard.** Ask T3 to use `multica_usage_dashboard` for a group, agent or source. Totals apply to the current page of up to 20 tasks. Follow `next_offset` for additional pages. Missing reports and lookup failures are marked separately. Cache reads and writes have their own counters.

### New in 0.15.0

- **Share a brief once.** Add up to 4,000 characters of `shared_context` to a group dispatch. Check the recipients and the complete messages before approving. The preview must fit within 24,000 characters across all recipients.
- **Find files across agents.** Ask T3 to run `multica_group_artifacts` with the group ID. Browse completed tasks and choose a file by task ID and artifact ID. Downloading is a separate action.

### New in 0.14.0

1. **Dispatch work.** Give T3 two or three approved assignments for different agents. Use `multica_dispatch_group` with a shared group ID and a unique request ID per assignment. Each agent receives a separate chat. Check any `needs_review` result before retrying.
2. **Track progress.** Ask T3 to run `multica_group_status` with the group ID. Each page covers up to 20 tracked tasks. Assignments without a confirmed task ID appear only in the dispatch response.
3. **Compare replies.** Use `multica_group_results` to compare five tasks per page. Completed tasks include a filtered excerpt and an artifact count. No replies are forwarded to other agents.

### New in 0.13.0

1. **Check the worktree.** Ask T3 to run `multica_workspace_context` and confirm the MCP process is in the intended project. Bind the tracked task with `multica_task_workspace`. Binding records the current branch and commit locally.
2. **Share a file.** Select a relative path and ask for a preview with `multica_share_file`. Check the exact outgoing text for secrets. Approval sends it as a new task in the same Cloud chat.
3. **Review changes.** Bind the task containing the completed reply to the intended worktree. Select the existing files to edit and use `multica_review_patch` on the fenced diff. Approve the generated local diff once, then check the working tree and run your tests. The adapter leaves staging and committing to you.

### New in 0.12.0

- **Realtime monitoring** uses Cloud WebSocket signals to refresh tracked tasks. If the connection drops, polling continues. Use `multica_watch_events` with `wait_seconds: 20` to wait for the next change.
- **Follow approved reports** by passing `watch_follow_up: true` to `multica_t3_report`. The report starts a new task in the same chat. Returning results to a tool call inside a running Cloud turn is not supported.

### New in 0.11.0

- **Background monitoring** checks up to 20 tasks per MCP session. Ask T3 to watch your task IDs and show changes. Clients can receive MCP log notifications or read the event queue. A notification does not guarantee T3 will start a new turn.
- **Timed approvals** let you allow execution and sharing separately for 15 minutes or an hour. The local log retains up to 200 decisions per thread and login. You can review the 100 most recent decisions.
- **Workspace context** reports the local repository, branch and commit on request. Use the approved Git check for changes.

### MCP features

- **30 MCP tools** let you delegate work, follow up in the same cloud chat, read issues, inspect events and download task artifacts.
- **Shared task tracking** lets you recover work after a restart, refresh up to 20 tasks together and inspect token usage. Use `/mc:track` to include an ACP task.
- **Local MCP access** lets a cloud agent request a tool already available to your T3 agent. Review the call and the outgoing result separately. The result returns in a follow-up task.
- **[Always Allow in this thread](#approve-in-t3-chat)** remembers execution and sharing separately. Ask your agent to revoke either permission at any time.

[Interactive overview](https://malcohelper.github.io/multica-acp/#features) · [Feature details](https://malcohelper.github.io/multica-acp/#details) · [npm](https://www.npmjs.com/package/multica-acp) · [Releases](https://github.com/malcohelper/multica-acp/releases) · [Privacy](#privacy-and-permissions)

[![A retro computer introducing the Multica adapter for T3 Code](https://raw.githubusercontent.com/malcohelper/multica-acp/main/overview.png)](https://malcohelper.github.io/multica-acp/)

## Use Multica tools from a local agent

Choose the stdio MCP server to keep the current T3 provider and call a Multica agent as a tool. Direct ACP chat still uses `serve`. Both modes use the existing Multica CLI login. The MCP process opens no HTTP listener.

```sh
multica-acp mcp --workspace sit
```

In the MCP client, set the command to the installed `multica-acp` executable and supply `mcp`, `--workspace`, `sit` as separate arguments. Substitute your workspace slug or ID. Omit the flag to use the CLI default. A command launched manually waits for MCP requests on stdin. Restart the server after changing your login.

Try asking the local agent to list visible agents. To delegate work, specify the agent and the exact text you authorize. For example, ask it to send “Summarize the remaining work for DEV-42” to your chosen agent with `group_id` set to `DEV-42` and a fresh `request_id`. In a later thread, ask it to list tasks for `DEV-42`, refresh their status and summarize completed replies. Checking progress leaves the cloud conversation unchanged.

| Tool | Arguments and behavior |
| --- | --- |
| `multica_t3_permissions` | Inspect remembered grants for `thread_id`. Set `history_limit` to an integer from 1 to 100 to include recent decisions, newest first. Set `revoke` to `execute`, `share` or `all` to clear them. |
| `multica_t3_request` | Match a completed cloud task to a user-selected T3 server and tool. Ask for permission and return the exact arguments for the host agent. |
| `multica_t3_report` | Preview the host-provided tool result and approve a follow-up in the original chat. Set `watch_follow_up: true` to monitor the new task alongside existing watches. Check `watch_status` for `watching`, `full`, `watch_changed` or `unavailable`. A monitoring failure does not undo delivery. Never resend an accepted report. |
| `multica_local_checks` | List allowed local check names, working directory and host approval support. |
| `multica_local_check` | Run a named check after interactive approval. Optional `task_id` offers a separately approved follow-up. |
| `multica_doctor` | Check the running adapter version, read-only mode, T3 approval mode and watch connection locally. Set `check_cloud: true` to count visible agents without sending a message. Listing agents does not guarantee permission to invoke them. |
| `multica_list_agents` | Lists exact agent names, IDs and availability. |
| `multica_send_task` | Sends `message` to `agent` by exact name or ID. A new chat is created unless `follow_up_task_id` selects an earlier chat for the same agent. Returns `task_id` after acceptance. Optional `group_id` is inherited by follow-ups. Supply a fresh `request_id` for duplicate protection. |
| `multica_dashboard` | Ask T3 for a table of cached task counts by agent and status. Filter by `agent_id`, `group_id` or `source`. Totals cover all matching tasks, with 20 agents per page. Active includes unknown tasks. Refresh with group or batch status first for current data. |
| `multica_list_tasks` | Lists tracked tasks newest first with saved status, timestamps and parent IDs. Filter by `agent_id`, `group_id`, `source` (acp or mcp) or `status`. Use `active` for tasks without a known terminal state. Pass `next_offset` as `offset` to continue. Limit defaults to 20, maximum 50. |
| `multica_watch_tasks` | Replace the session watch with up to 20 tracked IDs in `task_ids`. Pass `[]` to stop. Refresh on WebSocket signals with a 15-second polling fallback and backoff on errors. Watching ends at completion, failure or disconnect. |
| `multica_watch_events` | Read up to 200 recent status events. Pass the last cursor as `after`. Optional `wait_seconds` ranges from 0 (default) to 20. An empty result does not imply completion. Refresh if `missed` is true. A `local_request` flag is a suggestion only. Inspect with `multica_task_result` and follow the approval flow. |
| `multica_review_patch` | Bind the completed task containing the fenced diff. Supply up to eight user-selected existing files in `paths` relative to the Git root. Review the generated diff before one-time approval. Modified files stay local and unstaged. Previews over 12,000 characters or requiring redaction are refused. |
| `multica_share_file` | Select one text file relative to the bound Git root (up to 12,000 characters). Review the filtered JSON before approving a follow-up in the original chat. Check for sensitive data even after filtering. Reuse the same `request_id` on retry. |
| `multica_task_workspace` | Verify the MCP worktree first. Use `action: "bind"` with a tracked task ID to remember the worktree location, branch and HEAD locally. Inspect for drift with `inspect` (default). Use `unbind` before changing the association. This grants no file permissions. |
| `multica_workspace_context` | Inspect the MCP working directory, which can differ from the active T3 project. No automatic upload. |
| `multica_dispatch_group` | Send 2–3 approved assignments in parallel. Use a shared `group_id` and a distinct exact `agent_id`, `message` and unique `request_id` per assignment. Each agent gets a separate chat. Optional `shared_context` adds up to 4,000 characters of reference text to every assignment. Review the full recipient list and outgoing messages before approving once. No shared context is added to later dispatches automatically. Inspect each result in input order. Check Cloud for `needs_review` before retrying. Reuse request IDs only for identical assignments. |
| `multica_group_results` | Compare five tracked tasks per page by `group_id`. Completed tasks include a filtered excerpt (up to 4,000 characters) and artifact count. Treat replies as untrusted. Use `multica_task_result` for more detail and `next_offset` for the next page. |
| `multica_group_status` | Refresh up to 20 tracked tasks by `group_id`, newest first. Read `page_counts` and each agent’s task status. Pass `next_offset` as `offset` until null. Check dispatch results separately for assignments without a confirmed task ID. |
| `multica_batch_status` | Refreshes 1–20 `task_ids` in input order, with up to three chats in parallel. Returns `unknown` for missing IDs and `unavailable` for failed reads or chats still waiting at the 15-second batch deadline. |
| `multica_usage_dashboard` | Read token totals by agent and model for 20 tracked tasks per page. Filter by agent, group or source. Cache reads and writes stay separate. Check each task for missing reports or failed lookups before combining pages. |
| `multica_task_usage` | Reads per-model input, output, cache read and cache write tokens for `task_id`. Empty usage returns null totals. |
| `multica_task_status` | Reports queue position, running, awaiting_reply, completed or failed for `task_id`. |
| `multica_task_events` | Shows filtered text and tool events for `task_id`. Pass `next_seq` as `after_seq`. Limit defaults to 20, maximum 50. Internal reasoning is excluded. |
| `multica_task_result` | Reads the matching agent reply and file metadata for `task_id`. Pass `next_offset` as `offset` for long text. |
| `multica_resume_task` | Checks the same task without sending a message. Poll for up to `wait_seconds` (default 10, maximum 20) plus network time. Returns the latest state and any result. |
| `multica_get_issue` | Reads `issue` by key or ID. Description text supports `offset`. |
| `multica_group_artifacts` | Browse five tasks per page by `group_id`. Completed tasks show up to ten filtered filenames, sizes and artifact IDs. If `has_more` is true, use `multica_list_artifacts` for that task. Pass `next_offset` as `offset` for the next page. No files are downloaded. |
| `multica_list_artifacts` | Lists attachments from assistant replies for `task_id`. |
| `multica_download_artifact` | Saves `artifact_id` from that task under a private download directory in the adapter home (20 MiB limit). Returns a local path. |

### Switch between MCP and ACP

In ACP Chat Mode, use `/mc:track` and approve access to the last chat task. MCP clients sharing your adapter home and login can then read its events, result, usage and files, and send follow-ups in the same chat. Ordinary ACP turns stay out of this registry. Use `/mc:untrack TASK_ID` in the originating chat to remove its local mapping. This leaves remote work, separate follow-up tasks, in-flight reads, downloads and previous client history intact.

Use `/mc:tasks` in any Chat Mode thread to see the latest ten tracked tasks across agents. The list shows saved states. Run `/mc:tasks refresh` for a live snapshot and `/mc:result TASK_ID` to read an individual reply. These commands keep your current chat and agent selected. Use `multica_task_result` for paginated text beyond the 24,000-character preview.

### Let Multica Cloud request local MCP tools

Start in T3 Code. Choose a server and tool you trust. No configuration file is needed for either T3 path below. Cloud requests arrive as completed replies and results go back as follow-up tasks. There is no background listener or remote shell.

#### Use the live tools of your T3 agent

For a T3 agent with Multica and another MCP server in the same session, ask the agent to check the tools it can actually call. For example, if a server named `browser` has a tool named `browser_snapshot`, a cloud agent can request it by replying with exactly the following line.

```text
MULTICA_LOCAL_CHECK {"name":"browser","tool":"browser_snapshot","arguments":{}}
```

1. The T3 agent verifies the requested tool is available and matches your selection. It calls `multica_t3_request` with the requesting task ID, server name and tool name. Review the arguments before approving.
2. The T3 agent calls the selected tool through its existing connection. The bridge returns an approved request to the host. It cannot enumerate sibling tools or verify their execution independently. Never substitute another tool if the requested one is unavailable.
3. The agent passes the result to `multica_t3_report` with the same task ID. Review the filtered text and original destination before sharing. Report approval expires after ten minutes or a server restart. The approved execution claim persists across restarts.

#### Approve in T3 chat

For host-mediated calls, set `MULTICA_APPROVAL=chat` or create an empty file named `chat-approval` under `MULTICA_ACP_HOME` (normally `~/.multica-acp`). Restart the agent session and check that `multica_local_checks` returns `t3_approval_mode: "chat"`. Remove the file and unset the variable to restore the default MCP form mode. The separate ACP permission flow and standalone local checks keep their existing approval mechanisms.

In chat mode, unless a matching grant exists, both `multica_t3_request` and `multica_t3_report` first return `awaiting_chat_approval`. The T3 agent must show the full preview, ask the user in chat and wait for an explicit answer. It then repeats the identical call with the returned `approval_id` and `decision` set to `approve`, `allow_thread` (when offered) or `deny`. Each step has a separate single-use ID valid for five minutes on the current MCP connection. A changed preview requires a new decision. Only invoke the host tool after `awaiting_host_execution`. Only an accepted report creates a cloud follow-up.

**Always allow in this thread.** Pass the current T3 thread UUID as `thread_id` on every request and report. Obtain it from trusted host context only. Omit it when unavailable to require a one-time decision. The agent should offer three choices when a thread ID is present. Allow once approves just the preview. Always allow remembers the selected step. Deny stops it.

- Execution grants apply to the same T3 thread, cloud agent, MCP server and tool, including calls with different arguments. Avoid remembering tools with broad file, shell or database access.
- Sharing is a separate choice, restricted to the same destination chat as well. Remembering it sends future filtered results without another preview. These results may contain private data.
- Ask the T3 agent to list or revoke thread permissions via `multica_t3_permissions`. Revoking a step also invalidates unanswered chat approvals for that step in this thread. Request a fresh preview to proceed. Revocation cannot undo a call already authorized or a report already sent. Grants live only in the running MCP server and disappear on restart.

Chat mode trusts the host agent to supply the correct thread ID and relay the human decision accurately. The server cannot independently authenticate the person who responded. Use it only with a trusted agent. The host may retain previews in chat history. Default form mode requires MCP form elicitation and a positive approval response. Check `approval_supported` for form support.

#### Verify both approvals from a terminal

If the host still has an older tool catalog, run the interactive client from a built checkout with `node scripts/t3-approval.mjs WORKSPACE TASK_ID SERVER TOOL`. An optional final argument selects an installed CLI. With default MCP form mode enabled, the script opens a dedicated MCP connection and asks for execution approval. Inspect the requested arguments and invoke the approved tool once in T3. Paste only the single line of text you want reviewed. Leave it blank to cancel. The second prompt shows the destination and filtered report. Only an explicit `YES` sends it. The script does not execute the host tool. A claimed execution cannot be replayed after a disconnect. Terminal history and scrollback may contain sensitive data.

#### Use an ACP session in T3

Run `/mc:expose` in Chat Mode to see eligible stdio servers passed by the client. Use `/mc:expose browser on` to enable one after approval, then `/mc:local browser` to discover tools or `/mc:bridge TASK_ID` to process a request. Use `/mc:expose browser off` to revoke session access. Servers start disabled after load or resume. Server arguments and environment values stay in process memory and are omitted from approval previews. ACP starts a fresh process per call using the supplied launch configuration. The original browser session may differ. If the client supplies no servers, use the live T3 agent path or a standalone configuration.

#### Optional standalone server configuration

Create `~/.multica-acp/local-checks.json` (or use the directory set by `MULTICA_ACP_HOME`). Copy the launch details for trusted local servers. The example paths are placeholders.

```json
{
  "mcpServers": {
    "browser": {
      "command": "/absolute/path/to/playwright-mcp",
      "args": ["--headless"],
      "cwd": "/absolute/path/to/trusted-directory"
    },
    "containers": {
      "command": "/absolute/path/to/docker-mcp",
      "allowTools": ["list_containers"]
    }
  },
  "expose": ["browser"]
}
```

Only servers named in `expose` are visible. Add `containers` to expose the second server. Omit `allowTools` to discover all supported tools or use an empty array to expose none. Start aliases with a letter and use letters, digits, dots, underscores or hyphens. Use absolute paths. The working directory defaults to the adapter home. The adapter reads changes on each request. Legacy arrays of fixed checks still work.

Standalone profiles start their own stdio process for each call. Existing T3 sessions, credentials and browser state are not automatically imported. Use a trusted local wrapper when the server needs additional environment configuration. Avoid secrets in command arguments. Protect the file with mode 600. Servers run with your local privileges and can have side effects even during startup. Restrict access to Docker, VPS accounts, browser profiles and sensitive files.

#### Run a cloud-requested tool

1. Use `/mc:local` to list checks. Use `/mc:local browser` to discover tools and input schemas. Add a tracked task ID as in `/mc:local browser TASK_ID` to offer the catalog to that agent. For a direct ACP chat, use `/mc:track` first. To continue a long list, put `{"cursor":"10"}` on the next line using the returned `next_cursor`.
2. The agent replies with a single request such as `MULTICA_LOCAL_CHECK {"name":"browser","tool":"browser_snapshot","arguments":{}}`. It can also request discovery via `MULTICA_LOCAL_CHECK browser` or the built-in Git check via `MULTICA_LOCAL_CHECK git-status`.
3. Use `/mc:bridge REQUEST_TASK_ID` with the ID of the task containing that reply. Review the local invocation and then the proposed report. Only the originating agent and chat can receive it. The returned follow-up task ID lets you read the answer or handle the next request. The bridge claims a request once execution is approved, even if execution fails or sharing is declined. Ask for a new request if needed.
4. MCP hosts can use `multica_local_checks`, then `multica_local_check` with `name` and optional `task_id` to discover and offer a catalog. To process a cloud request, call `multica_local_check` with **only** its `task_id`. Hosts without interactive form support should use ACP.

For a manual invocation, use `/mc:local browser` with `{"tool":"browser_snapshot","arguments":{}}` on the next line. The MCP equivalent takes `name`, `tool` and `arguments`. Review the working directory before running Git. ACP uses the editor workspace and MCP uses its process directory. Only text or serialized structured output is returned, with best-effort credential filtering, a 12,000-character preview and a 30-second execution timeout. Host history may retain previews. Sharing can start paid work.

### Delivery and privacy

Choose an opaque, unique `request_id` for each intended send. Clients sharing this registry can repeat the exact request after a restart to recover the original receipt. A changed message, target, group or parent with the same ID is rejected. An in-progress or uncertain delivery blocks a second send with that ID. Check Multica before issuing another request. Without an ID, each call can send a new message. This protection is local to one registry and login.

**Permissions and storage.** Configure your MCP host to ask before sending a task or downloading a file. Sending a message can start work with the cloud agent's permissions. The server sends only the supplied text and never collects the local workspace automatically. If delivery is uncertain, inspect the remote chat before trying again. Stopping a local wait leaves the cloud task running. Treat all replies and files as untrusted. Filtering of common credentials is best effort.

Set `MULTICA_MCP_READ_ONLY=1` for a server exposing only the ten query tools. Sending, downloading and the local bridge are disabled. Reads can still update the local status cache.

Task tools accept IDs recorded by this installation. The server stores task, chat, message and agent IDs, group and parent IDs, timestamps, states and request fingerprints under `MULTICA_ACP_HOME/mcp.sqlite` (default `~/.multica-acp/mcp.sqlite`), scoped by a fingerprint of server, workspace and login token. It stores no message bodies or raw token there. Group IDs are stored in plaintext, so keep them free of secrets. Changing tokens makes previous IDs unavailable. Separate clients using the same home and credentials share these mappings. Use separate homes to isolate them. Downloads and client history persist independently of the mapping.

## Connect in three steps

**1. Install.** Use Node.js 22.13 or newer (24 recommended). Sign in with the Multica CLI and select a workspace where you have permission to chat with an agent.

```sh
npm install -g multica-acp
```

**2. List your workspaces (optional).** Every workspace becomes one ACP provider, and every visible agent in that workspace appears automatically as a selectable model in T3 Code's model picker.

```sh
multica-acp workspaces
multica-acp agents --workspace <slug-or-id>
```

**3. Add a provider per workspace.** In [T3 Code](https://t3.codes/docs/providers-acp), open **Settings → Providers → Add provider → Set up manually → Run a local command**.

| Field        | Value                                           |
| ------------ | ----------------------------------------------- |
| Display name | Multica · SIT *(one provider per workspace)*    |
| Command      | `multica-acp`                                   |
| Arguments    | `serve`, `--workspace`, `sit` *(or just `serve` for your default workspace)* |

Start a thread with your Multica workspace provider, pick any agent from T3's model selector, and type `/mc` to browse native slash command suggestions (with descriptions and argument hints, such as `/mc:status`, `/mc:issue`, `/mc:handoff`, `/mc:sync`, `/mc:file`). The slash command list updates automatically when switching between Chat Mode and Issue Mode. Press Enter on `/mc` to refresh suggestions and display the current command reference. Commands emit ACP execution events with the command name only, so clients can show progress and completion or failure without exposing arguments. Then type a regular message to chat.

<details>
<summary>Multiple workspaces, desktop PATH and connection checks</summary>

- **One provider per workspace:** Enter `serve`, `--workspace` and the workspace slug, ID or exact name as **three separate arguments**. All visible agents in that workspace appear automatically in the model picker, and switching agents mid-thread keeps separate remote chats per agent. Exit Issue Mode (`/mc:chat`) before switching agents.
- If the desktop app cannot find the command, use the absolute path from `command -v multica-acp` on macOS/Linux or `where.exe multica-acp` on Windows.
- Run `multica-acp workspaces` to list accessible workspaces, `multica-acp agents [--workspace ...]` for visible agents, and `multica-acp doctor [--workspace ...]` to test access without sending a message. Visibility alone does not guarantee invocation rights.
- Chat Mode displays remote tool activity as ACP tool calls during the active turn. Chat and Issue Mode show filtered commands, MCP arguments and available text results in tool cards. Commands include reported exit codes. Resuming a chat or issue restores unfinished tool calls from available task history. Parallel tools are matched by call ID. When the provider omits IDs, matching falls back to the oldest compatible call. A failed card with a missing-result notice means the tool outcome is unknown. Multica may combine stdout and stderr or truncate output. Credential filtering is best effort. Logs can contain private data and may persist in T3 history. Set `MULTICA_ACP_COMMAND_OUTPUT=0` to hide command and MCP result bodies. Tool inputs remain visible. Commands run on Multica only.
- After Stop, send `/mc:resume` to follow the active chat task without posting another message. Plain `continue` or `tiếp tục` also reconnects while a run is pending. If idle, `/mc:resume` only syncs replies. A new instruction still posts normally.
- Chat Mode keeps the ACP turn open while queued and delivers the matching reply automatically via WebSocket events and polling. T3 can queue a follow-up for the next turn. Stopping locally, disconnecting or reaching the 30-minute timeout may leave remote work running. Use `/mc:sync` before resending.

</details>

## Send and read Multica messages and attachments in T3

Drag or paste **images** (`PNG`, `JPEG`, `GIF`, `WebP`) and **documents** (`PDF`, `DOCX`, `XLSX`, `MD`, `TXT`, `CSV`, `JSON`, etc.) directly into T3 Code — in either **Chat Mode** or **Issue Mode**. The adapter advertises ACP image support (`promptCapabilities.image`), extracts both ACP binary blocks and T3 local attachment files (deduplicated by SHA-256), asks for approval before uploading, sends them to Multica's `/api/upload-file`, and binds `attachment_ids` to your message or issue comment (up to 8 files, 25 MiB each, 50 MiB per turn). T3 attachment markers must point inside the local T3 attachment directory (default `~/.t3/userdata/attachments`, configurable with `MULTICA_ACP_ATTACHMENT_DIR`). Missing or inaccessible files stop the turn before sending. Run the adapter on the machine that stores the files. Whether an agent can interpret a file depends on its runtime and model.

Messages added in the **same Multica chat** appear as labeled excerpts on the next ordinary T3 prompt or `mc: status`. There is no background push while the provider is idle. These excerpts become part of the editor conversation. New delivery IDs persist across restarts without requiring the transcript cache.

| Command | Result |
| --- | --- |
| `mc: sync` | Fetch unseen messages and files without sending a chat prompt |
| `mc: sync all` | Replay all available history, including older messages from before the upgrade |
| `mc: files` | Preview recent attachments and open saved copies |
| `mc: download ID` | Request approval to download one attachment from this chat (20 MiB maximum) |

In 0.9.0, ordinary follow-ups reuse the final history response to sync unseen messages and late files. Web updates can therefore appear after the agent reply. Use `/mc:sync` to check immediately. A pending turn still triggers a catch-up before sending. The adapter keeps a bounded set of delivery IDs for the current chat and falls back to SQLite on misses.

Chat and issue runs save progress after each batch of 20 delivered events, at poll boundaries and on a graceful Stop. A hard process exit may replay up to 19 events. With memory enabled, interrupted runs without open tools can resume from the saved position using a temporary text prefix in RAM (up to eight sessions, 128 KiB each, ten minutes). A restart, missing prefix or open tool triggers reconstruction from available remote events. The checkpoint adds no text or tool output to SQLite. Issue Mode groups streaming notifications over 250 ms, wakes immediately on completion and polls as a fallback.

New attachments prompt for a local copy and a preview (up to four files per turn, 5 MiB each). Click the filename to open the full file in T3. Images appear inline. Text previews show up to 1,800 characters. Markdown and HTML previews extract text without running scripts. File excerpts become part of T3 history and can be included in subsequent provider handoffs. If a preview is declined or unavailable, use the download command shown next to the filename. The adapter saves a separate copy under `~/.multica-acp/download-*` (or `MULTICA_ACP_HOME`) and never opens it. Use supervised mode for manual approval. Only open files you trust. Downloads remain on disk after `mc: forget`.

## Switch providers in T3 Code

In the same thread, switch from another provider to Multica. Send `mc: handoff preview` as your first message to inspect the history T3 supplied, then send your request. The adapter asks the ACP client for permission to include pending history. Use supervised mode to review it yourself. A client may approve automatically. Rejecting stops that send and leaves the preview pending. Use `mc: handoff off` to discard it.

| Command | Result |
| --- | --- |
| `mc: handoff` or `mc: handoff status` | Mode, T3 strategy, item count and byte sizes |
| `mc: handoff preview` | Show the pending history prefix in T3 without sending a chat message |
| `mc: handoff compact` | Reduce the history budget to 2,000 bytes, dropping older text |
| `mc: handoff off` | Discard pending history and fingerprints, ignore incoming history for this session |
| `mc: handoff on` | Restore the normal 8,000-byte budget for future transfers |

T3 chooses full or incremental history. This adapter handles incoming T3 inline envelopes with a distinct current message. It keeps up to 12 recent completed messages or plans (1,500 characters each), skips tool output and filters common credential patterns. This is best-effort. Prose, pasted code and replies may contain private data. The filter does not cover your current request, attachments, or the separate recovery buffer. Avoid sensitive material. Ambiguous envelopes are rejected. Unstructured summaries without eligible records contribute no history.

Pending filtered text is stored in local plaintext SQLite until sent or cleared. The adapter remembers up to 128 delivered content fingerprints per session, clears them on chat replacement and never adds the transfer prefix to recovery memory. A separate opt-in transcript may contain the full remote message. `mc: forget` also disables handoff and clears its state. T3 controls outbound transfers to other providers and may retain previews. The adapter cannot recover items T3 omitted.

## Try a code change

Send both lines as **one message**. Replace the path(s) with existing files in your workspace (quote paths that contain spaces).

```text
mc: file src/app.ts src/util.ts
Handle empty input and return fenced unified diffs.
```

You can also pin local context paths across restarts, then share them when ready:

```text
mc: context add src/app.ts src/util.ts
mc: file
Review these files and suggest minimal fixes.
```

Pinned paths stay local in SQLite until you run `mc: file` and approve sharing. When the agent returns compatible patch(es), send `mc: review`, then `mc: apply` to request the edit. Before writing anything, the adapter checks every target file against its original snapshot and aborts without changes if any file is stale.

## Track work

### Issue Mode (opt-in)

Use a fresh ACP thread without another external issue mirror or bridge. Select the agent already assigned to the open issue and enter `mc: issue DEV-42` or `/mc issue DEV-42`. Approving this request authorizes subsequent plain-text prompts in the session to become **comments visible to issue readers**, mentioning the selected agent. Binding alone posts nothing. Keep secrets out of prompts. Check `mc: status` after switching clients or threads. Bindings are local to the ACP session and installation.

The adapter wakes via WebSocket (with polling fallback) and tracks issue runs for the selected agent and returned comment ID. It streams assistant text, native ACP thinking (`agent_thought_chunk`), and sanitized tool progress (`tool_call` / `tool_call_update`), shows filtered shell output and summarizes other tools, omits local `locations` on remote container image reads so editors do not render broken local image placeholders, and keeps a local run cursor. Verified raster image attachments (`PNG`, `JPEG`, `GIF`, `WEBP`, up to 5 MiB and 8 per turn, checked by magic bytes) on the agent's final reply are cached locally for inline preview (`MULTICA_ACP_AUTO_IMAGES=0` disables auto-download; non-image files stay behind explicit `mc: download ID` cards). It does not open a remote chat in this mode. New prompts are blocked while a turn is outstanding. Keep other issue writers and external mirrors separate to avoid duplicate triggers.

| Command | Action |
| --- | --- |
| `mc: status` | Show binding and pending task |
| `mc: runs`, `mc: usage` | Show issue totals and recent runs. Missing usage may be unreported. |
| `mc: history` | Show up to ten recent comments |
| `mc: files`, `mc: download ID` | List or fetch issue attachments |
| `mc: resume` | Follow the pending turn after local Stop, timeout or restart |
| `mc: steer TEXT` | Request permission to supplement a tracked, eligible run after local Stop |
| `mc: cancel` | Request confirmation to cancel a dedicated tracked run. Resume to check its outcome. |
| `mc: detach` | Forget the pending turn locally, leaving remote work alone |
| `mc: chat`, `mc: unlink` | Leave Issue Mode once the pending turn is resolved. Unlink also clears the legacy link. |

If the POST response was lost, check the issue first. Resending the same prompt while the post is unconfirmed reuses its idempotency key. A new session or a detached turn cannot recover that key. Automatic retries of failed executions, attachment uploads and forwarding local context are disabled. Use a new explicit prompt for further work after a terminal result.

### Legacy Chat Mode

`mc: link` still saves a local reference only. Use `mc: post` for a single approved issue comment. Normal chat prompts continue to use Multica Chat.

Send each command separately. The equivalent slash syntax also works, for example `/mc usage`.

| Command                           | Result                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `mc: memory [on/off]` | Show status, enable recovery or disable it and erase the recovery buffer |
| `mc: forget` | Clear this session’s local memory and transcript, disable recovery and suppress transcript caching |
| `mc: status`                      | Running adapter version (with stale-process warning if upgraded on disk), runtime availability, queue state, stream mode (`ws`/`poll`), pinned context count, linked issue ID and last chat task ID |
| `mc: tasks [active/failed/refresh]` | List up to ten tracked tasks, filter saved states or refresh the latest ten |
| `mc: track` | Approve sharing the last Chat Mode task with MCP clients |
| `mc: untrack TASK_ID` | Remove an ACP task shared from the current chat |
| `mc: result TASK_ID` | Read a tracked reply or show the current queue position |
| `mc: usage`                       | Reported input, output and cache tokens for the last chat run                                                |
| `mc: context [list]`              | Show pinned local context files, byte sizes and availability                                                 |
| `mc: context add PATH...`         | Pin workspace files locally (up to 8 files, 192 KiB combined)                                                |
| `mc: context rm PATH...`          | Unpin one or more context files                                                                              |
| `mc: context clear`               | Remove all pinned context files for this session                                                             |
| `mc: file [PATH...]`              | Request approval to share the specified files (or all pinned context files)                                  |
| `mc: review`                      | Preview the pending unified diff across all changed files                                                    |
| `mc: apply`                       | Request approval and apply the pending patch set atomically                                                  |
| `mc: link DEV-42`                 | Associate this thread with an existing issue key or UUID                                                     |
| `mc: post Check the failing test` | Request approval to post a comment mentioning the agent                                                      |
| `mc: runs`                        | Issue status, up to ten runs, aggregate tokens and unreported run count                                      |
| `mc: unlink`                      | Clear the association                                                                                        |

The adapter connects to Multica's `/ws` endpoint (first-message PAT auth with task scope subscription) to stream sequenced text events and wake immediately when a run finishes. If WebSocket authentication times out or the connection drops, the adapter falls back to polling and retries while tasks are watched. Retry delays grow from 1 to 30 seconds. Native shell JSON stays intact after filtering. MCP content blocks are decoded for display. Ordinary chat is excluded from [project-filtered analytics](https://multica.ai/docs/analytics).

## Privacy and permissions

- Each ACP session creates a [Multica chat](https://multica.ai/docs/chat). Prompts, editor-supplied text and approved file contents go to Multica. The agent uses its existing remote permissions.
- Use supervised mode for manual approval. Client auto-approval settings may accept requests to share files, apply edits or post comments.
- Share existing UTF-8 files up to 64 KiB each (at most 8 files and 192 KiB combined per share). Hidden paths, symlinks, hardlinks and common key files are blocked. Check for secrets yourself. The adapter does not upload your repository automatically. Approved local checks run Git or a configured stdio MCP server.
- Edits require fenced unified diff(s) targeting only the shared files (no rename, create or delete). Pending edits expire on the next chat send or provider restart. Replacing a file may lose extended attributes.

<details>
<summary>Credentials, environment variables and local storage</summary>

| Setting                                                       | Purpose                                                                                                                                       |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULTICA_ACP_CONFIG`                                          | Override the CLI config file, normally `~/.multica/config.json`                                                                               |
| `MULTICA_SERVER_URL`, `MULTICA_WORKSPACE_ID`, `MULTICA_TOKEN` | Alternative to CLI login. Use a trusted environment and a personal access token with REST/WS access. HTTPS/WSS is required except on loopback |
| `MULTICA_ACP_AGENT`                                           | Override the saved agent. An explicit `--agent` takes precedence                                                                              |
| `MULTICA_ACP_HOME`                                            | Override the data directory, normally `~/.multica-acp`                                                                                        |
| `MULTICA_MCP_READ_ONLY=1` | Disable MCP send, artifact download and local checks |
| `MULTICA_ACP_MEMORY=0` | Default recovery to off for sessions without an explicit memory setting or saved turns |
| `MULTICA_ACP_CACHE=1`                                         | Opt in to plaintext transcript snapshots. Enable only where permitted                                                                         |
| `MULTICA_ACP_KEEP_CLIENT_ENVELOPE=1`                        | Forward T3 Code's outer `<t3_code_instructions>` / `<runtime_info>` / `<pull_request_linking>` wrapper verbatim instead of stripping it       |
| `MULTICA_ACP_AUTO_IMAGES=0`                                   | Disable automatic local caching and inline preview of verified raster image attachments on Issue Mode agent replies                           |

Never put credentials in command arguments. Run setup again after switching workspaces. SQLite stores local session mappings, pinned context paths, issue links and last task IDs. Loading replays remote history. Resuming reconnects without replay. Both need server access.

T3 delegates can send standalone `mc:` or `/mc` commands. The adapter recognizes the T3 sender header for command routing and preserves it on ordinary chat messages. Existing permission checks still apply.

### Recover after deleting a Multica chat

Recovery is **on by default** as of 0.6.6. Recent text is sent back to the same agent if the chat returns HTTP 404, including after intentional deletion. Use `mc: memory off` before chatting to opt out. Sessions disabled with `mc: memory off` or `mc: forget` stay disabled until `mc: memory on`. Recovery does not backfill earlier turns. Provider handoff has its own controls.

Starting with 0.8.7, recovery history and pending restores are separate for each agent in a session. Earlier buffers have no reliable agent identity, so they stay on disk and are excluded from recovery. Memory settings remain session-wide. Both `mc: memory off` and `mc: forget` clear the recovery buffers for every agent in that session, including legacy buffers. The adapter stores up to six subsequent completed plain-text exchanges per agent in plaintext SQLite, up to 1,000 characters per message and 12,000 serialized characters total. File commands, embedded resources and local commands are excluded. Ordinary messages and replies can still contain sensitive information.

The next message to the replacement chat carries this context once. Loading or resuming alone does not send it. Use `mc: memory off` to erase the recovery buffer. The separate `MULTICA_ACP_CACHE` transcript is never used to rebuild memory. Use `mc: forget` to clear both for this session. It leaves pinned paths, issue links, T3 history and existing remote messages intact. Each new ACP session starts with an empty buffer.

Deleting a remote message does not clear cached snapshots. To clear all adapter data, close the provider and remove its data directory. This loses session mappings. The editor and Multica may retain separate copies.

</details>

## Development

```sh
npm ci
npm test
npm pack
```

Tests run against loopback HTTP and WebSocket mocks. The adapter targets Multica 0.17.3 HTTP and `/ws` routes. Server upgrades may change these routes.

The [homepage](https://malcohelper.github.io/multica-acp/) uses Three.js, Remotion Player and Motion. Run `cd website && npm ci && npm run build` and commit the generated `docs/` directory for GitHub Pages. Run `node check.mjs` from that directory with `CHROME_PATH` set to a Chromium executable and `OUT` set to a screenshot directory.

Independent project · [MIT](LICENSE)

## Releasing to npm

1. Update the package and CLI versions together. Open a pull request against `main` and merge once all required checks pass.
2. Publish a stable GitHub Release with a tag matching the package version, such as `v1.2.3`, on a commit from `main`. Pushing a tag alone does not publish.
3. [Publish npm](https://github.com/malcohelper/multica-acp/actions/workflows/publish.yml) runs CI, checks the tag and commit, verifies the packed CLI and publishes the tested tarball with provenance through npm Trusted Publishing. Only the publish job receives OIDC permissions. No npm token is stored in GitHub.

A manual workflow run validates and packs without publishing. Draft releases and prereleases do not publish to npm.
