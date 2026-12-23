import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { OrcaWorkerApi } from 'orca/worker'
import { tools, type Operations } from './orca-ops'
import { allowed, authorized, object, ToolError } from './util'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

function parseOrigin(value: string) {
  if (!/^https?:\/\/[^/?#@\\\s]+$/i.test(value) || value.endsWith(':')) return
  try {
    return new URL(value)
  } catch {
    return
  }
}

async function rpc(message: unknown, ops: Operations) {
  const id = object(message) ? message.id : undefined
  const base = { jsonrpc: '2.0', id: typeof id === 'number' || typeof id === 'string' ? id : null }
  const error = (code: number, message: string) => ({ ...base, error: { code, message } })
  if (
    !object(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    (id !== undefined && base.id === null)
  )
    return error(-32600, 'Invalid Request')
  if (id === undefined) return
  const params = message.params ?? {}
  if (!object(params)) return error(-32602, 'Invalid params')
  switch (message.method) {
    case 'initialize': {
      return {
        ...base,
        result: {
          protocolVersion: versions.find((v) => v === params.protocolVersion) ?? versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-grok-bridge', version: '0.1.0' },
        },
      }
    }
    case 'ping':
      return { ...base, result: {} }
    case 'tools/list':
      return { ...base, result: { tools } }
    case 'tools/call': {
      if (typeof params.name !== 'string' || !tools.some((t) => t.name === params.name))
        return error(-32602, 'Unknown tool')
      try {
        const value = await ops.call(params.name, params.arguments ?? {})
        return { ...base, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }
      } catch (e) {
        const info =
          e instanceof ToolError
            ? { error: e.message, liveTerminalIds: e.liveTerminalIds, ...e.diagnostics }
            : { error: 'Orca operation failed' }
        return { ...base, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(info) }] } }
      }
    }
    default:
      return error(-32601, 'Method not found')
  }
}
export function httpServer(orca: OrcaWorkerApi, ops: Operations, port: number) {
  async function handle(req: IncomingMessage, res: ServerResponse) {
    function reply(status: number, value?: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const health = req.url === '/health' && req.method === 'GET'
    if (!health && req.url !== '/mcp') return reply(404)
    if (!health && req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reply(405)
    }
    const headers = req.headersDistinct
    if (!health) {
      const type = headers['content-type']
      if (type?.length !== 1 || !/^application\/json\s*(?:;|$)/i.test(type[0]!))
        return reply(415)
      const version = headers['mcp-protocol-version']
      if (version && (version.length !== 1 || !versions.includes(version[0]!))) return reply(400)
    }
    if (headers.host?.length !== 1) return reply(403)
    const origin = headers.origin
    const source = origin && parseOrigin(origin[0]!)
    if (origin && (origin.length !== 1 || !source)) return reply(403)
    const hosts = await orca.settings.get('allowedHosts')
    if (!allowed(req.headers.host, port, hosts)) return reply(403)
    if (source && !allowed(source.host, port, hosts)) {
      const defaultPort = source.protocol === 'https:' ? 443 : 80
      if (source.port || !allowed(source.hostname + ':' + defaultPort, port, hosts)) return reply(403)
    }
    if (health) return reply(200, { ok: true })
    const token = await orca.secrets.get('mcpBearerToken')
    if (req.headersDistinct.authorization?.length !== 1 || !authorized(req.headers.authorization, token))
      return reply(token ? 401 : 503)
    const chunks: Buffer[] = []
    let size = 0
    function tooLarge() {
      req.pause()
      req.socket.pause()
      res.setHeader('Connection', 'close')
      res.once('finish', () => req.socket.destroy())
      reply(413)
    }
    if (Number(req.headers['content-length']) > 65536) return tooLarge()
    // Keep the socket alive until the 413 has flushed on early iterator exit.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > 65536) return tooLarge()
      chunks.push(chunk)
    }
    let message: unknown
    try {
      message = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const result = await rpc(message, ops)
    reply(result ? 200 : 202, result)
  }
  return createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(503)
      res.end()
    })
  })
}
