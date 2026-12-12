import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import net from 'node:net'
import { scratchDir } from '../../../test/helpers.mjs'
import { ACP_PROTOCOL_VERSION, ACP_STOP_REASONS, ACP_UPDATE_KINDS, acpClient } from '../../acp-client.mjs'
import { signalCommandResult } from '../../acp-signal.mjs'
import acpServer, { PERMISSION_OPTIONS, gatedToolsFrom, stopReasonFor, usageFrom } from './acp-server.ts'

// Every server test drives the REAL extension the way pi does: each handler is
// called (event, ctx), ctx only as the second argument, and the client side is
// a real unix socket speaking the frames crew/acp-client.mjs writes. The bridge
// tests spawn the real bridge against a fake pi executable. No real pi, no
// network.

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'acp-server.ts')
const BRIDGE = join(HERE, '..', 'acp-bridge.mjs')
const SESSION = 'pi-session-under-test'
const realSetTimeout = setTimeout // Socket polling still uses real time when a test mocks the warning clock.
const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms))
// A bounded wait whose timer is cleared, so a won race never holds the file open.
function within(value, ms, fallback) {
  let timer
  const late = new Promise((done) => { timer = setTimeout(() => done(fallback), ms) })
  return Promise.race([Promise.resolve(value), late]).finally(() => clearTimeout(timer))
}
const settle = (value, ms = 1000) => within(value, ms, 'still-pending')

function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) { saved[key] = process.env[key]; if (vars[key] === undefined) delete process.env[key]; else process.env[key] = vars[key] }
  try { return fn() } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

// A stub ExtensionAPI with pi's calling convention. `emit` returns what the
// last handler returned, unawaited, so a test can hold a pending tool_call.
function stubPi() {
  const handlers = new Map()
  const prompts = []
  const steers = []
  const pi = {
    on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    sendUserMessage(content) { prompts.push(content) },
    sendMessage(message, options) { steers.push({ message, options }) },
  }
  return { pi, handlers, prompts, steers }
}

async function harness({ env = {}, connect = true, sessionId = () => SESSION } = {}) {
  const dir = scratchDir('acp-srv-')
  const socketPath = join(dir, 'acp.sock')
  const ctx = { aborts: 0, idle: false, sessionManager: { getSessionId: sessionId }, abort() { ctx.aborts += 1 }, isIdle() { return ctx.idle } }
  const { pi, handlers, prompts, steers } = stubPi()
  withEnv({
    CREW_ACP_SOCKET: socketPath, CREW_ACP_GATED_TOOLS: undefined, CREW_ACP_PERMISSION_TIMEOUT_MS: undefined,
    CREW_TASK_DIR: undefined, CREW_ACP_WAIT_S: undefined, CREW_ACP_PARTIAL_RETURN_ELIGIBLE: undefined, ...env,
  }, () => acpServer(pi))
  const emit = (name, fields = {}) => {
    let last
    for (const fn of handlers.get(name) || []) last = fn({ type: name, ...fields }, ctx)
    return last
  }
  emit('session_start', { reason: 'startup' })
  for (let i = 0; i < 400 && !existsSync(socketPath); i += 1) await sleep(5)
  const frames = []
  let client = null
  const open = async () => {
    const socket = net.createConnection(socketPath)
    await new Promise((done, fail) => { socket.once('connect', done); socket.once('error', fail) })
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      let at
      while ((at = buffer.indexOf('\n')) >= 0) { frames.push(JSON.parse(buffer.slice(0, at))); buffer = buffer.slice(at + 1) }
    })
    return socket
  }
  if (connect) client = await open()
  const send = (frame) => client.write(`${JSON.stringify(frame)}\n`)
  const wait = async (pred, what, ms = 2000) => {
    for (let waited = 0; waited <= ms; waited += 5) { const hit = frames.find(pred); if (hit) return hit; await sleep(5) }
    throw new Error(`no ${what} within ${ms}ms`)
  }
  const request = async (id, method, params) => { send({ jsonrpc: '2.0', id, method, params }); return wait((f) => f.id === id && !f.method, `${method} response`) }
  let flushId = 0
  const flush = async () => {
    const reply = await request(`flush-${++flushId}`, 'crew/flush', {})
    assert.equal(reply.error?.code, -32601)
  }
  const answer = (req, optionId) => send({ jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'selected', optionId } } })
  const permissionRequests = () => frames.filter((f) => f.method === 'session/request_permission')
  const close = () => { try { client?.destroy() } catch {} emit('session_shutdown', { reason: 'quit' }) }
  return { pi, ctx, emit, frames, send, wait, request, flush, answer, permissionRequests, prompts, steers, open, close, socketPath, get client() { return client } }
}

async function withSession(options = {}) {
  const h = await harness(options)
  const created = await h.request(1, 'session/new', { cwd: '/', mcpServers: [] })
  assert.equal(created.result?.sessionId, SESSION)
  return h
}

const bashCall = (toolCallId, command = 'echo hi') => ({ toolCallId, toolName: 'bash', input: { command } })

