import type { OrcaWorkerApi } from 'orca/worker'
import {
  type LaunchReceipt,
  identifierBytes,
  wireString,
  CliError,
  digest,
  object,
  parseLaunch,
  runCli,
  strip,
  ToolError,
} from './util'

const string = { type: 'string', minLength: 1 },
  bool = { type: 'boolean' }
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
  tool('orca_list', 'List projects and agent sessions.', { repo: string, activeOnly: bool }),
  tool(
    'orca_dispatch',
    'Launch in workspaceId or create a worktree in projectId. Reuse clientRequestId on retry.',
    {
      clientRequestId: { ...string, maxLength: 128 },
      agent: string,
      prompt: string,
      projectId: string,
      workspaceId: string,
      name: string,
      baseBranch: string,
      model: string,
      effort: string,
      taskSummary: { ...string, maxLength: 512 },
    },
    ['clientRequestId', 'agent', 'prompt'],
  ),
  tool(
    'orca_send',
    'Send text to a terminal.',
    { terminalId: string, text: string, enter: { ...bool, default: true } },
    ['terminalId', 'text'],
  ),
  tool(
    'orca_read',
    'Read recent lines or changes since a cursor.',
    {
      terminalId: string,
      cursor: string,
      maxLines: { type: 'integer', default: 80, minimum: 1, maximum: 400 },
    },
    ['terminalId'],
  ),
  tool(
    'orca_stop',
    'Interrupt an agent or close its terminal.',
    { terminalId: string, mode: { type: 'string', enum: ['interrupt', 'close'], default: 'interrupt' } },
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
        (!value ||
          value.length > (rule.maxLength ?? Infinity) ||
          value.includes('\0') ||
          (rule.enum && !rule.enum.includes(value))))
    )
      throw new ToolError('Invalid argument: ' + key)
  }
  return { name, args: input } as Request
}

type DispatchRecord = {
  clientRequestId: string
  requestHash?: string
  taskSummary: string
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

function receipt({ workspaceId, workspaceListId, terminalId, sessionId }: Session, deduplicated: boolean) {
  return { workspaceId, workspaceListId, terminalId, sessionId, deduplicated }
}

export async function operations(orca: OrcaWorkerApi, cli = runCli) {
  const host = orca.host
  const stored = await orca.storage.get('trackedSessions')
  if (stored !== null && !Array.isArray(stored)) throw new Error('Invalid trackedSessions')
  let records = (stored ?? []).map((row) => {
    if (!object(row) || typeof row.clientRequestId !== 'string') throw new Error('Invalid dispatch')
    return { state: 'started', ...row } as Entry
  })
  let queue = Promise.resolve()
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
  const cursors = new Map<string, { terminalId: string; lines: string[] }>()
  function match(workspace: string, session?: string | null, terminal?: string | null) {
    return sessionWhere(
      (s) =>
        s.workspaceListId === workspace &&
        (session && s.sessionId ? s.sessionId === session : !!terminal && terminal === s.terminalId),
    )
  }
  let statusRevision = 0
  const statuses = new Map<string, { revision: number; done: boolean }>()
  async function setDone(session: Session, done: boolean, revision = ++statusRevision) {
    const id = session.clientRequestId
    const previous = statuses.get(id)
    if (previous && previous.revision > revision) return
    statuses.set(id, { revision, done })
    return serialize(async () => {
      if (statuses.get(id)?.revision !== revision) return
      const record = sessionWhere((s) => s.clientRequestId === id)
      if (!record || !!record.completedAt === done) return
      const updated = { ...record }
      if (done) updated.completedAt = Date.now()
      else delete updated.completedAt
      await replace(updated)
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
      const [{ agents }, { terminals }] = await Promise.all([
        host.call('agents.list', { workspaceId }),
        host.call('terminal.list', { workspaceId }),
      ])
      for (const a of agents) {
        const tracked = match(w.id, a.sessionId, a.terminalId)
        if (tracked) {
          const done = a.state === 'done'
          const update = setDone(tracked, done, revision).catch(() => orca.log('Session update failed'))
          if (!!tracked.completedAt !== done) await update
        }
        if (activeOnly && a.state === 'done') continue
        const terminalId =
          terminals.find((t) => t.id === (a.terminalId ?? tracked?.terminalId))?.id ?? a.terminalId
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
          taskSummary: tracked?.taskSummary || a.task?.title,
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
      taskSummary: taskSummary ?? '',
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
    let started
    try {
      started = await launch(existing ? { ...a, workspaceId: existing.workspaceListId } : a)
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
    const agents = await host.call('agents.list', { workspaceId: workspaceListId }).catch(() => null)
    const resolved = agents?.agents.find((a) => a.terminalId === session.terminalId)
    const enriched = {
      ...session,
      workspaceListId,
      sessionId: wireString(resolved?.sessionId) ? resolved.sessionId : null,
      ...(resolved?.state === 'done' ? { completedAt: Date.now() } : {}),
    }
    if (!resolved && workspaceListId === session.workspaceListId) return receipt(session, false)
    return replace(enriched).then(
      () => receipt(enriched, false),
      () => receipt(session, false),
    )
  }
  async function read({ terminalId, cursor, maxLines = 80 }: ReadArgs) {
    const { lines } = await host.call('terminal.read', { terminalId, maxLines: Math.min(400, maxLines) })
    const current = lines.map(strip)
    const previous = cursor ? cursors.get(cursor) : undefined
    let overlap = previous?.terminalId === terminalId ? Math.min(previous.lines.length, current.length) : 0
    while (overlap && previous && !previous.lines.slice(-overlap).every((line, i) => line === current[i]))
      overlap--
    const nextCursor = digest(JSON.stringify([terminalId, current])).toString('base64url')
    cursors.set(nextCursor, { terminalId, lines: current })
    if (cursors.size > 128) cursors.delete(cursors.keys().next().value!)
    return { lines: current.slice(overlap), nextCursor }
  }
  async function call(toolName: string, input: unknown) {
    const { name, args: a } = validate(toolName, input)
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
      return replay(a, requestHash) ?? serialize(() => dispatch(a, requestHash))
    }
    const { terminalId } = a
    try {
      if (name === 'orca_read') return await read(a)
      if (name === 'orca_send')
        await command([
          'terminal',
          'send',
          '--terminal',
          terminalId,
          '--text',
          a.text,
          ...(a.enter === false ? [] : ['--enter']),
        ])
      else if (a.mode === 'close')
        await host
          .call('terminal.close', { terminalId })
          .catch(() => command(['terminal', 'close', '--terminal', terminalId]))
      else await command(['terminal', 'send', '--terminal', terminalId, '--interrupt'])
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
  return { call, match, setDone }
}
export type Operations = Awaited<ReturnType<typeof operations>>
