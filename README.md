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

## Behavior and limits

- Sends prompt text and any embedded text resources supplied by your editor to Multica. Review what you share. Remote tools may take actions according to the agent's existing configuration.
- No local filesystem access for the remote agent, automatic repository upload, shell execution, patch application, or MCP forwarding. Paste a relevant snippet or attach text through your editor.
- Polls for completion and returns matching assistant messages. No token streaming. A queued run may indicate an offline runtime. Local cancellation, disconnects and the 30-minute timeout stop waiting only. Check the original chat before retrying to avoid duplicate work.
- Direct chat runs are separate from issues. They drop out of [project-filtered analytics](https://multica.ai/docs/analytics). This release does not create issues, calculate spend or enforce task attribution.
- Uses the Multica 0.17.3 chat HTTP routes. Server upgrades may change these routes. Seeing an agent in the list does not guarantee permission to invoke it.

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
