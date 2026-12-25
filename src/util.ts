import { execFile } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'

export function digest(value: string) {
  return createHash('sha256').update(value).digest()
}
export function authorized(header: string | undefined, token: string | null) {
  return !!token?.trim() && !!header && timingSafeEqual(digest(header), digest('Bearer ' + token))
}
export function allowed(host: string | undefined, port: number, setting: unknown) {
  if (!host) return false
  if (host === '127.0.0.1:' + port || host === 'localhost:' + port) return true
  try {
    const hosts = typeof setting === 'string' ? JSON.parse(setting) : setting
    return Array.isArray(hosts) && hosts.every((h) => typeof h === 'string') && hosts.includes(host)
  } catch {
    return false
  }
}
export function strip(text: string) {
  return text.replace(
    /(?:\x1b\]|\x9d).*?(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/gs,
    '',
  )
}
export const summaryLimit = 120
export function sanitizeSummary(text: string, maxLength = summaryLimit): string {
  for (const raw of strip(text).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!line) continue
    if (line.length <= maxLength) return line
    let end = maxLength - 1
    if (end > 0 && line.charCodeAt(end - 1) >= 0xd800 && line.charCodeAt(end - 1) <= 0xdbff) end--
    return line.slice(0, end).trimEnd() + '…'
  }
  return ''
}
const genericTitles = new Set([
  'agent', 'aider', 'antigravity', 'bash', 'claude', 'claude code', 'cmd', 'codebuddy',
  'codex', 'codex cli', 'console', 'copilot', 'csh', 'cursor', 'dash', 'devin', 'droid',
  'dsh', 'fish', 'gemini', 'gemini cli', 'grok', 'hermes', 'jcode', 'kimi', 'kiro', 'ksh',
  'mimo-code', 'muse', 'node', 'nvim', 'omp', 'opencode', 'opencode2', 'orca', 'pi',
  'powershell', 'prime-agent', 'pwsh', 'python', 'python3', 'qoder', 'qoder-cn', 'qwen-code',
  'screen', 'sh', 'shell', 'tcsh', 'terminal', 'tmux', 'vim', 'zcode', 'zsh',
])
export function meaningfulTitle(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = sanitizeSummary(value)
  if (!clean) return undefined
  const stripped = clean.replace(/^[^\p{L}\p{N}/~.\\]+/u, '').trim()
  if (!stripped || !/[\p{L}\p{N}]/u.test(stripped)) return undefined
  if (/^(?:~\/|\.{1,2}\/|\/|[a-zA-Z]:\\)/.test(stripped)) return undefined
  if (genericTitles.has(stripped.toLowerCase())) return undefined
  return stripped
}
export function resolveSummary(
  tracked: { taskSummary: string; initialSummary?: string } | undefined,
  candidates: readonly (string | null | undefined)[],
  fallback?: string | null,
) {
  const staleInitial = tracked?.initialSummary ? sanitizeSummary(tracked.initialSummary) : undefined
  const live = candidates
    .map(meaningfulTitle)
    .find((title): title is string => !!title && title !== staleInitial)
  const taskSummary = live ?? (tracked?.taskSummary || meaningfulTitle(fallback)) ?? ''
  const initial = tracked?.initialSummary ?? (tracked?.taskSummary || undefined)
  const initialSummary = initial && initial !== taskSummary ? initial : undefined
  return { taskSummary, initialSummary }
}
export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
type Diagnostics = { code: string; stage: 'spawn' | 'response' | 'receipt'; retrySafe?: boolean }

export class ToolError extends Error {
  constructor(
    message: string,
    readonly liveTerminalIds?: string[],
    readonly diagnostics?: Diagnostics,
  ) {
    super(message)
  }
}

const responseCodes = new Set([
  'agent_session_operation_conflict',
  'agent_session_operation_expired',
  'agent_session_operation_invalid',
  'agent_session_operation_unknown',
  'incompatible_runtime',
  'invalid_argument',
  'invalid_runtime_response',
  'remote_runtime_unavailable',
  'runtime_access_denied',
  'runtime_error',
  'runtime_timeout',
  'runtime_unavailable',
  'selector_ambiguous',
  'selector_not_found',
])

export function operationToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === 46 && /^\d{13}-[0-9a-f]{32}$/.test(value)
}

export class CliError extends ToolError {
  readonly operationId?: string
  readonly retrySafe: boolean

  constructor(message: string, options: Diagnostics & { operationId?: unknown }) {
    const { code, stage, operationId, retrySafe = false } = options
    super(message, undefined, { code, stage, retrySafe })
    this.retrySafe = retrySafe
    if (operationToken(operationId)) this.operationId = operationId
  }
}

export const identifierBytes = 4096
export function nonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
export function wireString(value: unknown): value is string {
  return (
    nonBlankString(value) &&
    Buffer.byteLength(JSON.stringify(value)) <= identifierBytes &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value)
  )
}

