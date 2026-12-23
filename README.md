# orca-grok-bridge

Orca trusted worker for Grok Bot. It serves stateless MCP over loopback and sends single-shot webhooks when an agent finishes or needs input. No runtime npm dependencies.

## Install on a private tailnet

Use Orca 1.4.314 or later. If you already run the dev plugin, [migrate it first](#migrate-the-dev-plugin).

1. Run `npm run stage` in the checkout. Use the printed directory for installation. To choose a new directory outside the checkout, run `npm run stage -- <staged-dir>` with an existing parent. The eight runtime files keep inspection below Orca's 50 MiB limit.
2. Review `orca plugin inspect <staged-dir>`. Run `orca plugin install <staged-dir>` and approve the reviewed fingerprint as Orca prompts. The plugin key is `local.grok-bridge`.
3. [Configure the worker](#configure-the-worker). If it already started, run `orca plugin restart local.grok-bridge` after configuration. Run **Grok Bridge: Status** in Orca's command palette to activate it. Check again for `listening`.
4. Keep public Funnel off. Give only the bot device `tag:grokbot`. Merge this entry into the tailnet policy's [grants](https://tailscale.com/docs/reference/syntax/grants). Replace the destination with the bridge machine's Tailscale IP.

   ```json
   {
     "grants": [
       { "src": ["tag:grokbot"], "dst": ["<host-tailnet-ip>"], "ip": ["tcp:443"] }
     ]
   }
   ```

   Grants are additive. Check existing grants and ACLs for broader access, including default allow-all rules. Verify that an unrelated device cannot connect.
5. On the bridge machine, run `tailscale serve --bg 8787` for [private HTTPS](https://tailscale.com/docs/reference/tailscale-cli/serve). Substitute your configured loopback port if it differs. Check the mapping with `tailscale serve status`.
6. From the bot device, request `GET https://<host>.<tailnet>.ts.net/health`. A 200 response proves listener liveness only. Send the following JSON to `POST https://<host>.<tailnet>.ts.net/mcp` with `Content-Type: application/json` and `Authorization: Bearer <mcpBearerToken>`. Verify that the result lists five tools. Keep credentials out of shell history and logs.

   ```json
   {"jsonrpc":"2.0","id":1,"method":"tools/list"}
   ```

## Migrate the dev plugin

1. Pause dispatches and reconcile outstanding launches. Record settings privately. Keep the old plugin data for rollback.
2. Unload `local.orca-grok-bridge` **before enabling the replacement or creating the bootstrap file**. Both workers use the same global path. Either can consume and delete the file.
3. Stage, inspect, install, and approve `local.grok-bridge` as in steps 1 and 2 above. Reapply `port`, `allowedHosts`, `webhookUrl`, `notifyMode`, and `orcaBin`. Provision both secrets again through bootstrap. Never copy `secrets.json.enc`.
4. Only if existing sessions need continuity, migrate active `trackedSessions` records with both workers stopped. A fresh store has no history of old request IDs.
5. Complete steps 3 through 6 above. Verify health, authenticated MCP, and one webhook from a tracked session before retiring old data. For rollback, unload the replacement before reactivating the old plugin. Check for a leftover bootstrap file first.

## Configure the worker

For one-time setup, create `~/.config/orca-grok-bridge/bootstrap-secrets.json` as a regular file owned by the Orca worker user. Set permissions to `0600`, keep the file within 16 KiB, and replace the placeholders before activation.

```json
{"mcpBearerToken":"<inbound token>","webhookBearerToken":"<outbound token>"}
```

Before listening, the worker trims and imports either or both non-empty strings into encrypted `orca.secrets`. It accepts `webhookSecret` as a fallback for `webhookBearerToken`. It logs imported key names only and deletes the file after successful import. Symlinks, malformed files, files with no usable tokens and failed imports are left in place.

Without the inbound secret, MCP requests fail closed. Webhooks require both the outbound secret and `webhookUrl`.

- Set `allowedHosts` to a JSON string array such as `["<host>.<tailnet>.ts.net"]` in Orca’s string setting. Include the port if the proxy forwards it. Loopback hosts with the configured port are always allowed.
- Set `port` to change the listener and restart the worker. Set `orcaBin` to an absolute executable path if Orca’s worker cannot find `orca` on PATH.
- Set `webhookUrl` to the HTTPS routine endpoint. `notifyMode` defaults to `dispatched`. Choosing `all` also sends terminal excerpts from other sessions.

## Restart and recover

`orca plugin restart local.grok-bridge` stops the worker. The next command or subscribed event activates it. HTTP requests cannot wake it. Run **Grok Bridge: Status** to wake it and see the listener state, port, and last error code. For dev plugins, `orca plugin dev emit` can also trigger a subscribed event.

The worker retries a busy port for about 31 seconds. If Status reports `error`, it also starts a fresh attempt. Resolve the port conflict and check Status again. Shutdown rejects new tool calls and allows up to 1.5 seconds for pending work. A longer launch can leave a persistent `pending` record even if the agent started.

## Use the tools

Treat the MCP bearer token like a shell credential. Anyone who can reach the bridge with the token can read terminal output, run commands with the terminal user's privileges, and close terminals. Tailnet ACLs limit network access. They cannot restrict which tools a bearer can call.

Keep secrets out of prompts and `taskSummary`. Terminal output and webhook notifications can expose them. Stripping ANSI escape sequences does not redact secrets.

Send `Content-Type: application/json` with each POST to `/mcp`. Use `orca_list` to find IDs. Give `orca_dispatch` a unique `clientRequestId` and either a `projectId` for a new worktree or a `workspaceId` for an existing one.

If a launch times out or stays `pending` or `unknown`, check `orca_list` and `orca_read` first. Retry only with the same `clientRequestId` and arguments. Blindly using a new ID can launch a second agent.

Use the terminal ID for `orca_send`, `orca_read`, and `orca_stop` even before a session ID appears. Pass `nextCursor` as `cursor` for best-effort snapshot comparisons. Restart clears cursors. Identical new lines can look like old output.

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