test('pi publishes cumulative usage after each assistant message before settlement', async () => {
  const h = await withSession()
  try {
    h.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'work' }] } })
    await h.flush()
    const updates = () => h.frames.filter((f) => f.params?.update?.sessionUpdate === 'usage_update').map((f) => f.params.update.usage)
    const first = { role: 'assistant', usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 } }
    h.emit('message_end', { message: first })
    await h.flush()
    assert.deepEqual(updates(), [{ inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, totalTokens: 18 }])
    h.emit('agent_end', { messages: [first] })
    const tool = { role: 'toolResult', usage: { input: 999 } }
    const second = { role: 'assistant', usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 4 } }
    h.emit('message_end', { message: tool })
    h.emit('message_end', { message: second })
    await h.flush()
    assert.deepEqual(updates(), [
      { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, totalTokens: 18 },
      { inputTokens: 13, outputTokens: 7, cachedReadTokens: 2, cachedWriteTokens: 5, totalTokens: 18 },
    ])
    assert.equal(h.frames.some((f) => f.id === 5), false)
    const incomplete = { role: 'assistant', usage: { input: 99 } }
    const later = { ...first }
    const prefix = updates()
    h.emit('message_end', { message: incomplete })
    h.emit('message_end', { message: { role: 'assistant' } })
    h.emit('message_end', { message: later })
    h.emit('agent_end', { messages: [tool, second, incomplete, later] })
    h.emit('agent_before_settle', { outcome: 'completed' })
    h.emit('agent_settled')
    const done = await h.wait((f) => f.id === 5, 'settled response')
    assert.deepEqual(done.result, { stopReason: 'end_turn' })
    assert.deepEqual(updates(), prefix)
  } finally { h.close() }
})

test('running pi accounting resets per prompt without changing final agent_end usage', async (t) => {
  const dir = scratchDir('acp-wait-journal-')
  const journal = join(dir, 'journal.jsonl')
  const warningRows = () => existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse) : []
  const env = { CREW_ACP_WAIT_S: '1', CREW_ROLE: 'builder', CREW_TASK_DIR: dir }
  const eligible = { ...env, CREW_ACP_PARTIAL_RETURN_ELIGIBLE: '1' }
  const h = await withSession({ env: eligible })
  try {
    let ms = 0
    t.mock.method(process.hrtime, 'bigint', () => BigInt(ms) * 1_000_000n)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const tick = (delta) => { ms += delta; t.mock.timers.tick(delta) }
    h.emit('message_end', { message: { role: 'assistant', usage: { input: 999 } } })
    const finalUsage = { inputTokens: 2, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 }
    for (const id of [5, 6, 7, 8]) {
      h.ctx.idle = id === 7
      if (id === 8) h.pi.sendMessage = () => { throw new Error('steer failed in test') }
      h.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'work' }] } })
      await h.flush()
      if (id === 5) tick(500)
      else if (id === 6) {
        tick(350)
        assert.equal(h.steers.length, 0, 'the settled first prompt does not steer the second')
        tick(499)
        assert.equal(h.steers.length, 0, 'no warning at 849ms into the second prompt')
        assert.deepEqual(warningRows(), [])
        tick(1)
        assert.equal(h.steers.length, 1, 'the active prompt gets a warning at 850ms')
        const { message, options } = h.steers[0]
        assert.deepEqual(options, { deliverAs: 'steer' })
        assert.match(message.content, /Return now.*status: "insufficient".*summary and details\.summary.*omit details\.gap.*details\.notes.*what is built, what is verified, and what remains/)
        tick(150)
        assert.equal(h.steers.length, 1, 'the warning is sent only once')
      } else tick(1000)
      const message = { role: 'assistant', usage: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 } }
      h.emit('message_end', { message })
      if (id === 5) h.emit('message_end', { message: { role: 'assistant' } })
      h.emit('agent_end', { messages: [message] })
      h.emit('agent_before_settle', { outcome: 'completed' })
      h.emit('agent_settled')
      const done = await h.wait((f) => f.id === id, 'settled response')
      assert.deepEqual(done.result.usage, finalUsage)
    }
    assert.deepEqual(h.frames.filter((f) => f.params?.update?.sessionUpdate === 'usage_update').map((f) => f.params.update.usage), Array(4).fill(finalUsage))
    assert.equal(h.steers.length, 1)
    const recorded = warningRows()
    assert.deepEqual(recorded.map((row) => row.wait_warning), ['sent', 'skipped-idle', 'failed'])
    assert.ok(recorded.every((row) => Number.isFinite(row.at) && !Object.hasOwn(row, 'event')))

    const brokenDir = scratchDir('acp-wait-broken-')
    mkdirSync(join(brokenDir, 'journal.jsonl'))
    const cwdJournal = join(process.cwd(), 'journal.jsonl')
    const cwdBefore = existsSync(cwdJournal) ? readFileSync(cwdJournal, 'utf8') : null
    for (const [otherEnv, steers] of [
      [env, 0], [{ ...eligible, CREW_TASK_DIR: undefined }, 1], [{ ...eligible, CREW_TASK_DIR: brokenDir }, 1],
    ]) {
      const other = await withSession({ env: otherEnv })
      try {
        other.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'work' }] } })
        await other.flush()
        tick(850)
        assert.equal(other.steers.length, steers)
      } finally { other.close() }
    }
    assert.deepEqual(warningRows(), recorded)
    assert.equal(existsSync(cwdJournal) ? readFileSync(cwdJournal, 'utf8') : null, cwdBefore)
  } finally { h.close() }
})

