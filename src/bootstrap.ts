import { constants, lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { object } from './util'

const maxBytes = 16 * 1024

function token(value: unknown) {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error()
  return value.trim()
}

function credentials(json: string) {
  const data: unknown = JSON.parse(json)
  if (!object(data)) throw new Error()
  const mcpBearerToken = token(data.mcpBearerToken)
  const primary = token(data.webhookBearerToken)
  const alias = token(data.webhookSecret)
  const webhookBearerToken = primary || alias
  if (
    (data.mcpBearerToken !== undefined && !mcpBearerToken) ||
    ((data.webhookBearerToken !== undefined || data.webhookSecret !== undefined) && !webhookBearerToken)
  )
    throw new Error()
  return Object.entries({ mcpBearerToken, webhookBearerToken }).filter(([, value]) => value)
}

export async function bootstrap(orca: OrcaWorkerApi, home: string) {
  const path = join(home, '.config', 'orca-grok-bridge', 'bootstrap-secrets.json')
  let imported = false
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
      if (
        opened.dev !== info.dev || opened.ino !== info.ino ||
        (process.getuid && opened.uid !== process.getuid()) ||
        (opened.mode & 0o077) !== 0 || opened.size > maxBytes
      )
        throw new Error()
      const bytes = Buffer.alloc(opened.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== opened.size) throw new Error()
      const tokens = credentials(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)))
      if (!tokens.length) return
      for (const [key, value] of tokens) await orca.secrets.set(key, value)
      imported = true
      for (const [key] of tokens) orca.log('Imported ' + key)
      const current = await lstat(path)
      if (current.dev !== info.dev || current.ino !== info.ino) throw new Error()
      await unlink(path)
    } finally {
      await file.close()
    }
  } catch {
    // JSON parse and host errors can contain the plaintext input.
    orca.log(imported ? 'Secret bootstrap cleanup failed' : 'Secret bootstrap failed')
  }
}
