# multica-acp

Chat with your existing Multica agent inside T3 Code or any ACP v1 editor. Keep a thread open across restarts, review a one-file patch and check usage without leaving the editor.

[Product demo](https://malcohelper.github.io/multica-acp/#demo) · [npm](https://www.npmjs.com/package/multica-acp) · [Releases](https://github.com/malcohelper/multica-acp/releases) · [Privacy](#privacy-and-permissions)

[![A retro computer introducing the Multica adapter for T3 Code](https://raw.githubusercontent.com/malcohelper/multica-acp/main/overview.png)](https://malcohelper.github.io/multica-acp/)

## Connect in three steps

**1. Install.** Use Node.js 22.13 or newer (24 recommended). Sign in with the Multica CLI and select a workspace where you have permission to chat with an agent.

```sh
npm install -g multica-acp
```

**2. Choose an agent.** The setup command saves the selection locally.

```sh
multica-acp setup
```

**3. Add the provider.** In [T3 Code](https://t3.codes/docs/providers-acp), open **Settings → Providers → Add provider → Set up manually → Run a local command**.

| Field | Value |
| --- | --- |
| Display name | Multica |
| Command | `multica-acp` |
| Argument | `serve` |

Start a thread with **Multica** and send `mc: status` to check runtime availability. Then type a regular message to chat.

<details>
<summary>Multiple agents, desktop PATH and connection checks</summary>

- Add a provider for each agent. Enter `serve`, `--agent` and the agent ID as **three separate arguments**. Exact unique names also work.
- If the desktop app cannot find the command, use the absolute path from `command -v multica-acp` on macOS/Linux or `where.exe multica-acp` on Windows.
- Run `multica-acp doctor` to test access without sending a message. Run `multica-acp agents` for names, IDs and availability. Visibility alone does not guarantee invocation rights.
- If a run stays queued, check the runtime. Local cancellation, disconnects and the 30-minute timeout stop waiting only. Check the remote chat before retrying.

</details>

## Try a code change

Send both lines as **one message**. Replace the path with an existing file in your workspace.

```text
mc: file src/app.ts
Handle empty input and return one unified diff.
```

Review the file in the permission prompt before sharing it. When the agent returns a compatible patch, send `mc: review`, then `mc: apply` to request the edit. The adapter checks the current file against the original snapshot.

## Track work

> **Private chat and issue activity are separate.** Linking saves a local reference. To request work that appears on the issue, use `mc: post`. Issue readers can see that comment and the mention may start a run.

Send each command separately. The equivalent slash syntax also works, for example `/mc usage`.

| Command | Result |
| --- | --- |
| `mc: status` | Runtime availability, linked issue ID and last chat task ID |
| `mc: usage` | Reported input, output and cache tokens for the last chat run |
| `mc: link DEV-42` | Associate this thread with an existing issue key or UUID |
| `mc: post Check the failing test` | Request approval to post a comment mentioning the agent |
| `mc: runs` | Issue status, up to ten runs, aggregate tokens and unreported run count |
| `mc: unlink` | Clear the association |

The adapter polls sequenced text events and reconciles them with the final reply. Short runs can finish before the first poll. When events are unavailable, the completed reply appears instead. Ordinary chat is excluded from [project-filtered analytics](https://multica.ai/docs/analytics).

## Privacy and permissions

- Each ACP session creates a [Multica chat](https://multica.ai/docs/chat). Prompts, editor-supplied text and approved file contents go to Multica. The agent uses its existing remote permissions.
- Use supervised mode for manual approval. Client auto-approval settings may accept requests to share files, apply edits or post comments.
- Share one existing UTF-8 file up to 64 KiB. Hidden paths, symlinks and common key files are blocked. Check for secrets yourself. The adapter does not upload your repository or execute local shell commands.
- Edits require a fenced unified diff for the shared file. Pending edits expire on the next chat send or provider restart. Replacing a file may lose extended attributes.

<details>
<summary>Credentials, environment variables and local storage</summary>

| Setting | Purpose |
| --- | --- |
| `MULTICA_ACP_CONFIG` | Override the CLI config file, normally `~/.multica/config.json` |
| `MULTICA_SERVER_URL`, `MULTICA_WORKSPACE_ID`, `MULTICA_TOKEN` | Alternative to CLI login. Use a trusted environment and a personal access token with REST access. HTTPS is required except on loopback |
| `MULTICA_ACP_AGENT` | Override the saved agent. An explicit `--agent` takes precedence |
| `MULTICA_ACP_HOME` | Override the data directory, normally `~/.multica-acp` |
| `MULTICA_ACP_CACHE=1` | Opt in to plaintext transcript snapshots. Enable only where permitted |

Never put credentials in command arguments. Run setup again after switching workspaces. SQLite stores local session mappings, issue links and last task IDs. Loading replays remote history. Resuming reconnects without replay. Both need server access.

Deleting a remote message does not clear cached snapshots. To clear all adapter data, close the provider and remove its data directory. This loses session mappings. The editor and Multica may retain separate copies.

</details>

## Development

```sh
npm ci
npm test
npm pack
```

Tests run against a loopback mock. The adapter targets Multica 0.17.3 HTTP routes. Server upgrades may change these routes.

The [homepage](https://malcohelper.github.io/multica-acp/) uses Three.js, Remotion Player and Motion. Run `cd website && npm ci && npm run build` and commit the generated `docs/` directory for GitHub Pages. Run `node check.mjs` from that directory with `CHROME_PATH` set to a Chromium executable and `OUT` set to a screenshot directory.

Independent project · [MIT](LICENSE)