test('a cancel that lands during pi prompt preflight still stops the run and blocks its tools', async () => {
  const h = await withSession()
  try {
    h.ctx.idle = true
    h.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'x' }] } })
    h.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } })
    await h.flush()
    assert.equal(h.frames.some((f) => f.id === 5), false, 'preflight cancellation remains unanswered without agent_settled')
    h.ctx.idle = false
    h.emit('agent_start')
    assert.equal(h.ctx.aborts, 2, 'the run that starts after the cancel is aborted on start')
    assert.deepEqual(await settle(h.emit('tool_call', bashCall('call-late'))), { block: true, reason: 'ACP prompt cancelled' })
    assert.deepEqual(await settle(h.emit('tool_call', { toolCallId: 'call-read', toolName: 'read', input: {} })), { block: true, reason: 'ACP prompt cancelled' })
    assert.equal(h.permissionRequests().length, 0)
    const busy = await h.request(6, 'session/prompt', { sessionId: SESSION, prompt: [{ type: 'text', text: 'y' }] })
    assert.equal(busy.error.code, -32000)
    h.emit('agent_before_settle', { outcome: 'aborted' })
    h.emit('agent_settled')
    const done = await h.wait((f) => f.id === 5, 'cancelled prompt response')
    assert.equal(done.result.stopReason, 'cancelled')
    await h.flush()
    assert.equal(h.frames.filter((f) => f.id === 5).length, 1)
    h.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'z' }] } })
    for (let i = 0; i < 100 && h.prompts.length < 2; i += 1) await sleep(5)
    assert.equal(h.prompts.length, 2, 'once the cancelled run settles the session takes a prompt again')
  } finally { h.close() }
})

test('the default gate covers bash, edit, write and powershell, and a blank list is the default', async () => {
  assert.deepEqual([...gatedToolsFrom(undefined)].sort(), ['bash', 'edit', 'powershell', 'write'])
  assert.deepEqual([...gatedToolsFrom(' , ')].sort(), ['bash', 'edit', 'powershell', 'write'])
  assert.deepEqual([...gatedToolsFrom('bash')], ['bash'])
  const h = await withSession()
  try {
    const pending = h.emit('tool_call', { toolCallId: 'call-ps', toolName: 'powershell', input: { command: 'dir' } })
    const req = await h.wait((f) => f.method === 'session/request_permission', 'powershell permission request')
    assert.equal(req.params.toolCall.kind, 'execute')
    h.answer(req, 'reject_once')
    assert.equal((await settle(pending))?.block, true)
  } finally { h.close() }
})

test('C2 answers cancellation only once despite repeated settlement', async () => {
  const h = await withSession()
  try {
    h.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'cancel me' }] } })
    await h.wait(() => h.prompts.length === 1, 'first prompt')
    h.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } })
    await h.flush()
    assert.equal(h.frames.filter((frame) => frame.id === 5).length, 0, 'no answer before the aborted run settles')
    h.emit('agent_before_settle', { outcome: 'aborted' })
    h.emit('agent_settled')
    await h.wait((frame) => frame.id === 5, 'cancelled response')
    h.emit('agent_settled')
    await h.flush()
    assert.equal(h.frames.filter((frame) => frame.id === 5).length, 1)
  } finally { h.close() }
})

test('P4 asks permission for each gated call and honors each answer', async () => {
  const h = await withSession()
  try {
    const pending = h.emit('tool_call', bashCall('call-p4-1'))
    const req = await h.wait((f) => f.method === 'session/request_permission', 'permission request')
    assert.equal(req.params.sessionId, SESSION)
    assert.equal(req.params.toolCall.toolCallId, 'call-p4-1')
    assert.equal(req.params.toolCall.kind, 'execute')
    assert.deepEqual(req.params.options.map((o) => o.kind), ['allow_once', 'reject_once'])
    assert.equal(await settle(pending, 100), 'still-pending', 'the gated call must wait for the answer')
    h.answer(req, 'reject_once')
    const result = await settle(pending)
    assert.equal(result?.block, true)
    assert.match(result.reason, /rejected/)
    // reject_once is not cached: the next call asks again.
    const again = h.emit('tool_call', bashCall('call-p4-2'))
    const second = await h.wait((f) => f.method === 'session/request_permission' && f.id !== req.id, 'second permission request')
    h.answer(second, 'allow_once')
    assert.equal(await settle(again), undefined)
    // An ungated tool never asks.
    assert.equal(await settle(h.emit('tool_call', { toolCallId: 'call-p4-3', toolName: 'read', input: { path: 'x' } })), undefined)
    assert.equal(h.permissionRequests().length, 2)
  } finally { h.close() }
})

