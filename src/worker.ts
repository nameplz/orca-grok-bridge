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
  const delays = [100, 250, 500, 1000]
  let retry: ReturnType<typeof setTimeout> | undefined
  function status(value: string) {
    return orca.host
      .call('statusBar.update', { id: 'bridge', text: 'Grok Bridge: ' + value })
      .catch(() => orca.log('Status update failed'))
  }
  const lifecycle = new AbortController()
  const listen = () => server.listen({ port, host: '127.0.0.1', signal: lifecycle.signal })
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (lifecycle.signal.aborted) return
    const delay = delays.shift()
    if (e.code === 'EADDRINUSE' && delay !== undefined) retry = setTimeout(listen, delay)
    else {
      orca.log('Bridge listen failed: ' + e.code)
      void status('off')
    }
  })
  server.on('listening', () => void status(':' + port))
  stop = async () => {
    clearTimeout(retry)
    unsubscribe()
    if (!server.listening) {
      lifecycle.abort()
      return
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
  listen()
}
export async function deactivate() {
  await stop?.()
  stop = undefined
}