export type LaunchReceipt = {
  workspaceId: string
  terminalId: string
  identity?: string
  path?: string
  operationId?: string
}

export function parseLaunch(result: Record<string, unknown>, workspaceId?: string): LaunchReceipt {
  const launch = object(result.launch) ? result.launch : undefined
  const worktree = object(result.worktree) ? result.worktree : undefined
  const operationIds = [result.operationId, launch?.operationId].filter((value) => value !== undefined)
  const validOperations = operationIds.every(operationToken) && new Set(operationIds).size <= 1
  const operationId = validOperations && operationToken(operationIds[0]) ? operationIds[0] : undefined
  function invalid(): never {
    throw new CliError('Invalid Orca launch receipt', {
      code: 'invalid_launch_receipt',
      stage: 'receipt',
      operationId,
    })
  }
  if (
    (result.launch !== undefined && !launch) ||
    (result.worktree !== undefined && !worktree) ||
    !validOperations
  )
    invalid()

  const receipt = launch ?? result
  const modern = !!launch || ['outcome', 'prompt', 'receipt'].some((key) => result[key] !== undefined)
  let terminalId = result.agentTerminalHandle
  if (modern) {
    const { outcome, prompt } = receipt
    if (
      !object(outcome) ||
      outcome.kind !== 'terminal' ||
      !object(prompt) ||
      (prompt.outcome !== 'handed-to-terminal' && prompt.outcome !== 'journaled')
    )
      invalid()
    if (terminalId !== undefined && terminalId !== outcome.handle) invalid()
    terminalId = outcome.handle
  }
  if (!wireString(terminalId) || /\s/.test(terminalId)) invalid()

  const ids = [worktree?.id, result.workspaceId, result.worktreeId, launch?.worktreeId].filter(
    (id) => id !== undefined,
  )
  if (!ids.every(wireString) || new Set(ids).size > 1) invalid()
  const reportedId = ids[0]
  const path = worktree?.path
  const identity = object(worktree?.identity) ? worktree.identity.key : undefined
  if (
    (worktree?.identity !== undefined && !wireString(identity)) ||
    (path !== undefined && !wireString(path))
  )
    invalid()

  const selectedIdentity = workspaceId?.startsWith('identity:') ? workspaceId.slice(9) : undefined
  const separator = selectedIdentity?.indexOf('|') ?? -1
  const selectedId =
    selectedIdentity === undefined
      ? workspaceId
      : separator >= 0
        ? selectedIdentity.slice(separator + 1)
        : undefined
  if (
    (modern && !reportedId) ||
    (selectedIdentity !== undefined && identity !== undefined && selectedIdentity !== identity) ||
    (selectedId !== undefined && reportedId !== undefined && selectedId !== reportedId)
  )
    invalid()
  const id = workspaceId ?? reportedId
  if (!wireString(id)) invalid()
  return {
    workspaceId: id,
    terminalId,
    ...(wireString(identity) ? { identity } : {}),
    ...(path === undefined ? {} : { path }),
    ...(operationId === undefined ? {} : { operationId }),
  }
}

const spawnFailureCodes = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'E2BIG'])

export function runCli(bin: string, args: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // Orca parses a separate value starting with -- as another option.
    const argv = args.slice(0, 2)
    const timeout = argv[0] === 'worktree' && argv[1] === 'create' ? 11 * 60_000 : 60_000
    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!
      if (flag === '--enter' || flag === '--interrupt') argv.push(flag)
      else argv.push(flag + '=' + args[++i])
    }
    try {
      const child = execFile(
        bin,
        [...argv, '--json'],
        { timeout, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' },
        (error, stdout) => {
          // Node errors and Orca diagnostics may contain the entire command and prompt.
          let reply: unknown
          try {
            reply = JSON.parse(stdout)
          } catch {}
          if (!error && object(reply) && reply.ok === true && object(reply.result)) {
            resolve(reply.result)
            return
          }
          if (
            typeof error?.code === 'string' &&
            child.pid === undefined &&
            spawnFailureCodes.has(error.code)
          ) {
            reject(
              new CliError('Could not start Orca CLI', { code: error.code, stage: 'spawn', retrySafe: true }),
            )
            return
          }
          const failure = object(reply) && reply.ok === false && object(reply.error) ? reply.error : undefined
          const data = object(failure?.data) ? failure.data : undefined
          let code = error ? 'cli_failed' : 'invalid_cli_response'
          if (typeof failure?.code === 'string' && responseCodes.has(failure.code)) code = failure.code
          else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') code = error.code
          else if (error?.killed) code = 'cli_timeout'
          reject(new CliError('Orca CLI failed', { code, stage: 'response', operationId: data?.operationId }))
        },
      )
    } catch {
      reject(new CliError('Could not run Orca CLI', { code: 'cli_failed', stage: 'spawn' }))
    }
  })
}
