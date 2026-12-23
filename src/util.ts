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
export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export class ToolError extends Error {
  constructor(
    message: string,
    readonly liveTerminalIds?: string[],
  ) {
    super(message)
  }
}

type LaunchResult = {
  worktree?: { id: string; path?: string; identity?: { key: string } }
  workspaceId?: string
  terminalId?: string
  agentTerminalHandle?: string
  launch?: { worktreeId?: string; outcome?: { handle: string } }
  outcome?: { handle: string }
}
export function runCli(bin: string, args: string[]): Promise<LaunchResult> {
  return new Promise((resolve, reject) => {
    // Orca parses a separate value starting with -- as another option.
    const argv = args.slice(0, 2)
    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!
      if (flag === '--enter' || flag === '--interrupt') argv.push(flag)
      else argv.push(flag + '=' + args[++i])
    }
    execFile(bin, [...argv, '--json'], { timeout: 60000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      // Never echo execFile errors: the command line can include a private prompt.
      try {
        const reply = JSON.parse(stdout)
        if (!error && reply.ok === true && object(reply.result)) return resolve(reply.result)
      } catch {}
      reject(new ToolError('Orca CLI failed: ' + args.slice(0, 2).join(' ')))
    })
  })
}
