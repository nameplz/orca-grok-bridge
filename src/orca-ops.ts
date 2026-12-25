import type { OrcaWorkerApi } from 'orca/worker'
import {
  type LaunchReceipt,
  identifierBytes,
  wireString,
  CliError,
  digest,
  object,
  nonBlankString,
  operationToken,
  parseLaunch,
  resolveSummary,
  runCli,
  sanitizeSummary,
  strip,
  ToolError,
} from './util'

const string = { type: 'string', minLength: 1 }
const bounded = (maxLength: number) => ({ ...string, maxLength })
const bool = { type: 'boolean' }
function tool(
  name: string,
  description: string,
  properties: Record<
    string,
    {
      type: string
      enum?: string[]
      maximum?: number
      minimum?: number
      maxLength?: number
      default?: unknown
    }
  >,
  required: string[] = [],
) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  }
}
export const tools = [
  tool('orca_list', 'List projects and agent sessions.', { repo: bounded(256), activeOnly: bool }),
  tool(
    'orca_dispatch',
    'Launch in workspaceId or create a worktree in projectId. Reuse clientRequestId on retry.',
    {
      clientRequestId: bounded(128),
      agent: bounded(256),
      prompt: bounded(32768),
      projectId: bounded(256),
      workspaceId: bounded(4096),
      name: bounded(128),
      baseBranch: bounded(256),
      model: bounded(128),
      effort: bounded(64),
      taskSummary: bounded(512),
    },
    ['clientRequestId', 'agent', 'prompt'],
  ),
  tool(
    'orca_send',
    'Send text to a terminal.',
    { terminalId: bounded(4096), text: bounded(32768), enter: { ...bool, default: true } },
    ['terminalId', 'text'],
  ),
  tool(
    'orca_read',
    'Read recent lines or changes since a cursor.',
    {
      terminalId: bounded(4096),
      cursor: bounded(128),
      maxLines: { type: 'integer', default: 80, minimum: 1, maximum: 400 },
    },
    ['terminalId'],
  ),
  tool(
    'orca_stop',
    'Interrupt an agent or close its terminal.',
    { terminalId: bounded(4096), mode: { type: 'string', enum: ['interrupt', 'close'], default: 'interrupt' } },
    ['terminalId'],
  ),
]
type DispatchArgs = {
  clientRequestId: string
  agent: string
  prompt: string
  projectId?: string
  workspaceId?: string
  name?: string
  baseBranch?: string
  model?: string
  effort?: string
  taskSummary?: string
}
type ReadArgs = { terminalId: string; cursor?: string; maxLines?: number }
type ListArgs = { repo?: string; activeOnly?: boolean }
type Request =
  | { name: 'orca_dispatch'; args: DispatchArgs }
  | { name: 'orca_read'; args: ReadArgs }
  | { name: 'orca_list'; args: ListArgs }
  | { name: 'orca_send'; args: { terminalId: string; text: string; enter?: boolean } }
  | { name: 'orca_stop'; args: { terminalId: string; mode?: 'interrupt' | 'close' } }
function validate(name: string, input: unknown): Request {
  const schema = tools.find((t) => t.name === name)?.inputSchema
  if (!schema || !object(input) || schema.required.some((k) => !Object.hasOwn(input, k)))
    throw new ToolError('Invalid tool or missing arguments')
  for (const [key, value] of Object.entries(input)) {
    const rule = schema.properties[key]
    if (
      !Object.hasOwn(schema.properties, key) ||
      !rule ||
      (rule.type === 'integer'
        ? !Number.isInteger(value) || Number(value) < 1
        : typeof value !== rule.type) ||
      (typeof value === 'string' &&
        (!nonBlankString(value) ||
          value.length > (rule.maxLength ?? Infinity) ||
          value.includes('\0') ||
          (rule.enum && !rule.enum.includes(value))))
    )
      throw new ToolError('Invalid argument: ' + key)
  }
  if (
    name === 'orca_dispatch' &&
    Object.hasOwn(input, 'projectId') &&
    Object.hasOwn(input, 'workspaceId')
  )
    throw new ToolError('Provide only one of projectId or workspaceId')
  return { name, args: input } as Request
}

