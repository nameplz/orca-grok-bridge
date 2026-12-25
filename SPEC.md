# orca-grok-bridge — v0.1 Specification

A lightweight, single-plugin bridge connecting **Grok Bot** to a local **Orca IDE** instance on macOS over private Tailscale Serve.

## Design Goals
- **Minimal token/usage overhead:** Zero polling; push webhooks only on terminal or needs-input transitions for tracked sessions. Compact JSON responses and minimal 5-tool MCP surface.
- **Low latency & small codebase:** Single Orca `trusted-worker` plugin written in TypeScript with **zero runtime npm dependencies**.
- **Resilient to Orca lifecycle quirks:** Resident worker (no 5-min idle shutdown), stateless MCP HTTP (survives reloads/reconnects), and graceful handling of stale terminal handles.

## Production deployment

Follow the [installation and migration runbook](README.md#install-on-a-private-tailnet). Keep public Funnel off. Run `tailscale serve --bg 8787` to proxy private HTTPS to loopback. Limit Tailscale `grants` to `{"src":["tag:grokbot"],"dst":["<host-tailnet-ip>"],"ip":["tcp:443"]}`. Grants are additive. Verify that no broader grant or ACL allows extra access.

Run `npm run stage`, then `orca plugin install <staged-dir>`. Approve the reviewed fingerprint. The staging script copies only the manifest, trimmed package metadata, and six runtime TypeScript files. Run **Grok Bridge: Status** to activate the worker. Verify listener liveness at `/health` and five tools through authenticated `POST /mcp`.

For migration, retain the old plugin data for rollback. Unload `local.orca-grok-bridge` before enabling `local.grok-bridge` or provisioning secrets. Both workers can consume and delete `~/.config/orca-grok-bridge/bootstrap-secrets.json`. Reapply all five settings below and bootstrap both secrets again. Never copy `secrets.json.enc`. Migrate active tracking only for continuity with both workers stopped. Verify health, authenticated MCP, and one webhook before retiring old data.

## Architecture

### 1. Plugin Manifest (`orca-plugin.json`)
- Manifest ID `grok-bridge` resolves to `local.grok-bridge`.
- Execution level: `trusted-worker`
- `contributes.events`: `[{"on":"agent.status.changed"}]`
- `contributes.statusBarItems`: One item shows listener state and runs the worker command `status`. Declaring a status bar item ensures Orca keeps the worker resident (`pluginNeedsResidentWorker`) and prevents the 5-minute idle worker shutdown (`PLUGIN_WORKER_IDLE_REAP_MS`).
- Minimum required capabilities for `project.list`, `workspace.list`, `workspace.create`, `agent.launch`, `agents.list`, `terminal.list`, `terminal.read`, `terminal.close`, `agent:read`, `secrets`, `storage`.
- Plugin settings (`contributes.settings` / `orca.settings`):
  - `port` (integer, default `8787`)
  - `allowedHosts` (JSON-encoded string, default `[]`, example `["<host>.<tailnet>.ts.net"]`. Loopback hosts `127.0.0.1:<port>` and `localhost:<port>` are always allowed.)
  - `notifyMode` (`"dispatched" | "all"`, default `"dispatched"`)
  - `webhookUrl` (string, optional until configured)
  - `orcaBin` (string, default `"orca"`)
- Encrypted secrets (`orca.secrets`):
  - `mcpBearerToken` — required Bearer token for inbound `/mcp` requests
  - `webhookBearerToken` — Bearer token sent in `Authorization` header to Grok Bot webhook routine

### 2. File Structure
```
orca-plugin.json
package.json
tsconfig.json
scripts/stage.mjs # runtime file allowlist
src/
  bootstrap.ts   # one-time import into encrypted Orca secrets
  worker.ts      # activate/deactivate, status bar, EADDRINUSE backoff retry
  mcp-http.ts    # stateless Streamable HTTP MCP server on 127.0.0.1:<port>/mcp
  orca-ops.ts    # 5 MCP tools, trackedSessions store, clientRequestId idempotency, tail-diff cursors
  webhook.ts     # agent.status.changed listener, debounce, eventId, single-shot POST
  util.ts        # ANSI strip, constant-time auth, Host validation, safe CLI runner
  worker.test.ts # unit tests using Orca mock host + simulated clock
```

### 3. Inbound MCP Server (`src/mcp-http.ts`)
- Binds strictly to `127.0.0.1:<port>`.
- **Stateless Streamable HTTP** at `POST /mcp` (JSON-RPC 2.0: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`). Return `405 Method Not Allowed` on `GET /mcp` (no stateful SSE stream).
- `GET /health` returns `200 {"ok":true}` for listener liveness only.
- Security:
  - Constant-time comparison (`crypto.timingSafeEqual`) against `mcpBearerToken`. Fail closed (`503` or `401`) if token is not configured.
  - Strict `Host` header check against `allowedHosts` + loopback.
  - Max request body size `65536` bytes (`413` if exceeded).
- `orca plugin restart` stops the worker until the next command or subscribed event. HTTP cannot activate it. Use **Grok Bridge: Status** or, for development, `orca plugin dev emit`.
- `contributes.commands` declares `status` without an action. The handler returns only `state` (starting, listening, retrying, error, or stopped), `port`, and `lastError` (code or null). An error snapshot triggers another start. Repeated checks during startup leave the current attempt intact.
- Retry `EADDRINUSE` 11 times with exponential delays starting at 100 ms and capped at 5 seconds, totaling 31.3 seconds. Deactivation cancels retries and event subscriptions, closes admission to new calls, and drains accepted operations and HTTP connections for up to 1.5 seconds within the 2-second budget.

### 4. MCP Tools (5 tools total)
All tool responses must be compact JSON (no bloated raw dumps).

1. **`orca_list`**
   - Args: `{ repo?: string, activeOnly?: boolean }`
   - Uses Host API (`project.list`, `workspace.list`, `agents.list`, `terminal.list`).
   - Returns compact list of repos + sessions with `{ workspaceListId, workspaceId, repo, branch, sessionId, terminalId, agent, state, tracked, taskSummary?, initialSummary? }`. A non-empty tracked `taskSummary` is authoritative; Orca's live title (`title`, terminal title, or `task.title`, ignoring generic agent/shell/path titles) is used only as a fallback when the tracked summary is empty or the session is untracked. `initialSummary` is included when it differs from `taskSummary`.

2. **`orca_dispatch`**
   - Args: `{ clientRequestId: string, agent: string, prompt: string, projectId?: string, workspaceId?: string, name?: string, baseBranch?: string, model?: string, effort?: string, taskSummary?: string }`
   - Reuse the same `clientRequestId` and arguments on retry. The bridge stores a digest of the arguments. It rejects a different request under the same ID. Older records lack a digest and return their saved result.
   - The bridge saves `pending` before launch. A retry during launch returns `{ state: "pending", deduplicated: true }`. A confirmed launch saves the terminal handle before session lookup. Retries return the saved result with `deduplicated: true`.
   - A lost acknowledgment or invalid receipt leaves the outcome `unknown`. Check `orca_list` and `orca_read` first. Never blindly dispatch with a new ID. A crash can leave a persistent `pending` record that needs the same inspection. Neither state expires. Orca's operation ID stays internal. Only a confirmed failure before launch allows a fresh attempt with the same ID.
   - Limit `clientRequestId` to 128 UTF-16 code units and `taskSummary` to 512. The bridge limits `trackedSessions` to 192 KiB of serialized JSON and reserves 16 KiB for the initial receipt before launch. Each identifier can use up to 4 KiB of serialized JSON. It refuses new dispatches if storage cannot accept the reservation. Status events and agent listings record completion. New dispatches prune completed sessions and prelaunch failures after 30 days. Active sessions stay in storage. Once pruned, an ID can launch again.
   - Use the repository ID that `orca_list` returns as `projectId`. Without `workspaceId`, the bridge calls `workspace.create({ projectId, name, baseBranch, agent, prompt, setup: "skip" })`. With a model, it runs `orca worktree create --repo id:<projectId> --json`. The CLI requires a model for `effort`. Worktree creation has an 11-minute timeout. Other CLI calls have a 60-second timeout.
   - If `workspaceId` is provided: launch in existing workspace via `agent.launch` (or `orca agent launch --json` when `model`/`effort` are specified).
   - Record `{ workspaceListId, workspaceId, terminalId, sessionId, taskSummary, initialSummary?, clientRequestId, createdAt }` in `trackedSessions` (`orca.storage`) so outbound webhooks fire for this session. When `taskSummary` is omitted, derive a short sanitized title (up to 120 UTF-16 code units, ANSI and control characters stripped, whitespace collapsed) from the prompt's first non-empty line.

3. **`orca_send`**
   - Args: `{ terminalId: string, text: string, enter?: boolean }` (default `enter: true`)
   - **Unified on `orca terminal send` CLI** (`--text`, `--enter` when `enter !== false`, `--json`) so unfocused workspaces and multi-line bracketed paste work reliably without Host API focus restrictions.
   - When `enter !== false`, derives a short sanitized title (up to 120 UTF-16 code units) from the first non-empty line of `text` and updates the tracked session's `taskSummary`, preserving the original dispatch summary in `initialSummary` without persisting the full prompt.
   - If the handle is stale, resolve live terminals for the tracked `workspaceListId` and include any live `terminalId` hint in the error response.

4. **`orca_read`**
   - Args: `{ terminalId: string, cursor?: string, maxLines?: number }` (default `maxLines: 80`, max `400`)
   - Uses Host API `terminal.read({ terminalId, maxLines })`.
   - Strips ANSI escape codes.
   - Compares in-memory tail snapshots on a best-effort basis. Pass `nextCursor` as `cursor`. Restart clears cursors. Missing snapshots return the current tail. Overlap cannot reliably distinguish newly emitted identical lines.

5. **`orca_stop`**
   - Args: `{ terminalId: string, mode?: "interrupt" | "close" }` (default `"interrupt"`)
   - `"interrupt"`: runs `orca terminal send <terminalId> --interrupt --json`.
   - `"close"`: calls Host API `terminal.close({ terminalId })` (falling back to `orca terminal close` if needed).

### 5. Outbound Webhook (`src/webhook.ts`)
- Subscribes to `agent.status.changed`.
- Accepts either workspace ID and prefers an exact provider session ID. Terminal fallback requires a missing session ID and prefers the newest active dispatch. The first valid provider ID binds the dispatch. Conflicting IDs block terminal forwarding in both notification modes.
- Buffers up to 64 early events for 10 seconds during a relevant launch. Until a new workspace is identified, this can include unrelated events. Rechecks them in arrival order when the launch settles and discards unmatched events even in `all` mode.
- When `notifyMode === "dispatched"` (default), ignores sessions not in `trackedSessions`.
- Maps Orca states to 3 normalized states:
  - `state === "blocked" || state === "waiting"` -> `"needs_input"`
  - `state === "done"` and `mainAgent?.outcome` in `["failure", "cancellation", "interruption"]` -> `"failed"`
  - `state === "done"` (otherwise) -> `"done"`
  - Ignores `working`.
- Debounces rapid state flickers (~1.5s) per session.
- Best-effort `terminal.read({ terminalId, maxLines: 15 })` wrapped in `try/catch` (strip ANSI, cap at ~1200 chars) so handle disappearance never drops the webhook.
- Uses the dispatch identity for debounce and deduplication. The event ID includes the state start time when available. Otherwise each change advances the transition ID, even if the terminal excerpt stays the same.
- Suppresses in-flight duplicates. Persists up to 128 recent outcomes and 128 current transitions as hashes, state start times, and outcome labels. A 2xx response confirms delivery. A timeout leaves delivery uncertain. Both suppress duplicate sends. HTTP and connection failures allow a later event to retry.
- Requires an HTTPS URL without embedded credentials and rejects redirects.
- Single-shot `POST` to `webhookUrl` with:
  - `Content-Type: application/json`
  - `Authorization: Bearer <webhookBearerToken>`
  - `X-Automation-Key: <webhookBearerToken>`
  - 8-second timeout, **no retry on timeout** (avoids double-waking Grok Bot).
- Payload (a non-empty tracked `taskSummary` is authoritative; a meaningful live Orca `event.title`, ignoring generic agent/shell/path titles, is used only as a fallback when the tracked summary is empty or the session is untracked; `initialSummary` is included when it differs from `taskSummary`):
  ```json
  {
    "eventId": "...",
    "sessionId": "...",
    "terminalId": "...",
    "workspaceListId": "...",
    "repo": "...",
    "branch": "...",
    "taskSummary": "...",
    "initialSummary": "...",
    "state": "done | needs_input | failed",
    "outcome": "success | failure | ...",
    "tail": "..."
  }
  ```

## Deferred to v0.2 (Explicitly Out of Scope for v0.1)
- `tui-auto-resume` rate-limit suppression heuristics
- Git status / HEAD summary attachment in `done` webhooks
- Temp-file indirection for prompts > 4096 chars
- Interactive `Setup Bridge` command UI
- Random `/mcp/<slug>` path and per-IP rate limiting

## Validation
- Zero runtime dependencies in `package.json`.
- `orca plugin types .` and `tsc --noEmit` / build pass cleanly.
- `orca plugin test . --json`, `orca plugin validate . --json`, `orca plugin check . --json`, `orca plugin inspect . --json` pass.
- Unit tests cover: Bearer auth & Host allowlist, stateless MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`), `clientRequestId` deduplication, tail-diff cursor reads, `notifyMode: "dispatched"` filtering, state/outcome mapping, debounce + `eventId` dedup, and best-effort tail read failure handling.
