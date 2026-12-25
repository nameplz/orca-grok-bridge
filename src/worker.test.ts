import { execFileSync } from 'node:child_process'
import { test, afterEach, hostError, mockHost, mountWorker, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrap } from './bootstrap'
import { createServer, request } from 'node:http'
import activate, { deactivate } from './worker'
import { operations, type Operations } from './orca-ops'
import { normalized, subscribe } from './webhook'
import { object, runCli, ToolError } from './util'

const agent = {
  terminalId: 't1',
  sessionId: 's1',
  agent: 'codex',
  state: 'working',
  title: null,
  stateStartedAt: 1,
}
const dispatch = {
  agent: 'codex',
  workspaceId: 'listed',
  prompt: 'hello',
  clientRequestId: 'one',
  taskSummary: 'review',
}
function fixture(port = 0) {
  return mockHost({
    settings: { port, allowedHosts: '["bridge.example.invalid"]', webhookUrl: 'https://example.invalid/hook' },
    secrets: { mcpBearerToken: 'secret', webhookBearerToken: 'out' },
    results: {
      'statusBar.update': { ok: true },
      'project.list': {
        projects: [{ id: 'p', name: 'repo', kind: 'git', hostId: 'local', path: '/repo' }],
        truncated: false,
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'listed',
            project: 'repo',
            projectId: 'p',
            name: 'branch',
            kind: 'worktree',
            branch: 'main',
            path: '/repo/main',
            hostId: 'local',
          },
        ],
        truncated: false,
      },
      'agents.list': { agents: [agent] },
      'agent.launch': { terminalId: 't1' },
      'workspace.create': { workspaceId: 'listed', terminalId: 't1' },
      'terminal.list': { terminals: [{ id: 't1' }], truncated: false },
      'terminal.read': { lines: ['\x1b[31mred\x1b[0m', 'two'], truncated: false },
      'terminal.close': { closed: true },
    },
  })
}
let worker: TestWorker | undefined
let home: string | undefined
function sandboxHome() {
  home ??= mkdtempSync(join(tmpdir(), 'orca-grok-test-'))
  const dir = join(home, '.config', 'orca-grok-bridge')
  mkdirSync(dir, { recursive: true })
  return { home, path: join(dir, 'bootstrap-secrets.json') }
}
function activateTestWorker(api: OrcaWorkerApi) {
  return activate(api, sandboxHome().home)
}
const original = { setTimeout, clearTimeout, fetch }
afterEach(async () => {
  try {
    await worker?.deactivate()
    assert.deepEqual(worker?.refusals ?? [], [])
  } finally {
    worker = undefined
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
    Object.assign(globalThis, original)
  }
})
async function mount() {
  const host = fixture()
  let api!: OrcaWorkerApi
  worker = await mountWorker(
    {
      default(orca) {
        api = orca
      },
    },
    { host },
  )
  return { host, api }
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
async function freePort() {
  const socket = createServer()
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve))
  const address = socket.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  return address.port
}
test('loopback server enforces Host, Bearer and body limit, serves stateless MCP', async () => {
  const port = await freePort()
  const host = fixture(port)
  worker = await mountWorker({ default: activateTestWorker, deactivate }, { host })
  await flush()
  function send(
    body: string,
    hostname = 'localhost:' + port,
    authorization = 'Bearer secret',
    method = 'POST',
    path = '/mcp',
    extra: Record<string, string | string[]> = {},
    contentType: string | null = 'application/json',
  ) {
    return new Promise<{ code: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1', port, method, path,
          headers: {
            Host: hostname, Authorization: authorization,
            ...(contentType === null ? {} : { 'Content-Type': contentType }),
            ...extra,
          },
        },
        (res) => {
          let body = ''
          res.on('data', (c) => (body += c))
          res.on('end', () => resolve({ code: res.statusCode, body }))
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }
  const post = (headers: Record<string, string | string[]>, type?: string | null) =>
    send('{}', undefined, undefined, 'POST', '/mcp', headers, type)
  const settingsBefore = host.callsOf('settings.get').length
  for (const type of [null, 'text/plain', 'application/jsonp'])
    assert.equal((await post({}, type)).code, 415)
  for (const version of ['', '2099-01-01', ['2025-03-26', '2025-03-26']])
    assert.equal((await post({ 'MCP-Protocol-Version': version })).code, 400)
  assert.equal((await post({ Origin: 'null' })).code, 403)
  assert.equal(host.callsOf('settings.get').length, settingsBefore)
  const local = 'http://localhost:' + port
  for (const Origin of [
    'https://untrusted.invalid', 'http://localhost:1', 'https://bridge.example.invalid:8443',
    local + '/path', 'file://localhost:' + port, 'http://user@localhost:' + port, [local, local],
  ])
    assert.equal((await post({ Origin })).code, 403)
  assert.equal(host.callsOf('secrets.get').length, 0)
  for (const Origin of [local, 'http://127.0.0.1:' + port, 'https://bridge.example.invalid'])
    assert.equal((await post({ Origin }, 'Application/JSON; charset=utf-8')).code, 200)
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
    assert.equal((await post({ 'MCP-Protocol-Version': version })).code, 200)
  assert.equal((await send('{}', 'evil')).code, 403)
  assert.equal((await send('{}', undefined, 'Bearer wrong')).code, 401)
  assert.equal((await send('{}'.padEnd(65536))).code, 200)
  assert.equal((await send('x'.repeat(65537))).code, 413)
  assert.equal((await send('', undefined, '', 'GET')).code, 405)
  assert.deepEqual(await send('', undefined, '', 'GET', '/health'), { code: 200, body: '{"ok":true}' })
  const rpc = async (method: string, params = {}) => {
    const response = await send(JSON.stringify({ jsonrpc: '2.0', id: 3, method, params }), 'bridge.example.invalid')
    assert.equal(response.code, 200)
    const data = JSON.parse(response.body)
    assert.equal(data.id, 3)
    return data.result
  }
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).protocolVersion, '2025-03-26')
  assert.equal((await send('{"jsonrpc":"2.0","method":"notifications/initialized"}')).code, 202)
  assert.deepEqual(await rpc('ping'), {})
  assert.equal((await rpc('tools/list')).tools.length, 5)
  const result = await rpc('tools/call', { name: 'orca_list' })
  assert.equal(JSON.parse(result.content[0].text).sessions[0].repo, 'repo')
  host.respond('secrets.get', { value: null })
  assert.equal((await send('{}')).code, 503)
})
test('concurrent and persisted retries launch once, new worktrees skip setup', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  const run = () => ops.call('orca_dispatch', dispatch)
  const [first, second] = await Promise.all([run(), run()])
  assert.deepEqual(first, {
    workspaceListId: 'listed',
    workspaceId: 'listed',
    terminalId: 't1',
    sessionId: 's1',
    deduplicated: false,
  })
  assert.deepEqual(second, { ...first, deduplicated: true })
  assert.deepEqual(await (await operations(api)).call('orca_dispatch', dispatch), second)
  assert.equal(host.callsOf('agent.launch').length, 1)
  await ops.call('orca_dispatch', { projectId: 'p', clientRequestId: 'two', agent: 'codex', prompt: 'go' })
  assert.deepEqual(host.callsOf('workspace.create'), [
    { projectId: 'p', agent: 'codex', prompt: 'go', setup: 'skip' },
  ])
})
test('ANSI-free cursors handle overlap and rollover, enforce line limit', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  const read = async (cursor?: string) =>
    (await ops.call('orca_read', { terminalId: 't1', maxLines: 500, ...(cursor ? { cursor } : {}) })) as {
      lines: string[]
      nextCursor: string
    }
  const first = await read()
  assert.deepEqual(first.lines, ['red', 'two'])
  assert.deepEqual(host.callsOf('terminal.read'), [{ terminalId: 't1', maxLines: 400 }])
  host.respond('terminal.read', { lines: ['two', 'three'], truncated: false })
  const next = await read(first.nextCursor)
  assert.deepEqual(next.lines, ['three'])
  assert.deepEqual((await read(next.nextCursor)).lines, [])
  host.respond('terminal.read', { lines: ['four'], truncated: false })
  assert.deepEqual((await read(next.nextCursor)).lines, ['four'])
  host.respond('terminal.read', { lines: ['a', 'b', 'a', 'b', 'a'], truncated: false })
  const repeated = await read()
  host.respond('terminal.read', { lines: ['a', 'b', 'a', 'c'], truncated: false })
  assert.deepEqual((await read(repeated.nextCursor)).lines, ['c'])
})