type DispatchRecord = {
  clientRequestId: string
  requestHash?: string
  taskSummary: string
  initialSummary?: string
  createdAt: number
  completedAt?: number
  operationId?: string
}
type Session = DispatchRecord & {
  state: 'started'
  workspaceListId: string
  workspaceId: string
  terminalId: string | null
  sessionId: string | null
}
type Entry = Session | (DispatchRecord & { state: 'pending' | 'unknown' | 'failed' })
const retention = 30 * 24 * 60 * 60 * 1000
const budget = 192 * 1024
const dispatchQueueLimit = 16
const cursorLimit = 128
const cursorBudget = 512 * 1024

function persistedEntry(value: unknown): Entry | undefined {
  if (!object(value)) return
  const {
    clientRequestId,
    taskSummary,
    initialSummary,
    createdAt,
    completedAt,
    requestHash,
    operationId,
    state = 'started',
  } = value
  if (
    !nonBlankString(clientRequestId) || clientRequestId.length > 128 || clientRequestId.includes('\0') ||
    typeof taskSummary !== 'string' || taskSummary.length > 512 ||
    (initialSummary !== undefined && (typeof initialSummary !== 'string' || initialSummary.length > 512)) ||
    typeof createdAt !== 'number' || !Number.isFinite(createdAt) ||
    (completedAt !== undefined && (typeof completedAt !== 'number' || !Number.isFinite(completedAt))) ||
    (requestHash !== undefined && (typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash))) ||
    (operationId !== undefined && !operationToken(operationId))
  )
    return
  const record: DispatchRecord = { clientRequestId, taskSummary, createdAt }
  if (initialSummary !== undefined) record.initialSummary = initialSummary
  if (completedAt !== undefined) record.completedAt = completedAt
  if (requestHash !== undefined) record.requestHash = requestHash
  if (operationId !== undefined) record.operationId = operationId
  if (state === 'pending' || state === 'unknown' || state === 'failed') return { ...record, state }
  const { workspaceListId, workspaceId, terminalId, sessionId } = value
  if (typeof workspaceListId !== 'string') return
  const identity = workspaceListId.startsWith('identity:') && wireString(workspaceListId.slice(9))
  if (
    state !== 'started' || !wireString(workspaceId) || (!identity && !wireString(workspaceListId)) ||
    (terminalId !== null && !wireString(terminalId)) ||
    (sessionId !== null && !wireString(sessionId))
  )
    return
  return { ...record, state, workspaceListId, workspaceId, terminalId, sessionId }
}

function tailOverlap(previous: string[], current: string[]) {
  const lines = [...current, null, ...previous]
  const prefix = new Array<number>(lines.length).fill(0)
  for (let i = 1; i < lines.length; i++) {
    let length = prefix[i - 1]!
    while (length && lines[i] !== lines[length]) length = prefix[length - 1]!
    if (lines[i] === lines[length]) length++
    prefix[i] = length
  }
  return prefix[lines.length - 1]!
}

function receipt({ workspaceId, workspaceListId, terminalId, sessionId }: Session, deduplicated: boolean) {
  return { workspaceId, workspaceListId, terminalId, sessionId, deduplicated }
}

