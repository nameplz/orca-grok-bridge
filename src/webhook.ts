import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import type { Operations } from './orca-ops'
import { digest, strip } from './util'

type Event = PluginEvents['agent.status.changed']
export function normalized(event: Event) {
  if (event.state === 'waiting' || event.state === 'blocked') return 'needs_input'
  if (event.state === 'done')
    return ['failure', 'cancellation', 'interruption'].includes(event.mainAgent?.outcome ?? '')
      ? 'failed'
      : 'done'
}

export function subscribe(orca: OrcaWorkerApi, ops: Operations) {
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const sent = new Set<string>()
  const stopped = new AbortController()
  async function deliver(
    event: Event,
    workspaceListId: string,
    key: string,
    timer: ReturnType<typeof setTimeout>,
  ) {
    const state = normalized(event)
    if (!state) return
    const tracked = ops.match(workspaceListId, event.sessionId, event.terminalId)
    const { notifyMode, webhookUrl } = await orca.settings.get()
    if ((notifyMode !== 'all' && !tracked) || typeof webhookUrl !== 'string' || !webhookUrl) return
    const token = await orca.secrets.get('webhookBearerToken')
    if (!token?.trim()) return
    const sessionId = event.sessionId ?? tracked?.sessionId ?? null
    const terminalId = event.terminalId ?? tracked?.terminalId ?? null
    const outcome = event.mainAgent?.outcome ?? null
    let tail = ''
    if (terminalId) {
      try {
        const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: 15 })
        tail = strip(lines.join('\n')).slice(-1200)
      } catch {
        /* A terminal can exit before the status event arrives. */
      }
    }
    const eventId = digest(JSON.stringify([workspaceListId, sessionId, state, outcome, tail])).toString('hex')
    if (sent.has(eventId)) return
    const result = await orca.host.call('workspace.list').catch(() => null)
    const w = result?.workspaces.find((w) => w.id === workspaceListId)
    if (pending.get(key) !== timer || sent.has(eventId)) return
    sent.add(eventId)
    const payload = {
      eventId,
      sessionId,
      terminalId,
      workspaceListId,
      repo: w?.project ?? w?.name ?? null,
      branch: w?.branch ?? null,
      taskSummary: tracked?.taskSummary ?? '',
      state,
      outcome,
      tail,
    }
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'X-Automation-Key': token,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(8000)]),
    })
    await response.body?.cancel()
    if (!response.ok) orca.log('Webhook returned HTTP ' + response.status)
  }
  const subscription = orca.events.on('agent.status.changed', (event) => {
    const workspace = event.workspaceListId ?? event.workspaceId
    if (!workspace) return
    const tracked = ops.match(workspace, event.sessionId, event.terminalId)
    if (tracked) ops.setDone(tracked, event.state === 'done').catch(() => orca.log('Session update failed'))
    const key = JSON.stringify([workspace, event.sessionId ?? event.terminalId ?? event.paneKey])
    clearTimeout(pending.get(key))
    pending.delete(key)
    if (!normalized(event)) return
    const timer = setTimeout(() => {
      deliver(event, workspace, key, timer)
        .catch(() => orca.log('Webhook delivery failed'))
        .finally(() => {
          if (pending.get(key) === timer) pending.delete(key)
        })
    }, 1500)
    pending.set(key, timer)
  })
  return () => {
    subscription.dispose()
    stopped.abort()
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
  }
}