test('cursor cache evicts by byte budget', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  const read = async (cursor?: string) =>
    (await ops.call('orca_read', { terminalId: 't1', ...(cursor ? { cursor } : {}) })) as {
      lines: string[]
      nextCursor: string
    }
  const lines = Array.from({ length: 400 }, () => 'x'.repeat(400))
  host.respond('terminal.read', { lines, truncated: false })
  const first = await read()
  assert.deepEqual((await read(first.nextCursor)).lines, [])
  host.respond('terminal.read', { lines: ['y'.repeat(512 * 1024)], truncated: false })
  const oversized = await read()
  assert.equal((await read(oversized.nextCursor)).lines.length, 1)
  host.respond('terminal.read', { lines, truncated: false })
  assert.deepEqual((await read(first.nextCursor)).lines, [])
  for (let i = 0; i < 4; i++) {
    host.respond('terminal.read', { lines: lines.map((line) => String(i) + line), truncated: false })
    await read()
  }
  host.respond('terminal.read', { lines, truncated: false })
  const after = await read(first.nextCursor)
  assert.equal(after.lines.length, 400)
})
test('CLI launch, multiline send, interrupt, close fallback and stale hints', async () => {
  const { api, host } = await mount()
  const calls: string[][] = []
  const ops = await operations(api, async (_, args) => {
    calls.push(args)
    if (args.includes('stale')) throw new Error()
    return {
      worktreeId: 'listed',
      outcome: { kind: 'terminal', handle: 't1' },
      prompt: { outcome: 'handed-to-terminal' },
    }
  })
  await ops.call('orca_dispatch', { ...dispatch, model: 'model', effort: 'high' })
  const terminalId = 't1'
  await ops.call('orca_send', { terminalId, text: 'one\ntwo' })
  await ops.call('orca_stop', { terminalId })
  await ops.call('orca_stop', { terminalId, mode: 'close' })
  assert.equal(calls.length, 3)
  assert.ok(calls[0]?.includes('--model'))
  assert.deepEqual(calls[1], ['terminal', 'send', '--terminal', 't1', '--text', 'one\ntwo', '--enter'])
  assert.deepEqual(calls[2], ['terminal', 'send', '--terminal', 't1', '--interrupt'])
  const refusal = 'terminal.close closes only terminals of the focused workspace or ones this plugin opened'
  for (const failure of [
    new Error(), hostError('timeout', refusal), hostError('action_failed', 'completion unknown'),
    hostError('unavailable'), hostError('action_failed', refusal + ' (timeout)'),
  ]) {
    host.respond('terminal.close', () => { throw failure })
    await assert.rejects(ops.call('orca_stop', { terminalId, mode: 'close' }))
    assert.equal(calls.length, 3)
  }
  host.respond('terminal.close', () => {
    throw hostError('action_failed', refusal)
  })
  await ops.call('orca_stop', { terminalId, mode: 'close' })
  assert.deepEqual(calls[3], ['terminal', 'close', '--terminal', 't1'])
  host.respond('terminal.list', { terminals: [{ id: 'live' }], truncated: false })
  await assert.rejects(
    ops.call('orca_send', { terminalId, text: 'stale', enter: false }),
    (e) => e instanceof ToolError && e.liveTerminalIds?.[0] === 'live',
  )
})
type Event = PluginEvents['agent.status.changed']
const event: Event = {
  terminalId: 't1',
  sessionId: 's1',
  workspaceId: 'raw',
  workspaceListId: 'listed',
  state: 'done',
  receivedAt: 1,
  paneKey: 'pane',
}
test('state and outcome mapping', () => {
  for (const outcome of ['failure', 'interruption', 'cancellation', 'success', 'superseded'] as const) {
    assert.equal(
      normalized({ ...event, mainAgent: { state: 'done', stateStartedAt: 1, outcome } }),
      ['success', 'superseded'].includes(outcome) ? 'done' : 'failed',
    )
  }
  for (const state of ['waiting', 'blocked'] as const)
    assert.equal(normalized({ ...event, state }), 'needs_input')
  assert.equal(normalized({ ...event, state: 'working' }), undefined)
})
function webhooks(api: OrcaWorkerApi, ops: Operations) {
  const timers = new Map<number, () => void>()
  let serial = 0
  const posts: RequestInit[] = []
  Object.assign(globalThis, {
    setTimeout(fn: () => void, ms: number) {
      assert.equal(ms, 1500)
      timers.set(++serial, fn)
      return serial
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    async fetch(url: string, init: RequestInit) {
      assert.equal(url, 'https://example.invalid/hook')
      posts.push(init)
      return { ok: true }
    },
  })
  const dispose = subscribe(api, ops)
  const emit = (changes: Partial<Event> = {}) =>
    worker!.emit('agent.status.changed', { ...event, ...changes })
  async function tick() {
    for (const fn of timers.values()) fn()
    timers.clear()
    await flush()
  }
  return { emit, tick, timers, posts, dispose }
}

test('dispatched filter, debounce, event dedup and best-effort tail', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, timers, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ sessionId: 'other' })
    await emit({ workspaceListId: 'other' })
    await tick()
    assert.equal(posts.length, 0)
    await emit()
    await emit({ state: 'working' })
    await tick()
    assert.equal(posts.length, 0)
    await emit({ state: 'waiting' })
    await emit()
    assert.equal(timers.size, 1)
    await tick()
    const payload = JSON.parse(String(posts[0]?.body))
    assert.equal(payload.tail, 'red\ntwo')
    assert.equal(payload.taskSummary, 'review')
    assert.equal(payload.state, 'done')
    assert.deepEqual(posts[0]?.headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer out',
      'X-Automation-Key': 'out',
    })
    await emit()
    await tick()
    assert.equal(posts.length, 1)
    host.respond('terminal.read', () => {
      throw new Error('gone')
    })
    await emit({ state: 'blocked' })
    await tick()
    assert.equal(JSON.parse(String(posts[1]?.body)).tail, '')
    await api.settings.set('notifyMode', 'all')
    await emit({ sessionId: 'other' })
    await tick()
    assert.equal(posts.length, 2)
    await emit({ sessionId: 'other', terminalId: 'untracked' })
    await tick()
    assert.equal(posts.length, 3)
  } finally {
    dispose()
  }
})