export async function operations(orca: OrcaWorkerApi, cli = runCli) {
  const host = orca.host
  const stored = await orca.storage.get('trackedSessions')
  let records = (Array.isArray(stored) ? stored : [])
    .map(persistedEntry)
    .filter((row): row is Entry => row !== undefined)
  let stopping = false
  const active = new Set<Promise<unknown>>()
  let queue = Promise.resolve()
  let queuedDispatches = 0
  function serialize<T>(job: () => Promise<T>) {
    const result = queue.then(job)
    queue = result.then(
      () => {},
      () => {},
    )
    return result
  }
  async function save(next: Entry[], reserve = 0) {
    if (Buffer.byteLength(JSON.stringify(next)) + reserve > budget)
      throw new ToolError('Dispatch storage full')
    await orca.storage.set('trackedSessions', next)
    records = next
  }
  function replace(entry: Entry) {
    return save(records.map((r) => (r.clientRequestId === entry.clientRequestId ? entry : r)))
  }
  function sessionWhere(test: (s: Session) => boolean) {
    return records.find((s): s is Session => s.state === 'started' && test(s))
  }
  function sessionForTerminal(terminalId: string) {
    let latest: Session | undefined
    let active: Session | undefined
    for (const record of records) {
      if (record.state !== 'started' || record.terminalId !== terminalId) continue
      const status = statuses.get(record.clientRequestId)
      if (!latest || record.createdAt >= latest.createdAt) latest = record
      if (!(status?.done ?? !!record.completedAt) && (!active || record.createdAt >= active.createdAt))
        active = record
    }
    return active ?? latest
  }
  async function updateSummary(terminalId: string, summary: string) {
    await serialize(async () => {
      const record = sessionForTerminal(terminalId)
      if (!record || record.taskSummary === summary) return
      const initialSummary = record.initialSummary ?? (record.taskSummary || undefined)
      const next: Session = {
        ...record,
        taskSummary: summary,
        ...(initialSummary ? { initialSummary } : {}),
      }
      try {
        await replace(next)
      } catch {
        if (next.initialSummary !== record.initialSummary) {
          try {
            await replace({ ...record, taskSummary: summary })
            return
          } catch {}
        }
        orca.log('Session summary update failed')
      }
    })
  }
  type Cursor = { terminalId: string; lines: string[]; bytes: number }
  const cursors = new Map<string, Cursor>()
  let cursorBytes = 0
  let statusRevision = 0
  type Status = { revision: number; done: boolean; sessionId?: string; workspaceListId?: string }
  const statuses = new Map<string, Status>()
  let launching: { clientRequestId: string; workspaceId?: string; workspaceListId?: string } | undefined
  const settled = new Set<() => void>()

  function pending(workspace: string, rawWorkspace: string | null, tracked?: Session) {
    if (tracked) return launching?.clientRequestId === tracked.clientRequestId
    return (
      !!launching &&
      (!launching.workspaceId ||
        workspace === launching.workspaceId ||
        rawWorkspace === launching.workspaceId ||
        workspace === launching.workspaceListId ||
        rawWorkspace === launching.workspaceListId)
    )
  }
  function onSettled(callback: () => void) {
    settled.add(callback)
    return () => {
      settled.delete(callback)
    }
  }
  function identity(record: Session, status = statuses.get(record.clientRequestId)) {
    const sessionId = record.sessionId ?? status?.sessionId ?? null
    const workspaceListId =
      record.workspaceListId === record.workspaceId
        ? (status?.workspaceListId ?? record.workspaceListId)
        : record.workspaceListId
    return sessionId === record.sessionId && workspaceListId === record.workspaceListId
      ? record
      : { ...record, sessionId, workspaceListId }
  }
  function resolve(
    workspace: string,
    session?: string | null,
    terminal?: string | null,
    rawWorkspace?: string | null,
  ) {
    let exact: Session | undefined
    let latest: Session | undefined
    let active: Session | undefined
    let workspaceListId = workspace
    const explicitListId = rawWorkspace && rawWorkspace !== workspace
    for (const record of records) {
      if (record.state !== 'started') continue
      const status = statuses.get(record.clientRequestId)
      const row = identity(record, status)
      const unlinked = row.workspaceId === row.workspaceListId && row.workspaceId === rawWorkspace
      if (!unlinked && row.workspaceListId !== workspace && (explicitListId || row.workspaceId !== workspace))
        continue
      const candidate = unlinked ? { ...row, workspaceListId: workspace } : row
      workspaceListId = candidate.workspaceListId
      if (session && row.sessionId === session && (!exact || row.createdAt >= exact.createdAt))
        exact = candidate
      if (!terminal || row.terminalId !== terminal) continue
      if (!latest || candidate.createdAt >= latest.createdAt) latest = candidate
      if (!(status?.done ?? !!row.completedAt) && (!active || candidate.createdAt >= active.createdAt))
        active = candidate
    }
    const owner = active ?? latest
    const tracked = exact ?? (session && owner?.sessionId ? undefined : owner)
    return { tracked, owner, workspaceListId: tracked?.workspaceListId ?? workspaceListId }
  }
  function match(workspace: string, session?: string | null, terminal?: string | null) {
    return resolve(workspace, session, terminal).tracked
  }
  function observe(
    session: Session,
    done: boolean,
    sessionId: string | null | undefined,
    workspaceListId: string | undefined,
    revision: number,
  ) {
    const id = session.clientRequestId
    const previous = statuses.get(id)
    if (previous && previous.revision > revision) return
    const known = session.sessionId ?? previous?.sessionId
    if (known && wireString(sessionId) && known !== sessionId) return
    const status = {
      revision,
      done,
      sessionId: known ?? (wireString(sessionId) ? sessionId : undefined),
      workspaceListId:
        previous?.workspaceListId ??
        (wireString(workspaceListId) && workspaceListId !== session.workspaceId
          ? workspaceListId
          : undefined),
    }
    statuses.set(id, status)
    return status
  }
  function updatedSession(record: Session, status?: Status) {
    const identified = identity(record, status)
    if (!status || !!record.completedAt === status.done) return identified
    const updated = { ...identified }
    if (status.done) updated.completedAt = Date.now()
    else delete updated.completedAt
    return updated
  }
  async function setDone(
    session: Session,
    done: boolean,
    sessionId?: string | null,
    workspaceListId?: string,
    revision = ++statusRevision,
  ) {
    if (stopping) return
    const status = observe(session, done, sessionId, workspaceListId, revision)
    if (!status) return
    const id = session.clientRequestId
    return serialize(async () => {
      if (statuses.get(id) !== status) return
      const record = sessionWhere((s) => s.clientRequestId === id)
      if (!record) return
      const updated = updatedSession(record, status)
      if (updated !== record) await replace(updated)
    })
  }
  async function command(args: string[]) {
    const bin = await orca.settings.get('orcaBin').catch(() => {
      throw new CliError('Cannot read Orca CLI settings', {
        code: 'settings_unavailable',
        stage: 'spawn',
        retrySafe: true,
      })
    })
    return cli(typeof bin === 'string' && bin ? bin : 'orca', args)
  }
  async function list({ repo, activeOnly }: ListArgs) {
    const [{ projects }, { workspaces }] = await Promise.all([
      host.call('project.list'),
      host.call('workspace.list'),
    ])
    const repos = projects
      .filter((p) => !repo || repo === p.name || repo === p.id)
      .map(({ id, name }) => ({ projectId: id, repo: name }))
    const rows = []
    for (const w of workspaces) {
      const project = projects.find((p) => p.id === w.projectId)
      const name = project?.name ?? w.project ?? w.name
      if (repo && name !== repo && w.projectId !== repo) continue
      const workspaceId = w.id
      const revision = ++statusRevision
      const [agentResult, terminalResult] = await Promise.all([
        host.call('agents.list', { workspaceId }).catch(() => null),
        host.call('terminal.list', { workspaceId }).catch(() => null),
      ])
      if (!agentResult) continue
      const agents = agentResult.agents
      const terminals = terminalResult?.terminals ?? []
      for (const a of agents) {
        const tracked = match(w.id, a.sessionId, a.terminalId)
        if (tracked) {
          const done = a.state === 'done'
          const update = setDone(tracked, done, a.sessionId, undefined, revision).catch(() =>
            orca.log('Session update failed'),
          )
          if (!!tracked.completedAt !== done || (!tracked.sessionId && wireString(a.sessionId))) await update
        }
        if (activeOnly && a.state === 'done') continue
        const terminal = terminals.find((t) => t.id === (a.terminalId ?? tracked?.terminalId))
        const terminalId = terminal?.id ?? a.terminalId
        const { taskSummary, initialSummary } = resolveSummary(
          tracked,
          [a.title, terminal?.title],
          a.task?.title,
        )
        rows.push({
          workspaceListId: w.id,
          workspaceId: tracked?.workspaceId ?? workspaceId,
          repo: name,
          branch: w.branch,
          sessionId: a.sessionId ?? tracked?.sessionId ?? null,
          terminalId,
          agent: a.agent,
          state: a.state,
          tracked: !!tracked,
          taskSummary: taskSummary || undefined,
          ...(initialSummary ? { initialSummary } : {}),
        })
      }
    }
    return { repos, sessions: rows }
  }
  async function launch(a: DispatchArgs): Promise<LaunchReceipt> {
    const { workspaceId, projectId, agent, prompt, name, baseBranch, model, effort } = a
    if (!model && !effort) {
      if (workspaceId)
        return { workspaceId, ...(await host.call('agent.launch', { workspaceId, agent, prompt })) }
      const result = await host.call('workspace.create', {
        projectId: projectId!,
        ...(name ? { name } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        agent,
        prompt,
        setup: 'skip',
      })
      if (!result.terminalId) throw new ToolError('Incomplete launch receipt')
      return { workspaceId: result.workspaceId, terminalId: result.terminalId }
    }
    const args = workspaceId
      ? [
          'agent',
          'launch',
          '--worktree',
          workspaceId.startsWith('identity:') ? workspaceId : 'id:' + workspaceId,
        ]
      : [
          'worktree',
          'create',
          '--repo',
          'id:' + projectId!,
          '--name',
          name ?? 'grok-' + digest(a.clientRequestId).toString('hex').slice(0, 10),
          '--setup',
          'skip',
        ]
    if (!workspaceId && baseBranch) args.push('--base-branch', baseBranch)
    args.push('--agent', agent, '--surface', 'terminal', '--prompt', prompt)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    return parseLaunch(await command(args), workspaceId)
  }
  function replay(a: DispatchArgs, requestHash: string) {
    const prior = records.find((r) => r.clientRequestId === a.clientRequestId)
    if (prior?.requestHash && prior.requestHash !== requestHash)
      throw new ToolError('clientRequestId already used with different arguments')
    if (prior?.state === 'started') return receipt(prior, true)
    if (prior?.state === 'pending') return { state: 'pending', deduplicated: true }
    if (prior && prior.state !== 'failed')
      throw new ToolError('Launch outcome unknown. Inspect orca_list before proceeding.')
  }
  async function dispatch(a: DispatchArgs, requestHash: string) {
    const { clientRequestId, workspaceId, taskSummary } = a
    const previous = replay(a, requestHash)
    if (previous) return previous

    if (!workspaceId && !a.projectId) throw new ToolError('Provide projectId or workspaceId')

    if (a.effort && !a.model) throw new ToolError('effort requires model')
    if (workspaceId && !wireString(workspaceId)) throw new ToolError('Invalid workspaceId')
    const createdAt = Date.now()
    const pending: Entry = {
      clientRequestId,
      requestHash,
      createdAt,
      taskSummary: taskSummary ?? sanitizeSummary(a.prompt),
      state: 'pending',
    }
    const retained = records.filter(
      (r) =>
        r.clientRequestId !== clientRequestId &&
        (!r.completedAt ||
          r.completedAt > createdAt - retention ||
          statuses.get(r.clientRequestId)?.done === false),
    )
    const previousCount = records.length
    await save([...retained, pending], 4 * identifierBytes)
    if (retained.length < previousCount) {
      const kept = new Set(retained.map((r) => r.clientRequestId))
      for (const id of statuses.keys()) if (!kept.has(id)) statuses.delete(id)
    }
    const existing = workspaceId && sessionWhere((s) => s.workspaceId === workspaceId)
    const launchArgs = existing ? { ...a, workspaceId: identity(existing).workspaceListId } : a
    launching = { clientRequestId, workspaceId, workspaceListId: launchArgs.workspaceId }
    try {
      return await startDispatch(launchArgs, pending, workspaceId)
    } finally {
      launching = undefined
      for (const callback of settled) {
        try {
          callback()
        } catch {
          orca.log('Dispatch settlement listener failed')
        }
      }
    }
  }
  async function startDispatch(a: DispatchArgs, pending: Entry, workspaceId?: string) {
    let started
    try {
      started = await launch(a)
      if (!wireString(started.workspaceId) || !wireString(started.terminalId))
        throw new ToolError('Incomplete launch receipt')
    } catch (error) {
      const failed = error instanceof CliError && error.retrySafe
      await replace({
        ...pending,
        state: failed ? 'failed' : 'unknown',
        ...(failed ? { completedAt: Date.now() } : {}),
        ...(error instanceof CliError && error.operationId ? { operationId: error.operationId } : {}),
      })
      if (error instanceof CliError) throw error
      throw new ToolError('Launch outcome unknown. Inspect orca_list before proceeding.')
    }
    const session: Session = {
      ...pending,
      state: 'started',
      workspaceId: workspaceId ?? started.workspaceId,
      workspaceListId: started.identity ? 'identity:' + started.identity : started.workspaceId,
      terminalId: started.terminalId,
      sessionId: null,
      ...(started.operationId ? { operationId: started.operationId } : {}),
    }
    await replace(session)
    let workspaceListId = session.workspaceListId
    if (started.path && !started.identity) {
      const result = await host.call('workspace.list').catch(() => null)
      const listed = result?.workspaces.find((w) => w.path === started.path)?.id
      if (wireString(listed)) workspaceListId = listed
    }
    const revision = ++statusRevision
    const agents = await host.call('agents.list', { workspaceId: workspaceListId }).catch(() => null)
    const resolved = agents?.agents.find((a) => a.terminalId === session.terminalId)
    if (resolved) observe(session, resolved.state === 'done', resolved.sessionId, workspaceListId, revision)
    const resolvedWorkspace =
      workspaceListId === session.workspaceListId ? session : { ...session, workspaceListId }
    const enriched = updatedSession(resolvedWorkspace, statuses.get(session.clientRequestId))
    if (enriched === session) return receipt(session, false)
    return replace(enriched).then(
      () => receipt(enriched, false),
      () => receipt(session, false),
    )
  }
  async function read({ terminalId, cursor, maxLines = 80 }: ReadArgs) {
    const { lines } = await host.call('terminal.read', { terminalId, maxLines: Math.min(400, maxLines) })
    const current = lines.map(strip)
    const previous = cursor ? cursors.get(cursor) : undefined
    const overlap = previous?.terminalId === terminalId ? tailOverlap(previous.lines, current) : 0
    const snapshot = JSON.stringify([terminalId, current])
    const nextCursor = digest(snapshot).toString('base64url')
    const bytes = Buffer.byteLength(snapshot)
    if (bytes <= cursorBudget && !cursors.has(nextCursor)) {
      cursors.set(nextCursor, { terminalId, lines: current, bytes })
      cursorBytes += bytes
      while (cursorBytes > cursorBudget || cursors.size > cursorLimit) {
        const [oldest, entry] = cursors.entries().next().value!
        cursors.delete(oldest)
        cursorBytes -= entry.bytes
      }
    }
    return { lines: current.slice(overlap), nextCursor }
  }
  async function call(toolName: string, input: unknown) {
    if (stopping) throw new ToolError('Bridge is shutting down')
    const result = execute(validate(toolName, input))
    active.add(result)
    try {
      return await result
    } finally {
      active.delete(result)
    }
  }
  async function drain() {
    stopping = true
    await Promise.allSettled([queue, ...active])
  }
  async function execute({ name, args: a }: Request) {
    if (name === 'orca_list') return list(a)
    if (name === 'orca_dispatch') {
      const requestHash = digest(
        JSON.stringify([
          a.agent,
          a.prompt,
          a.workspaceId,
          a.projectId,
          a.name,
          a.baseBranch,
          a.model,
          a.effort,
          a.taskSummary,
        ]),
      ).toString('hex')
      const previous = replay(a, requestHash)
      if (previous) return previous
      if (queuedDispatches >= dispatchQueueLimit) throw new ToolError('Dispatch queue full')
      queuedDispatches++
      return serialize(async () => {
        try {
          return await dispatch(a, requestHash)
        } finally {
          queuedDispatches--
        }
      })
    }
    const { terminalId } = a
    try {
      if (name === 'orca_read') return await read(a)
      if (name === 'orca_send') {
        await command([
          'terminal',
          'send',
          '--terminal',
          terminalId,
          '--text',
          a.text,
          ...(a.enter === false ? [] : ['--enter']),
        ])
        if (a.enter !== false) {
          const summary = sanitizeSummary(a.text)
          if (summary) await updateSummary(terminalId, summary)
        }
      } else if (a.mode === 'close') {
        try {
          await host.call('terminal.close', { terminalId })
        } catch (error) {
          if (
            !object(error) ||
            error.code !== 'action_failed' ||
            error.message !== 'terminal.close closes only terminals of the focused workspace or ones this plugin opened'
          )
            throw error
          await command(['terminal', 'close', '--terminal', terminalId])
        }
      } else await command(['terminal', 'send', '--terminal', terminalId, '--interrupt'])
      return { ok: true }
    } catch (error) {
      const tracked = sessionWhere((s) => s.terminalId === terminalId)
      if (tracked) {
        const result = await host
          .call('terminal.list', { workspaceId: tracked.workspaceListId })
          .catch(() => null)
        if (result && !result.terminals.some((t) => t.id === terminalId))
          throw new ToolError(
            'Stale terminal handle',
            result.terminals.map((t) => t.id),
          )
      }
      throw error
    }
  }
  return { call, drain, match, resolve, setDone, pending, onSettled }
}
export type Operations = Awaited<ReturnType<typeof operations>>
