# orca-grok-bridge

Orca trusted worker for Grok Bot. It serves stateless MCP over loopback and sends single-shot webhooks when an agent finishes or needs input. No runtime npm dependencies.

## Configuration

Use Orca 1.4.314 or later. For one-time setup, create a private regular file at `~/.config/orca-grok-bridge/bootstrap-secrets.json` under the Orca worker user’s home directory. Use owner-only permissions (`0600`) and replace the placeholders before starting or restarting the worker.

```json
{"mcpBearerToken":"<inbound token>","webhookBearerToken":"<outbound token>"}
```

Before listening, the worker trims and imports either or both non-empty strings into encrypted `orca.secrets`. It accepts `webhookSecret` as a fallback for `webhookBearerToken`. It logs imported key names only and deletes the file after successful import. Symlinks, malformed files, files with no usable tokens and failed imports are left in place.

Without the inbound secret, MCP requests fail closed. Webhooks require both the outbound secret and `webhookUrl`.

- Point the tunnel at `http://127.0.0.1:8787`. Set `allowedHosts` to a JSON string array such as `["bridge.example.ts.net"]` in Orca’s string setting. Include the port if the proxy forwards it. Loopback hosts with the configured port are always allowed.
- Set `port` to change the listener and restart the worker. Set `orcaBin` to an absolute executable path if Orca’s worker cannot find `orca` on PATH.
- Set `webhookUrl` to the HTTPS routine endpoint. `notifyMode` defaults to `dispatched`. Choosing `all` also sends terminal excerpts from other sessions.

Use `GET /health` for liveness. Send JSON-RPC to `POST /mcp` with `Authorization: Bearer <mcpBearerToken>`. The bearer grants access to terminal output and command input.

Use `orca_list` to find IDs. Give `orca_dispatch` a unique `clientRequestId` and either a `projectId` for a new worktree or a `workspaceId` for an existing one. Reuse that request ID for retries. Orca may return a terminal before a session ID is available. Use the terminal ID for `orca_send`, `orca_read` and `orca_stop`. Pass the last `nextCursor` as `cursor` for incremental reads.

## Development

Orca loads the TypeScript entry directly. The build checks it against the installed Orca typings. Project npm settings disable executable symlinks because Orca rejects them during inspection. Exclude node_modules from distribution.

```sh
npm ci
orca plugin types .
npm run build
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin inspect . --json
```