test('CLI worktree dispatch joins the list identity before a provider session exists', async () => {
  const { host, api } = await mount()
  const operationId = '1735689600000-' + 'b'.repeat(32)
  host.respond('agents.list', { agents: [] })
  const ops = await operations(api, async (_, args) => {
    assert.deepEqual(args.slice(0, 8), [
      'worktree',
      'create',
      '--repo',
      'id:p',
      '--name',
      'feature',
      '--setup',
      'skip',
    ])
    return {
      worktree: { id: 'raw', identity: { key: 'key' } },
      launch: {
        operationId,
        worktreeId: 'raw',
        outcome: { kind: 'terminal', handle: 't2' },
        prompt: { outcome: 'handed-to-terminal' },
      },
    }
  })
  const result = await ops.call('orca_dispatch', {
    clientRequestId: 'create',
    effort: 'high',
    model: 'model',
    agent: 'codex',
    prompt: 'go',
    projectId: 'p',
    name: 'feature',
  })
  assert.deepEqual(result, {
    workspaceId: 'raw',
    workspaceListId: 'identity:key',
    terminalId: 't2',
    sessionId: null,
    deduplicated: false,
  })
  assert.ok(JSON.stringify(await api.storage.get('trackedSessions')).includes(operationId))
  assert.equal(ops.match('identity:key', 'late', 't2')?.clientRequestId, 'create')
  assert.equal(ops.match('identity:key', 'late', 'unrelated'), undefined)
})

for (const exhaust of [false, true]) {
  test(exhaust ? 'status restarts a failed listener' : 'reload recovers after prolonged contention', async () => {
    const socket = createServer()
    await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve))
    const address = socket.address()
    assert.ok(address && typeof address === 'object')
    const { port } = address
    const host = fixture(port)
    const timers: Array<{ run: () => void; ms: number }> = []
    let elapsed = 0
    try {
      Object.assign(globalThis, {
        setTimeout(run: () => void, ms: number) {
          return timers.push({ run, ms })
        },
      })
      worker = await mountWorker({ default: activateTestWorker, deactivate }, { host })
      await flush()
      while (timers.length && (exhaust || elapsed < 2000)) {
        assert.deepEqual(await worker.command('status'), { state: 'retrying', port, lastError: 'EADDRINUSE' })
        assert.equal(timers.length, 1)
        const timer = timers.shift()!
        elapsed += timer.ms
        assert.ok(elapsed <= 35000)
        timer.run()
        await flush()
      }
    } finally {
      globalThis.setTimeout = original.setTimeout
      await new Promise<void>((resolve) => socket.close(() => resolve()))
    }
    if (exhaust) {
      assert.ok(elapsed >= 25000)
      assert.deepEqual(await worker.command('status'), { state: 'error', port, lastError: 'EADDRINUSE' })
    } else {
      assert.ok(elapsed >= 2000)
      timers.shift()!.run()
    }
    await flush()
    assert.deepEqual(await worker.command('status'), { state: 'listening', port, lastError: null })
    assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
      id: 'bridge', text: 'Grok Bridge: listening :' + port,
    })
    await worker.deactivate()
    worker = undefined
    await new Promise<void>((resolve, reject) =>
      socket.once('error', reject).listen(port, '127.0.0.1', resolve),
    )
    socket.close()
  })
}

test('deactivation lets a launch finish writing its receipt and HTTP response', async () => {
  const port = await freePort()
  const host = fixture(port)
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  let entered!: () => void
  const writing = new Promise<void>((resolve) => { entered = resolve })
  worker = await mountWorker({
    default(api) {
      return activateTestWorker({
        ...api,
        storage: {
          ...api.storage,
          async set(key, value) {
            if (key === 'trackedSessions' && Array.isArray(value) && object(value[0]) && value[0].terminalId) {
              entered()
              await wait
            }
            await api.storage.set(key, value)
          },
        },
      })
    },
    deactivate,
  }, { host })
  await flush()
  const response = fetch('http://127.0.0.1:' + port + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close', Authorization: 'Bearer ' + host.data().secrets.mcpBearerToken },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'orca_dispatch', arguments: dispatch },
    }),
  })
  await writing
  const stopping = worker.deactivate()
  await flush()
  release()
  const { result } = await (await response).json()
  assert.equal(JSON.parse(result.content[0].text).terminalId, 't1')
  await stopping
  worker = undefined
  assert.equal(host.callsOf('agent.launch').length, 1)
})

test('deactivation closes stalled HTTP requests at the drain deadline', async () => {
  const port = await freePort()
  const host = fixture(port)
  worker = await mountWorker({ default: activateTestWorker, deactivate }, { host })
  await flush()
  const socket = connect(port, '127.0.0.1')
  try {
    await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject))
    socket.write([
      'POST /mcp HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Expect: 100-continue',
      'Content-Type: application/json',
      'Authorization: Bearer ' + host.data().secrets.mcpBearerToken, 'Content-Length: 10', '', '',
    ].join('\r\n'))
    const interim = await new Promise<Buffer>((resolve) => socket.once('data', resolve))
    assert.match(interim.toString(), /100 Continue/)
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    let expire: (() => void) | undefined
    Object.assign(globalThis, {
      setTimeout(run: () => void, ms: number) {
        assert.ok(ms > 0 && ms < 2000)
        expire = run
        return 1
      },
    })
    const stopping = worker.deactivate()
    await flush()
    assert.ok(expire)
    assert.equal(socket.destroyed, false)
    expire()
    await stopping
    worker = undefined
    await closed
  } finally {
    socket.destroy()
  }
})

test('shutdown refuses mutations while an accepted launch saves its receipt', async () => {
  const { api } = await mount()
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't1' }
  })
  const args = { ...dispatch, model: 'm' }
  const launch = ops.call('orca_dispatch', args)
  await flush()
  let drained = false
  const drain = ops.drain().then(() => { drained = true })
  await assert.rejects(ops.call('orca_dispatch', dispatch), /shutting down/)
  await assert.rejects(ops.call('orca_send', { terminalId: 't1', text: 'go' }), /shutting down/)
  await assert.rejects(ops.call('orca_stop', { terminalId: 't1' }), /shutting down/)
  await flush()
  assert.equal(drained, false)
  release()
  await drain
  const replay = await (await operations(api)).call('orca_dispatch', args)
  await launch
  assert.deepEqual(replay, {
    workspaceListId: 'listed', workspaceId: 'listed', terminalId: 't1', sessionId: 's1', deduplicated: true,
  })
})

test('activation imports trimmed secrets and removes the file before serving MCP', async () => {
  const { path } = sandboxHome()
  writeFileSync(
    path,
    JSON.stringify({
      mcpBearerToken: '  inbound-private  ',
      webhookSecret: ' outbound-private ',
      webhookBearerToken: '  ',
    }),
  )
  chmodSync(path, 0o600)
  const port = await freePort()
  const host = fixture(port)
  const probes: string[] = []
  worker = await mountWorker(
    {
      default(api) {
        return activateTestWorker({
          ...api,
          secrets: {
            ...api.secrets,
            async set(key, value) {
              const socket = connect(port, '127.0.0.1')
              probes.push(
                await new Promise<string>((resolve) => {
                  socket.on('connect', () => resolve('listening'))
                  socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'unknown'))
                }),
              )
              socket.destroy()
              await api.secrets.set(key, value)
            },
          },
        })
      },
      deactivate,
    },
    { host },
  )
  assert.deepEqual(probes, ['ECONNREFUSED', 'ECONNREFUSED'])
  assert.equal(existsSync(path), false)
  assert.deepEqual(host.data().secrets, {
    mcpBearerToken: 'inbound-private',
    webhookBearerToken: 'outbound-private',
  })
  assert.deepEqual(worker.logs, ['Imported mcpBearerToken', 'Imported webhookBearerToken'])
  await flush()
  const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer inbound-private' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(response.status, 200)
  await response.text()
})

