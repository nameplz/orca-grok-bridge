import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import type { Operations } from './orca-ops'
import { digest, object, resolveSummary, strip, wireString } from './util'

type Event = PluginEvents['agent.status.changed']
export function normalized(event: Event) {
  if (event.state === 'waiting' || event.state === 'blocked') return 'needs_input'
  if (event.state === 'done')
    return ['failure', 'cancellation', 'interruption'].includes(event.mainAgent?.outcome ?? '')
      ? 'failed'
      : 'done'
}

type Transition = { key: string; transition: string; eventId: string; started: number | null }
type Outcome = 'confirmed' | 'uncertain'
const limit = 128
const hash = (...parts: unknown[]) => digest(JSON.stringify(parts)).toString('base64url')

function destination(value: unknown) {
  if (typeof value !== 'string' || !value) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    return
  }
}

export function subscribe(orca: OrcaWorkerApi, ops: Operations) {
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const early: { event: Event; expires: number }[] = []
  const inFlight = new Set<string>()
  const history = new Map<string, Outcome>()
  const transitions = new Map<string, Transition>()
  const stopped = new AbortController()
  const loaded = orca.storage
    .get('webhookDeliveries')
    .then((stored) => {
      if (!object(stored) || !Array.isArray(stored.history) || !Array.isArray(stored.transitions)) return
      for (const row of stored.history.slice(-limit)) {
        if (
          Array.isArray(row) &&
          typeof row[0] === 'string' &&
          (row[1] === 'confirmed' || row[1] === 'uncertain')
        )
          history.set(row[0], row[1])
      }
      for (const row of stored.transitions.slice(-limit)) {
        if (!object(row)) continue
        const { key, transition, eventId, started } = row
        if (typeof key === 'string' && typeof transition === 'string' && typeof eventId === 'string')
          transitions.set(key, {
            key,
            transition,
            eventId,
            started: typeof started === 'number' ? started : null,
          })
      }
    })
    .catch(() => orca.log('Webhook history unavailable'))
  let writes = loaded
  function persist() {
    writes = writes
      .then(() =>
        orca.storage.set('webhookDeliveries', {
          history: [...history],
          transitions: [...transitions.values()],
        }),
      )
      .catch(() => orca.log('Webhook history write failed'))
  }
  function remember(eventId: string, outcome: Outcome) {
    history.set(eventId, outcome)
    if (history.size > limit) history.delete(history.keys().next().value!)
    persist()
  }

  async function deliver(event: Event, delivery: Transition, timer: ReturnType<typeof setTimeout>) {
    const { key, eventId } = delivery
    const current = () => pending.get(key) === timer && !inFlight.has(eventId) && !history.has(eventId)
    const { notifyMode, webhookUrl } = await orca.settings.get()
    const url = destination(webhookUrl)
    if (!url || !current()) return
    const token = await orca.secrets.get('webhookBearerToken')
    if (!token?.trim()) return
    const { tracked, conflict, workspaceListId, key: resolvedKey } = resolve(event)
    if (conflict || resolvedKey !== key || (!tracked && notifyMode !== 'all') || !current()) return
    const terminalId = event.terminalId ?? tracked?.terminalId ?? null
    let tail = ''
    if (terminalId) {
      try {
        const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: 15 })
        tail = strip(lines.join('\n')).slice(-1200)
      } catch {
        /* A terminal can exit before the status event arrives. */
      }
    }
    const result = await orca.host.call('workspace.list').catch(() => null)
    const w = result?.workspaces.find((w) => w.id === workspaceListId)
    const latest = resolve(event)
    if (!current() || latest.conflict || latest.key !== key) return
    const { taskSummary, initialSummary } = resolveSummary(latest.tracked, [event.title])
    const payload = {
      eventId,
      sessionId: event.sessionId ?? latest.tracked?.sessionId ?? null,
      terminalId,
      workspaceListId,
      repo: w?.project ?? w?.name ?? null,
      branch: w?.branch ?? null,
      taskSummary,
      ...(initialSummary ? { initialSummary } : {}),
      state: normalized(event),
      outcome: event.mainAgent?.outcome ?? null,
      tail,
    }
    inFlight.add(eventId)
    const timeout = AbortSignal.timeout(8000)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          'X-Automation-Key': token,
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([stopped.signal, timeout]),
      })
      if (response.ok) remember(eventId, 'confirmed')
      else orca.log('Webhook HTTP ' + response.status)
      await response.body?.cancel().catch(() => {})
    } catch (error) {
      if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        remember(eventId, 'uncertain')
        orca.log('Webhook timeout, delivery uncertain')
      } else if (!stopped.signal.aborted) orca.log('Webhook network failure')
    } finally {
      inFlight.delete(eventId)
    }
  }

  function resolve(event: Event) {
    const workspace = event.workspaceListId ?? event.workspaceId!
    const { tracked, owner, workspaceListId } = ops.resolve(
      workspace,
      event.sessionId,
      event.terminalId,
      event.workspaceId,
    )
    const target = tracked ?? owner
    const key = target
      ? hash('dispatch', target.clientRequestId, target.createdAt)
      : hash('pane', workspaceListId, event.paneKey)
    const terminalOwner =
      owner ??
      (!event.terminalId && tracked?.terminalId
        ? ops.match(workspaceListId, null, tracked.terminalId)
        : undefined)
    const conflict =
      (terminalOwner && terminalOwner.clientRequestId !== tracked?.clientRequestId) ||
      (tracked?.terminalId && event.terminalId && tracked.terminalId !== event.terminalId)
    return { tracked, workspaceListId, key, conflict }
  }
  function observe(event: Event, replay = false) {
    const workspace = event.workspaceListId ?? event.workspaceId
    if (!workspace || stopped.signal.aborted || (event.sessionId != null && !wireString(event.sessionId)))
      return
    const { tracked, conflict, workspaceListId, key } = resolve(event)
    if (ops.pending(workspace, event.workspaceId, tracked)) {
      if (early.length === 64) early.shift()
      early.push({ event, expires: Date.now() + 10_000 })
      return
    }
    const previous = transitions.get(key)
    const started = event.mainAgent?.stateStartedAt ?? null
    if (started !== null && previous?.started != null && started < previous.started) return
    if (tracked) {
      const pane = hash('pane', workspaceListId, event.paneKey)
      clearTimeout(pending.get(pane))
      pending.delete(pane)
    }
    clearTimeout(pending.get(key))
    pending.delete(key)
    if (conflict || (replay && !tracked)) return
    if (tracked)
      ops
        .setDone(tracked, event.state === 'done', event.sessionId, workspaceListId)
        .catch(() => orca.log('Session update failed'))
    const state = normalized(event)
    const transition = hash(
      tracked ? null : (event.sessionId ?? event.terminalId ?? event.paneKey),
      state ?? 'working',
      event.mainAgent?.outcome,
      started,
    )
    if (!state && !previous && started === null) return
    const sequence = started == null ? previous?.eventId : undefined
    const eventId =
      previous?.transition === transition
        ? previous.eventId
        : digest(JSON.stringify([key, transition, sequence])).toString('hex')
    const delivery = { key, transition, eventId, started }
    transitions.delete(key)
    transitions.set(key, delivery)
    if (transitions.size > limit) transitions.delete(transitions.keys().next().value!)
    if (!state && previous?.transition !== transition) persist()
    if (!state || history.has(eventId) || inFlight.has(eventId)) return
    const timer = setTimeout(() => {
      deliver(event, delivery, timer)
        .catch(() => orca.log('Webhook delivery failed'))
        .finally(() => {
          if (pending.get(key) === timer) pending.delete(key)
        })
    }, 1500)
    pending.set(key, timer)
  }
  const unsubscribe = ops.onSettled(() => {
    for (const item of early.splice(0)) if (item.expires > Date.now()) observe(item.event, true)
  })
  const subscription = orca.events.on('agent.status.changed', (event) => loaded.then(() => observe(event)))
  return () => {
    subscription.dispose()
    unsubscribe()
    stopped.abort()
    early.length = 0
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
  }
}
