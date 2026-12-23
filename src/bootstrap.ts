import { constants, lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { object } from './util'

function token(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

export async function bootstrap(orca: OrcaWorkerApi, home: string) {
  const path = join(home, '.config', 'orca-grok-bridge', 'bootstrap-secrets.json')
  try {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (!info.isFile()) {
      orca.log('Secret bootstrap requires a regular file')
      return
    }

    // Refuse a symlink swapped in after lstat, and preserve a replacement file.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (opened.dev !== info.dev || opened.ino !== info.ino) throw new Error()
      const data: unknown = JSON.parse(await file.readFile('utf8'))
      if (!object(data)) throw new Error()
      const tokens = {
        mcpBearerToken: token(data.mcpBearerToken),
        webhookBearerToken: token(data.webhookBearerToken) || token(data.webhookSecret),
      }
      let imported = false
      for (const [key, value] of Object.entries(tokens)) {
        if (!value) continue
        await orca.secrets.set(key, value)
        imported = true
        orca.log('Imported ' + key)
      }
      if (!imported) return
      const current = await lstat(path)
      if (current.dev === info.dev && current.ino === info.ino) await unlink(path)
    } finally {
      await file.close()
    }
  } catch {
    // JSON parse and host errors can contain the plaintext input.
    orca.log('Secret bootstrap failed')
  }
}