// The fake pi the bridge tests spawn. It records argv, env, the socket dir
// mode and every byte it reads on stdin, writes a marker to its own stdout,
// and in `serve` mode answers initialize on CREW_ACP_SOCKET.
function fakePi(dir) {
  const path = join(dir, 'fake-pi.mjs')
  writeFileSync(path, `#!${process.execPath}
import net from 'node:net'
import { statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
const socketPath = process.env.CREW_ACP_SOCKET
let stdinBytes = 0
const record = (extra = {}) => writeFileSync(process.env.FAKE_PI_RECORD, JSON.stringify({ argv: process.argv.slice(2), socketPath, dirMode: statSync(dirname(socketPath)).mode & 0o777, stdinBytes, pid: process.pid, ...extra }))
process.stdin.on('data', (d) => { stdinBytes += d.length })
process.stdout.write('FAKE-PI-STDOUT\\n')
record()
if (process.env.FAKE_PI_MODE === 'exit-early') process.exit(7)
if (process.env.FAKE_PI_MODE === 'exit-zero') process.exit(0)
if (process.env.FAKE_PI_MODE === 'fork-exit') {
  const { spawn } = await import('node:child_process')
  const left = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
  record({ descendant: left.pid })
  process.exit(7)
}
process.on('SIGTERM', () => { record({ sigterm: true }); process.exit(5) })
net.createServer((sock) => {
  let buf = ''
  sock.on('data', (d) => {
    buf += d
    let at
    while ((at = buf.indexOf('\\n')) >= 0) {
      const frame = JSON.parse(buf.slice(0, at)); buf = buf.slice(at + 1)
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, _meta: { from: 'fake-pi', method: frame.method } } }) + '\\n')
    }
  })
}).listen(socketPath)
setTimeout(() => process.exit(3), 30000).unref()
`)
  chmodSync(path, 0o755)
  return path
}

