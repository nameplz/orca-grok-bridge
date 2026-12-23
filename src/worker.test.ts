import { test, afterEach, mockHost, mountWorker, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrap } from './bootstrap'
import { createServer, request } from 'node:http'
import activate, { deactivate } from './worker'
import { operations } from './orca-ops'
import { normalized, subscribe } from './webhook'
import { ToolError } from './util'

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
function fixture(port = 8787) {
  return mockHost({
    settings: { port, allowedHosts: '["bridge.ts.net"]', webhookUrl: 'https://example.invalid/hook' },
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
  ) {
    return new Promise<{ code: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, headers: { Host: hostname, Authorization: authorization }, method, path },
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
  assert.equal((await send('{}', 'evil')).code, 403)
  assert.equal((await send('{}', undefined, 'Bearer wrong')).code, 401)
  assert.equal((await send('{}'.padEnd(65536))).code, 200)
  assert.equal((await send('x'.repeat(65537))).code, 413)
  assert.equal((await send('', undefined, '', 'GET')).code, 405)
  assert.deepEqual(await send('', undefined, '', 'GET', '/health'), { code: 200, body: '{"ok":true}' })
  const rpc = async (method: string, params = {}) => {
    const response = await send(JSON.stringify({ jsonrpc: '2.0', id: 3, method, params }), 'bridge.ts.net')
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
})
test('CLI launch, multiline send, interrupt, close fallback and stale hints', async () => {
  const { api, host } = await mount()
  const calls: string[][] = []
  const ops = await operations(api, async (_, args) => {
    calls.push(args)
    if (args.includes('stale')) throw new Error()
    return { outcome: { handle: 't1' } }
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
  host.respond('terminal.close', () => {
    throw new Error()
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
test('dispatched filter, debounce, event dedup and best-effort tail', async () => {
  const { api, host } = await mount()
  const ops = await operations(api)
  await ops.call('orca_dispatch', dispatch)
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
    assert.equal(posts.length, 3)
  } finally {
    dispose()
  }
})

test('CLI worktree dispatch joins the list identity before a provider session exists', async () => {
  const { host, api } = await mount()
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
    return { worktree: { id: 'raw', identity: { key: 'key' } }, launch: { outcome: { handle: 't2' } } }
  })
  const result = await ops.call('orca_dispatch', {
    clientRequestId: 'create',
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
  assert.equal(ops.match('identity:key', 'late', 't2')?.clientRequestId, 'create')
  assert.equal(ops.match('identity:key', 'late', 'unrelated'), undefined)
})

test('reload retries a busy port and releases it on deactivate', async () => {
  const socket = createServer()
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve))
  const address = socket.address()
  assert.ok(address && typeof address === 'object')
  const host = fixture(address.port)
  let retry: (() => void) | undefined
  try {
    Object.assign(globalThis, {
      setTimeout(fn: () => void, ms: number) {
        assert.equal(ms, 100)
        retry = fn
        return 1
      },
    })
    worker = await mountWorker({ default: activateTestWorker, deactivate }, { host })
    await flush()
  } finally {
    globalThis.setTimeout = original.setTimeout
    await new Promise<void>((resolve) => socket.close(() => resolve()))
  }
  assert.ok(retry)
  retry()
  await flush()
  assert.deepEqual(host.callsOf('statusBar.update'), [
    { id: 'bridge', text: 'Grok Bridge: :' + address.port },
  ])
  await worker.deactivate()
  worker = undefined
  await new Promise<void>((resolve, reject) =>
    socket.once('error', reject).listen(address.port, '127.0.0.1', resolve),
  )
  socket.close()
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
    headers: { Authorization: 'Bearer inbound-private' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(response.status, 200)
  await response.text()
})

test('bootstrap prefers the canonical key and ignores non-strings and blanks', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  await bootstrap(api, home)
  assert.deepEqual(worker!.logs, [])
  writeFileSync(path, JSON.stringify({ mcpBearerToken: '  ', webhookBearerToken: 123, webhookSecret: false }))
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
  writeFileSync(path, JSON.stringify({ webhookBearerToken: ' primary ', webhookSecret: 'other' }))
  await bootstrap(api, home)
  assert.equal(existsSync(path), false)
  assert.deepEqual(host.data().secrets, { mcpBearerToken: 'secret', webhookBearerToken: 'primary' })
  assert.deepEqual(worker!.logs, ['Imported webhookBearerToken'])
})

test('bootstrap rejects symlinks without importing or removing them', async () => {
  const { api, host } = await mount()
  const { home, path } = sandboxHome()
  writeFileSync(path + '.target', '{"mcpBearerToken":"private-value"}')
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
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(host.callsOf('secrets.set'), [])
  host.respond('secrets.set', () => {
    throw new Error('private-value')
  })
  writeFileSync(path, '{"mcpBearerToken":"private-value"}')
  await bootstrap(api, home)
  assert.ok(existsSync(path))
  assert.deepEqual(worker!.logs, ['Secret bootstrap failed', 'Secret bootstrap failed'])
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