test('bootstrap prefers the canonical key and rejects invalid token fields', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  await bootstrap(api, home)
  assert.deepEqual(worker!.logs, [])
  writeFileSync(path, JSON.stringify({ mcpBearerToken: '  ', webhookBearerToken: 123, webhookSecret: false }))
  chmodSync(path, 0o600)
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
  writeFileSync(path, JSON.stringify({ webhookBearerToken: ' primary ', webhookSecret: 'other' }))
  chmodSync(path, 0o600)
  await bootstrap(api, home)
  assert.equal(existsSync(path), false)
  assert.deepEqual(host.data().secrets, { mcpBearerToken: 'secret', webhookBearerToken: 'primary' })
  assert.deepEqual(worker!.logs, ['Secret bootstrap failed', 'Imported webhookBearerToken'])
})

test('bootstrap rejects symlinks without importing or removing them', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  writeFileSync(path + '.target', '{"mcpBearerToken":"private-value"}')
  chmodSync(path + '.target', 0o600)
  symlinkSync(path + '.target', path)
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
  assert.deepEqual(worker!.logs, ['Secret bootstrap requires a regular file'])
})

test('malformed JSON and storage errors keep the file and never log input or errors', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  writeFileSync(path, 'private-value invalid JSON')
  chmodSync(path, 0o600)
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
  host.respond('secrets.set', () => {
    throw new Error('private-value')
  })
  writeFileSync(path, '{"mcpBearerToken":"private-value"}')
  chmodSync(path, 0o600)
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(worker!.logs, ['Secret bootstrap failed', 'Secret bootstrap failed'])
})

test('bootstrap rejects exposed, oversized or mixed credentials before any write', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  const valid = JSON.stringify({ mcpBearerToken: 'placeholder' })
  for (const [mode, content] of [
    [0o640, valid], [0o604, valid], [0o600, valid.padEnd(16 * 1024 + 1)],
    [0o600, JSON.stringify({ mcpBearerToken: 'placeholder', webhookBearerToken: 42 })],
    [0o600, JSON.stringify({ mcpBearerToken: ' ', webhookSecret: 'placeholder' })],
    [0o600, '[]'],
  ] as const) {
    writeFileSync(path, content)
    chmodSync(path, mode)
    await bootstrap(api, home)
    assert.ok(existsSync(path))
    assert.deepEqual(host.callsOf('secrets.set'), [])
  }
})

test('bootstrap rejects a private file owned by a different user', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  writeFileSync(path, JSON.stringify({ mcpBearerToken: 'placeholder' }))
  chmodSync(path, 0o600)
  const getuid = process.getuid
  if (!getuid) return
  try {
    process.getuid = () => getuid() + 1
    await bootstrap(api, home)
  } finally {
    process.getuid = getuid
  }
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
})

test('bootstrap reports cleanup separately when the file disappears after import', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  writeFileSync(path, JSON.stringify({ mcpBearerToken: 'placeholder' }).padEnd(16 * 1024))
  chmodSync(path, 0o600)
  await bootstrap({
    ...api,
    secrets: {
      ...api.secrets,
      async set(key, value) {
        await api.secrets.set(key, value)
        rmSync(path)
      },
    },
  }, home)
  assert.equal(host.data().secrets.mcpBearerToken, 'placeholder')
  assert.deepEqual(worker!.logs, ['Imported mcpBearerToken', 'Secret bootstrap cleanup failed'])
})

test('413 flushes and closes before declared or chunked uploads finish', async () => {
  const port = await freePort()
  worker = await mountWorker({ default: activateTestWorker, deactivate }, { host: fixture(port) })
  await flush()
  for (const framing of ['Content-Length: 10000000', 'Transfer-Encoding: chunked']) {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1')
      let text = ''
      socket.setTimeout(2000, () => socket.destroy(new Error('Server waited for the rest of the upload')))
      socket.on('error', reject)
      socket.on('data', (chunk) => (text += chunk))
      socket.on('end', () => resolve(text))
      socket.on('connect', () => {
        socket.write(
          [
            'POST /mcp HTTP/1.1',
            'Host: 127.0.0.1:' + port,
            'Authorization: Bearer secret',
            'Content-Type: application/json',
            framing,
            '',
            '',
          ].join('\r\n'),
        )
        // Leave the body incomplete. Only the server can terminate the exchange.
        if (framing.startsWith('Transfer')) socket.write('10001\r\n' + 'x'.repeat(65537) + '\r\n')
      })
    })
    assert.match(response, /^HTTP\/1\.1 413 /)
    assert.match(response, /Connection: close/i)
  }
})

test('lost acknowledgment survives restart without a second launch', async () => {
  const { api } = await mount()
  let launches = 0
  const cli = async () => {
    launches++
    throw new Error('lost acknowledgment')
  }
  const run = async () => (await operations(api, cli)).call('orca_dispatch', { ...dispatch, model: 'm' })
  await assert.rejects(run)
  await assert.rejects(run)
  assert.equal(launches, 1)
})

test('pending is durable during launch and the handle is durable before enrichment', async () => {
  const { api, host } = await mount()
  const args = { ...dispatch, model: 'm' }
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't1', worktree: { id: 'listed' } }
  })
  const launched = ops.call('orca_dispatch', args)
  await flush()
  const pending = { state: 'pending', deduplicated: true }
  assert.deepEqual(await ops.call('orca_dispatch', args), pending)
  assert.deepEqual(await (await operations(api)).call('orca_dispatch', args), pending)
  await assert.rejects(ops.call('orca_dispatch', { ...args, prompt: 'changed' }), /different arguments/)
  let snapshot: unknown
  host.respond('agents.list', async () => {
    snapshot = await (await operations(api)).call('orca_dispatch', args)
    return { agents: [agent] }
  })
  release()
  const result = await launched
  assert.deepEqual(snapshot, { ...result, deduplicated: true, sessionId: null })
  await assert.rejects(
    (await operations(api)).call('orca_dispatch', { ...args, model: 'other' }),
    /different arguments/,
  )
})

test('only a proven prelaunch failure permits another attempt', async () => {
  const { api } = await mount()
  const args = { ...dispatch, model: 'm' }
  const ops = await operations(api, (_, args) => runCli(join(sandboxHome().home, 'absent'), args))
  await assert.rejects(ops.call('orca_dispatch', args))
  const retry = await operations(api, async () => ({ agentTerminalHandle: 't1', worktree: { id: 'listed' } }))
  assert.equal(((await retry.call('orca_dispatch', args)) as { terminalId: string }).terminalId, 't1')
})

test('CLI recovery metadata stays private even when Orca calls replay safe', async () => {
  const { api } = await mount()
  const operationId = '1735689600000-' + 'a'.repeat(32)
  const bin = join(sandboxHome().home, 'fake-orca')
  const data = {
    operationId,
    retrySafe: true,
    launchRequest: 'private',
    recoveryCommand: 'private',
    stage: 'private',
  }
  const error = { code: 'agent_session_operation_unknown', message: 'private', data }
  writeFileSync(
    bin,
    `#!/bin/sh\necho '${JSON.stringify({ ok: false, error })}'\necho private >&2\nexit 1\n`,
    { mode: 0o700 },
  )
  const ops = await operations(api, (_, args) => runCli(bin, args))
  const args = { ...dispatch, prompt: 'private', model: 'm' }
  await assert.rejects(ops.call('orca_dispatch', args), (e) => {
    assert.ok(e instanceof ToolError)
    assert.equal(e.diagnostics?.code, error.code)
    assert.equal(e.diagnostics?.retrySafe, false)
    assert.doesNotMatch(JSON.stringify([e.message, e.diagnostics]), /private|1735689600000/)
    return true
  })
  const stored = JSON.stringify(await api.storage.get('trackedSessions'))
  assert.ok(stored.includes(operationId))
  assert.ok(!stored.includes('private'))
  await assert.rejects((await operations(api)).call('orca_dispatch', args), /unknown/)
})