function runBridge(env, args = []) {
  const child = spawn(process.execPath, [BRIDGE, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  const run = { child, stdout: '', stderr: '' }
  child.stdout.on('data', (d) => { run.stdout += d })
  child.stderr.on('data', (d) => { run.stderr += d })
  run.exited = new Promise((done) => child.once('close', (code, signal) => done({ code, signal })))
  return run
}

async function waitFor(pred, what, ms = 5000) {
  for (let waited = 0; waited <= ms; waited += 10) { if (pred()) return; await sleep(10) }
  throw new Error(`no ${what} within ${ms}ms`)
}

const readRecord = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const killRecorded = (path) => { const rec = readRecord(path); if (rec?.pid) { try { process.kill(rec.pid, 'SIGKILL') } catch {} } }

test('P7 bridges ACP frames and terminates pi on stdin EOF', async () => {
  const dir = scratchDir('acp-bridge-')
  const recordPath = join(dir, 'record.json')
  const run = runBridge({ CREW_PI_BIN: fakePi(dir), FAKE_PI_RECORD: recordPath, FAKE_PI_MODE: 'serve', HOME: dir }, ['--model', 'fake/model'])
  try {
    run.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`)
    await waitFor(() => run.stdout.includes('\n'), 'a frame on the bridge stdout')
    const reply = JSON.parse(run.stdout.split('\n')[0])
    assert.deepEqual(reply, { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, _meta: { from: 'fake-pi', method: 'initialize' } } })
    assert.equal(run.stdout.includes('FAKE-PI-STDOUT'), false, 'pi stdout must never reach the ACP stdout')
    const rec = readRecord(recordPath)
    assert.deepEqual(rec.argv, ['--mode', 'rpc', '--no-session', '-e', SERVER, '--model', 'fake/model'])
    assert.equal(rec.dirMode, 0o700)
    run.child.stdin.end()
    const exit = await run.exited
    const after = readRecord(recordPath)
    assert.equal(after.sigterm, true, 'stdin EOF must terminate pi')
    assert.equal(after.stdinBytes, 0, 'pi stdin is held open and never written')
    assert.equal(exit.code, 5, 'the bridge exits with pi status')
    assert.equal(existsSync(dirname(rec.socketPath)), false, 'the socket dir is removed')
    assert.match(run.stderr, /FAKE-PI-STDOUT/)
  } finally { run.child.kill('SIGKILL'); killRecorded(recordPath) }
})

test('P8 registers ACP handlers only when the socket is configured', () => {
  const off = stubPi()
  withEnv({ CREW_ACP_SOCKET: undefined }, () => acpServer(off.pi))
  assert.deepEqual([...off.handlers.keys()], [], 'without CREW_ACP_SOCKET the extension registers nothing')
  // Non-vacuity: the same factory with the variable set does register.
  const on = stubPi()
  withEnv({ CREW_ACP_SOCKET: join(scratchDir('acp-p8-'), 's.sock') }, () => acpServer(on.pi))
  assert.ok(on.handlers.has('tool_call') && on.handlers.has('session_start'))
})

test('session/new answers the running session id with mcpServers unsupported, and refuses a second', async () => {
  const h = await harness()
  try {
    const first = await h.request(1, 'session/new', { cwd: '/', mcpServers: [{ name: 'x', command: 'y', args: [], env: [] }] })
    assert.deepEqual(first.result, { sessionId: SESSION, _meta: { mcpServers: { supported: false, requested: 1 } } })
    const second = await h.request(2, 'session/new', { cwd: '/', mcpServers: [] })
    assert.equal(second.result, undefined)
    assert.match(second.error.message, /session replacement unsupported/)
    const wrong = await h.request(3, 'session/prompt', { sessionId: 'another', prompt: [{ type: 'text', text: 'x' }] })
    assert.equal(wrong.error.code, -32602)
  } finally { h.close() }
  const broken = await harness({ sessionId: () => { throw new Error('boom') } })
  try {
    const reply = await broken.request(1, 'session/new', { cwd: '/', mcpServers: [] })
    assert.equal(reply.error.code, -32603, 'an exception inside a request answers Internal error, not Parse error')
  } finally { broken.close() }
})

test('the stop-reason map is closed over ACP_STOP_REASONS and an errored run answers a JSON-RPC error', async () => {
  assert.equal(stopReasonFor('completed', 'stop'), 'end_turn')
  assert.equal(stopReasonFor('completed', 'toolUse'), 'end_turn')
  assert.equal(stopReasonFor('completed', 'length'), 'max_tokens')
  assert.equal(stopReasonFor('aborted', 'aborted'), 'cancelled')
  assert.equal(stopReasonFor('error', 'error'), null)
  assert.equal(stopReasonFor(undefined), null)
  for (const reason of ['end_turn', 'max_tokens', 'cancelled']) assert.ok(ACP_STOP_REASONS.includes(reason))
  assert.equal(usageFrom([{ role: 'user' }, { role: 'assistant' }]), null, 'no measured usage is null, never zeros')
  const h = await withSession()
  try {
    h.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'x' }] } })
    for (let i = 0; i < 100 && !h.prompts.length; i += 1) await sleep(5)
    h.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider down' }] })
    h.emit('agent_before_settle', { outcome: 'error' })
    h.emit('agent_settled')
    const reply = await h.wait((f) => f.id === 7, 'errored prompt response')
    assert.equal(reply.result, undefined)
    assert.equal(reply.error.data.errorKind, 'pi-agent-error')
    assert.equal(reply.error.data.errorMessage, 'provider down')

    const run = async (id, batches) => {
      const count = h.prompts.length
      h.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'x' }] } })
      for (let i = 0; i < 100 && h.prompts.length === count; i += 1) await sleep(5)
      assert.equal(h.prompts.length, count + 1)
      for (const messages of batches) h.emit('agent_end', { messages })
      h.emit('agent_before_settle', { outcome: 'error' })
      h.emit('agent_settled')
      const response = await h.wait((f) => f.id === id, 'errored prompt response')
      assert.equal(response.result, undefined)
      assert.equal(response.error.code, -32603)
      assert.equal(response.error.data.errorKind, 'pi-agent-error')
      return response.error.data
    }
    const assistant = (fields = {}) => ({ role: 'assistant', stopReason: 'error', ...fields })
    assert.equal((await run(8, [
      [assistant({ errorMessage: 'older event' })],
      [assistant({ errorMessage: 'older assistant' }), assistant({ errorMessage: 'last detail' }), { role: 'toolResult', errorMessage: 'ignored' }],
    ])).errorMessage, 'last detail')
    assert.equal((await run(9, [[assistant({ errorMessage: '' })]])).errorMessage, '')
    const missing = await run(10, [
      [assistant({ errorMessage: 'older event' })],
      [assistant({ errorMessage: 'older assistant' }), assistant(), { role: 'user', errorMessage: 'ignored' }],
    ])
    assert.equal(Object.hasOwn(missing, 'errorMessage'), false)
    assert.equal(Object.hasOwn(await run(11, [[assistant()]]), 'errorMessage'), false)
  } finally { h.close() }
})

// MUTATION: dropping rawOutput loses the tool result while status alone remains green.
test('session/update carries text and thinking deltas and tool input/result under toolCallId, only ACP_UPDATE_KINDS', async () => {
  const h = await withSession()
  try {
    h.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'x' }] } })
    for (let i = 0; i < 100 && !h.prompts.length; i += 1) await sleep(5)
    h.emit('message_update', { message: {}, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hmm' } })
    h.emit('message_update', { message: {}, assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"com' } })
    h.emit('tool_execution_start', { toolCallId: 'call-u1', toolName: 'write', args: { path: 'a' } })
    h.emit('tool_execution_end', { toolCallId: 'call-u1', toolName: 'write', result: { content: [{ type: 'text', text: 'recorded output' }], details: { bytes: 42 } }, isError: false })
    h.emit('message_update', { message: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: 'done' } })
    h.emit('agent_before_settle', { outcome: 'completed' })
    h.emit('agent_settled')
    await h.wait((f) => f.id === 5, 'prompt response')
    const updates = h.frames.filter((f) => f.method === 'session/update').map((f) => f.params.update)
    assert.deepEqual(updates, [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } },
      { sessionUpdate: 'tool_call', toolCallId: 'call-u1', title: 'write', kind: 'edit', status: 'in_progress', rawInput: { path: 'a' } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-u1', status: 'completed', rawOutput: { content: [{ type: 'text', text: 'recorded output' }], details: { bytes: 42 } } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
    ])
    for (const u of updates) assert.ok(ACP_UPDATE_KINDS.includes(u.sessionUpdate))
    assert.ok(h.frames.filter((f) => f.method === 'session/update').every((f) => f.params.sessionId === SESSION))
  } finally { h.close() }
})

test('permission fails closed: timeout, cancelled, an unknown option, an error answer and a disconnect all block', async () => {
  const h = await withSession({ env: { CREW_ACP_PERMISSION_TIMEOUT_MS: '60' } })
  try {
    const timedOut = await settle(h.emit('tool_call', bashCall('call-t1')), 1500)
    assert.deepEqual(timedOut, { block: true, reason: 'ACP permission timed out' })
  } finally { h.close() }
  const g = await withSession({ env: { CREW_ACP_PERMISSION_TIMEOUT_MS: '5000' } })
  try {
    const answers = [
      { result: { outcome: { outcome: 'cancelled' } } },
      { result: { outcome: { outcome: 'selected', optionId: 'allow_everything' } } },
      { error: { code: -32601, message: 'no' } },
    ]
    for (const [index, body] of answers.entries()) {
      const pending = g.emit('tool_call', bashCall(`call-f${index}`))
      const req = await g.wait((f) => f.method === 'session/request_permission' && f.params.toolCall.toolCallId === `call-f${index}`, 'permission request')
      g.send({ jsonrpc: '2.0', id: req.id, ...body })
      assert.equal((await settle(pending))?.block, true, `answer ${JSON.stringify(body)} must block`)
    }
    const orphan = g.emit('tool_call', bashCall('call-gone'))
    await g.wait((f) => f.method === 'session/request_permission' && f.params.toolCall.toolCallId === 'call-gone', 'permission request')
    g.client.destroy()
    assert.deepEqual(await settle(orphan), { block: true, reason: 'ACP client disconnected' })
    assert.deepEqual(await settle(g.emit('tool_call', bashCall('call-after'))), { block: true, reason: 'ACP client unavailable' })
  } finally { g.close() }

})

test('framing: a parse error is answered, frames beyond the cap in one chunk are served, one client only, split UTF-8 survives', async () => {
  const h = await harness()
  try {
    h.client.write('{not json\n')
    const parse = await h.wait((f) => f.error?.code === -32700, 'parse error')
    assert.equal(parse.id, null)
    const pad = 'x'.repeat(200 * 1024)
    const chunk = Array.from({ length: 6 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'initialize', params: { protocolVersion: 1, pad } })).join('\n') + '\n'
    assert.ok(Buffer.byteLength(chunk) > 1024 * 1024)
    h.client.write(chunk)
    for (let i = 0; i < 6; i += 1) await h.wait((f) => f.id === 100 + i, `initialize ${100 + i}`)
    const unknown = await h.request(9, 'session/load', {})
    assert.equal(unknown.error.code, -32601)
    const intruder = net.createConnection(h.socketPath)
    const closed = await within(new Promise((done) => { intruder.once('close', () => done(true)); intruder.once('error', () => done(true)) }), 1500, false)
    assert.equal(closed, true, 'a second client is refused')
    const still = await h.request(10, 'initialize', { protocolVersion: 1 })
    assert.equal(still.result.protocolVersion, 1)
  } finally { h.close() }
  // A UTF-8 character split across two socket chunks reaches pi whole.
  const u = await withSession()
  try {
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'A\u{1F603}B' }] } })}\n`, 'utf8')
    const cut = bytes.indexOf(Buffer.from('\u{1F603}', 'utf8')) + 2
    u.client.write(bytes.subarray(0, cut))
    await sleep(30)
    u.client.write(bytes.subarray(cut))
    for (let i = 0; i < 200 && !u.prompts.length; i += 1) await sleep(5)
    assert.deepEqual(u.prompts, [[{ type: 'text', text: 'A\u{1F603}B' }]])
  } finally { u.close() }
})

test('bridge: a relative or missing CREW_PI_BIN is refused before anything is spawned', async () => {
  const dir = scratchDir('acp-bridge-')
  const recordPath = join(dir, 'record.json')
  fakePi(dir)
  for (const bin of ['fake-pi.mjs', join(dir, 'absent-pi')]) {
    const run = runBridge({ CREW_PI_BIN: bin, FAKE_PI_RECORD: recordPath, HOME: dir })
    run.child.stdin.end()
    const exit = await run.exited
    assert.equal(exit.code, 2, `CREW_PI_BIN=${bin}`)
    assert.match(run.stderr, /CREW_PI_BIN/)
    assert.equal(existsSync(recordPath), false, 'nothing was spawned')
  }
})

test('bridge: pi exiting before its socket appears returns its status, never 0, and removes the socket dir', async () => {
  const dir = scratchDir('acp-bridge-')
  const recordPath = join(dir, 'record.json')
  const run = runBridge({ CREW_PI_BIN: fakePi(dir), FAKE_PI_RECORD: recordPath, FAKE_PI_MODE: 'exit-early', HOME: dir })
  try {
    const exit = await within(run.exited, 10000, 'hung')
    assert.notEqual(exit, 'hung', 'the bridge must not wait on a close that already fired')
    assert.equal(exit.code, 7)
    const rec = readRecord(recordPath)
    assert.equal(existsSync(dirname(rec.socketPath)), false)
    assert.match(run.stderr, /exited before its ACP socket appeared/)
  } finally { run.child.kill('SIGKILL') }
  // pi exiting 0 without ever serving ACP is still a failed startup.
  const zero = runBridge({ CREW_PI_BIN: fakePi(dir), FAKE_PI_RECORD: recordPath, FAKE_PI_MODE: 'exit-zero', HOME: dir })
  try {
    const exit = await within(zero.exited, 10000, 'hung')
    assert.notEqual(exit, 'hung')
    assert.equal(exit.code, 1, 'a startup that never served ACP must not exit 0')
  } finally { zero.child.kill('SIGKILL') }
})

test('bridge: what pi forked before exiting is torn down with its process group', async () => {
  const dir = scratchDir('acp-bridge-')
  const recordPath = join(dir, 'record.json')
  const run = runBridge({ CREW_PI_BIN: fakePi(dir), FAKE_PI_RECORD: recordPath, FAKE_PI_MODE: 'fork-exit', HOME: dir })
  let descendant = null
  try {
    const exit = await within(run.exited, 10000, 'hung')
    assert.notEqual(exit, 'hung')
    assert.equal(exit.code, 7)
    descendant = readRecord(recordPath)?.descendant
    assert.ok(Number.isSafeInteger(descendant))
    let alive = true
    for (let i = 0; i < 200 && alive; i += 1) { try { process.kill(descendant, 0); await sleep(10) } catch { alive = false } }
    assert.equal(alive, false, 'the process pi forked must not outlive the bridge')
  } finally { run.child.kill('SIGKILL'); if (descendant) { try { process.kill(descendant, 'SIGKILL') } catch {} } }
})

// A fake pi that hosts the REAL extension behind a stub ExtensionAPI with pi's
// (event, ctx) convention; a prompt runs one gated bash call and reports
// whether it was blocked.
function piHost(dir) {
  const path = join(dir, 'pi-host.mjs')
  writeFileSync(path, `#!${process.execPath}
import { writeFileSync } from 'node:fs'
const { default: extension } = await import(${JSON.stringify(pathToFileURL(SERVER).href)})
const handlers = new Map()
const ctx = { sessionManager: { getSessionId: () => 'host-session' }, abort() {}, isIdle: () => true }
const emit = async (type, fields = {}) => { let last; for (const fn of handlers.get(type) || []) last = await fn({ type, ...fields }, ctx); return last }
const pi = {
  on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
  sendUserMessage() {
    setTimeout(async () => {
      const verdict = await emit('tool_call', { toolCallId: 'call-e2e', toolName: 'bash', input: { command: 'echo hi' } })
      if (!verdict?.block) { await emit('tool_execution_start', { toolCallId: 'call-e2e', toolName: 'bash', args: {} }); await emit('tool_execution_end', { toolCallId: 'call-e2e', toolName: 'bash', result: {}, isError: false }) }
      await emit('message_update', { message: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: verdict?.block ? 'blocked' : 'ran' } })
      await emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 } }] })
      await emit('agent_before_settle', { outcome: 'completed' })
      await emit('agent_settled')
    }, 0)
  },
}
extension(pi)
writeFileSync(process.env.FAKE_PI_RECORD, JSON.stringify({ pid: process.pid }))
process.on('SIGTERM', async () => { await emit('session_shutdown', { reason: 'quit' }); process.exit(0) })
await emit('session_start', { reason: 'startup' })
setTimeout(() => process.exit(3), 60000).unref()
`)
  chmodSync(path, 0o755)
  return path
}

test('end to end: acp-client drives the bridge and the real extension through gated turns', () => {
  const dir = scratchDir('acp-e2e-')
  const recordPath = join(dir, 'record.json')
  const seatRoot = join(dir, 'acp')
  mkdirSync(seatRoot, { recursive: true })
  // Leave FIFO startup on real time; compress protocol waits only after start
  // so suite load cannot shrink the 10s startup budget to 500ms.
  let origin = null
  const chunks = []
  const asked = []
  const api = acpClient({
    launch: { bin: process.execPath, args: [BRIDGE], env: { CREW_PI_BIN: piHost(dir), FAKE_PI_RECORD: recordPath, HOME: dir } },
    dir: seatRoot, cwd: dir, role: 'builder',
    sinks: { agent_message_chunk: ({ update }) => chunks.push(update.content.text) },
    onPermission: ({ toolCall, options }) => { asked.push({ toolCallId: toolCall.toolCallId, kinds: options.map((o) => o.kind) }); return asked.length === 1 ? 'reject_once' : 'allow_once' },
    deps: { now: () => origin === null ? Date.now() : origin + (Date.now() - origin) * 20, seatCommandRoot: join(dir, 'seat-runtime') },
  })
  try {
    api.start()
    origin = Date.now()
    assert.equal(api.initialize().protocolVersion, ACP_PROTOCOL_VERSION)
    assert.equal(api.newSession(), 'host-session')
    const prompt = (text) => {
      const id = api.beginPrompt([{ type: 'text', text }])
      const deadline = Date.now() + 30000
      let result = null
      while (!result && Date.now() < deadline) {
        result = api.pollPrompt(id)
        if (!result) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
      assert.ok(result, `prompt ${text} timed out`)
      return result
    }
    const first = prompt('run it')
    assert.deepEqual(first, { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 3 }, refusal: null })
    const second = prompt('again')
    assert.equal(second.stopReason, 'end_turn')
    assert.deepEqual(asked, [
      { toolCallId: 'call-e2e', kinds: PERMISSION_OPTIONS.map((o) => o.kind) },
      { toolCallId: 'call-e2e', kinds: PERMISSION_OPTIONS.map((o) => o.kind) },
    ])
    assert.deepEqual(chunks, ['blocked', 'ran'], 'reject_once blocked the first bash call, allow_once let the second run')
  } finally {
    api.close()
    killRecorded(recordPath)
  }
})

test('a read-only Pi seat blocks a refused command with a reason naming its first non-read-only segment, before any ACP request', async () => {
  const base = scratchDir('acp-read-only-')
  const work = join(base, 'work')
  for (const dir of [join(work, 'child'), join(base, 'other'), join(work, 'nested', '.git'), join(work, 'bare')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(work, 'bare', 'HEAD'), 'ref: refs/heads/main\n')
  const h = await withSession({ env: { CREW_READ_ONLY: '1', CREW_READ_ONLY_ROOT: work } })
  try {
    const result = await h.emit('tool_call', bashCall('ro-1', 'git status && git reset --hard && rm -rf never'))
    assert.equal(result.block, true)
    assert.ok(result.reason.includes('git reset --hard'), result.reason)
    assert.ok(!result.reason.includes('rm -rf never'), result.reason)
    const assertRefused = async (segment, cause) => {
      const denied = await settle(h.emit('tool_call', bashCall(segment, `cat f; ${segment}; git push`)))
      assert.match(denied?.reason ?? '', cause, segment)
      assert.equal(denied.block, true)
      assert.ok(denied.reason.includes(JSON.stringify(segment)), denied.reason)
      assert.ok(!denied.reason.includes('git push'), denied.reason)
    }
    for (const dir of ['../other', 'missing', 'nested', 'bare']) {
      await assertRefused(`git -C ${dir} diff`, /git -C directory is outside the seat worktree, unverifiable, or in a nested repository/)
    }
    for (const program of ['sort', 'git cat-file -p', 'git -C child diff']) for (const arg of ['*.txt', '~', '#tag']) {
      await assertRefused(`${program} ${arg}`, /unquoted glob or word-leading tilde or hash/)
    }
    await h.flush()
    assert.equal(h.permissionRequests().length, 0)
    const safe = h.emit('tool_call', bashCall('ro-2', 'git status && git diff; cat *.txt | sort f; git -C child cat-file -p HEAD'))
    const req = await h.wait((f) => f.method === 'session/request_permission', 'permission request')
    h.answer(req, 'reject_once')
    assert.equal((await safe).reason, 'ACP permission rejected')
  } finally { h.close() }
})

test('a repo-writing Pi seat blocks a signal to a process it did not start with the reason, before any ACP request (#2379)', async () => {
  const root = process.pid
  const processTable = () => `1 0 1\n${root} 1 ${root}\n`
  const h = await withSession({ env: { CREW_READ_ONLY: '0', CREW_SEAT_PID: String(root) } })
  const guidance = 'refused: this command may signal a process your own commands did not start, or the gate could not check who started it. Stop only processes your own commands started, by a pid you can read.'
  const cases = [
    ["rg -n 'foo' crew/{*checks*,loop.mjs}"],
    [`d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; echo ok`],
    ["nohup sh -c 'cargo check; echo $?' > /tmp/x.log 2>&1 &"],
    ['bin=$(ls target/debug/it-*); "$bin" --list'],
    ['env "$k" -0 1'], ['sh -c "$cmd"'], ['ls *.mjs'],
    ['echo before; "$k" -0 1; grep kill after', '"$k" -0 1'],
    ['/bin/k?ll 1', '/bin/k?ll 1'], ['/bin/k[i]ll 1', '/bin/k[i]ll 1'],
    ['echo before; kill 1; echo after', 'kill 1'],
    ['pkill -f nextest', 'pkill -f nextest'], ['killall cargo', 'killall cargo'],
    ["sh -c 'echo before; kill 1; echo after'", 'kill 1'],
    ["nohup sh -c 'kill 1'", "nohup sh -c 'kill 1'"],
    ['printf 1 | xargs kill', 'xargs kill'],
    ["env sh -c 'kill 1'", "env sh -c 'kill 1'"],
    ["trap 'kill 1' EXIT", "trap 'kill 1' EXIT"],
  ]
  try {
    for (const [command, segment] of cases) {
      const reason = segment === undefined ? null : `Refused segment: ${JSON.stringify(segment)}. ${guidance}`
      const node = signalCommandResult(command, { root, processTable, refuseNested: true })
      assert.deepEqual(node, { allowed: segment === undefined, reason }, command)
      const count = h.permissionRequests().length
      const pending = h.emit('tool_call', bashCall(command, command))
      const first = await Promise.race([
        pending.then((result) => ({ result })),
        h.wait((f) => f.method === 'session/request_permission' && f.params.toolCall.toolCallId === command, 'permission request', 500)
          .then((request) => ({ request }), () => ({ timedOut: true })),
      ])
      if (node.allowed) {
        assert.ok(first.request, `Pi did not request permission: ${command} (${JSON.stringify(first)})`)
        h.answer(first.request, 'reject_once')
        assert.deepEqual(await settle(pending), { block: true, reason: 'ACP permission rejected' }, command)
      } else {
        assert.deepEqual(first, { result: { block: true, reason: node.reason } }, command)
        await h.flush()
        assert.equal(h.permissionRequests().length, count, command)
      }
    }
  } finally { h.close() }
})
