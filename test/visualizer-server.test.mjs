import { EventEmitter } from 'node:events'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, mkdtempSync, realpathSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { connect } from 'node:net'
import { createServer } from 'node:http'
import { spawn, spawn as spawnProcess, spawnSync } from 'node:child_process'
import { pluginWriteMode, pluginWriteTargetMode, sameOrigin, hostGuard, ROUTE_PARAMS, ServerUsageError, startServer as startVisualizerServer, writeGuard } from '../visualizer/server/server.mjs'
import { createJournalSource } from '../visualizer/server/journal-source.mjs'
import * as webApi from '../visualizer/web/src/lib/api.js'
import { git, ROOT, rawRequest, scratchDir } from './helpers.mjs'
import { createCrewBridge } from '../visualizer/server/crew-bridge.mjs'
const children = new Set()
after(() => { for (const child of children) { try { child.kill('SIGKILL') } catch {} } })
async function json(base, path, options) {
  const response = await fetch(`${base}${path}`, options)
  const text = await response.text()
  return { status: response.status, body: text, json: JSON.parse(text), allow: response.headers.get('allow') }
}
function announce(child) {
  return new Promise((resolve, reject) => {
    let output = '', error = ''
    const timer = setTimeout(() => reject(new Error(`server did not announce a port: ${error}`)), 10000)
    child.stdout.on('data', (chunk) => {
      output += chunk
      for (const line of output.split('\n')) {
        try { const value = JSON.parse(line); if (value.listening) { clearTimeout(timer); resolve(`http://127.0.0.1:${value.port}`); return } } catch {}
      }
    })
    child.stderr.on('data', (chunk) => { error += chunk })
    child.once('exit', (code) => { children.delete(child); clearTimeout(timer); reject(new Error(`server exited ${code}: ${error}`)) })
  })
}
function announceDetails(child) {
  return new Promise((resolve, reject) => {
    let output = '', error = ''
    const timer = setTimeout(() => reject(new Error(`server did not announce a port: ${error}`)), 10000)
    child.stdout.on('data', (chunk) => {
      output += chunk
      for (const line of output.split('\n')) {
        try { const value = JSON.parse(line); if (value.listening) { clearTimeout(timer); resolve(value); return } } catch {}
      }
    })
    child.stderr.on('data', (chunk) => { error += chunk })
    child.once('exit', (code) => { children.delete(child); clearTimeout(timer); reject(new Error(`server exited ${code}: ${error}`)) })
  })
}
const SERVER_SCRIPT = join(ROOT, 'visualizer', 'server', 'server.mjs')

test('RO1 installed plugins and paths without git are read only', () => {
  // MUTATION: invert the no-.git decision; this fake no-git checkout must refuse.
  const root = '/tmp/work', home = '/tmp/home'
  assert.deepEqual(pluginWriteMode({ pluginRoot:root, home, existsSync:() => false, realpathSync:(path) => path }), {
    writable:false, reason:'installed-plugin-read-only', basis:'no-git-work-tree', plugin_root:root,
  })
  assert.deepEqual(pluginWriteMode({ pluginRoot:`${home}/.claude/plugins/cache/pkg`, home, existsSync:() => true, realpathSync:(path) => path }), {
    writable:false, reason:'installed-plugin-read-only', basis:'under-claude-plugins-dir', plugin_root:`${home}/.claude/plugins/cache/pkg`,
  })
})
function runServerCli(args, opts = {}) {
  return spawnSync(process.execPath, [SERVER_SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', ...opts })
}
function startServer(ledgerDb, triageDb, crewRoot, rosterPath, environment = null) {
  // The ledger, triage, roster and ladder flags are gone with the old path; the leading arguments are accepted and ignored.
  const args = [SERVER_SCRIPT, '--port', '0']
  if (crewRoot) args.push('--crew-root', crewRoot)
  const child = spawnProcess(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DEVTEAM_GITHUB_API_URL: TEST_GITHUB_API_URL, ...(environment || {}) } })
  children.add(child)
  return announce(child).then((base) => ({ child, base }))
}
async function stopServer(child) {
  child.kill('SIGTERM')
  await new Promise((resolve) => child.once('exit', resolve))
}
async function startInProcess(feed, options = {}) {
  const handles = startVisualizerServer({ port: 0, host: '127.0.0.1', feed, checkout: ROOT, ...options, env: { ...process.env, DEVTEAM_GITHUB_API_URL: TEST_GITHUB_API_URL, ...(options.env || {}) } })
  await new Promise((resolve, reject) => {
    handles.server.once('error', reject)
    handles.server.once('listening', resolve)
  })
  return { ...handles, base: `http://127.0.0.1:${handles.server.address().port}` }
}
async function stopInProcess(server) {
  const target = server?.server ?? server
  if (target?.listening) {
    target.closeIdleConnections?.()
    target.closeAllConnections?.()
    await new Promise((resolve) => target.close(resolve))
  }
}
function rawStatus(response) {
  return Number((response.text.match(/^HTTP\/1\.1 (\d{3})/) || [])[1] || 0)
}
function fixture(path, { filler = 0 } = {}) {
  const ledger = openLedger({ dbPath: path })
  const done = 'test-done-0000-0000-000000000001'
  const live = 'test-live-0000-0000-000000000002'
  const pane = 'test-pane-0000-0000-000000000003'
  ledger.startSession({ adw_id: done, repo_slug: 'repo', task_slug: 'finished' })
  ledger.recordRunConfiguration({
    adw_id: done, schema_version: 1,
    task_profile: 'implementation', task_profile_source: 'explicit',
    requested_execution: null, effective_execution: 'full', execution_source: 'profile_recommendation',
    requested_assurance: 'standard', effective_assurance: 'standard', assurance_source: 'explicit',
    legacy_variant: null, legacy_tier: 'build',
  })
  for (const [seq, name] of ['plan', 'build', 'review'].entries()) { ledger.startPhase({ adw_id: done, seq: seq + 1, name }); ledger.endPhase({ adw_id: done, seq: seq + 1, status: 'ok' }) }
  ledger.recordEvent({ adw_id: done, type: 'agent_start', phase_id: 1, payload: { role: 'planner', dispatch_id: 'd1' } })
  ledger.recordEvent({ adw_id: done, type: 'agent_end', phase_id: 1, payload: { role: 'planner', dispatch_id: 'd1', outcome: 'done' } })
  ledger.recordEvent({ adw_id: done, type: 'agent_start', phase_id: 2, payload: { role: 'builder', dispatch_id: 'd2' } })
  ledger.recordEvent({ adw_id: done, type: 'agent_end', phase_id: 2, payload: { role: 'builder', dispatch_id: 'd2', outcome: 'done' } })
  for (let i = 0; i < filler; i += 1) ledger.recordEvent({ adw_id: done, type: 'log', payload: { level: 'info', message: `filler ${i}` } })
  for (const [index, claudeSessionId] of ['claude-done-1', 'claude-done-2'].entries()) {
    const dispatchId = `agent-done-${index + 1}`
    ledger.startAgentSession({ adw_id: done, dispatch_id: dispatchId, role: 'builder', model: 'test-model', claude_session_id: claudeSessionId, transcript_path: `/tmp/${claudeSessionId}.jsonl` })
    ledger.endAgentSession({ adw_id: done, claude_session_id: claudeSessionId, context_tokens: 100, context_window: 200, raw_read_tokens: 20, raw_written_tokens: 10,
      billed_input_tokens: index === 0 ? 10 : 5, billed_output_tokens: index === 0 ? 4 : 6,
      billed_cache_write_tokens: index === 0 ? 2 : 3, billed_cache_read_tokens: index === 0 ? 1 : 7 })
  }
  ledger.recordGateDiscrimination({ adw_id: done, phase_id: 3, gate_generation: 1, verdict: 'failed', checks_total: 2, checks_failed: 2, checks_errored: 0, created_at: '2024-01-01T00:00:01.000Z' })
  ledger.recordGateDiscrimination({ adw_id: done, phase_id: 3, gate_generation: 2, verdict: 'proven', checks_total: 2, checks_failed: 0, checks_errored: 0, created_at: '2024-01-01T00:00:02.000Z' })
  ledger.recordReviewOutcome({ adw_id: done, phase_id: 3, dispatch_id: 'd1', role: 'reviewer', verdict: 'changes-needed', must_fix: 1, should_fix: 2, consider: 0, created_at: '2024-01-01T00:00:03.000Z' })
  ledger.recordReviewOutcome({ adw_id: done, phase_id: 3, dispatch_id: 'd2', role: 'reviewer', verdict: 'pass', must_fix: 0, should_fix: 0, consider: 0, created_at: '2024-01-01T00:00:04.000Z' })
  ledger.recordAcceptDecision({ adw_id: done, phase_id: 3, where_at: 'review-exhausted', outcome: 'accepted', findings_total: 2, residual_count: 1, refuted_count: 1, cosmetic_count: 0, unverified_count: 0, invalid_reasons: '', created_at: '2024-01-01T00:00:05.000Z' })
  ledger.recordAcceptDecision({ adw_id: done, phase_id: 3, where_at: 'review-exhausted', outcome: 'escalated', findings_total: 2, residual_count: 1, refuted_count: 1, cosmetic_count: 0, unverified_count: 0, invalid_reasons: 'f1: unresolved', created_at: '2024-01-01T00:00:06.000Z' })
  const recentFailure = new Date(Date.now() - 3600e3).toISOString()
  ledger.recordCellFailure({ provider: 'anthropic', model_id: 'viz-cell-a', agent: 'claude', effort: 'high', role: 'planner', kind: 'boot-refusal', adw_id: null, created_at: recentFailure })
  ledger.recordCellFailure({ provider: 'anthropic', model_id: 'viz-cell-a', agent: 'claude', effort: 'high', role: 'planner', kind: 'timeout', adw_id: done, created_at: recentFailure })
  ledger.recordCellFailure({ provider: 'anthropic', model_id: 'viz-cell-a', agent: 'claude', effort: 'high', role: 'builder', kind: 'seat-died', adw_id: done, created_at: new Date(Date.now() - 30 * 24 * 3600e3).toISOString() })
  ledger.recordCellFailure({ provider: 'openai', model_id: 'viz-cell-b', agent: 'pi', effort: 'max', role: 'reviewer', kind: 'no-envelope', adw_id: null, created_at: recentFailure })
  ledger.endSession({ adw_id: done, status: 'ok' })
  ledger.startSession({ adw_id: live, repo_slug: 'repo', task_slug: 'live' })
  ledger.startPhase({ adw_id: live, seq: 1, name: 'plan' })
  ledger.recordEvent({ adw_id: live, type: 'agent_start', payload: { role: 'planner', dispatch_id: 'l1' } })
  ledger.startSession({ adw_id: pane, repo_slug: 'repo', task_slug: 'pane', started_at: new Date(Date.now() - 2 * 3600e3).toISOString() })
  ledger.endSession({ adw_id: pane, status: 'aborted', ended_at: new Date(Date.now() - 3600e3).toISOString() })
  ledger.close()
  return { done, live, pane }
}