test('incomplete or contradictory receipts never create tracked sessions', async () => {
  const { api } = await mount()
  const launch = {
    worktreeId: 'raw',
    outcome: { kind: 'terminal', handle: 't2' },
    prompt: { outcome: 'handed-to-terminal' },
  }
  for (const [i, invalid] of [
    {},
    { ...launch, outcome: { kind: 'chat', handle: 't2' } },
    { ...launch, outcome: { kind: 'terminal', handle: '' } },
    { ...launch, prompt: { outcome: 'failed' } },
    { ...launch, operationId: 42 },
    { ...launch, worktreeId: 'conflict' },
  ].entries()) {
    const ops = await operations(api, async () => ({ worktree: { id: 'raw' }, launch: invalid }))
    const args = { clientRequestId: String(i), projectId: 'p', model: 'm', agent: 'codex', prompt: 'go' }
    await assert.rejects(ops.call('orca_dispatch', args))
    await assert.rejects(ops.call('orca_dispatch', args), /unknown/)
    assert.equal(ops.match('raw', null, 't2'), undefined)
  }
})

test('dispatch bounds inputs and reserves serialized bytes before launching', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  for (const invalid of [{ clientRequestId: 'a'.repeat(129) }, { taskSummary: 'a'.repeat(513) }])
    await assert.rejects(ops.call('orca_dispatch', { ...dispatch, ...invalid }), /Invalid argument/)
  await assert.rejects(
    ops.call('orca_dispatch', { ...dispatch, workspaceId: '가'.repeat(1400) }),
    /Invalid workspaceId/,
  )
  await assert.rejects(ops.call('orca_dispatch', { ...dispatch, effort: 'high' }), /requires model/)
  await api.storage.set('trackedSessions', [
    ...Array.from({ length: 270 }, (_, i) => ({
      clientRequestId: 'old-' + i,
      taskSummary: 'x'.repeat(512),
      createdAt: Date.now(),
      state: 'started' as const,
      workspaceListId: 'listed',
      workspaceId: 'listed',
      terminalId: 'old-' + i,
      sessionId: null,
    })),
  ])
  const full = await operations(api)
  await assert.rejects(full.call('orca_dispatch', { ...dispatch, clientRequestId: 'new' }), /storage full/)
  assert.equal(host.callsOf('agent.launch').length, 0)
})

test('runtime validation rejects blank values and dual workspace selectors', async () => {
  const { api } = await mount()
  const ops = await operations(api, async () => assert.fail('Unexpected CLI call'))
  for (const input of [
    { ...dispatch, prompt: 'x'.repeat(32769) },
    { ...dispatch, name: 'x'.repeat(129) },
    { ...dispatch, clientRequestId: '   ' },
    { ...dispatch, agent: '\t' },
    { ...dispatch, prompt: '\n' },
    { ...dispatch, workspaceId: '  ' },
    { agent: 'codex', prompt: 'go', clientRequestId: 'two', projectId: '  ' },
  ]) {
    await assert.rejects(ops.call('orca_dispatch', input), /Invalid argument/)
  }
  await assert.rejects(
    ops.call('orca_dispatch', { ...dispatch, projectId: 'p', workspaceId: 'listed' }),
    /only one of projectId or workspaceId/,
  )
  await assert.rejects(ops.call('orca_send', { terminalId: 't1', text: 'x'.repeat(32769) }), /Invalid argument/)
  await assert.rejects(ops.call('orca_send', { terminalId: ' ', text: 'hello' }), /Invalid argument/)
  await assert.rejects(ops.call('orca_send', { terminalId: 't1', text: '   ' }), /Invalid argument/)
})

test('valid non-ASCII summaries survive a restart without a second launch', async () => {
  const { api, host } = await mount()
  const args = { ...dispatch, taskSummary: '가'.repeat(512) }
  await (await operations(api)).call('orca_dispatch', args)
  await (await operations(api)).call('orca_dispatch', args)
  assert.equal(host.callsOf('agent.launch').length, 1)
})

test('a full-length identity key still deduplicates after the workspace prefix is added', async () => {
  const { api } = await mount()
  const args = { clientRequestId: 'long', projectId: 'p', agent: 'codex', prompt: 'go', model: 'm' }
  const workspaceListId = 'identity:' + 'x'.repeat(4094)
  const receipt = { workspaceId: 'raw', workspaceListId, terminalId: 't1', sessionId: null }
  await api.storage.set('trackedSessions', [
    { ...receipt, clientRequestId: args.clientRequestId, state: 'started', taskSummary: '', createdAt: 1 },
  ])
  const restarted = await operations(api, async () => assert.fail('Duplicate launch'))
  assert.deepEqual(await restarted.call('orca_dispatch', args), { ...receipt, deduplicated: true })
})

test('malformed tracked session rows are ignored', async () => {
  const { api } = await mount()
  await api.storage.set('trackedSessions', [
    null,
    { clientRequestId: 'missing-fields' },
    { clientRequestId: 'bad-state', state: 'other', taskSummary: '', createdAt: 1 },
    {
      clientRequestId: 'valid',
      taskSummary: '',
      createdAt: 1,
      state: 'started',
      workspaceListId: 'listed',
      workspaceId: 'listed',
      terminalId: 't1',
      sessionId: 's1',
    },
  ])
  const ops = await operations(api)
  assert.equal(ops.match('listed', 's1')?.clientRequestId, 'valid')
  await api.storage.set('trackedSessions', { malformed: true })
  const empty = await operations(api)
  assert.equal(empty.match('listed', 's1'), undefined)
})

test('dispatch queue rejects work beyond its bound', async () => {
  const { api } = await mount()
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't1' }
  })
  const launches = Array.from({ length: 16 }, (_, i) =>
    ops.call('orca_dispatch', { ...dispatch, clientRequestId: 'queue-' + i, model: 'm' }),
  )
  await flush()
  await assert.rejects(
    ops.call('orca_dispatch', { ...dispatch, clientRequestId: 'queue-overflow', model: 'm' }),
    /Dispatch queue full/,
  )
  assert.deepEqual(
    await ops.call('orca_dispatch', { ...dispatch, clientRequestId: 'queue-0', model: 'm' }),
    { state: 'pending', deduplicated: true },
  )
  release()
  await Promise.all(launches)
  await ops.call('orca_dispatch', dispatch)
})

test('listing continues when one workspace cannot be queried', async () => {
  const { api, host } = await mount()
  host.respond('workspace.list', {
    workspaces: [
      {
        id: 'listed',
        project: 'repo',
        projectId: 'p',
        name: 'branch',
        kind: 'worktree',
        branch: 'main',
        path: '/repo/main',
        hostId: 'local',
      },
      {
        id: 'unavailable',
        project: 'repo',
        projectId: 'p',
        name: 'missing',
        kind: 'worktree',
        branch: 'other',
        path: '/repo/missing',
        hostId: 'local',
      },
    ],
    truncated: false,
  })
  host.respond('agents.list', (args: { workspaceId: string }) => {
    if (args.workspaceId === 'unavailable') throw new Error('workspace unavailable')
    return { agents: [agent] }
  })
  host.respond('terminal.list', () => { throw new Error('terminal list unavailable') })
  const result = (await (await operations(api)).call('orca_list', {})) as { sessions: { workspaceId: string }[] }
  assert.deepEqual(result.sessions.map((row) => row.workspaceId), ['listed'])
})

