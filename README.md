# multica-acp

Use an existing [Multica](https://multica.ai/docs/chat) chat agent in [T3 Code](https://t3.codes/docs/providers-acp) or another ACP v1 client over stdio. This is an unofficial, early chat adapter. Each new ACP session creates a private Multica chat. The remote agent runs with its existing tools and permissions.

## Quick start

Use Node 22.13+ (24 recommended). Sign in to the Multica CLI and select a workspace where you can chat with an agent.

```sh
npm install -g multica-acp
multica-acp doctor
multica-acp agents
multica-acp setup
```

In T3 Code, open **Settings → Providers → Add provider → Set up manually → Run a local command**. Enter **Multica** as the name, **multica-acp** as the command and **serve** as one argument. Use the absolute executable path if the desktop app cannot find it. Start a new thread and select that provider.

To register several agents, give each provider a distinct name and supply three separate arguments, `serve`, `--agent`, and the agent ID. Exact unique names also work. Do not put credentials in arguments.

## Commands in a thread

Send a command as a standalone text prompt. If your editor intercepts slash commands, use `mc: status` in place of `/mc status`. Both prefixes support all commands.

| Command | Action |
| --- | --- |
| `/mc status` | Refresh runtime availability and show the linked issue ID and last chat task ID |
| `/mc usage` | Fetch the last chat run's reported input, output and cache tokens by model |
| `/mc file src/app.ts` | Preview a local file in an ACP permission request and share it after approval. Put instructions on the next line of the same prompt |
| `/mc review` | Show the proposed diff for that file |
| `/mc apply` | Request permission to apply the pending edit. Refuse if the file changed |
| `/mc link DEV-42` | Save an existing issue key or UUID for this session |
| `/mc post Check the failing test` | Request permission to post this text as an issue comment mentioning the selected agent |
| `/mc runs` | Show linked issue status, aggregate usage, missing usage count and up to ten recent runs |
| `/mc unlink` | Clear the local issue association |

For example, send the following as one message, then use `/mc review` and `/mc apply` if a patch is available.

```text
/mc file src/app.ts
Handle empty input and return one unified diff.
```

Use a supervised client for manual approval. Client auto-approval settings may accept ACP requests. The adapter requires an allow-once response for sharing files, applying patches and posting comments. Use a trusted workspace. File sharing supports one existing UTF-8 file up to 64 KiB with a simple relative path. Hidden paths, symlinks and common key files are blocked. Check for sensitive content yourself. Patches must be fenced unified diffs for that file. Pending edits expire on the next chat send or provider restart. Writes replace the file and may lose extended attributes.

## Behavior and limits

- Prompt text and editor-supplied embedded text go to the remote agent. No automatic repository upload, local shell execution or MCP forwarding.
- The adapter polls sequenced text events for the active chat task and reconciles them with the final reply. Short runs can finish before the first poll. When events are unavailable, it returns the completed message. Token totals appear when reported.
- Local cancellation, disconnects and the 30-minute timeout stop waiting only. Check Multica before retrying. Offline runtimes can leave work queued.
- Linking is local. Only `/mc post` sends an issue comment. Issue readers can see it and it may trigger work. Check `/mc runs` for execution. Ordinary chat remains private and is excluded from [project-filtered analytics](https://multica.ai/docs/analytics). No retroactive attribution.
- Uses Multica 0.17.3 HTTP routes. Access depends on workspace permissions. Seeing an agent in the list does not guarantee permission to invoke it.

## Configuration and privacy

The default credential source is `~/.multica/config.json`. Set `MULTICA_ACP_CONFIG` for another CLI config file. Without the CLI, provide `MULTICA_SERVER_URL`, `MULTICA_WORKSPACE_ID` and `MULTICA_TOKEN` via a trusted environment. Use a personal access token with REST access. HTTPS is required except on loopback. Never commit tokens or share your config.

`MULTICA_ACP_AGENT` overrides the saved selection. An explicit `--agent` takes precedence. Run setup again after switching workspace. Doctor checks agent listing without sending messages.

`~/.multica-acp` (override with `MULTICA_ACP_HOME`) stores the selected agent and a SQLite mapping of ACP sessions to remote chats, scoped by server, workspace, agent and working directory. Load replays remote messages. Resume reconnects without replay. Both require server access.

Optional `MULTICA_ACP_CACHE=1` also saves plaintext transcript snapshots in SQLite on load, resume and completed turns. Enable only where permitted. Deleting a remote message does not clear local snapshots. To clear all adapter state, close the provider and remove the adapter's data directory. This loses session mappings. Your editor and Multica may retain their own copies.

## Development

```sh
npm ci
npm test
npm pack
```

Tests use a loopback mock and a spawned ACP stdio process. No live account is needed.

MIT licensed. Independent of Multica and T3 Code.
