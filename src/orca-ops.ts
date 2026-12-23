import type { OrcaWorkerApi } from 'orca/worker'
import { digest, object, runCli, strip, ToolError } from './util'

const string = { type: 'string', minLength: 1 },
  bool = { type: 'boolean' }
function tool(
  name: string,
  description: string,
  properties: Record<
    string,
    { type: string; enum?: string[]; maximum?: number; minimum?: number; default?: unknown }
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
      clientRequestId: string,
      agent: string,
      prompt: string,
      projectId: string,
      workspaceId: string,
      name: string,
      baseBranch: string,
      model: string,
      effort: string,
      taskSummary: string,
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
        (!value || value.includes('\0') || (rule.enum && !rule.enum.includes(value))))
    )
      throw new ToolError('Invalid argument: ' + key)
  }
  return { name, args: input } as Request
}

type Session = {
  workspaceListId: string
  workspaceId: string
  terminalId: string | null
  sessionId: string | null
  taskSummary: string
  clientRequestId: string
  createdAt: number
}
export async function operations(orca: OrcaWorkerApi, cli = runCli) {
  const host = orca.host
  const stored = await orca.storage.get('trackedSessions')
  if (stored !== null && !Array.isArray(stored)) throw new Error('Invalid trackedSessions')
  const sessions = (stored ?? []) as Session[]
  const cursors = new Map<string, { terminalId: string; lines: string[] }>()
  function match(workspace: string, session?: string | null, terminal?: string | null) {
    return sessions.find(
      (s) =>
        s.workspaceListId === workspace &&
        (session && s.sessionId ? s.sessionId === session : !!terminal && terminal === s.terminalId),
    )
  }
  async function command(args: string[]) {
    const bin = await orca.settings.get('orcaBin')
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
      const [{ agents }, { terminals }] = await Promise.all([
        host.call('agents.list', { workspaceId }),
        host.call('terminal.list', { workspaceId }),
      ])
      for (const a of agents) {
        if (activeOnly && a.state === 'done') continue
        const tracked = match(w.id, a.sessionId, a.terminalId)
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
  async function launch(a: DispatchArgs) {
    const { workspaceId, projectId, agent, prompt, name, baseBranch, model, effort } = a
    if (!workspaceId && !projectId) throw new ToolError('Provide projectId or workspaceId')
    if (!model && !effort) {
      if (workspaceId)
        return { workspaceId, ...(await host.call('agent.launch', { workspaceId, agent, prompt })) }
      return host.call('workspace.create', {
        projectId: projectId!,
        ...(name ? { name } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        agent,
        prompt,
        setup: 'skip',
      })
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
          '--project',
          projectId!,
          '--name',
          name ?? 'grok-' + digest(a.clientRequestId).toString('hex').slice(0, 10),
          '--setup',
          'skip',
        ]
    if (!workspaceId && baseBranch) args.push('--base-branch', baseBranch)
    args.push('--agent', agent, '--surface', 'terminal', '--prompt', prompt)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    const r = await command(args)
    const id = workspaceId ?? r.worktree?.id ?? r.launch?.worktreeId ?? r.workspaceId
    if (!id) throw new ToolError('Missing workspace in launch result')
    return {
      workspaceId: id,
      identity: r.worktree?.identity?.key,
      path: r.worktree?.path,
      terminalId: r.launch?.outcome?.handle ?? r.outcome?.handle ?? r.agentTerminalHandle ?? r.terminalId,
    }
  }
  let unsaved = false
  async function dispatch(a: DispatchArgs) {
    const { clientRequestId } = a
    let record = sessions.find((s) => s.clientRequestId === clientRequestId)
    const deduplicated = !!record
    if (!record) {
      const existing = a.workspaceId && sessions.find((s) => s.workspaceId === a.workspaceId)
      const started = await launch(existing ? { ...a, workspaceId: existing.workspaceListId } : a)
      const workspaceId = a.workspaceId ?? started.workspaceId
      let workspaceListId = started.workspaceId
      if ('identity' in started && started.identity) {
        workspaceListId = 'identity:' + started.identity
      } else if ('path' in started && started.path) {
        const result = await host.call('workspace.list').catch(() => null)
        workspaceListId = result?.workspaces.find((w) => w.path === started.path)?.id ?? workspaceId
      }
      const terminalId = started.terminalId ?? null
      const agents = terminalId
        ? await host.call('agents.list', { workspaceId: workspaceListId }).catch(() => null)
        : null
      const sessionId = agents?.agents.find((a) => a.terminalId === terminalId)?.sessionId ?? null
      record = {
        workspaceListId,
        workspaceId,
        terminalId,
        sessionId,
        clientRequestId,
        taskSummary: a.taskSummary ?? '',
        createdAt: Date.now(),
      }
      sessions.push(record)
      unsaved = true
    }
    if (unsaved) {
      await orca.storage.set('trackedSessions', sessions)
      unsaved = false
    }
    const { workspaceId, workspaceListId, terminalId, sessionId } = record
    return { workspaceId, workspaceListId, terminalId, sessionId, deduplicated }
  }
  // Serialize the read/launch/write sequence, including simultaneous retries.
  let queue = Promise.resolve()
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
      const job = queue.then(() => dispatch(a))
      queue = job.then(
        () => {},
        () => {},
      )
      return job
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
      const tracked = sessions.find((s) => s.terminalId === terminalId)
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
  return { call, match }
}
export type Operations = Awaited<ReturnType<typeof operations>>