test('list records completion and pruning retains active and recent sessions', async () => {
  const { api, host } = await mount()
  const old = {
    workspaceId: 'listed',
    workspaceListId: 'listed',
    createdAt: 1,
    taskSummary: '',
    sessionId: null,
  }
  await api.storage.set('trackedSessions', [
    { ...old, clientRequestId: 'expired', terminalId: 'old', completedAt: 2 },
    { ...old, clientRequestId: 'active', terminalId: 'running' },
    { ...old, clientRequestId: 'recent', terminalId: 't1' },
  ])
  const ops = await operations(api)
  host.respond('agents.list', { agents: [{ ...agent, state: 'done' }] })
  await ops.call('orca_list', { activeOnly: true })
  assert.ok(ops.match('listed', null, 't1')?.completedAt)
  await ops.call('orca_dispatch', dispatch)
  const restarted = await operations(api)
  assert.equal(restarted.match('listed', null, 'old'), undefined)
  assert.ok(restarted.match('listed', null, 'running'))
  assert.ok(restarted.match('listed', 's1')?.completedAt)
})

test('a refused pending write prevents launch and a lost receipt write blocks retries', async () => {
  const { api, host } = await mount()
  let writes = 0
  const unreliable = {
    ...api,
    storage: {
      ...api.storage,
      async set(key: string, value: Parameters<typeof api.storage.set>[1]) {
        if (++writes !== 2) throw new Error('unavailable')
        await api.storage.set(key, value)
      },
    },
  }
  const ops = await operations(unreliable)
  await assert.rejects(ops.call('orca_dispatch', dispatch))
  assert.equal(host.callsOf('agent.launch').length, 0)
  await assert.rejects(ops.call('orca_dispatch', dispatch))
  const restarted = await operations(api)
  assert.deepEqual(await restarted.call('orca_dispatch', dispatch), { state: 'pending', deduplicated: true })
  assert.equal(host.callsOf('agent.launch').length, 1)
})

test('a delayed done listing cannot overwrite a newer working event', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const dispose = subscribe(api, ops)
  try {
    host.respond('agents.list', { agents: [{ ...agent, state: 'done' }] })
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    host.respond('terminal.list', async () => {
      await wait
      return { terminals: [], truncated: false }
    })
    const listing = ops.call('orca_list', {})
    await flush()
    const emitted = worker!.emit('agent.status.changed', { ...event, state: 'working' })
    await flush()
    release()
    await emitted
    await listing
    assert.equal(ops.match('listed', 's1')?.completedAt, undefined)
  } finally {
    dispose()
  }
})

test('queued completion cannot override a later working list during another launch', async () => {
  const { api, host } = await mount()
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't2' }
  })
  await ops.call('orca_dispatch', dispatch)
  const launching = ops.call('orca_dispatch', { ...dispatch, model: 'm', clientRequestId: 'two' })
  await flush()
  host.respond('agents.list', { agents: [{ ...agent, state: 'done' }] })
  const older = ops.call('orca_list', {})
  await flush()
  host.respond('agents.list', { agents: [agent] })
  const newer = ops.call('orca_list', {})
  await flush()
  release()
  await Promise.all([launching, older, newer])
  assert.equal(ops.match('listed', 's1')?.completedAt, undefined)
})

test('a late provider ID survives restart and excludes a second session on the terminal', async () => {
  const { api, host } = await mount()
  host.respond('agents.list', { agents: [] })
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ sessionId: 'one' })
    await tick()
    await emit({ sessionId: 'two' })
    await tick()
    assert.equal(posts.length, 1)
    assert.equal(host.callsOf('terminal.read').length, 1)
    const restarted = await operations(api)
    assert.equal(restarted.match('listed', 'one')?.sessionId, 'one')
    assert.equal(restarted.match('listed', 'two', 't1'), undefined)
  } finally {
    dispose()
  }
})

test('working cancels waiting across a provider ID upgrade', async () => {
  const { api, host } = await mount()
  host.respond('agents.list', { agents: [] })
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ state: 'waiting', sessionId: undefined })
    await emit({ state: 'working' })
    await tick()
    assert.equal(posts.length, 0)
    assert.equal(ops.match('listed', 's1')?.terminalId, 't1')
    await emit({ state: 'waiting' })
    await emit({ sessionId: 'reused', state: 'working' })
    await tick()
    assert.equal(posts.length, 0)
  } finally {
    dispose()
  }
})

test('exact provider matches precede recent active terminal matches across workspace aliases', async () => {
  const { api } = await mount()
  const row = { workspaceId: 'raw', workspaceListId: 'listed', terminalId: 't1', taskSummary: '' }
  await api.storage.set('trackedSessions', [
    { ...row, clientRequestId: 'old', createdAt: 1, sessionId: null },
    { ...row, clientRequestId: 'active', createdAt: 2, sessionId: 'current' },
    { ...row, clientRequestId: 'done', createdAt: 3, completedAt: 4, sessionId: 'past' },
  ])
  const ops = await operations(api)
  for (const workspace of ['raw', 'listed']) {
    assert.equal(ops.match(workspace, 'past', 't1')?.clientRequestId, 'done')
    assert.equal(ops.match(workspace, null, 't1')?.clientRequestId, 'active')
    assert.equal(ops.match(workspace, 'other', 't1'), undefined)
  }
})

test('pending launches replay only recent matching events within the buffer limit', async () => {
  const { api, host } = await mount()
  host.respond('agents.list', { agents: [] })
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't1' }
  })
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    const launch = ops.call('orca_dispatch', { ...dispatch, model: 'm' })
    await flush()
    await emit({ sessionId: 'evicted' })
    for (let i = 0; i < 64; i++) await emit({ terminalId: 'other' + i })
    await emit({ sessionId: 'kept' })
    await tick()
    assert.equal(host.callsOf('terminal.read').length, 0)
    release()
    await launch
    await tick()
    assert.equal(posts.length, 1)
    assert.equal(JSON.parse(String(posts[0]?.body)).sessionId, 'kept')
    assert.equal(host.callsOf('terminal.read').length, 1)
  } finally {
    release()
    dispose()
  }
})

test('HTTP and connection failures allow replay, timeouts and successes suppress duplicates', async () => {
  const { api } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, dispose } = webhooks(api, ops)
  const attempts: string[] = []
  const failures = [401, 429, 500, 503]
  globalThis.fetch = async (_, init) => {
    attempts.push(JSON.parse(String(init?.body)).eventId)
    assert.equal(init?.redirect, 'error')
    const status = failures.shift()
    if (status) return new Response(null, { status })
    if (attempts.length === 5) throw new TypeError('private DNS error')
    if (attempts.length === 7) throw new DOMException('private timeout', 'TimeoutError')
    return new Response(null, { status: 204 })
  }
  try {
    for (let i = 0; i < 7; i++) {
      await emit()
      await tick()
    }
    assert.equal(attempts.length, 6)
    assert.equal(new Set(attempts).size, 1)
    for (let i = 0; i < 2; i++) {
      await emit({ state: 'waiting' })
      await tick()
    }
    assert.equal(attempts.length, 7)
    assert.ok(worker!.logs.some((line) => line.includes('503')))
    assert.ok(worker!.logs.some((line) => /timeout|uncertain/i.test(line)))
    assert.ok(worker!.logs.every((line) => !line.includes('private')))
  } finally {
    dispose()
  }
  const next = webhooks(api, await operations(api))
  try {
    await next.emit({ state: 'waiting' })
    await next.tick()
    assert.equal(next.posts.length, 0)
  } finally {
    next.dispose()
  }
})