test('raw request targets are refused without killing the visualizer', async () => {
  const dir = scratchDir('visualizer-raw-target-'), plugin = join(dir, 'plugin')
  let child
  try {
    mkdirSync(plugin)
    for (const path of ['crew', 'hooks', 'package.json', 'visualizer/server', 'visualizer/shared', 'visualizer/coding-agents.json']) {
      cpSync(join(ROOT, path), join(plugin, path), { recursive: true })
    }
    git(plugin, 'init', '-q')
    git(plugin, '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'server loaded')
    const loaded = git(plugin, 'rev-parse', 'HEAD').trim()
    child = spawnProcess(process.execPath, [join(plugin, 'visualizer/server/server.mjs'), '--port', '0', '--crew-root', dir, '--checkout', dir], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(child)
    const base = await announce(child)
    git(plugin, '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'checkout changed')
    const current = git(plugin, 'rev-parse', 'HEAD').trim()
    const { host, port } = new URL(base)
    for (const target of ['//', '///', '//?x=1']) {
      const hostile = await rawRequest({ port: Number(port), requestLine: `GET ${target} HTTP/1.1`, headers: [`Host: ${host}`, 'connection: close'] })
      assert.equal(rawStatus(hostile), 400)
    }
    const after = await json(base, '/api/health')
    assert.equal(after.status, 200)
    assert.equal(child.exitCode, null)
    assert.deepEqual([after.json.loaded_commit, after.json.current_commit], [loaded, current])
  } finally {
    if (child?.exitCode === null && child.signalCode === null) await stopServer(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

const WRITE_ROUTES = [
  { path: '/api/agents/propose', body: JSON.stringify({ role: 'builder', field: 'model', value: 'example/model' }) },
]

test('state-writing routes refuse CORS simple requests before reading the body', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visualizer-cors-simple-'))
  const checkout = join(dir, 'checkout')
  mkdirSync(checkout, { recursive: true })
  let server
  try {
    server = await startServer(join(dir, 'ledger.db'), join(dir, 'visualizer.db'), null, null, { DEVTEAM_VIZ_CHECKOUT: checkout })
    const port = Number(new URL(server.base).port)
    for (const route of WRITE_ROUTES) {
      const response = await rawRequest({
        port,
        requestLine: `POST ${route.path} HTTP/1.1`,
        headers: [`Host: 127.0.0.1:${port}`, 'content-type: text/plain;charset=UTF-8', 'Origin: https://evil.example', `content-length: ${Buffer.byteLength(route.body)}`, 'connection: close'],
        body: route.body,
      })
      assert.equal(rawStatus(response), 415)
    }
    assert.equal(existsSync(join(checkout, '.factory', 'STOP')), false)
  } finally {
    if (server) await stopServer(server.child)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the visualizer CLI announces a port through a symlinked repository path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visualizer-symlink-'))
  const link = join(dir, 'repo-link')
  const checkout = join(dir, 'checkout')
  mkdirSync(checkout, { recursive: true })
  symlinkSync(ROOT, link)
  const child = spawnProcess(process.execPath, [join(link, 'visualizer/server/server.mjs'), '--port', '0', '--checkout', checkout], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  try {
    const base = await announce(child)
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(child.exitCode, null)
  } finally {
    if (child.exitCode === null) await stopServer(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('viz-cli-unknown-flag-refusal — an unknown flag or a bad flag value refuses with exit 2 and never leaks a stack', () => {
  const cases = [
    { args: ['--port', '0', '--bogus', 'zzz'], error: /unknown flag --bogus/ },
    { args: ['--port', 'definitely-not-a-port'], error: /--port must be an integer/ },
    { args: ['--port', '70000'], error: /--port must be an integer/ },
    { args: ['--host'], error: /--host requires a value/ },
    { args: ['4488'], error: /unexpected argument 4488/ },
  ]
  for (const { args, error } of cases) {
    const result = runServerCli(args)
    assert.equal(result.status, 2, result.stderr || result.error?.message)
    assert.match(result.stderr, error)
    assert.doesNotMatch(result.stderr, /RangeError|ERR_SOCKET_BAD_PORT/)
    assert.doesNotMatch(result.stdout, /"listening":true/)
  }
})

test('viz-port-env-door — DEVTEAM_VIZ_PORT=0 binds an ephemeral port and an absent value keeps 4488', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visualizer-port-env-'))
  const ledgerDb = join(dir, 'ledger.db')
  let child
  try {
    child = spawnProcess(process.execPath, [SERVER_SCRIPT], { cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DEVTEAM_VIZ_PORT: '0', DEVTEAM_LEDGER_DB: ledgerDb },
    })
    children.add(child)
    const announced = await announceDetails(child)
    assert.equal(announced.listening, true)
    assert.ok(Number.isInteger(announced.port) && announced.port > 0)
    assert.notEqual(announced.port, 4488)
    await stopServer(child); child = null

    const env = { ...process.env }
    delete env.DEVTEAM_VIZ_PORT
    const script = `import(${JSON.stringify(new URL('../visualizer/server/server.mjs', import.meta.url).href)}).then((m) => process.stdout.write(String(m.parseCliArgs([]).port)))`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8', env, timeout: 20000, killSignal: 'SIGKILL' })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    assert.equal(result.stdout.trim(), '4488')
  } finally {
    if (child) await stopServer(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('static responses refuse symlinks that leave web/dist', async () => {
  const dir = scratchDir('visualizer-static-outside-')
  const outside = join(dir, 'outside.txt')
  const dist = join(ROOT, 'visualizer', 'web', 'dist')
  const madeDist = !existsSync(dist)
  const leakPath = join(dist, `b288-symlink-${process.pid}-${Date.now()}.txt`)
  writeFileSync(outside, 'B288-SYMLINK-ESCAPED-CONTENT')
  let child, base
  if (madeDist) mkdirSync(dist, { recursive: true })
  try {
    symlinkSync(outside, leakPath);
    ({ child, base } = await startServer(join(dir, 'ledger.db'), join(dir, 'visualizer.db')))
    const response = await fetch(`${base}/${leakPath.slice(dist.length + 1)}`)
    const text = await response.text()
    assert.equal(response.status, 404)
    assert.doesNotMatch(text, /B288-SYMLINK-ESCAPED-CONTENT/)
  } finally {
    if (child) await stopServer(child)
    rmSync(leakPath, { force: true })
    if (madeDist) rmSync(dist, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

const TEST_GITHUB_API_URL = process.env.TEST_GITHUB_API_URL || 'fixture-invalid://github'
// MUTATION: add a `pluginWriteRefusal` 409 to the propose, stage or compose route; proposals write
// nothing, so an installed plugin must still answer 200 there and this test reddens.
test('RO1 link-mode install target refuses writes', () => {
  const home = '/tmp/link-home'
  const cache = join(home, '.claude', 'plugins', 'cache')
  const dirs = new Map([[cache, ['m']], [join(cache, 'm'), ['p']], [join(cache, 'm', 'p'), ['1.0.0']], [join(cache, 'm', 'p', '1.0.0'), ['.claude-plugin-link']]])
  const marker = JSON.stringify({target: '/tmp/checkout'})
  const fakeReaddir = (p) => { if (dirs.has(p)) return dirs.get(p); const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err }
  const fakeRead = (p) => { if (String(p).endsWith('.claude-plugin-link')) return marker; throw new Error('ENOENT ' + p) }
  const fakeExists = () => true
  const fakeRealpath = (p) => p
  assert.deepEqual(pluginWriteMode({pluginRoot: '/tmp/checkout', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead}), {
    writable: false, reason: 'installed-plugin-read-only', basis: 'link-mode-install-target', plugin_root: '/tmp/checkout'
  })
})

test('RO1 filesystem root link target refuses writes', () => {
  const home = '/tmp/root-home'
  const cache = join(home, '.claude', 'plugins', 'cache')
  const dirs = new Map([[cache, ['m']], [join(cache, 'm'), ['p']], [join(cache, 'm', 'p'), ['1.0.0']], [join(cache, 'm', 'p', '1.0.0'), ['.claude-plugin-link']]])
  const marker = JSON.stringify({target: '/'})
  const fakeReaddir = (p) => { if (dirs.has(p)) return dirs.get(p); const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err }
  const fakeRead = (p) => { if (String(p).endsWith('.claude-plugin-link')) return marker; throw new Error('ENOENT ' + p) }
  const fakeExists = () => true
  const fakeRealpath = (p) => p
  assert.deepEqual(pluginWriteMode({pluginRoot: '/tmp/checkout', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead}), {
    writable: false, reason: 'installed-plugin-read-only', basis: 'link-mode-install-target', plugin_root: '/tmp/checkout'
  })
})

test('RO1 malformed link marker fails closed', () => {
  const home = '/tmp/malformed-home'
  const cache = join(home, '.claude', 'plugins', 'cache')
  const dirs = new Map([[cache, ['m']], [join(cache, 'm'), ['p']], [join(cache, 'm', 'p'), ['1.0.0']], [join(cache, 'm', 'p', '1.0.0'), ['.claude-plugin-link']]])
  const marker = '{bad json'
  const fakeReaddir = (p) => { if (dirs.has(p)) return dirs.get(p); const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err }
  const fakeRead = (p) => { if (String(p).endsWith('.claude-plugin-link')) return marker; throw new Error('ENOENT ' + p) }
  const fakeExists = () => true
  const fakeRealpath = (p) => p
  assert.deepEqual(pluginWriteMode({pluginRoot: '/tmp/checkout', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead}), {
    writable: false, reason: 'installed-plugin-read-only', basis: 'link-mode-marker-unreadable', plugin_root: '/tmp/checkout'
  })
})

test('pluginWriteTargetMode refuses plugin cache and link targets', () => {
  const home = '/tmp/target-home'
  const cache = join(home, '.claude', 'plugins', 'cache')
  const dirs = new Map([[cache, ['m']], [join(cache, 'm'), ['p']], [join(cache, 'm', 'p'), ['1.0.0']], [join(cache, 'm', 'p', '1.0.0'), ['.claude-plugin-link']]])
  const marker = JSON.stringify({target: '/tmp/link-target'})
  const fakeReaddir = (p) => { if (dirs.has(p)) return dirs.get(p); const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err }
  const fakeRead = (p) => { if (String(p).endsWith('.claude-plugin-link')) return marker; throw new Error('ENOENT ' + p) }
  const fakeExists = () => true
  const fakeRealpath = (p) => p
  const cached = pluginWriteTargetMode({target: join(home, '.claude', 'plugins', 'cache', 'm', 'p', '1.0.0', '.env.local'), home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead})
  assert.equal(cached.writable, false)
  assert.equal(cached.basis, 'under-claude-plugins-dir')
  const linked = pluginWriteTargetMode({target: '/tmp/link-target/crew/roster.json', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead})
  assert.equal(linked.writable, false)
  assert.equal(linked.basis, 'link-mode-install-target')
  const ordinary = pluginWriteTargetMode({target: '/tmp/ordinary-checkout/crew/roster.json', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: fakeRead})
  assert.equal(ordinary.writable, true)
  assert.equal(ordinary.basis, null)
  const badMarker = '{bad json'
  const badRead = (p) => { if (String(p).endsWith('.claude-plugin-link')) return badMarker; throw new Error('ENOENT ' + p) }
  const malformed = pluginWriteTargetMode({target: '/tmp/ordinary-checkout/crew/roster.json', home, existsSync: fakeExists, realpathSync: fakeRealpath, readdirSync: fakeReaddir, readFileSync: badRead})
  assert.equal(malformed.writable, false)
  assert.equal(malformed.basis, 'link-mode-marker-unreadable')
  const symlinkRealpath = (p) => { if (p === '/tmp/checkout') return join(home, '.claude', 'plugins', 'store'); if (String(p).startsWith('/tmp/checkout/')) return String(p).replace('/tmp/checkout', join(home, '.claude', 'plugins', 'store')); return p }
  const emptyReaddir = (p) => { const err = new Error('ENOENT ' + p); err.code = 'ENOENT'; throw err }
  const emptyRead = (p) => { throw new Error('ENOENT ' + p) }
  const symlinked = pluginWriteTargetMode({target: '/tmp/checkout/crew/roster.json', home, existsSync: fakeExists, realpathSync: symlinkRealpath, readdirSync: emptyReaddir, readFileSync: emptyRead})
  assert.equal(symlinked.writable, false)
  assert.equal(symlinked.basis, 'under-claude-plugins-dir')
})

test('writeGuard treats the implicit HTTP port as 80, not a wildcard', () => {
  const bare80 = writeGuard({headers: {'content-type': 'application/json', host: 'localhost'}, socket: {localPort: 80, remoteAddress: '127.0.0.1'}})
  assert.equal(bare80, null)
  const explicit80 = writeGuard({headers: {'content-type': 'application/json', host: 'localhost:80'}, socket: {localPort: 80, remoteAddress: '127.0.0.1'}})
  assert.equal(explicit80, null)
  const wrongExplicit = writeGuard({headers: {'content-type': 'application/json', host: 'localhost:8080'}, socket: {localPort: 80, remoteAddress: '127.0.0.1'}})
  assert.equal(wrongExplicit.status, 403)
  assert.equal(wrongExplicit.error, 'write host refused: localhost:8080')
  const bareNon80 = writeGuard({headers: {'content-type': 'application/json', host: 'localhost'}, socket: {localPort: 4488, remoteAddress: '127.0.0.1'}})
  assert.equal(bareNon80.status, 403)
  assert.equal(bareNon80.error, 'write host refused: localhost')
  assert.equal(sameOrigin('http://localhost', 'localhost'), true)
  const sameOriginPair = writeGuard({headers: {'content-type': 'application/json', host: 'localhost', origin: 'http://localhost'}, socket: {localPort: 80, remoteAddress: '127.0.0.1'}})
  assert.equal(sameOriginPair, null)
})

test('VL6 writeGuard refuses non-loopback peers and admits loopback spellings', () => {
  const req = (remoteAddress, host = '127.0.0.1:4488') => ({ headers: { 'content-type': 'application/json', host }, socket: { localPort: 4488, ...(remoteAddress === undefined ? {} : { remoteAddress }) } })
  const lan = writeGuard(req('192.168.1.9'))
  assert.equal(lan.status, 403)
  assert.match(String(lan.error), /peer/)
  assert.equal(String(lan.error).includes('192.168.1.9'), true)
  assert.equal(writeGuard(req(undefined)).status, 403)
  assert.equal(writeGuard(req('not-an-ip')).status, 403)
  for (const [addr, host] of [['127.0.0.1', '127.0.0.1:4488'], ['127.5.6.7', '127.0.0.1:4488'], ['::1', '[::1]:4488'], ['::ffff:127.0.0.1', '127.0.0.1:4488']]) {
    assert.equal(writeGuard(req(addr, host)), null)
  }
})

test('GR2 host guard accepts loopback on the matching port', () => {
  // MUTATION GR2: removing loopback membership accepts evil.example on the matching port.
  const accepted = ['127.0.0.1:4488', 'localhost:4488', '[::1]:4488']
  for (const host of accepted) {
    assert.equal(hostGuard({ headers: { host }, socket: { localPort: 4488 } }, 'read'), null, host)
  }
  const refused = [
    ['evil.example:4488', 4488],
    ['localhost:9999', 4488],
    [undefined, 4488],
    ['', 4488],
    ['a:b:c', 4488],
    ['localhost', 4488],
  ]
  for (const [host, localPort] of refused) {
    const actual = hostGuard({ headers: { host }, socket: { localPort } }, 'read')
    assert.deepEqual(actual, { status: 403, error: `read host refused: ${host}` }, String(host))
  }
  assert.equal(hostGuard({ headers: { host: 'localhost' }, socket: { localPort: 80 } }, 'read'), null)
})

test('GR3 API HEAD requests enforce the host guard without bodies', async () => {
  // MUTATION GR3: bypassing the shared guard for HEAD lets a hostile HEAD request escape.
  const dir = scratchDir('visualizer-api-host-head-')
  let server
  try {
    server = await startServer(join(dir, 'ledger.db'), join(dir, 'visualizer.db'))
    const port = Number(new URL(server.base).port)
    const hostile = await rawRequest({ port, requestLine: 'HEAD /api/journal HTTP/1.1', headers: [`Host: evil.example:${port}`, 'connection: close'] })
    assert.equal(rawStatus(hostile), 403)
    assert.equal(hostile.text.split('\r\n\r\n', 2)[1] || '', '')

    const legitimate = await rawRequest({ port, requestLine: 'HEAD /api/journal HTTP/1.1', headers: [`Host: 127.0.0.1:${port}`, 'connection: close'] })
    assert.notEqual(rawStatus(legitimate), 403)
    assert.equal(legitimate.text.split('\r\n\r\n', 2)[1] || '', '')

    const asset = await rawRequest({ port, requestLine: 'GET /not-a-real-asset HTTP/1.1', headers: [`Host: evil.example:${port}`, 'connection: close'] })
    assert.notEqual(rawStatus(asset), 403)
  } finally {
    if (server) await stopServer(server.child)
  }
})

// MUTATION LH1: disable IPv4 interface equality on the normalization return.
test('LH1 read host guard follows current IPv4 interfaces', () => {
  let calls = 0
  let address = '192.0.2.23'
  const source = () => { calls++; return { ethernet: [{ address, family: 'IPv4' }], inactive: undefined } }
  const before = hostGuard({ headers: { host: '192.0.2.23:4488' }, socket: { localPort: 4488 } }, 'read', source)
  address = '192.0.2.24'
  const old = hostGuard({ headers: { host: '192.0.2.23:4488' }, socket: { localPort: 4488 } }, 'read', source)
  const current = hostGuard({ headers: { host: '192.0.2.24:4488' }, socket: { localPort: 4488 } }, 'read', source)
  assert.deepEqual([before, old, current], [null, { status: 403, error: 'read host refused: 192.0.2.23:4488' }, null])
  assert.equal(calls, 3)
})

// MUTATION LH3: neutralize the final refusal decision across the complete matrix.
test('LH3 read host guard refuses foreign malformed or unavailable interfaces', () => {
  const source = () => ({ ethernet: [{ address: '192.0.2.23' }, { address: '2001:db8::23' }] })
  const hosts = [
    '192.0.2.99:4488', '[2001:db8::99]:4488',
    '192.0.2.23:9999', '[2001:db8::23]:9999', '192.0.2.23',
    'mac.local:4488', 'evil.example:4488',
    '0xc0000217:4488', '3221226007:4488',
    'user@192.0.2.23:4488', '192.0.2.23:4488/path',
  ]
  const refusal = host => ({ status: 403, error: `read host refused: ${host}` })
  const actual = hosts.map(host => hostGuard({ headers: { host }, socket: { localPort: 4488 } }, 'read', source))
  const expected = hosts.map(refusal)
  for (const source of [() => ({}), () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }]) {
    actual.push(hostGuard({ headers: { host: '192.0.2.23:4488' }, socket: { localPort: 4488 } }, 'read', source))
    expected.push(refusal('192.0.2.23:4488'))
  }
  assert.deepEqual(actual, expected)
})

const DROPPED_ROUTES = ['/api/agents', '/api/returns', '/api/roster', '/api/roster/pick', '/api/roster/propose', '/api/roster/agent/propose', '/api/roster/ladder', '/api/roster/ladder/stage', '/api/roster/ladder/compose', '/api/roster/ladder/apply',
  '/api/workflows', '/api/workflows/propose', '/api/workflows/editor', '/api/workflows/save', '/api/workflows/library', '/api/workflows/preview', '/api/prepared-tasks', '/api/assurances', '/api/assurances/preview', '/api/assurances/propose',
  '/api/model-catalog', '/api/model-catalog/key', '/api/skills/propose', '/api/prompts/propose', '/api/prompt-library', '/api/prompt-library/preview', '/api/prompt-library/save', '/api/cell-health', '/api/run-set', '/api/intake', '/api/intake/brake', '/api/seat-teardowns', '/api/cell-attribution', '/api/triage', '/api/events', '/api/harness-settings']

function leanLane(crewRoot, id, rows = [{ event: 'run-start', at: Date.now() }, { event: 'stage-start', stage: 'plan' }]) {
  const laneDir = join(crewRoot, `dt-${id}`, id)
  mkdirSync(join(laneDir, 'task'), { recursive: true })
  writeFileSync(join(laneDir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' }, builder: { agent: 'pi' } } }))
  writeFileSync(join(laneDir, 'task', 'lean.json'), JSON.stringify({ id, tier: 'build' }))
  const journal = join(laneDir, 'task', 'journal.jsonl')
  writeFileSync(journal, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return journal
}

// MUTATION: re-add '/api/prompts/propose': [] to ROUTE_PARAMS
test('route tombstones: every removed server.mjs route is unregistered and has no handler', async () => {
  for (const route of DROPPED_ROUTES) assert.equal(Object.hasOwn(ROUTE_PARAMS, route), false, `${route} must not be in ROUTE_PARAMS`)
  for (const name of ['model-catalog.mjs', 'openrouter-catalog.mjs', 'model-directory.mjs', 'local-env.mjs']) assert.equal(existsSync(join(ROOT, 'visualizer/server', name)), false, name)
  for (const route of ['/api/sessions', '/api/journal', '/api/seat-sessions', '/api/agents/propose', '/api/agent-library', '/api/skill-library', '/api/health', '/api/plugin-write-mode']) assert.ok(Object.hasOwn(ROUTE_PARAMS, route), `${route} stays`)
  const crewRoot = scratchDir('visualizer-dropped-routes-')
  let started
  try {
    started = await startInProcess({}, { crewRoot })
    const returnsWithIdentity = await json(started.base, '/api/returns?repo_slug=repo&task_slug=task&adw_id=old')
    assert.equal(returnsWithIdentity.status, 404)
    for (const route of DROPPED_ROUTES) {
      const get = await json(started.base, route)
      assert.equal(get.status, 404, `GET ${route}`)
      const post = await json(started.base, route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      assert.equal(post.status, 405, `POST ${route}`)
      assert.equal(post.allow, 'GET', `POST ${route} allow`)
    }
    const health = await json(started.base, '/api/health')
    assert.doesNotMatch(health.json.writes.join('\n'), /harness/i)
    const page = readFileSync(join(ROOT, 'visualizer/web/src/lib/AgentsPage.svelte'), 'utf8')
    assert.doesNotMatch(page, /Save harness settings|harness-form|saveHarness/)
  } finally {
    await stopInProcess(started?.server)
    rmSync(crewRoot, { recursive: true, force: true })
  }
})

test('/api/sessions validates and canonicalises its optional window', async () => {
  let started
  try {
    started = await startInProcess({}, { crew: { call: async (_method, filters) => ({ runs: [{ adw_id: 'lean:w', filters }], sources: {}, degraded: false }), listen: () => () => {}, outage: async () => null } })
    const ok = await json(started.base, '/api/sessions?since=2026-01-01T00:00:00%2B01:00&until=')
    assert.equal(ok.status, 200)
    assert.equal(ok.json.runs[0].filters.since, '2025-12-31T23:00:00.000Z')
    assert.equal((await json(started.base, '/api/sessions?since=2026')).status, 400)
    assert.equal((await json(started.base, '/api/sessions?since=2026-02-01T00:00:00.000Z&until=2026-01-01T00:00:00.000Z')).status, 400)
    assert.equal((await json(started.base, '/api/sessions?bogus=1')).status, 400)
  } finally {
    await stopInProcess(started?.server)
  }
})

test('reports a missing, dead or unreadable crew binary without reusing live data', async (t) => {
  const dir = realpathSync(scratchDir('visualizer-outage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A stand-in binary: `body` handles each request line.
  const fake = (name, body) => {
    const path = join(dir, name)
    writeFileSync(path, `#!${process.execPath}\nconst reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\\n')\nconst empty = { runs: [], sources: { lean: { readable: true, absent: null, runs: 0 } }, degraded: false }\nrequire('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { const { id, method } = JSON.parse(line)\n${body} })\n`, { mode: 0o755 })
    return path
  }
  const cases = {
    missing: join(dir, 'no-such-crew'),
    dead: fake('dead', 'process.exit(3)'),
    junk: fake('junk', "process.stdout.write('not json\\n')"),
    shapeless: fake('shapeless', 'reply(id, {})'),
    nullrow: fake('nullrow', "reply(id, method === 'listRuns' ? { runs: [null], sources: { lean: { readable: true } }, degraded: false } : { subscribed: false })"),
    // A reply that is both an answer and a refusal.
    both: fake('both', "process.stdout.write(JSON.stringify({ id, result: empty, error: 'no' }) + '\\n')"),
    truncated: fake('truncated', `process.stdout.write('{"id":', () => process.exit(0))`),
    silent: fake('silent', ''),
  }
  for (const [name, binary] of Object.entries(cases)) {
    const started = await startInProcess({}, { env: { DEVTEAM_CREW_BIN: binary }, crewRoot: dir, crewRequestMs: 500, crewRetryBaseMs: 60_000 })
    try {
      const sessions = await json(started.base, '/api/sessions')
      assert.equal(sessions.status, 503, name)
      assert.match(sessions.json.error, /^crew binary unavailable: /, name)
      assert.equal(sessions.json.runs, undefined, name)
      assert.equal((await json(started.base, '/api/journal?repo_slug=a&task_slug=b')).status, 503, name)
      const health = await json(started.base, '/api/health')
      assert.equal(health.status, 200, name)
      assert.equal(typeof health.json.crew_unavailable, 'string', name)
      assert.equal((await json(started.base, '/api/plugin-write-mode')).status, 200, name)
    } finally {
      await stopInProcess(started.server)
    }
  }
  // The page reads each peer itself: it is told their names, and nothing else, while the binary is gone.
  const cut = await startInProcess({}, { env: { DEVTEAM_CREW_BIN: cases.missing, DEVTEAM_VIZ_REMOTES: 'hall=http://127.0.0.1:9' }, crewRoot: dir, crewRetryBaseMs: 60_000 })
  try {
    const page = await json(cut.base, '/api/sessions', { headers: { 'x-devteam-viz-local-only': '1' } })
    assert.equal(page.status, 503)
    assert.equal(page.json.runs, undefined)
    assert.deepEqual(page.json.remotes, [{ name: 'hall', readable: null, absent: null, runs: null }])
  } finally {
    await stopInProcess(cut.server)
  }
  // One bad value per rule group, beside the good answer it differs from.
  const seat = { status: 200, role: 'lead', source: 'live', absent: null, sessions: [], errors: [{ file: 'f', error: 'e' }] }
  const source = (name) => ({ source: name, readable: true, reason: null, lane_seats: 0 })
  const row = { type: 'lane', key: 'lane:a', group: 'needs_you', signature: 's', name: 'n', state: 's', need: null, reason: null, question: null, summary: null, pr: null, waiting_for: null, raw_state: null, directory: null }
  const inbox = { sources: [source('lanes'), source('claude')], rows: [row] }
  const empty = { runs: [], sources: { lean: { readable: true, absent: null, runs: 0 } }, degraded: false }
  const rules = {
    seatSessions: [seat, { ...seat, errors: [{ file: 'f' }] }, { ...seat, absent: undefined }, { ...seat, source: 1 },
      { status: 404, error: 'e' }, { status: 404, error: 'e', sessions: 0 }, { status: 400, error: 'e', sessions: 0 }, { status: 400, sessions: [] }],
    localInbox: [inbox, { ...inbox, sources: [source('lanes'), { ...source('claude'), lane_seats: -1 }] }, { ...inbox, sources: [{ ...source('lanes'), reason: 1 }, source('claude')] },
      ...[{ key: 'session:a' }, { key: 'lane:a b' }, { group: 'other' }, { state: null }, { pr: 1 }].map((change) => ({ ...inbox, rows: [{ ...row, ...change }] }))],
  }
  for (const [method, [good, ...bad]] of Object.entries(rules)) {
    for (const [index, answer] of [good, ...bad].entries()) {
      const binary = fake(`${method}-${index}`, `reply(id, ${JSON.stringify(answer)})`)
      const bridge = createCrewBridge({ crewRoot: dir, env: { DEVTEAM_CREW_BIN: binary }, crewRetryBaseMs: 60_000 })
      try {
        if (index === 0) assert.deepEqual(await bridge.call(method), JSON.parse(JSON.stringify(good)), method)
        else await assert.rejects(bridge.call(method), { message: `crew binary unavailable: its ${method} answer is unreadable` }, `${method} ${index}`)
      } finally {
        bridge.close()
      }
    }
  }
  // It answers once, dies, and is started again: the answer in between is the failure, never the old rows.
  const marker = join(dir, 'ran')
  const flaky = fake('flaky', `const fs = require('node:fs'); if (method === 'listRuns') { reply(id, empty); if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ''); setTimeout(() => process.exit(1), 20) } } else reply(id, { subscribed: false })`)
  const started = await startInProcess({}, { env: { DEVTEAM_CREW_BIN: flaky }, crewRoot: dir, crewRetryBaseMs: 300 })
  try {
    assert.equal((await json(started.base, '/api/sessions')).status, 200)
    const status = async () => (await json(started.base, '/api/sessions')).status
    const until = async (want) => { for (let i = 0; i < 200; i += 1) { if (await status() === want) return true; await new Promise((ok) => setTimeout(ok, 10)) } return false }
    assert.ok(await until(503), 'a dead binary must be reported')
    assert.ok(await until(200), 'it must be started again')
    assert.equal((await json(started.base, '/api/health')).json.crew_unavailable, undefined)
  } finally {
    await stopInProcess(started.server)
  }
})

test('every field the crew binary types in a board answer is checked, and lane values it copies are not', async (t) => {
  const dir = realpathSync(scratchDir('visualizer-shapes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = (second) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
  const usage = { billed_input_tokens: 1, billed_output_tokens: 2, billed_cache_write_tokens: 3, billed_cache_read_tokens: 4 }
  const timed = (rows) => rows.map((row, i) => (row === null ? 'not json' : JSON.stringify({ at: at(i), ...row })))
  const lane = (name, rows) => {
    const task = join(dir, `crew/dt-${name}/${name}/task`)
    mkdirSync(task, { recursive: true })
    writeFileSync(join(dir, `crew/dt-${name}/${name}/crew.json`), JSON.stringify({ members: { planner: { agent: 'a', model: 'm', transport: 'acp' }, builder: {} } }))
    writeFileSync(join(task, 'lean.json'), JSON.stringify({ id: name, tier: 'build', shape: 'standard', closes: [7], suiteGate: 'ci', ciTimeoutMs: 1000, brief: '# Task\n\n---\nsource: issue 7\n---\nIssue title: seven\n' }))
    writeFileSync(join(task, 'journal.jsonl'), `${timed(rows).join('\n')}\n`)
  }
  lane('one', [
    { event: 'run-start' },
    { event: 'check', check: 'base-ci', state: 'red', reason: 'r', baseCommit: 'c', repository: 'o/r', base: 'main' },
    { event: 'stage-start', stage: 'plan' },
    { event: 'seat-turn', stage: 'plan', role: 'planner', id: 'p.planner.1', seconds: 3, usage: { inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 4 }, subagent_usage: {}, advisor_usage: { usage }, stop_reason: 'acp-seat-deadline' },
    { event: 'envelope', stage: 'plan', role: 'planner' },
    { event: 'stage-end', stage: 'plan', outcome: { status: 'done' } },
    null,
    { event: 'stage-start', stage: 'build' },
    { event: 'check', stage: 'build', check: 'proof', timeoutMs: 1000, retryOfTimeoutMs: 500, result: { accepted: false, status: 'red', code: 1, reason: 'r', rows: [{ file: 'f', title: 't', proven: false, reason: 'r' }], result: { status: 'red' } } },
    { event: 'check', stage: 'build', check: 'fast-check', retry: true, result: { status: 'green' } },
    { event: 'check', stage: 'build', check: 'outward-test', measurementReason: 'm', testReason: 't', result: null },
    { event: 'seat-turn', stage: 'build', role: 'builder', unmeasured: { seconds: 'none' }, usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 1, cachedWriteTokens: 1 } },
    { event: 'verdict', stage: 'build', status: 'stopped', reason: 'halted' },
    { event: 'stage-end', stage: 'build', outcome: { halt: { reason: 'r' } } },
    { event: 'stage-start', stage: 'ci' },
    { event: 'check', stage: 'ci', check: 'ci', action: 'wait', result: { status: 'red', head: 'h', checks: [{ name: 'n' }] } },
    { event: 'stage-end', stage: 'ci', outcome: { status: 'red', checks: [{ name: 'n' }] } },
    { event: 'pr', pr: { url: 'https://github.com/o/r/pull/1' } },
    { event: 'stage-start', stage: 'review' },
  ])
  const identity = { repo_slug: 'dt-one', task_slug: 'one', adw_id: 'lean:one' }
  const real = createCrewBridge({ crewRoot: join(dir, 'crew'), archiveRoot: join(dir, 'archive') })
  t.after(() => real.close())
  const healthy = { listRuns: await real.call('listRuns'), journal: await real.call('journal', identity) }

  // The same answers through an in-memory child, one bridge each: an unreadable answer ends it.
  const asked = async (method, answer) => {
    const child = Object.assign(new EventEmitter(), { stderr: { pipe() {} }, kill() {} })
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
    child.stdin = Object.assign(new EventEmitter(), { write: (line) => { child.id = JSON.parse(line).id }, end() {} })
    const bridge = createCrewBridge({ crewRoot: 'unused', crewSpawn: () => child, crewTimers: { setTimeout: () => ({}), clearTimeout() {} } })
    const reply = bridge.call(method)
    child.stdout.emit('data', `${JSON.stringify({ id: child.id, result: answer })}\n`)
    try { return await reply } finally { bridge.close() }
  }
  const changed = (answer, path, change) => {
    const copy = structuredClone(answer)
    change(path.slice(0, -1).reduce((value, key) => value[key], copy), path.at(-1))
    return copy
  }
  const refused = (method, answer, label) => assert.rejects(asked(method, answer), { message: `crew binary unavailable: its ${method} answer is unreadable` }, label)

  // Copied from the lane's files unchanged, whatever they hold.
  const raw = [/\.suite_gate$/, /\.pr\./, /\.phases\.\*\.reason$/, /\.checks\.\*\.(check|action|measurementReason|testReason|timeoutMs|retryOfTimeoutMs)$/,
    /\.result\.(accepted|status|code|reason)$/, /\.result\.rows\.\*\./, /\.result\.result\.status$/, /\.(ci_checks|ci\.checks)\.\*\./,
    /^journal\.rows\.\*\.(?!(index|line_number)$)/]
  // May be left out. A result row's members and a journal row's own are always written or are the lane's.
  const optional = [/\.(overlap_chained|warning|ci)$/, /\.phases\.\*\.(reason|turns|ci_checks)$/, /\.checks\.\*\.(action|measurementReason|testReason|timeoutMs|retryOfTimeoutMs|retry)$/,
    /\.result\.(accepted|status|code|reason|rows|result)$/, /\.result\.result\.status$/, /\.pending\.(?!(last_heartbeat_at|cost|mode)$)[^.]+$/, /\.(activity_by_role|pr)\.[^.]+$/, /\.(ci_checks|ci\.checks)\.\*\./,
    /^journal\.(error|stage_evidence\.\*\.(end_index|check_indices|envelope_indices|stop|cut|rerun))$/, /^journal\.rows\.\*\.(?!(index|line_number)$)/]
  // `[]` for an object, `{}` for anything else. A check with no result is null, and `{}` would be one.
  const wrong = (held, label) => (held === null ? (label.endsWith('.result') ? [] : {}) : typeof held === 'object' && !Array.isArray(held) ? [] : {})
  const seen = new Set()
  for (const [method, answer] of Object.entries(healthy)) {
    assert.deepEqual(await asked(method, answer), answer, method)
    const walk = async (value, path, name) => {
      for (const [key, held] of Object.entries(value)) {
        const here = [...path, key], label = `${name}.${Array.isArray(value) ? '*' : key}`
        seen.add(label)
        if (!raw.some((known) => known.test(label))) await refused(method, changed(answer, here, (parent, at) => { parent[at] = wrong(held, label) }), `${here.join('.')} of the wrong type`)
        if (!Array.isArray(value) && !optional.some((known) => known.test(label))) await refused(method, changed(answer, here, (parent, at) => { delete parent[at] }), `${here.join('.')} left out`)
        if (held !== null && typeof held === 'object') await walk(held, here, label)
      }
    }
    await walk(answer, [], method)
  }
  // The lane above reaches every part that only some lanes have.
  for (const part of ['turns.*.seconds', 'ci_checks.*', 'result.rows.*.proven', 'result.result.status', 'ci.checks.*', 'base_ci.state', 'usage_advisor.total', 'open_phase_ids.*', 'activity_by_role.reviewer', 'skipped_line_numbers.*', 'check_indices.*', 'envelope_indices.*', 'stage_evidence.*.stop', 'stage_evidence.*.cut']) {
    assert.ok([...seen].some((label) => label.endsWith(`.${part}`)), part)
  }

  // References into the answer stay in bounds and in order.
  const evidence = (at, key, value) => (journal) => { journal.stage_evidence[at][key] = value }
  const run = (change) => (listed) => Object.assign(listed.runs[0], change)
  const broken = [
    ...['check_indices', 'envelope_indices'].flatMap((key) => [[null], [99], [-1], [1, 1], [2, 1]].map((value) => ['journal', evidence(0, key, value)])),
    ['journal', evidence(0, 'end_index', 99)], ['journal', evidence(1, 'end_index', 0)], ['journal', evidence(1, 'index', healthy.journal.stage_evidence[0].index)],
    ['journal', evidence(1, 'id', 1)], ['journal', (journal) => { journal.rows[1].index = 5 }], ['journal', (journal) => { journal.rows[0].line_number = 0 }], ['journal', (journal) => { journal.skipped_line_numbers[0] = 0 }],
    ['journal', (journal) => { delete journal.stage_evidence }],
    ['listRuns', run({ open_phase_ids: ['1'] })], ['listRuns', run({ open_phase_ids: [99] })], ['listRuns', run({ open_phase_ids: [4, 4] })],
    ['listRuns', run({ ci: { state: 'repair' } })], ['listRuns', run({ usage_turns: {} })],
    ['listRuns', (listed) => { delete listed.sources.lean.runs }], ['listRuns', (listed) => { listed.sources.lean.runs = 2 }],
  ]
  for (const [index, [method, change]] of broken.entries()) {
    const copy = structuredClone(healthy[method])
    change(copy)
    await refused(method, copy, `reference case ${index}`)
  }

  // Odd values the lane's own files supply do not take the binary down.
  lane('one', [
    { event: 'run-start' },
    { event: 'stage-start', stage: 'plan' },
    { event: 'check', stage: 'plan', check: 7, result: { status: 7, code: 'x', rows: [{ file: 1 }] } },
    { event: 'seat-turn', stage: 'plan', role: 'planner', seconds: 'ODD', usage: { inputTokens: 'ODD', outputTokens: 1, cachedReadTokens: 1, cachedWriteTokens: 1 }, subagent_usage: {}, advisor_usage: { usage: { ...usage, billed_input_tokens: 'ODD' } } },
    { event: 'stage-end', stage: 'plan', outcome: { halt: { reason: 7 } } },
    { event: 'pr', pr: { url: 7 } },
  ])
  const journal = join(dir, 'crew/dt-one/one/task/journal.jsonl')
  writeFileSync(journal, readFileSync(journal, 'utf8').replaceAll('"ODD"', '1e999'))
  const odd = await real.call('listRuns')
  assert.equal(odd.runs[0].phases[0].reason, 7)
  assert.equal(odd.runs[0].phases[0].checks[0].check, 7)
  await real.call('journal', identity)
})

test('a crew child that never answers backs off up to the bound, and one that answers and stays up does not', async () => {
  let now = 0
  const timers = new Set()
  const crewTimers = { setTimeout: (run, ms) => { const timer = { run, at: now + ms }; timers.add(timer); return timer }, clearTimeout: (timer) => timers.delete(timer) }
  const advance = (ms) => {
    const end = now + ms
    for (;;) {
      const [due] = [...timers].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)
      if (!due) break
      timers.delete(due)
      now = due.at
      due.run()
    }
    now = end
  }
  const children = []
  const crewSpawn = () => {
    const child = Object.assign(new EventEmitter(), { sent: [], stderr: { pipe() {} }, kill() {} })
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
    child.stdin = Object.assign(new EventEmitter(), { write: (line) => child.sent.push(JSON.parse(line)), end() {} })
    children.push(child)
    return child
  }
  const bridge = createCrewBridge({ crewRoot: 'unused', crewSpawn, crewTimers, crewRequestMs: 5000, crewCheckMs: 5000, crewRetryBaseMs: 250, crewRetryMaxMs: 1000 })
  const wait = () => [...timers][0].at - now
  bridge.call('subscribe', { enabled: false }).catch(() => {})
  const waits = []
  for (let i = 0; i < 4; i += 1) {
    advance(5000)
    waits.push(wait())
    advance(wait())
  }
  assert.deepEqual(waits, [250, 500, 1000, 1000])
  const child = children.at(-1)
  child.stdout.emit('data', `${JSON.stringify({ id: child.sent[0].id, result: { subscribed: false } })}\n`)
  advance(1000)
  // A read past its bound is refused alone: a younger one stays, and the child is kept while it answers.
  const ask = (id, result) => child.stdout.emit('data', `${JSON.stringify({ id, result })}\n`)
  const slow = bridge.call('listRuns')
  advance(4000)
  const younger = bridge.call('validateSkillMap')
  advance(1000)
  await assert.rejects(slow, { message: 'crew: it did not answer listRuns within 5000 ms' })
  const [first, second, probe] = child.sent.slice(-3)
  assert.equal(probe.method, 'subscribe')
  ask(probe.id, { subscribed: false })
  ask(first.id, {})
  ask(second.id, { valid: true })
  assert.deepEqual(await younger, { valid: true })
  assert.equal(children.at(-1), child)
  child.emit('close', 0, null)
  assert.equal(wait(), 250)

  // A child that has stopped reading: a read over the byte bound is refused alone, the check is still
  // written, and unanswered it replaces the child.
  advance(250)
  const deaf = children.at(-1)
  deaf.stdout.emit('data', `${JSON.stringify({ id: deaf.sent[0].id, result: { subscribed: false } })}\n`)
  const owed = bridge.call('listRuns')
  deaf.stdin.writableLength = 9 * 1024 * 1024
  await assert.rejects(bridge.call('listRuns'), { message: 'crew: too many requests are waiting' })
  advance(5000)
  await assert.rejects(owed, { message: 'crew: it did not answer listRuns within 5000 ms' })
  assert.equal(deaf.sent.at(-1).method, 'subscribe')
  advance(5000)
  await assert.rejects(bridge.call('listRuns'), { message: 'crew binary unavailable: it did not answer subscribe within 5000 ms' })
  bridge.close()

  // A refused enable is not readiness: it is asked again, and the listener is ready once one holds.
  const refused = createCrewBridge({ crewRoot: 'unused', crewSpawn, crewTimers, crewRetryBaseMs: 250 })
  const flushed = () => new Promise(setImmediate)
  let ready = false
  refused.listen(() => {}).ready.then(() => { ready = true })
  const asked = children.at(-1)
  const answer = async (body) => { asked.stdout.emit('data', `${JSON.stringify({ id: asked.sent.at(-1).id, ...body })}\n`); await flushed() }
  await answer({ error: 'too many requests are waiting' })
  assert.deepEqual([ready, asked.sent.length], [false, 1])
  advance(250)
  await flushed()
  await answer({ result: { subscribed: true } })
  assert.deepEqual([ready, asked.sent.map((sent) => sent.params.enabled)], [true, [true, true]])
  refused.close()

  // An outage is over only once a replacement holds the listeners' subscription, not at its first answer.
  const again = createCrewBridge({ crewRoot: 'unused', crewSpawn, crewTimers, crewRetryBaseMs: 250 })
  const heard = [], joined = []
  again.listen((event) => heard.push(event.type))
  children.at(-1).emit('close', 1, null)
  advance(250)
  const next = children.at(-1)
  const reply = async (sent, body) => { next.stdout.emit('data', `${JSON.stringify({ id: sent.id, ...body })}\n`); await flushed() }
  const read = again.call('listRuns')
  await reply(next.sent.at(-1), { result: { runs: [], sources: { lean: { readable: true, absent: null, runs: 0 } }, degraded: false } })
  await read
  // One that joins now is told of the outage and waits for nothing.
  await again.listen((event) => joined.push(event.type)).ready
  await reply(next.sent[0], { result: { subscribed: false } })
  assert.deepEqual([heard, joined], [['outage'], ['outage']])
  advance(250)
  await flushed()
  await reply(next.sent.at(-1), { result: { subscribed: true } })
  assert.deepEqual([heard, joined], [['outage', 'recovered'], ['outage', 'recovered']])
  again.close()
})

test('the crew binary answers every subscribe, and an ended subscription sends nothing later', async (t) => {
  const dir = realpathSync(scratchDir('visualizer-subscribe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const journal = join(dir, 'crew/dt-one/one/task/journal.jsonl')
  mkdirSync(dirname(journal), { recursive: true })
  writeFileSync(journal, '{"at":1}\n')
  const child = spawn(process.env.DEVTEAM_CREW_BIN || 'crew', ['serve', '--crew-root', join(dir, 'crew')], { stdio: ['pipe', 'pipe', 'inherit'] })
  children.add(child)
  t.after(() => child.kill('SIGKILL'))
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  const lines = () => out.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const until = async (count) => { for (let i = 0; i < 500 && lines().length < count; i += 1) await new Promise((ok) => setTimeout(ok, 10)) }
  const ask = (...requests) => child.stdin.write(requests.map(([id, enabled]) => `${JSON.stringify({ id, method: 'subscribe', params: { enabled } })}\n`).join(''))
  // Both queued at once: each still gets its one answer, in order.
  ask([1, true], [2, false])
  await until(2)
  assert.deepEqual(lines(), [{ id: 1, result: { subscribed: true } }, { id: 2, result: { subscribed: false } }])
  ask([3, true])
  await until(3)
  appendFileSync(journal, '{"at":2}\n')
  await until(4)
  assert.deepEqual(lines()[3], { type: 'journal', lane: 'one' })
  ask([4, false])
  await until(5)
  appendFileSync(journal, '{"at":3}\n')
  // One thread answers these in turn, so nothing can come between the two answers from an ended subscription.
  ask([5, false])
  await until(6)
  assert.deepEqual(lines().slice(4), [{ id: 4, result: { subscribed: false } }, { id: 5, result: { subscribed: false } }])
  child.stdin.end()
})

test('VC1 visualizer server imports no crew module and pins run-pid dependencies', () => {
  const bad = []
  for (const name of readdirSync(join(ROOT, 'visualizer/server')).filter((file) => file.endsWith('.mjs'))) {
    const text = readFileSync(join(ROOT, 'visualizer/server', name), 'utf8')
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const target = join('visualizer/server', match[1]).split('\\').join('/')
      if (['crew/', 'scripts/', 'hooks/', 'bin/'].some((dir) => target.startsWith(dir))) bad.push(`${name} -> ${match[1]}`)
    }
  }
  assert.deepEqual(bad, [])
  const imports = (path) => [...readFileSync(join(ROOT, path), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
  const pidImports = imports('crew/run-pid.mjs')
  assert.ok(pidImports.includes('./lean-journal-order.mjs'))
  assert.deepEqual(pidImports.filter((path) => !path.startsWith('node:')), ['./lean-journal-order.mjs'])
  assert.deepEqual(imports('crew/lean-journal-order.mjs'), [])
  assert.deepEqual(imports('crew/lane-core.mjs').filter((path) => !path.startsWith('node:')), [])
  assert.deepEqual(imports('crew/peer-read.mjs').filter((path) => !path.startsWith('node:')), [])
  assert.deepEqual(imports('crew/inbox.mjs').filter((path) => !path.startsWith('node:')), ['./ci-learning.mjs', './lane-core.mjs', './lanes.mjs', './peer-read.mjs', './run-died.mjs', './run-pid.mjs'])
  assert.deepEqual(imports('crew/ci-learning.mjs').filter((path) => !path.startsWith('node:')), ['./run-died.mjs', './run-pid.mjs'])
  assert.deepEqual(imports('crew/run-died.mjs').filter((path) => !path.startsWith('node:')), ['./lane-core.mjs', './run-pid.mjs'])
})

test('VC2 nothing under crew/ or bin/ imports from visualizer/ and the lean modules live in crew/', () => {
  function walk(dir) {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = posix.join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
      return entry.isFile() && path.endsWith('.mjs') ? [path] : []
    })
  }
  const bad = []
  for (const path of [...walk('crew'), ...walk('bin')]) {
    const source = readFileSync(join(ROOT, path), 'utf8')
    for (const match of source.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g)) {
      if (posix.join(dirname(path), match[1]).startsWith('visualizer/')) bad.push(`${path} -> ${match[1]}`)
    }
  }
  assert.deepEqual(bad, [])
  for (const name of ['lean-source.mjs', 'lean-journal-order.mjs']) {
    assert.equal(existsSync(join(ROOT, 'visualizer/server', name)), false)
    assert.equal(existsSync(join(ROOT, 'crew', name)), true)
  }
  const source = readFileSync(join(ROOT, 'crew/lean-source.mjs'), 'utf8')
  assert.match(source, /import\s*\{[^}]*\bwithin\b[^}]*\}\s*from\s*'\.\/lane-core\.mjs'/)
  assert.match(source, /import\s*\{[^}]*\bisObject\b[^}]*\}\s*from\s*'\.\/lane-core\.mjs'/)
  assert.doesNotMatch(source, /function\s+within\s*\(/)
  assert.doesNotMatch(source, /const\s+isObject\s*=/)
})

test('AE1 /api/agents/propose proposes a crew/agents frontmatter edit over HTTP and writes nothing', async () => {
  const dir = scratchDir('visualizer-agent-edit-')
  const checkout = join(dir, 'checkout')
  mkdirSync(join(checkout, 'crew', 'agents'), { recursive: true })
  const agentText = readFileSync(join(ROOT, 'crew/agents/builder.md'), 'utf8')
  const agentFile = join(checkout, 'crew/agents/builder.md')
  writeFileSync(agentFile, agentText)
  let server
  try {
    server = await startInProcess({}, { checkout })
    const post = (body) => json(server.base, '/api/agents/propose', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const base = await post({ role: 'builder', field: 'effort', value: 'max' })
    assert.equal(base.status, 200)
    assert.equal(base.json.proposal, 'agent-edit'); assert.equal(base.json.ok, true); assert.equal(base.json.agent_path, 'crew/agents/builder.md')
    assert.match(base.json.diff, /^-effort: high$/m); assert.match(base.json.diff, /^\+effort: max$/m)
    assert.equal(Object.hasOwn(base.json, 'afterText'), false)
    const tier = await post({ role: 'builder', tier: 'judge', field: 'model', value: 'anthropic/claude-opus-5' })
    assert.equal(tier.json.ok, true); assert.match(tier.json.diff, /^\+tiers: .*"model":"anthropic\/claude-opus-5"/m)
    const cleared = await post({ role: 'builder', tier: 'judge', field: 'effort', value: null })
    assert.equal(cleared.json.ok, true); assert.match(cleared.json.diff, /^-tiers: /m)
    const refused = await post({ role: 'nobody', field: 'effort', value: 'max' })
    assert.equal(refused.status, 200); assert.equal(refused.json.ok, false); assert.equal(refused.json.diff, null); assert.equal(refused.json.refusals[0].code, 'unknown_role')
    assert.equal((await post({ role: 'builder', field: 'name', value: 'x' })).json.refusals[0].code, 'unknown_field')
    assert.equal((await post({ role: 'builder', field: 'effort' })).status, 400)
    assert.equal((await post({ role: 'builder', field: 'effort', value: 'max', name: 'x' })).status, 400)
    assert.equal((await post({ role: 'builder', field: 'effort', value: 7 })).status, 400)
    assert.equal((await post({ name: 'future-agent', entry: { providers: ['openai'], transports: ['acp'], adapter: 'crew/adapters/adapter-future-agent.mjs', refuses: [], availability: 'proposal-stub' } })).status, 400)
    assert.equal(readFileSync(agentFile, 'utf8'), agentText)
  } finally {
    await stopInProcess(server)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DEVTEAM_VIZ_LINK runs with the board and stops with it, children included', async () => {
  const dir = scratchDir('viz-link'), pidFile = join(dir, 'pid')
  // A background job of the command's shell, which ignores SIGINT.
  const { child } = await startServer(null, null, dir, null, { DEVTEAM_VIZ_LINK: `sleep 60 & echo $! > '${pidFile}'; wait` })
  const until = async (ready) => { for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25)); return ready() }
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim()), 'the link command ran')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  try {
    assert.ok(alive(pid))
    await stopServer(child)
    assert.ok(await until(() => !alive(pid)), 'the link command outlived the board')
  } finally { if (alive(pid)) process.kill(pid, 'SIGKILL') }
})

test('visualizer federation makes only configured read requests without redirects', async (t) => {
  const dir = scratchDir('visualizer-federation-')
  const servers = [], seen = [], strays = []
  const listen = async (handler) => {
    const server = createServer(handler)
    servers.push(server)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${server.address().port}`
  }
  const elsewhere = await listen((req, res) => { strays.push(req.url); res.end() })
  let redirect = false, feed = 'data: {"type":"journal","lane":"lane"}\n\n', upstream
  // Settles once the server lets go of the last stream it opened on the peer. A client that joins before
  // then shares that stream and is never sent a changed `feed`.
  let released
  const peer = await listen((req, res) => {
    const path = req.url.split('?')[0]
    seen.push({ method: req.method, path, localOnly: req.headers['x-devteam-viz-local-only'], cookie: req.headers.cookie })
    if (redirect) return res.writeHead(302, { location: `${elsewhere}/followed` }).end()
    if (path === '/api/stream') released = new Promise((resolve) => res.once('close', resolve))
    if (path === '/api/stream') return (upstream = res).writeHead(200, { 'content-type': 'text/event-stream' }).write(feed)
    res.end(JSON.stringify({ schema: 2, runs: [{ adw_id: 'lean:lane', started_at: null }], sources: { lean: { readable: true } }, rows: [], sessions: [] }))
  })
  let started
  t.after(async () => {
    await stopInProcess(started)
    for (const server of servers) { server.closeAllConnections(); server.close() }
    rmSync(dir, { recursive: true, force: true })
  })
  const PATH = `${join(dir, 'bin')}:${process.env.PATH}`
  // `npm test` builds the binary in its setup; this test run by itself builds it here.
  const binary = process.env.DEVTEAM_CREW_BIN || join(dir, 'crew-built')
  if (!process.env.DEVTEAM_CREW_BIN) {
    const built = spawnSync('blood', ['build', 'crew.main', '-o', binary], { cwd: join(ROOT, 'blood'), encoding: 'utf8', env: { ...process.env, PATH: `${process.env.PATH}:${join(homedir(), '.blood/bin')}` } })
    assert.equal(built.status, 0, `${built.error ?? ''}${built.stdout}${built.stderr}`)
  }
  started = await startInProcess({}, { crewRoot: dir, remoteRetryMs: 10, env: { DEVTEAM_CREW_BIN: binary, DEVTEAM_VIZ_REMOTES: `hall=${peer}`, PATH } })
  const get = (path) => json(started.base, path, { headers: { cookie: 'secret=1' } })
  const lane = 'repo_slug=dt-lane&task_slug=lane&adw_id=hall~lean%3Alane'
  const stream = async (until) => {
    const abort = new AbortController()
    const response = await fetch(`${started.base}/api/stream`, { signal: abort.signal })
    let text = ''
    for await (const chunk of response.body) { text += Buffer.from(chunk); if (until(text)) break }
    abort.abort()
    return text
  }

  assert.deepEqual((await get('/api/sessions')).json.runs.map((run) => run.adw_id), ['hall~lean:lane'])
  assert.equal((await get(`/api/journal?${lane}`)).status, 200)
  assert.equal((await get(`/api/seat-sessions?${lane}&role=builder`)).status, 200)
  assert.match(await stream((text) => text.includes('journal')), /"machine":"hall"/)
  assert.deepEqual([...new Set(seen.map(({ path }) => path))].sort(), ['/api/journal', '/api/seat-sessions', '/api/sessions', '/api/stream'])
  for (const { method, localOnly, cookie } of seen) assert.deepEqual([method, localOnly, cookie], ['GET', '1', undefined])

  await released
  // The peer's binary going is told as that machine's, to a client that joins later too, and a new greeting ends it.
  feed = ': connected\n\ndata: {"type":"outage","reason":"gone"}\n\n'
  const gone = '{"type":"outage","reason":"gone","machine":"hall"}'
  const stay = new AbortController()
  const reader = (await fetch(`${started.base}/api/stream`, { signal: stay.signal })).body.getReader()
  let told = ''
  const hear = async (text) => { while (!told.includes(text)) told += Buffer.from((await reader.read()).value) }
  await hear(gone)
  assert.ok((await stream((text) => text.includes(gone))).includes(gone))
  feed = ': connected\n\n'
  upstream.end()
  await hear('{"type":"recovered","machine":"hall"}')
  stay.abort()
  await released

  const count = seen.length
  assert.equal((await get(`/api/sessions?machine=${encodeURIComponent(elsewhere)}`)).status, 400)
  assert.equal((await get(`/api/journal?repo_slug=dt-lane&task_slug=lane&adw_id=${encodeURIComponent(`${elsewhere}~lean:lane`)}`)).status, 404)
  assert.equal((await get(`/api/journal?repo_slug=dt-lane&task_slug=lane&adw_id=hall~other~lean%3Alane`)).status, 404)
  assert.equal((await json(started.base, `/api/journal?${lane}`, { headers: { 'x-devteam-viz-local-only': '1' } })).status, 404)
  assert.equal((await json(started.base, `/api/journal?${lane}`, { method: 'POST' })).status, 405)
  assert.equal((await get('/api/agent-library')).status, 200)
  assert.equal((await get('/api/skill-library')).status, 200)
  assert.equal((await json(started.base, '/api/agents/propose', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'builder', field: 'effort', value: 'max' }) })).status, 200)
  assert.equal(seen.length, count, 'none of those reached the peer')
  assert.equal(rawStatus(await rawRequest({ port: started.server.address().port, requestLine: 'GET /api/sessions HTTP/1.1', headers: ['Host: 127.0.0.1:1', 'Connection: close'] })), 403)

  redirect = true
  assert.equal((await get('/api/sessions')).json.remotes[0].runs, null)
  assert.equal((await get(`/api/journal?${lane}`)).status, 502)
  assert.equal((await get(`/api/seat-sessions?${lane}&role=builder`)).status, 502)
  const before = seen.filter(({ path }) => path === '/api/stream').length
  const abort = new AbortController()
  await fetch(`${started.base}/api/stream`, { signal: abort.signal })
  while (seen.filter(({ path }) => path === '/api/stream').length < before + 2) await new Promise((resolve) => setTimeout(resolve, 10))
  abort.abort()

  // `crew inbox` reads a peer through one fixed, local-only route.
  const put = (file, text, options) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, options) }
  const lane_dir = join(dir, 'dt-alpha', 'alpha'), worktree = join(dir, 'checkouts', 'dt-alpha')
  put(join(lane_dir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
  put(join(lane_dir, 'task', 'lean.json'), JSON.stringify({ id: 'alpha', cwd: worktree }))
  put(join(lane_dir, 'task', 'journal.jsonl'), `${JSON.stringify({ event: 'verdict', stage: 'build', status: 'stopped', reason: 'needs-guidance', observation: { question: 'Which port?' } })}\n`)
  put(join(dir, 'sessions.json'), JSON.stringify([['aaaa', '/nowhere/project'], ['bbbb', worktree], ['cccc', join(dir, 'crew-proof-Ab12Cd', 'base'), 'busy'], ['dddd', join(dir, 'crew-proof-Ab12Cd', 'base')]].map(([sessionId, cwd, status = 'waiting']) => ({ kind: 'interactive', sessionId, cwd, status, waitingFor: 'permission prompt' }))))
  put(join(dir, 'bin', 'claude'), `#!/bin/sh\ncat '${join(dir, 'sessions.json')}'\n`, { mode: 0o755 })
  const local = { 'x-devteam-viz-local-only': '1' }
  const own = await json(started.base, '/api/inbox', { headers: local })
  assert.equal(own.status, 200)
  assert.deepEqual(own.json.rows.map((row) => row.key), ['lane:alpha', 'session:aaaa', 'session:cccc', 'session:dddd'])
  assert.deepEqual(own.json.sources.map(({ source, readable, lane_seats }) => [source, readable, lane_seats]), [['lanes', true, undefined], ['claude', true, 1]])
  assert.equal(own.body.includes(worktree), false)
  assert.equal((await json(started.base, '/api/inbox')).status, 403)
  assert.equal((await json(started.base, '/api/inbox?machine=hall', { headers: local })).status, 400)
  const port = started.server.address().port
  for (const headers of [['Host: evil.example'], [`Host: 127.0.0.1:${port}`, 'Origin: http://evil.example']]) {
    assert.equal(rawStatus(await rawRequest({ port, requestLine: 'GET /api/inbox HTTP/1.1', headers: [...headers, 'x-devteam-viz-local-only: 1', 'Connection: close'] })), 403, headers.join())
  }

  const asked = []
  const bad = (reply) => listen((req, res) => { asked.push([req.method, req.url, req.headers['x-devteam-viz-local-only'], req.headers.cookie, req.headers.authorization]); reply(res) })
  const peers = {
    hall: started.base,
    mute: await bad(() => {}),
    moved: await bad((res) => res.writeHead(302, { location: `${elsewhere}/followed` }).end()),
    old: await bad((res) => res.writeHead(404).end(JSON.stringify({ schema: 2, error: 'not found' }))),
    other: await bad((res) => res.end(JSON.stringify({ schema: 2, inbox: 99, sources: [], rows: [] }))),
  }
  const cli = spawnProcess(process.execPath, [join(ROOT, 'bin', 'crew.mjs'), 'inbox', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: join(dir, 'home'), CREW_HOME: '', PATH, DEVTEAM_INBOX_REMOTE_TIMEOUT_MS: '3000',
      DEVTEAM_VIZ_REMOTES: Object.entries(peers).map(([name, base]) => `${name}=${base}`).join(',') },
  })
  let out = ''
  cli.stdout.on('data', (chunk) => { out += chunk })
  assert.equal(await new Promise((resolve) => cli.once('close', resolve)), 0)
  const inbox = JSON.parse(out)
  assert.deepEqual(inbox.items.map((item) => item.id).sort(), ['.local:session:aaaa', '.local:session:bbbb', '.local:session:dddd', 'hall:lane:alpha', 'hall:session:aaaa', 'hall:session:dddd'])
  assert.deepEqual([inbox.counts.needs_you, inbox.counts.running_lanes], [null, null])
  assert.deepEqual(inbox.sources.find(({ machine, source }) => machine === 'hall' && source === 'claude').counts, { needs_you: 2, busy_sessions: 0, idle_sessions: 0, lane_seats: 2 })
  const unread = inbox.sources.filter((source) => !source.readable)
  assert.deepEqual([...new Set(unread.map((source) => source.machine))], ['mute', 'moved', 'old', 'other'])
  assert.ok(unread.every((source) => source.reason && Object.values(source.counts).every((count) => count === null)))
  assert.match(unread[0].reason, /no complete reply within 3 seconds/)
  assert.deepEqual(asked, Array(4).fill(['GET', '/api/inbox', '1', undefined, undefined]))
  assert.equal(seen.some(({ path }) => path === '/api/inbox'), false, 'the route does not follow its own remotes')

  // The page's inbox reads each configured peer that same way, and only for a loopback reader of this board.
  const board = await startInProcess({}, { crewRoot: dir, env: { DEVTEAM_CREW_BIN: binary, DEVTEAM_VIZ_REMOTES: `hall=${started.base},moved=${peers.moved}`, HOME: join(dir, 'home'), PATH } })
  t.after(() => stopInProcess(board))
  asked.length = 0
  const read = await json(board.base, '/api/board-inbox', { headers: { cookie: 'secret=1', authorization: 'Bearer secret', origin: board.base } })
  assert.equal(read.status, 200)
  assert.deepEqual(read.json.machines.map(({ name, sessions }) => [name, sessions.map(({ id }) => id)]), [['.local', ['.local:session:aaaa', '.local:session:dddd']], ['hall', ['hall:session:aaaa', 'hall:session:dddd']], ['moved', []]])
  assert.deepEqual(asked, [['GET', '/api/inbox', '1', undefined, undefined]])
  assert.deepEqual(strays, [], 'a redirect is not followed')
  asked.length = 0
  const boardPort = board.server.address().port
  for (const headers of [['Host: evil.example'], [`Host: 127.0.0.1:${boardPort}`, 'Origin: http://evil.example']]) {
    assert.equal(rawStatus(await rawRequest({ port: boardPort, requestLine: 'GET /api/board-inbox HTTP/1.1', headers: [...headers, 'Connection: close'] })), 403, headers.join())
  }
  assert.equal((await json(board.base, '/api/board-inbox?machine=hall')).status, 400)
  assert.equal((await json(board.base, '/api/board-inbox', { method: 'POST' })).status, 405)
  assert.deepEqual(asked, [], 'a refused request reads no peer')
  assert.deepEqual(strays, [])
})
