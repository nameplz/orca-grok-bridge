import { homedir } from 'node:os'
import { bootstrap } from './bootstrap'
import type { OrcaWorkerApi } from 'orca/worker'
import { httpServer } from './mcp-http'
import { operations } from './orca-ops'
import { subscribe } from './webhook'

let stop: (() => Promise<void>) | undefined
export default async function activate(orca: OrcaWorkerApi, home = homedir()) {
  await bootstrap(orca, home)
  const setting = await orca.settings.get('port')
  const port = typeof setting === 'number' ? setting : 8787
  const ops = await operations(orca)
  const unsubscribe = subscribe(orca, ops)
  const server = httpServer(orca, ops, port)
  let attempt = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let state: 'starting' | 'listening' | 'retrying' | 'error' | 'stopped' = 'starting'
  let lastError: string | null = null
  let controller: AbortController

  function update(next: typeof state, code: string | null = null) {
    state = next
    lastError = code
    const text = 'Grok Bridge: ' + state + ' :' + port + (code ? ' ' + code : '')
    void orca.host.call('statusBar.update', { id: 'bridge', text }).catch(() => orca.log('Status update failed'))
  }
  function listen() {
    controller = new AbortController()
    server.listen({ port, host: '127.0.0.1', signal: controller.signal })
  }
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (state === 'stopped') return
    if (e.code === 'EADDRINUSE' && attempt < 11) {
      const delay = Math.min(100 * 2 ** attempt++, 5000)
      update('retrying', e.code)
      retry = setTimeout(listen, delay)
    } else {
      update('error', e.code ?? 'UNKNOWN')
    }
  })
  server.on('listening', () => {
    if (state !== 'stopped') update('listening')
  })
  orca.commands.register('status', () => {
    const snapshot = { state, port, lastError }
    if (state === 'error') {
      attempt = 0
      update('starting')
      listen()
    }
    return snapshot
  })
  stop = async () => {
    clearTimeout(retry)
    unsubscribe()
    update('stopped')
    const drained = ops.drain()
    const closed = new Promise<void>((resolve) => server.once('close', resolve))
    controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        orca.log('Shutdown deadline reached. Check outstanding launches before retrying.')
        resolve()
      }, 1500)
    })
    await Promise.race([Promise.all([drained, closed]), timeout])
    clearTimeout(timer)
    server.closeAllConnections()
  }
  update('starting')
  listen()
}
export async function deactivate() {
  await stop?.()
  stop = undefined
}