test('identical excerpts deliver on new transitions and stay deduplicated after reload', async () => {
  const { api } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ state: 'waiting' })
    await tick()
    await emit({ state: 'working' })
    await emit({ state: 'waiting' })
    await tick()
    assert.equal(posts.length, 2)
    assert.notEqual(JSON.parse(String(posts[0]?.body)).eventId, JSON.parse(String(posts[1]?.body)).eventId)
  } finally {
    dispose()
  }
  const next = webhooks(api, await operations(api))
  try {
    await next.emit({ state: 'waiting' })
    await next.tick()
    assert.equal(next.posts.length, 0)
    await next.emit({ state: 'working' })
    await flush()
  } finally {
    next.dispose()
  }
  const resumed = webhooks(api, await operations(api))
  try {
    await resumed.emit({ state: 'waiting' })
    await resumed.tick()
    assert.equal(resumed.posts.length, 1)
  } finally {
    resumed.dispose()
  }
})

test('the persisted delivery history is bounded and distinguishes panes without IDs', async () => {
  const { api } = await mount()
  await api.settings.set('notifyMode', 'all')
  const { emit, tick, posts, dispose } = webhooks(api, await operations(api))
  try {
    for (let i = 0; i < 140; i++) {
      await emit({ sessionId: undefined, terminalId: undefined, paneKey: String(i) })
      await tick()
    }
    assert.equal(posts.length, 140)
    const recent = await api.storage.get('webhookDeliveries')
    assert.ok(object(recent) && Array.isArray(recent.history) && recent.history.length === 128)
  } finally {
    dispose()
  }
})

test('invalid, insecure and credential-bearing destinations never receive terminal data', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, dispose } = webhooks(api, ops)
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response()
  }
  try {
    for (const url of ['http://example.invalid', 'https://user:pass@example.invalid', 'bad']) {
      await api.settings.set('webhookUrl', url)
      await emit()
      await tick()
    }
    assert.equal(calls, 0)
    assert.equal(host.callsOf('terminal.read').length, 0)
  } finally {
    dispose()
  }
})

test('a working event during enrichment supersedes an earlier buffered wait', async () => {
  const { api, host } = await mount()
  let launch!: () => void
  const wait = new Promise<void>((resolve) => {
    launch = resolve
  })
  const ops = await operations(api, async () => {
    await wait
    return { agentTerminalHandle: 't1' }
  })
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  let finish!: () => void
  const listing = new Promise<void>((resolve) => {
    finish = resolve
  })
  host.respond('agents.list', async () => {
    await listing
    return { agents: [agent] }
  })
  try {
    const dispatched = ops.call('orca_dispatch', { ...dispatch, model: 'm' })
    await flush()
    await emit({ state: 'waiting' })
    launch()
    await flush()
    assert.ok(ops.match('listed', null, 't1'))
    const working = emit({ state: 'working' })
    await flush()
    finish()
    await Promise.all([working, dispatched])
    await tick()
    assert.equal(posts.length, 0)
  } finally {
    dispose()
  }
})

test('a duplicate cannot start a second POST while the first is in flight', async () => {
  const { api } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, dispose } = webhooks(api, ops)
  let calls = 0
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = async () => {
    calls++
    await wait
    return new Response()
  }
  try {
    await emit()
    await tick()
    await emit()
    await tick()
    assert.equal(calls, 1)
  } finally {
    release()
    await flush()
    dispose()
  }
})

test('a provider match cannot authorize the tail of a different terminal', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
  const { emit, tick, dispose } = webhooks(api, ops)
  try {
    await emit({ terminalId: 'foreign' })
    await tick()
    assert.equal(host.callsOf('terminal.read').length, 0)
  } finally {
    dispose()
  }
})

test('raw launches learn the list alias and deduplicate timestamped transitions across aliases', async () => {
  const { api, host } = await mount()
  host.respond('agents.list', { agents: [] })
  const ops = await operations(api)
  await ops.call('orca_dispatch', { ...dispatch, workspaceId: 'raw' })
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    for (const time of [1, 2, 1]) {
      await emit({
        workspaceListId: time === 2 ? undefined : 'listed',
        mainAgent: { state: 'done', stateStartedAt: time },
      })
      if (time === 1) await tick()
    }
    assert.equal(posts.length, 2)
    assert.ok(posts.every((post) => JSON.parse(String(post.body)).workspaceListId === 'listed'))
    const restarted = await operations(api)
    assert.equal(restarted.match('raw', 's1')?.workspaceListId, 'listed')
    assert.equal(restarted.match('listed', 's1')?.workspaceId, 'raw')
  } finally {
    dispose()
  }
})

test('all mode cancels a pane wait when terminal and provider IDs arrive', async () => {
  const { api, host } = await mount()
  await api.settings.set('notifyMode', 'all')
  const { emit, tick, posts, dispose } = webhooks(api, await operations(api))
  try {
    await emit({ state: 'waiting', terminalId: undefined, sessionId: undefined })
    await emit({ state: 'working' })
    await tick()
    assert.equal(posts.length, 0)
    assert.equal(host.callsOf('terminal.read').length, 0)
  } finally {
    dispose()
  }
})

test('stage copies only regular runtime files outside the checkout', () => {
  const target = join(sandboxHome().home, 'bundle')
  const stage = (path: string, cwd = process.cwd()) => execFileSync(process.execPath, ['scripts/stage.mjs', path], {
    cwd, encoding: 'utf8', stdio: 'pipe',
  }).trim()
  assert.equal(stage(target), target)
  assert.deepEqual(readdirSync(target, { recursive: true }).sort(), [
    'orca-plugin.json', 'package.json', 'src', 'src/bootstrap.ts', 'src/mcp-http.ts',
    'src/orca-ops.ts', 'src/util.ts', 'src/webhook.ts', 'src/worker.ts',
  ])
  assert.throws(() => stage(target))
  mkdirSync(join(target, 'scripts'))
  copyFileSync('scripts/stage.mjs', join(target, 'scripts/stage.mjs'))
  assert.throws(() => stage('src/bundle', target), /outside the source tree/)
  const file = join(target, 'src/worker.ts')
  rmSync(file)
  symlinkSync('util.ts', file)
  assert.throws(() => stage(target + '-copy', target), /regular file/)
})

test('orca_send updates tracked taskSummary, preserves initialSummary across restarts, and ignores enter:false', async () => {
  const { api } = await mount()
  const ops = await operations(api, async () => ({ ok: true }))
  await ops.call('orca_dispatch', { ...dispatch, taskSummary: 'Phase 1: Common infra' })
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ mainAgent: { state: 'done', stateStartedAt: 1 } })
    await tick()
    const first = JSON.parse(String(posts[0]?.body))
    assert.equal(first.taskSummary, 'Phase 1: Common infra')
    assert.equal('initialSummary' in first, false)

    await ops.call('orca_send', { terminalId: 't1', text: 'partial draft', enter: false })
    await ops.call('orca_send', {
      terminalId: 't1',
      text: '\n\n  \x1b[32mPhase 2:\x1b[0m   Matchmaking \t lobby \x07\nSecond line details',
    })
    const stored = JSON.stringify(await api.storage.get('trackedSessions'))
    assert.equal(stored.includes('Second line details'), false)

    const restarted = await operations(api, async () => ({ ok: true }))
    const listed = (await restarted.call('orca_list', {})) as {
      sessions: { taskSummary?: string; initialSummary?: string }[]
    }
    assert.equal(listed.sessions[0]?.taskSummary, 'Phase 2: Matchmaking lobby')
    assert.equal(listed.sessions[0]?.initialSummary, 'Phase 1: Common infra')

    await emit({ mainAgent: { state: 'done', stateStartedAt: 2 } })
    await tick()
    const second = JSON.parse(String(posts[1]?.body))
    assert.equal(second.taskSummary, 'Phase 2: Matchmaking lobby')
    assert.equal(second.initialSummary, 'Phase 1: Common infra')

    await restarted.call('orca_send', { terminalId: 't1', text: 'Phase 3: ' + 'x'.repeat(200) })
    const afterThird = (await restarted.call('orca_list', {})) as {
      sessions: { taskSummary?: string; initialSummary?: string }[]
    }
    assert.equal(afterThird.sessions[0]?.taskSummary?.length, 120)
    assert.ok(afterThird.sessions[0]?.taskSummary?.endsWith('…'))
    assert.equal(afterThird.sessions[0]?.initialSummary, 'Phase 1: Common infra')
  } finally {
    dispose()
  }
})

test('orca_dispatch derives sanitized taskSummary from prompt when omitted', async () => {
  const { api } = await mount()
  const ops = await operations(api)
  const { taskSummary: _, ...withoutSummary } = dispatch
  await ops.call('orca_dispatch', {
    ...withoutSummary,
    prompt: '\n\x1b[33mFix\x1b[0m  stale   titles\nLong body text',
  })
  const stored = JSON.stringify(await api.storage.get('trackedSessions'))
  assert.equal(stored.includes('Long body text'), false)
  const listed = (await ops.call('orca_list', {})) as {
    sessions: { taskSummary?: string; initialSummary?: string }[]
  }
  assert.equal(listed.sessions[0]?.taskSummary, 'Fix stale titles')
  assert.equal(listed.sessions[0]?.initialSummary, undefined)
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    await emit({ mainAgent: { state: 'done', stateStartedAt: 1 } })
    await tick()
    const payload = JSON.parse(String(posts[0]?.body))
    assert.equal(payload.taskSummary, 'Fix stale titles')
    assert.equal('initialSummary' in payload, false)
  } finally {
    dispose()
  }
})

test('tracked taskSummary stays authoritative over stale live Orca titles while empty or untracked sessions fall back to meaningful live titles', async () => {
  const { api, host } = await mount()
  const ops = await operations(api, async () => ({ ok: true }))
  await ops.call('orca_dispatch', {
    ...dispatch,
    taskSummary: 'IRINA Arcade Phase 1: Common multiplayer infrastructure',
  })
  await ops.call('orca_send', { terminalId: 't1', text: 'Phase 2: Matchmaking' })
  const { emit, tick, posts, dispose } = webhooks(api, ops)
  try {
    let ts = 1
    for (const title of [
      '✳ Claude Code',
      'codex',
      '~/repo',
      'IRINA Arcade Phase 1: Common multiplayer infrastructure',
      'Implement Phase 1 multiplayer',
      'Implement Phase 1 multiplayer | arcade-new-games',
    ]) {
      await emit({ title, mainAgent: { state: 'done', stateStartedAt: ts++ } })
      await tick()
      const payload = JSON.parse(String(posts.at(-1)?.body))
      assert.equal(payload.taskSummary, 'Phase 2: Matchmaking')
      assert.equal(payload.initialSummary, 'IRINA Arcade Phase 1: Common multiplayer infrastructure')
    }

    host.respond('agents.list', {
      agents: [{ ...agent, title: 'Implement Phase 1 multiplayer' }],
    })
    host.respond('terminal.list', {
      terminals: [{ id: 't1', title: 'Implement Phase 1 multiplayer | arcade-new-games' }],
      truncated: false,
    })
    const listedTracked = (await ops.call('orca_list', {})) as {
      sessions: { taskSummary?: string; initialSummary?: string }[]
    }
    assert.equal(listedTracked.sessions[0]?.taskSummary, 'Phase 2: Matchmaking')
    assert.equal(
      listedTracked.sessions[0]?.initialSummary,
      'IRINA Arcade Phase 1: Common multiplayer infrastructure',
    )

    await api.storage.set('trackedSessions', [
      {
        clientRequestId: 'empty-summary',
        state: 'started',
        workspaceId: 'listed',
        workspaceListId: 'listed',
        terminalId: 't2',
        sessionId: 's2',
        taskSummary: '',
        createdAt: 1,
      },
    ])
    const reloaded = await operations(api, async () => ({ ok: true }))
    host.respond('agents.list', {
      agents: [{ ...agent, terminalId: 't2', sessionId: 's2', title: 'codex' }],
    })
    host.respond('terminal.list', {
      terminals: [{ id: 't2', title: '✳ Fallback tab title' }],
      truncated: false,
    })
    const listedFallback = (await reloaded.call('orca_list', {})) as {
      sessions: { taskSummary?: string; initialSummary?: string }[]
    }
    assert.equal(listedFallback.sessions[0]?.taskSummary, 'Fallback tab title')
    assert.equal(listedFallback.sessions[0]?.initialSummary, undefined)

    await api.settings.set('notifyMode', 'all')
    await emit({
      sessionId: 'untracked',
      terminalId: 't9',
      title: '✳ Manual session',
      mainAgent: { state: 'done', stateStartedAt: ts++ },
    })
    await tick()
    const untracked = JSON.parse(String(posts.at(-1)?.body))
    assert.equal(untracked.taskSummary, 'Manual session')
    assert.equal('initialSummary' in untracked, false)

    await emit({
      sessionId: 'untracked-generic',
      terminalId: 't10',
      title: 'codex',
      mainAgent: { state: 'done', stateStartedAt: ts++ },
    })
    await tick()
    const untrackedGeneric = JSON.parse(String(posts.at(-1)?.body))
    assert.equal(untrackedGeneric.taskSummary, '')
    assert.equal('initialSummary' in untrackedGeneric, false)
  } finally {
    dispose()
  }
})

test('orca_send succeeds without exceeding trackedSessions storage budget', async () => {
  const { api } = await mount()
  const filler = Array.from({ length: 300 }, (_, i) => ({
    clientRequestId: 'fill-' + i,
    state: 'started',
    workspaceId: 'other',
    workspaceListId: 'other',
    terminalId: 'other-' + i,
    sessionId: null,
    taskSummary: 'x'.repeat(512),
    createdAt: 1,
  }))
  const target = {
    clientRequestId: 'target',
    state: 'started',
    workspaceId: 'listed',
    workspaceListId: 'listed',
    terminalId: 't1',
    sessionId: 's1',
    taskSummary: 'a'.repeat(512),
    createdAt: 2,
  }
  while (Buffer.byteLength(JSON.stringify([...filler, target])) > 192 * 1024 - 100) filler.pop()
  await api.storage.set('trackedSessions', [...filler, target])
  const ops = await operations(api, async () => ({ ok: true }))
  assert.deepEqual(await ops.call('orca_send', { terminalId: 't1', text: 'Phase 2: Compact title' }), { ok: true })
  const saved = (await api.storage.get('trackedSessions')) as { clientRequestId: string; taskSummary: string }[]
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= 192 * 1024)
  assert.equal(saved.find((r) => r.clientRequestId === 'target')?.taskSummary, 'Phase 2: Compact title')
})
