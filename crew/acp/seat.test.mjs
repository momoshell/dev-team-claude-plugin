import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path'
import { ROOT, git, scratchDir } from '../../test/helpers.mjs'
import { runAcpSeat } from './seat.mjs'
import { ACP_UPDATE_KINDS, acpClient } from '../acp-client.mjs'
import { readOnlyCommandResult } from '../acp-permission.mjs'
import { stateless } from '../lean-journal-order.mjs'
import { parseAgent } from '../protocols.mjs'
import * as claude from '../adapters/adapter-claude.mjs'
import * as muse from '../adapters/adapter-muse.mjs'
import { piSeatSpawnEnv } from '../adapters/adapter-pi.mjs'
import { REGISTER } from './grants.mjs'
import { loadAcceptedContext } from '../pi/extensions/skeletonread.ts'
import { loadContext as advisorContext } from '../pi/extensions/advisor.ts'

const FIXTURES = join(ROOT, 'test', 'fixtures', 'acp')
const BIN = process.execPath
const fixture = (name) => readFileSync(join(FIXTURES, `${name}.ndjson`), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
const normal = fixture('claude-turn')
const PERMISSION_OPTIONS = [
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
  { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
  { optionId: 'forever', kind: 'allow_always', name: 'Always allow' },
]
const runtimes = (runtimeRoot) => new Set(readdirSync(runtimeRoot).filter((name) => /^acp-seat-[A-Za-z0-9]{6}$/.test(name)))

function makeSkills(root, names = ['alpha', 'beta']) {
  return names.map((name) => {
    const path = join(root, name, 'SKILL.md')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `---\nname: ${name}\ndescription: test skill\n---\n${name}`)
    writeFileSync(join(dirname(path), 'reference.txt'), `${name}-reference`)
    return path
  })
}

// Drives the real runner and acpClient from a recorded directional stream; no agent process exists.
async function replaySeat(name, options = {}) {
  const root = scratchDir('acp-seat-test-')
  const runtimeRoot = join(root, 'runtimes')
  mkdirSync(runtimeRoot)
  const records = fixture(name)
  const sent = []
  const launches = []
  const expected = []
  const plugins = []
  const museSkills = []
  const kills = []
  let stream = null
  let clock = 1000
  let groupGone = false
  let prompts = 0
  const sessionFile = options.unwritable ? root : join(root, 'sessions', 'session.jsonl')
  if (!options.unwritable) {
    mkdirSync(dirname(sessionFile), { recursive: true })
    writeFileSync(sessionFile, '{"prior":true}\n')
  }
  const skills = options.skills ?? (options.grant ? makeSkills(root) : [])
  const isPi = name.startsWith('pi-')
  const definition = {
    agent: options.agent ?? (isPi ? 'pi' : 'claude'),
    model: options.model ?? (isPi ? 'openai/gpt-6.1-sol' : 'anthropic/claude-opus-4-6'),
    effort: options.effort ?? 'high', skills, ...options.definition,
  }
  const outgoing = (frame) => {
    sent.push(frame)
    if (frame.method === 'session/new') {
      for (const dir of frame.params?.additionalDirectories ?? []) {
        if (basename(dir) === 'muse-skills') museSkills.push({ dir, files: readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name, 'SKILL.md'), 'utf8')]) })
      }
      for (const entry of frame.params?._meta?.claudeCode?.options?.plugins ?? []) {
        const names = readdirSync(join(entry.path, 'skills')).sort()
        plugins.push({ entry, names, files: names.map((skill) => ({
          name: skill,
          skill: readFileSync(join(entry.path, 'skills', skill, 'SKILL.md'), 'utf8'),
          reference: existsSync(join(entry.path, 'skills', skill, 'reference.txt'))
            ? readFileSync(join(entry.path, 'skills', skill, 'reference.txt'), 'utf8') : null,
        })) })
      }
    }
    if (!Object.hasOwn(frame, 'id') || !frame.method) return
    if (frame.method === 'session/prompt') options.onPrompt?.(frame)
    if (frame.method === 'session/prompt' && (!options.permissionsOnlyFirst || prompts++ === 0)) {
      options.permissions?.forEach((toolCall, i) => {
        for (const update of [toolCall?._update].flat().filter(Boolean)) appendFileSync(stream, `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture', update } })}\n`)
        appendFileSync(stream, `${JSON.stringify({
          jsonrpc: '2.0', id: `permit-${i}`, method: 'session/request_permission',
          params: { sessionId: 'fixture', toolCall, options: toolCall?._options ?? PERMISSION_OPTIONS },
        })}\n`)
      })
    }
    if (options.writeError && frame.method === 'session/prompt') throw Object.assign(new Error('pipe broke'), { code: options.writeError })
    let source = records
    let index = source.findIndex((row) => row.dir === 'client->agent' && row.frame?.method === frame.method)
    if (index < 0 && frame.method === 'session/set_mode') {
      source = normal
      index = source.findIndex((row) => row.dir === 'client->agent' && row.frame?.method === frame.method)
    }
    if (index < 0) throw new Error(`unexpected client method ${frame.method}`)
    const recordedId = source[index].frame.id
    let responses = []
    for (let i = index + 1; i < source.length; i++) {
      const row = source[i]
      if (row.dir === 'client->agent' && Object.hasOwn(row.frame ?? {}, 'id') && row.frame?.method) break
      if (row.dir !== 'agent->client' || !row.frame) continue
      const copy = structuredClone(row.frame)
      if (!copy.method && copy.id === recordedId) copy.id = frame.id
      responses.push(copy)
    }
    if (frame.method === 'session/prompt' && options.pendingPromptUpdates) {
      responses = options.pendingPromptUpdates.map((update) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture', update } }))
    }
    if (options.unknown && frame.method === 'session/prompt') {
      const original = responses.find((row) => row.method === 'session/update')
      assert.ok(original, `${name} has a recorded update to clone`)
      const copy = structuredClone(original)
      copy.params.update.sessionUpdate = 'future_recorded_update'
      responses.splice(1, 0, copy)
    }
    if (frame.method === 'session/prompt' && options.usageUpdate) responses.unshift({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture', update: { sessionUpdate: 'usage_update', used: 500, size: 1000 } } })
    if (frame.method === 'session/prompt' && options.promptUsage) responses.find((response) => response.id === frame.id).result.usage = options.promptUsage
    for (const response of responses) {
      if (response.method === 'session/update') expected.push({ ...response.params, at: 1700000000123 })
      if (options.delayPrompt && frame.method === 'session/prompt' && !response.method) setImmediate(() => appendFileSync(stream, `${JSON.stringify(response)}\n`))
      else appendFileSync(stream, `${JSON.stringify(response)}\n`)
    }
  }
  const deps = {
    recordNow: () => 1700000000123,
    clientDeps: {
      pid: 900,
      spawn: (...args) => {
        launches.push(args)
        if (options.spawnThrows) throw new Error('spawn denied')
        writeFileSync(join(dirname(stream), 'pgid'), '901')
        return { pid: 901, unref() {} }
      },
      openSync: () => 7,
      writeSync: (_fd, buffer, offset = 0, length = buffer.length) => {
        const bytes = Buffer.from(buffer).subarray(offset, offset + length)
        for (const line of bytes.toString().split('\n').filter(Boolean)) outgoing(JSON.parse(line))
        return bytes.length
      },
      closeSync: () => {},
      existsSync: (path) => existsSync(path) || String(path).endsWith('cmd.fifo'),
      mkdirSync: (path, opts) => {
        mkdirSync(path, opts)
        if (basename(dirname(path)) === 'acp') {
          stream = join(path, 'stream.jsonl')
          writeFileSync(stream, '')
        }
      },
      kill: (pid, signal) => {
        kills.push([pid, signal])
        if (pid !== -901) return true
        if (signal === 0) {
          if (groupGone) throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
          if (options.probeError) throw Object.assign(new Error('probe failed'), { code: options.probeError })
          return true
        }
        if (stream && !options.noExit) { writeFileSync(join(dirname(stream), 'exit'), '0'); groupGone = true }
        return true
      },
      spawnSync: () => ({ status: 1, stdout: '' }),
      now: options.clientNow ?? (() => { clock += 1000; return clock }),
      sleep: () => {},
      seatCommandRoot: join(root, 'seat-runtime'),
      // No process table, so a forced teardown never reads the host's.
      processIdentityIO: { platform: 'none' },
    },
    ...options.deps,
    runtimeRoot,
  }
  if (options.appendError) deps.appendFileSync = () => { throw Object.assign(new Error('denied'), { code: options.appendError }) }
  const before = runtimes(runtimeRoot)
  let result
  let error
  try {
    result = await runAcpSeat({
      definition, cwd: options.cwd ?? root, taskDir: options.taskDir, prompt: options.prompt ?? 'fixture prompt', sessionFile,
      binaries: options.binaries ?? { claudeAcp: BIN, claude: BIN, pi: BIN, muse: BIN }, deps })
  } catch (caught) { error = caught }
  const leftover = [...runtimes(runtimeRoot)].filter((dir) => !before.has(dir)).map((dir) => join(runtimeRoot, dir))
  const rows = options.unwritable ? [] : readFileSync(sessionFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const replies = (options.permissions ?? []).map((_, i) => sent.find((frame) => frame.id === `permit-${i}` && !frame.method)?.result?.outcome ?? null)
  return { root, result, error, rows, expected, sent, replies, launches, plugins, museSkills, kills, skills, leftover, sessionFile,
    cleanup() { for (const dir of leftover) rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) } }
}

async function use(name, options, inspect) {
  const run = await replaySeat(name, options)
  try { return inspect(run) } finally { run.cleanup() }
}

const sessionNew = (run) => run.sent.find((frame) => frame.method === 'session/new')

test('a muse seat that writes task-dir or repo opens its session with the lane task dir as its only additional directory, and one that writes none or has no task dir opens with none', async () => {
  const taskDir = scratchDir('muse-task-')
  try {
    for (const [writes, dir] of [['task-dir', taskDir], ['repo', taskDir], ['none', taskDir], ['task-dir', undefined]]) {
      await use('pi-turn', { agent: 'muse', model: 'meta/muse-wonder-1.0', taskDir: dir, definition: { writes }, deps: { repoState: () => '' } }, (run) => {
        assert.equal(run.error, undefined)
        assert.deepEqual(sessionNew(run).params.additionalDirectories, writes !== 'none' && dir ? [resolve(dir)] : undefined)
      })
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('a muse seat launches muse acp with the experimental flag, the stripped model, its effort and onRequest mode, and disables writes unless it writes repo', async () => {
  for (const writes of ['none', 'repo']) await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', definition: { writes } }, (run) => {
    assert.equal(run.error, undefined)
    const [, args, options] = run.launches[0]
    const command = `'${BIN}' 'acp' '--model' 'muse-spark-1.3' '-c' 'model_reasoning_efforts={"muse-spark-1.3":"high"}'`
    assert.ok(args[1].includes(command))
    assert.equal(args[1].includes("'--disable-write'"), writes !== 'repo')
    assert.equal(options.env.MUSE_EXPERIMENTAL_ACP, '1')
    assert.equal(run.sent.find((frame) => frame.method === 'session/set_mode').params.modeId, 'onRequest')
    assert.deepEqual(sessionNew(run).params.mcpServers, [])
  })
})

test('a muse seat launches acp with web tools and foreign personal context disabled', async () => {
  const overrides = ['tools.web_search.mode="off"', 'tools.web_fetch.enabled=false']
  const launch = muse.acpLaunch({ bin: BIN, model: 'muse-spark-1.3', effort: 'high', taskDir: scratchDir('muse-direct-') })
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3' }, (run) => {
    assert.equal(run.error, undefined)
    for (const override of overrides) {
      assert.ok(launch.args.some((arg, i) => arg === '-c' && launch.args[i + 1] === override), override)
      assert.ok(run.launches[0][1][1].includes(`'-c' '${override}'`), override)
    }
    for (const foreign of ['context.foreign_personal_rules=false', 'context.foreign_personal_skills=false']) {
      assert.ok(!launch.args.includes(foreign))
      assert.ok(!run.launches[0][1][1].includes(foreign))
    }
    for (const env of [launch.env, run.launches[0][2].env]) {
      assert.equal(env.MUSE_ENABLE_WEB_TOOLS, '0')
      assert.equal(env.MUSE_WEB_SEARCH_MODE, 'off')
      assert.equal(env.MUSE_EXPERIMENTAL_FOREIGN_PERSONAL_CONTEXT_KILL, '1')
    }
  })
})

test('an inherited web-tool env cannot re-enable web tools on a muse seat', async () => {
  const previous = { MUSE_ENABLE_WEB_TOOLS: process.env.MUSE_ENABLE_WEB_TOOLS, MUSE_WEB_SEARCH_MODE: process.env.MUSE_WEB_SEARCH_MODE }
  try {
    for (const mode of ['hosted', 'client']) {
      const env = { MUSE_ENABLE_WEB_TOOLS: '1', MUSE_WEB_SEARCH_MODE: mode }
      Object.assign(process.env, env)
      const launch = muse.acpLaunch({ bin: BIN, env, taskDir: scratchDir('muse-direct-') })
      await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3' }, (run) => {
        assert.equal(run.error, undefined)
        for (const actual of [launch.env, run.launches[0][2].env]) {
          assert.equal(actual.MUSE_ENABLE_WEB_TOOLS, '0')
          assert.equal(actual.MUSE_WEB_SEARCH_MODE, 'off')
        }
      })
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('a muse launch prepares an isolated home that links only the operator auth file', async () => {
  const root = scratchDir('muse-isolation-')
  const operator = join(root, 'operator')
  const config = join(operator, 'config')
  mkdirSync(join(config, 'muse', 'skills', 'personal'), { recursive: true })
  writeFileSync(join(config, 'muse', 'auth.json'), 'auth')
  writeFileSync(join(config, 'muse', 'settings.json'), 'settings')
  writeFileSync(join(config, 'muse', 'skills', 'personal', 'SKILL.md'), 'personal')
  const taskDir = scratchDir('muse-direct-')
  const launch = muse.acpLaunch({ bin: BIN, taskDir, env: { HOME: operator, XDG_CONFIG_HOME: config, XDG_DATA_HOME: operator, CLAUDE_CONFIG_DIR: operator, CODEX_HOME: operator } })
  const home = join(taskDir, 'muse-home')
  // Muse finds the account login through HOME, so only the config and data dirs move.
  assert.equal(launch.env.HOME, operator)
  assert.deepEqual(readdirSync(home).sort(), ['claude', 'codex', 'config', 'data'])
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    assert.ok(relative(home, launch.env[key]) && !relative(home, launch.env[key]).startsWith('..'), key)
    assert.ok(statSync(launch.env[key]).isDirectory())
  }
  assert.deepEqual(readdirSync(launch.env.XDG_CONFIG_HOME), ['muse'])
  assert.deepEqual(readdirSync(join(launch.env.XDG_CONFIG_HOME, 'muse')), ['auth.json'])
  const linkedAuth = join(launch.env.XDG_CONFIG_HOME, 'muse', 'auth.json')
  assert.ok(lstatSync(linkedAuth).isSymbolicLink())
  assert.equal(readlinkSync(linkedAuth), join(config, 'muse', 'auth.json'))
  for (const key of ['XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) assert.deepEqual(readdirSync(launch.env[key]), [])
  mkdirSync(join(operator, '.config', 'muse'), { recursive: true })
  writeFileSync(join(operator, '.config', 'muse', 'auth.json'), 'fallback auth')
  for (const [sourceHome, expected] of [[operator, join(operator, '.config', 'muse', 'auth.json')], [join(root, 'missing'), null]]) {
    const other = muse.acpLaunch({ bin: BIN, taskDir: scratchDir('muse-direct-'), env: { HOME: sourceHome, XDG_CONFIG_HOME: '' } })
    const auth = join(other.env.XDG_CONFIG_HOME, 'muse', 'auth.json')
    if (expected) assert.equal(readlinkSync(auth), expected)
    else assert.equal(existsSync(auth), false)
  }
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3' }, (run) => {
    assert.equal(run.error, undefined)
    const env = run.launches[0][2].env
    assert.notEqual(basename(env.HOME ?? ''), 'muse-home')
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) assert.equal(basename(dirname(env[key])), 'muse-home', key)
  })
})

test('a muse launch that cannot prepare its isolated home is refused before any seat process starts', async () => {
  const root = scratchDir('muse-isolation-fail-')
  const file = join(root, 'file')
  writeFileSync(file, 'not a directory')
  for (const taskDir of [undefined, 'relative', file]) {
    assert.throws(() => muse.acpLaunch({ bin: BIN, taskDir }), { reason: 'grant-unsupported' })
  }
  const previous = process.env.XDG_CONFIG_HOME
  try {
    process.env.XDG_CONFIG_HOME = file
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3' }, (run) => {
      assert.equal(run.error?.reason, 'grant-unsupported')
      assert.equal(run.launches.length, 0)
    })
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  }
})

test('a muse seat that writes task-dir, names a non-meta model or declares an unsupported extension is refused by name before any process or runtime exists', async () => {
  for (const [label, definition, reason] of [
    ['task-dir', { writes: 'task-dir' }, 'grant-unsupported'],
    ['openai', { model: 'openai/model' }, undefined],
    ['extensions', { extensions: ['readgate', 'unknown'] }, 'grant-unsupported'],
  ]) await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', definition, deps: { exists: () => true, repoState: () => null } }, (run) => {
    assert.match(run.error?.message ?? '', new RegExp(label))
    assert.equal(run.error?.reason, reason)
    assert.equal(run.launches.length, 0)
    assert.deepEqual(run.leftover, [])
  })
})

test('a muse seat granted fff launches with the fff MCP server and CREW_FFF, and one without has neither', async () => {
  const binDir = scratchDir('muse-fff-bin-')
  const fff = join(binDir, 'fff-mcp')
  symlinkSync(BIN, fff)
  for (const granted of [true, false]) await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', grant: true, definition: { extensions: granted ? ['fff'] : [], writes: 'none' }, deps: { env: { PATH: binDir } } }, (run) => {
    assert.equal(run.error, undefined)
    assert.deepEqual(sessionNew(run).params.mcpServers, granted ? [{ name: 'fff', command: fff, args: [], env: [] }] : [])
    assert.equal(run.launches[0][2].env.CREW_FFF, granted ? '1' : '0')
    assert.deepEqual(run.museSkills[0].files.map(([name]) => name), ['alpha', 'beta'])
    assert.match(run.museSkills[0].files[0][1], /name: alpha/)
    assert.ok(sessionNew(run).params.additionalDirectories.includes(run.museSkills[0].dir))
  })
  for (const bad of [{ name: 'other', command: { bin: BIN, args: [] }, url: null }, { name: 'fff', command: null, url: 'https://example.com' }, { name: 'fff', type: 'http', command: { bin: BIN, args: [] }, url: null }]) {
    assert.throws(() => muse.acpLaunch({ bin: BIN, grants: { mcp_servers: [bad] } }), (error) => error.reason === 'grant-unsupported')
  }
  const root = scratchDir('muse-skill-guards-')
  try {
    const [alpha] = makeSkills(root, ['alpha'])
    const [duplicate] = makeSkills(root, ['Alpha'])
    for (const skills of [[dirname(alpha)], [alpha, duplicate]]) {
      assert.throws(() => muse.writeSeatSkills({ taskDir: root, grants: { skills } }), (error) => error.reason === 'grant-unsupported')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a muse readgate seat refuses search and whole-file shell reads at the permission boundary and admits other calls', async () => {
  const root = scratchDir('muse-readgate-')
  try {
    writeFileSync(join(root, 'large'), 'line\n'.repeat(351))
    writeFileSync(join(root, 'small'), 'one\n')
    symlinkSync(BIN, join(root, 'fff-mcp'))
    const permissions = [
      ...['grep x large', 'rg x', ...['grep x', 'rg x', 'find .', 'fd x'].map((command) => `cd ${root} && ${command}`), 'cat large', 'git status', 'echo $UNKNOWN'].map((command, i) => ({ toolCallId: `c${i}`, _update: { sessionUpdate: 'tool_call', toolCallId: `c${i}`, kind: 'execute', title: 'bash', rawInput: { command } } })),
      ...['large', 'small'].map((path, i) => ({ toolCallId: `r${i}`, _update: { sessionUpdate: 'tool_call', toolCallId: `r${i}`, kind: 'read', title: 'read_file', rawInput: { path } } })),
    ]
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', cwd: root, definition: { writes: 'repo', extensions: ['fff', 'readgate'] }, permissions, deps: { env: { PATH: root } } }, (run) => {
      assert.equal(run.error, undefined)
      assert.deepEqual(run.replies.map((reply) => reply?.optionId), ['deny', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny', 'yes', 'yes', 'deny', 'yes'])
      const prompt = run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text
      assert.match(prompt, /ranged read/)
      assert.match(prompt, /mcp__fff__grep/)
      assert.match(prompt, /mcp__fff__find_files/)
    })
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', cwd: root, taskDir: root, definition: { writes: 'repo', extensions: ['readgate'] }, deps: { env: { CREW_FFF: '1' } }, permissions: [{ kind: 'read', rawInput: { path: 'missing' } }, { kind: 'execute', rawInput: { command: 'cat missing' } }, { kind: 'read', rawInput: { path: 'large' } }, { kind: 'execute', rawInput: { command: 'grep x large' } }] }, (run) => {
      assert.equal(run.error, undefined)
      assert.deepEqual(run.replies.map((reply) => reply?.optionId), ['yes', 'yes', 'yes', 'yes'])
      const prompt = run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text
      assert.match(prompt, /ranged read/)
      assert.doesNotMatch(prompt, /mcp__fff__/)
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a muse seat that writes task-dir launches with writes enabled and settles when the worktree is clean before and after the turn', async () => {
  let checks = 0
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-wonder-1.0', definition: { writes: 'task-dir' }, deps: { repoState: () => { checks++; return '' } } }, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.launches.length, 1)
    assert.equal(run.launches[0][1][1].includes("'--disable-write'"), false)
    assert.equal(run.result.usage, null)
    assert.equal(run.result.usage_reason, 'usage-unavailable')
    assert.equal(checks, 2)
    assert.deepEqual(run.leftover, [])
  })
})

test('a muse readgate seat allows a read whose gate inspection fails and journals the failure', async () => {
  const root = scratchDir('muse-readgate-failure-')
  try {
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', cwd: root, taskDir: root, definition: { writes: 'repo', extensions: ['readgate'] }, deps: { exists: () => true }, permissions: [{ kind: 'read', rawInput: { path: '.' } }] }, (run) => {
      assert.equal(run.replies[0]?.optionId, 'yes')
      assert.ok(readFileSync(join(root, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).some((row) => row.read_gate_failure))
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a muse readgate seat journals its read-gate failure row with a numeric at', async () => {
  const root = scratchDir('muse-readgate-failure-')
  try {
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', cwd: root, taskDir: root, definition: { writes: 'repo', extensions: ['readgate'] }, deps: { exists: () => true }, permissions: [{ kind: 'read', rawInput: { path: '.' } }] }, () => {
      const row = readFileSync(join(root, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).find((entry) => entry.read_gate_failure)
      assert.ok(Number.isFinite(row?.at))
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a muse task-dir seat is refused on an unreadable worktree, settles on an unchanged dirty one, and fails when its turn changes the worktree or leaves it unreadable', async () => {
  for (const [states, reason, launches] of [
    [[' M a.mjs sha256:1\0', ' M a.mjs sha256:1\0'], undefined, 1],
    [[null], 'grant-unsupported', 0],
    [[new Error('EPERM')], 'grant-unsupported', 0],
    [[' M a.mjs sha256:1\0', ' M a.mjs sha256:2\0'], 'acp-seat-wrote-repo', 1],
    [['', null], 'acp-seat-repo-unmeasured', 1],
    [['', new Error('EPERM')], 'acp-seat-repo-unmeasured', 1],
  ]) {
    let checks = 0
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-wonder-1.0', definition: { writes: 'task-dir' }, deps: { repoState: () => { const state = states[checks++]; if (state instanceof Error) throw state; return state } } }, (run) => {
      assert.equal(run.error?.reason, reason)
      if (!launches) assert.match(run.error.message, /task-dir/)
      if (reason === 'acp-seat-wrote-repo') assert.match(run.error.message, /a\.mjs/)
      if (!reason) assert.equal(run.result.stopReason, 'end_turn')
      assert.equal(run.launches.length, launches)
      assert.deepEqual(run.leftover, [])
    })
  }
  for (const [after, reason] of [['?? src/x.mjs\0', 'acp-seat-wrote-repo'], [null, 'acp-seat-repo-unmeasured']]) {
    let clock = 0, checks = 0
    const client = { start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1, pollPrompt: () => null,
      cancelPrompt: () => true, close: () => { clock += 6000; return { outcome: 'proven' } } }
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-wonder-1.0', definition: { writes: 'task-dir', wait_s: 1 }, deps: {
      repoState: () => checks++ === 0 ? '' : after, clientFactory: () => client, now: () => clock, sleep: (ms) => { clock += ms },
    } }, (run) => {
      assert.equal(run.error?.reason, reason)
      assert.equal(clock, 7000)
      assert.equal(run.error.sleep_credited_s, undefined, 'awake teardown must not earn suspension credit')
      assert.deepEqual(run.leftover, [])
    })
  }
})

test('the default worktree fingerprint keeps a dirty worktree the muse turn left alone and sees an edit to an already-changed file, a new file and a deletion', async () => {
  for (const [name, mutate] of [
    ['unchanged', () => {}],
    ['a.mjs', (repo) => writeFileSync(join(repo, 'a.mjs'), 'planner edit')],
    ['u.txt', (repo) => writeFileSync(join(repo, 'u.txt'), 'changed untracked')],
    ['c.mjs', (repo) => writeFileSync(join(repo, 'c.mjs'), 'new')],
    ['b.mjs', (repo) => rmSync(join(repo, 'b.mjs'))],
  ]) {
    const repo = scratchDir('muse-fingerprint-')
    try {
      git(repo, 'init')
      for (const file of ['a.mjs', 'b.mjs', 'old.mjs']) writeFileSync(join(repo, file), file)
      git(repo, 'add', '.')
      git(repo, 'commit', '-m', 'base')
      writeFileSync(join(repo, 'a.mjs'), 'builder edit')
      git(repo, 'mv', 'old.mjs', 'new.mjs')
      writeFileSync(join(repo, 'u.txt'), 'untracked')
      const client = { start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1,
        pollPrompt: () => { mutate(repo); return { stopReason: 'end_turn' } }, close: () => ({ outcome: 'proven' }) }
      await use('pi-turn', { agent: 'muse', model: 'meta/muse-wonder-1.0', cwd: repo, definition: { writes: 'task-dir' }, deps: { clientFactory: () => client } }, (run) => {
        assert.equal(run.error?.reason, name === 'unchanged' ? undefined : 'acp-seat-wrote-repo', name)
        if (name === 'unchanged') assert.equal(run.result.stopReason, 'end_turn')
        if (name === 'a.mjs') assert.match(run.error.message, /a\.mjs/)
        assert.deepEqual(run.leftover, [])
      })
    } finally { rmSync(repo, { recursive: true, force: true }) }
  }
})

test('a muse permission naming only its toolCallId is decided on the earlier tool_call update, chained commands per segment, and an unseen id is refused', async () => {
  const permissions = [
    ...['git status', 'cd /tmp && git status', 'git status && git push'].map((command, i) => ({ toolCallId: `c${i}`, _update: { sessionUpdate: 'tool_call', toolCallId: `c${i}`, kind: 'execute', title: 'bash', rawInput: { command } } })),
    { toolCallId: 'edit', _update: { sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', title: 'write_file', rawInput: { path: '/tmp/file', content: 'x' }, locations: [{ path: '/tmp/file' }] } },
    { toolCallId: 'merged', rawInput: { command: 'git status && git push' }, title: 'frame', _update: [
      { sessionUpdate: 'tool_call', toolCallId: 'merged', kind: 'execute', title: 'old' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'merged', rawInput: { command: 'git status' } },
    ] },
    { toolCallId: 'unseen' },
  ]
  for (const [agent, writes, expected] of [
    ['muse', 'none', ['yes', 'deny', 'deny', 'deny', 'deny', 'deny']],
    ['muse', 'repo', ['yes', 'yes', 'yes', 'deny', 'yes', 'deny']],
    ['pi', 'none', ['deny', 'deny', 'deny', 'deny', 'deny', 'deny']],
  ]) await use('pi-turn', { agent, model: agent === 'muse' ? 'meta/muse-spark-1.3' : 'openai/model', definition: { writes }, permissions, permissionsOnlyFirst: true }, (run) => {
    assert.equal(run.error, undefined)
    assert.deepEqual(run.replies.map((reply) => reply?.optionId), expected)
    const rows = run.rows.filter((row) => row.kind === 'permission')
    assert.deepEqual(rows.map((row) => row.tool), agent === 'muse' ? ['execute', 'execute', 'execute', 'edit', 'execute', null] : [null, null, null, null, null, null])
    assert.equal(rows[4].title, 'frame')
  })
})

test('a muse turn reports usage null with the usage-unavailable reason, never the usage_update context window', async () => {
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', usageUpdate: true, promptUsage: { input_tokens: 9, output_tokens: 3 } }, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.usage, null)
    assert.equal(run.result.usage_reason, 'usage-unavailable')
    assert.ok(run.rows.some((row) => row.update?.sessionUpdate === 'usage_update'))
  })
})

// MUTATION: removing `at` from recordUpdate loses the explicit receipt-time oracle.
test('every routed update lands once, timestamped, in order, after the existing sentinel row (known and unknown kinds)', async () => {
  for (const name of ['claude-turn', 'claude-turn-rawsdk', 'pi-turn', 'claude-cancel', 'pi-cancel']) {
    await use(name, { unknown: true }, (run) => {
      assert.equal(run.error, undefined, name)
      assert.ok(run.expected.length > 0, `${name} recorded updates`)
      assert.ok(run.expected.some((row) => row.update.sessionUpdate === 'future_recorded_update'), `${name} unknown kind`)
      assert.deepEqual(run.rows, [{ prior: true }, ...run.expected])
      assert.equal(run.result.stopReason, name.endsWith('cancel') ? 'cancelled' : 'end_turn')
    })
  }
})

test('the supplied prompt is sent exactly once as one text block, including an empty prompt', async () => {
  for (const prompt of ['fixture prompt', '']) {
    await use('claude-turn', { prompt }, (run) => {
      const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
      assert.equal(prompts.length, 1)
      assert.deepEqual(prompts[0].params.prompt, [{ type: 'text', text: prompt }])
    })
  }
})

const LEAN_CLAUDE_PROMPT = 'You are a coding agent. Work in the current directory with the tools you have. Prefer short command output: use quiet or dot reporters and tail long logs. Be concise.'

test('every lean Claude seat launches with the plain-string system prompt asking for short command output, whatever its role or writes', async () => {
  for (const role of [undefined, 'lead', 'planner', 'builder', 'reviewer', 'tech-lead']) {
    for (const writes of ['none', 'task-dir', 'repo']) {
      await use('claude-turn', { definition: { ...(role === undefined ? {} : { role }), writes } }, (run) => {
        assert.equal(run.error, undefined, `${role}/${writes}`)
        const meta = sessionNew(run).params._meta
        assert.equal(typeof meta.systemPrompt, 'string')
        assert.equal(meta.systemPrompt, LEAN_CLAUDE_PROMPT)
        assert.match(meta.systemPrompt, /short command output/)
        assert.equal(meta.claudeCode.options.model, 'claude-opus-4-6')
        assert.equal(meta.claudeCode.options.extraArgs.effort, 'high')
        assert.deepEqual(meta.claudeCode.options.settingSources, [])
        assert.equal(meta.claudeCode.options.settings, claude.CLAUDE_SEAT_SETTINGS)
        assert.deepEqual(JSON.parse(readFileSync(meta.claudeCode.options.settings, 'utf8')).attribution, { commit: '', pr: '' })
      })
    }
  }
})

test('a lean Pi seat launches with no system prompt meta, and its supplied prompt is still sent once', async () => {
  for (const writes of ['none', 'task-dir', 'repo']) {
    await use('pi-turn', { definition: { writes } }, (run) => {
      assert.equal(run.error, undefined)
      assert.equal(Object.hasOwn(sessionNew(run).params._meta ?? {}, 'systemPrompt'), false)
      const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
      assert.deepEqual(prompts.map((frame) => frame.params.prompt), [[{ type: 'text', text: 'fixture prompt' }]])
    })
  }
})

test('a typed provider refusal is returned unchanged and the stream still records its updates', async () => {
  await use('claude-refusal-auth', {}, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.stopReason, null)
    assert.equal(run.result.refusal.errorKind, 'authentication_failed')
    assert.deepEqual(run.rows, [{ prior: true }, ...run.expected])
  })
})

test('Claude session/new carries the stripped model id and each requested effort', async () => {
  for (const effort of ['low', 'medium', 'high']) {
    await use('claude-turn', { effort }, (run) => {
      const options = sessionNew(run).params._meta.claudeCode.options
      assert.equal(options.model, 'claude-opus-4-6')
      assert.equal(options.extraArgs.effort, effort)
    })
  }
})

test('granted skills become exactly one plugin with complete support files; no skills means no plugin', async () => {
  await use('claude-turn', { grant: true }, (run) => {
    assert.equal(run.error, undefined)
    const entries = sessionNew(run).params._meta.claudeCode.options.plugins
    assert.equal(entries.length, 1)
    assert.equal(entries[0].type, 'local')
    assert.deepEqual(run.plugins[0].names, ['alpha', 'beta'])
    for (const file of run.plugins[0].files) {
      assert.ok(file.skill.includes(`name: ${file.name}`))
      assert.equal(file.reference, `${file.name}-reference`)
    }
  })
  for (const skills of [undefined, []]) {
    await use('claude-turn', { definition: { skills } }, (run) => {
      assert.equal(run.error, undefined)
      assert.equal(Object.hasOwn(sessionNew(run).params._meta.claudeCode.options, 'plugins'), false)
    })
  }
})

test('a skill identifier resolves to this checkout skills/<name>/SKILL.md, not the seat cwd', async () => {
  await use('claude-turn', { skills: ['qa-test-writing'] }, (run) => {
    assert.equal(run.error, undefined)
    assert.deepEqual(run.plugins[0].names, ['qa-test-writing'])
    assert.equal(run.plugins[0].files[0].skill, readFileSync(join(ROOT, 'skills', 'qa-test-writing', 'SKILL.md'), 'utf8'))
  })
})

test('a cwd-relative skill path is accepted', async () => {
  const run = await replaySeat('claude-turn', { grant: true })
  try {
    const again = await replaySeat('claude-turn', { cwd: run.root, skills: ['alpha/SKILL.md'] })
    try {
      assert.equal(again.error, undefined)
      assert.deepEqual(again.plugins[0].names, ['alpha'])
    } finally { again.cleanup() }
  } finally { run.cleanup() }
})

test('the Pi launch runs this checkout bridge with the full provider/id model and the frozen worker path', async () => {
  const taskDir = scratchDir('acp-live-node-')
  const execPath = join(taskDir, 'original-node')
  const node = join(taskDir, 'node')
  const journal = join(taskDir, 'journal.jsonl')
  const deps = { execPath, env: { PATH: taskDir } }
  for (const path of [execPath, node, join(taskDir, 'fff-mcp')]) writeFileSync(path, '', { mode: 0o755 })
  writeFileSync(journal, '')
  const bridge = resolve(ROOT, 'crew/pi/acp-bridge.mjs')
  for (const interpreter of [execPath, node]) {
    await use('pi-turn', { taskDir, deps }, (run) => {
      assert.equal(run.error, undefined)
      const [, args, spawnOptions] = run.launches[0]
      const shell = args[1]
      assert.ok(shell.includes(bridge))
      assert.ok(shell.includes('--model') && shell.includes('openai-codex/gpt-6.1-sol'))
      assert.ok(!shell.includes(' openai/gpt-6.1-sol'))
      assert.ok(shell.includes('--thinking') && shell.includes('high'))
      assert.equal(spawnOptions.env.CREW_PI_BIN, BIN)
      assert.ok(shell.includes(`'${interpreter}' '${bridge}'`), `expected bridge interpreter ${interpreter}`)
      assert.equal(run.result.stopReason, 'end_turn')
      assert.deepEqual(run.rows.slice(1), run.expected)
    })
    if (interpreter === execPath) {
      assert.deepEqual(readFileSync(journal, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((row) => row.node_binary_substitution), [])
      rmSync(execPath)
    }
  }
  const [{ at, ...diagnostic }, ...extraRows] = readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse).filter((row) => row.node_binary_substitution)
  assert.equal(typeof at, 'number')
  assert.deepEqual(diagnostic, { node_binary_substitution: { old_path: execPath, new_path: node } })
  assert.deepEqual(extraRows, [])

  await use('claude-turn', { deps, definition: { role: 'planner', writes: 'task-dir', extensions: ['fff', 'subagent'] } }, (run) => {
    assert.equal(run.error, undefined)
    const env = run.launches[0][2].env
    for (const key of ['CREW_READ_ONLY_NODE', 'CREW_FFF_NODE', 'CREW_SCOUT_NODE']) assert.equal(env[key], node, key)
    assert.equal(env.CLAUDE_CODE_EXECUTABLE, BIN)
  })
  await use('pi-turn', { deps, agent: 'muse', model: 'meta/muse-spark-1.3', definition: { role: 'builder', extensions: ['subagent'] } }, (run) => {
    assert.equal(run.error, undefined)
    const server = sessionNew(run).params.mcpServers.find(({ name }) => name === 'crew-extras')
    assert.equal(server.command, node)
    assert.equal(server.env.find(({ name }) => name === 'CREW_PI_BINARY').value, BIN)
  })
  rmSync(node)
  await use('pi-turn', { taskDir, deps }, (run) => {
    assert.equal(run.error?.code, 'ACP_BINARY_MISSING')
    assert.ok(run.error.message.includes(execPath))
    assert.match(run.error.message, /"node".*PATH/)
    assert.deepEqual(run.launches, [])
  })
})

// MUTATION: pass definition.model to pi unchanged and an openai seat launches on the metered provider.
test('a pi seat launches with the legacy provider mapping: openai becomes openai-codex, anthropic and meta stay', async () => {
  for (const [model, launched] of [['openai/gpt-6.1-sol', 'openai-codex/gpt-6.1-sol'], ['anthropic/claude-opus-4-6', 'anthropic/claude-opus-4-6'], ['meta/llama-5', 'meta/llama-5']]) {
    await use('pi-turn', { model }, (run) => {
      assert.equal(run.error, undefined, model)
      assert.equal(run.result.stopReason, 'end_turn', model)
      const shell = run.launches[0][1][1]
      assert.ok(shell.includes(launched), model)
      assert.ok(launched === model || !shell.includes(model), model)
    })
  }
})

// MUTATION: drop the own-property guard and a prototype name or an unmapped provider launches.
test('a pi seat with an unmapped or prototype provider is refused by name before any process or runtime exists', async () => {
  for (const provider of ['mistral', 'constructor']) {
    await use('pi-turn', { model: `${provider}/some-model` }, (run) => {
      assert.match(run.error?.message ?? '', new RegExp(`no pi provider for roster provider.*${provider}`, 'i'), provider)
      assert.equal(run.launches.length, 0, provider)
      assert.deepEqual(run.leftover, [], provider)
    })
  }
})

test('Pi receives the same explicit skill paths as --skill arguments', async () => {
  await use('pi-turn', { grant: true }, (run) => {
    assert.equal(run.error, undefined)
    const shell = run.launches[0][1][1]
    for (const path of run.skills) assert.ok(shell.includes(path), path)
  })
})

test('a recording failure never changes the turn result (directory output, EPERM, EIO)', async () => {
  for (const name of ['claude-turn', 'pi-turn', 'claude-refusal-auth', 'claude-cancel']) {
    const expected = await use(name, {}, (run) => { assert.equal(run.error, undefined); return run.result })
    for (const options of [{ unwritable: true }, { appendError: 'EPERM' }, { appendError: 'EIO' }]) {
      await use(name, options, (run) => {
        assert.equal(run.error, undefined, name)
        assert.deepEqual(run.result, expected, name)
      })
    }
  }
})

test('an unsupported agent (unknown, empty, null) is refused by name before any process or runtime exists', async () => {
  for (const agent of ['unsupported', '', null, undefined]) {
    await use('pi-turn', { definition: { agent } }, (run) => {
      assert.match(run.error?.message ?? '', /unsupported agent/)
      assert.equal(run.launches.length, 0)
      assert.deepEqual(run.leftover, [])
    })
  }
})

test('malformed launch inputs are refused, never coerced, before any process starts', async () => {
  const bad = [
    { definition: { model: 'no-slash' } }, { definition: { model: 7 } }, { definition: { effort: 'turbo' } },
    { definition: { effort: undefined } }, { definition: { skills: 'alpha' } }, { skills: [''] }, { skills: [7] },
    { skills: ['../escape'] }, { cwd: '' }, { prompt: 7 },
  ]
  for (const options of bad) {
    await use('claude-turn', options, (run) => {
      assert.ok(run.error, JSON.stringify(options))
      assert.equal(run.launches.length, 0, JSON.stringify(options))
      assert.deepEqual(run.leftover, [])
    })
  }
})

test('a missing, directory, duplicate or case-colliding skill refuses before any process starts', async () => {
  const root = scratchDir('acp-seat-skills-')
  const [alpha] = makeSkills(root, ['alpha'])
  const [upper] = makeSkills(join(root, 'u'), ['Alpha'])
  mkdirSync(join(root, 'dir', 'SKILL.md'), { recursive: true })
  const cases = {
    missing: [join(root, 'none', 'SKILL.md')],
    directory: [join(root, 'dir', 'SKILL.md')],
    duplicate: [alpha, alpha],
    'case collision': [alpha, upper],
  }
  for (const [label, skills] of Object.entries(cases)) {
    for (const name of ['claude-turn', 'pi-turn']) {
      if (name === 'pi-turn' && ['duplicate', 'case collision'].includes(label)) continue
      await use(name, { skills }, (run) => {
        assert.ok(run.error, `${name} ${label}`)
        assert.equal(run.launches.length, 0, `${name} ${label}`)
        assert.deepEqual(run.leftover, [])
      })
    }
  }
})

test('denied skill materialisation refuses, unlike denied recording', async () => {
  const deps = { skillDeps: { cpSync: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) } } }
  await use('claude-turn', { grant: true, deps }, (run) => {
    assert.equal(run.error?.code, 'EPERM')
    assert.equal(run.launches.length, 0)
    assert.deepEqual(run.leftover, [])
  })
})

test('a binary that cannot be resolved refuses before any process starts', async () => {
  const dir = scratchDir('acp-seat-path-')
  for (const [name, binaries] of [['claude-turn', {}], ['pi-turn', {}], ['claude-turn', { claudeAcp: 'relative/acp', claude: BIN }]]) {
    await use(name, { binaries, deps: { env: { PATH: `relative:${dir}` } } }, (run) => {
      assert.match(run.error?.message ?? '', /binary/)
      assert.equal(run.launches.length, 0)
      assert.deepEqual(run.leftover, [])
    })
  }
})

test('an explicit absolute binary that is missing, a directory or not executable is refused by name before any process starts', async () => {
  const dir = scratchDir('acp-seat-explicit-')
  const plain = join(dir, 'plain')
  writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 })
  const subdir = join(dir, 'subdir')
  mkdirSync(subdir)
  const cases = [
    ['claude-turn', { claudeAcp: join(dir, 'missing'), claude: BIN }, join(dir, 'missing')],
    ['claude-turn', { claudeAcp: BIN, claude: join(dir, 'missing') }, join(dir, 'missing')],
    ['claude-turn', { claudeAcp: plain, claude: BIN }, plain],
    ['claude-turn', { claudeAcp: BIN, claude: subdir }, subdir],
    ['pi-turn', { pi: join(dir, 'missing') }, join(dir, 'missing')],
    ['pi-turn', { pi: plain }, plain],
  ]
  for (const [name, binaries, path] of cases) {
    await use(name, { binaries }, (run) => {
      assert.match(run.error?.message ?? '', /is not an executable file/, `${name} ${path}`)
      assert.ok(run.error.message.includes(JSON.stringify(path)), `${name} ${path}`)
      assert.equal(run.launches.length, 0, `${name} ${path}`)
      assert.deepEqual(run.leftover, [])
    })
  }
})

test('a PATH binary is found only through an absolute directory', async () => {
  const dir = scratchDir('acp-seat-path-')
  writeFileSync(join(dir, 'pi'), '#!/bin/sh\n', { mode: 0o755 })
  await use('pi-turn', { binaries: {}, deps: { env: { PATH: `relative:${dir}` } } }, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.launches[0][2].env.CREW_PI_BIN, join(dir, 'pi'))
  })
})

test('a startup failure is preserved and its private runtime removed', async () => {
  await use('claude-turn', { spawnThrows: true }, (run) => {
    assert.match(run.error?.message ?? '', /spawn denied/)
    assert.deepEqual(run.leftover, [])
    assert.equal(readFileSync(run.sessionFile, 'utf8'), '{"prior":true}\n')
  })
})

test('a prompt transport failure is preserved and the client is still closed', async () => {
  await use('claude-turn', { writeError: 'EIO' }, (run) => {
    assert.equal(run.error?.code, 'EIO')
    assert.ok(run.kills.length > 0)
    assert.deepEqual(run.leftover, [])
  })
})

test('the runtime is removed once teardown is proven and retained when it is not', async () => {
  const taskDir = scratchDir('acp-seat-journal-')
  const journal = join(taskDir, 'journal.jsonl')
  const role = 'builder'
  const diagnostics = [
    { acp_unknown_request: { role, method: 'future/request' } },
    { acp_unknown_notification: { role, method: 'future/notification' } },
    { acp_cancel_failed: { role, reason: 'EIO', bytesWritten: 0 } },
    { acp_cancel_skipped: { role, reason: 'torn-frame', bytesWritten: 5 } },
  ].map((row) => ({ at: 1234, ...row }))
  const clientFactory = (spec) => {
    for (const row of diagnostics) spec.deps.log?.(row)
    return acpClient(spec)
  }
  try {
    for (const [name, outcome, reason, options] of [
      ['claude-turn', 'proven', 'exit-marker', { unknown: true, permissions: [edit(join(taskDir, 'plan.md'), 'file_path')], deps: { clientFactory } }],
      ['claude-turn', 'failed', 'probe', { noExit: true }],
      ['claude-turn', 'unproven', 'probe', { noExit: true, probeError: 'EIO' }],
      ['claude-refusal-ratelimit', 'proven', 'exit-marker', {}],
    ]) {
      await use(name, { taskDir, definition: { role, writes: 'repo' }, ...options }, (run) => {
        assert.equal(run.error, undefined)
        assert.equal(run.leftover.length, outcome === 'proven' ? 0 : 1)
        for (const dir of run.leftover) assert.ok(existsSync(dir))
        const refused = fixture(name).find(({ frame }) => frame?.error)?.frame.error
        const refusal = refused ? { code: refused.code, message: refused.message, errorKind: refused.data.errorKind } : null
        assert.equal(run.result.stopReason, refused ? null : 'end_turn')
        assert.deepEqual(run.result.refusal, refusal)
        assert.deepEqual(run.rows.filter((row) => row.update), run.expected)
        assert.ok(run.rows.every((row) => !Object.keys(row).some((key) => key.startsWith('acp_'))))

        const rows = existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse) : []
        const forced = options.noExit ? { descendants: { unswept: 'unreadable-table' } } : {}
        assert.deepEqual(rows.filter((row) => row.acp_teardown).map((row) => row.acp_teardown), [{ role, outcome, reason, ...forced }])
        assert.deepEqual(rows.filter((row) => row.at === 1234), options.deps ? diagnostics : [])
        assert.ok(rows.every((row, i) => Number.isFinite(row.at) && stateless(rows, row, i)))
        assert.deepEqual(rows.filter((row) => row.acp_turn_refused).map((row) => row.acp_turn_refused), refusal ? [{ role, ...refusal }] : [])
        assert.deepEqual(rows.filter((row) => row.acp_permission).map((row) => row.acp_permission), options.permissions ? [{ role, policy: 'injected', optionId: 'yes', tool: 'edit' }] : [])
        assert.deepEqual(rows.filter((row) => row.acp_unknown_update).map((row) => row.acp_unknown_update), run.expected
          .map(({ update }) => update.sessionUpdate).filter((kind) => !ACP_UPDATE_KINDS.includes(kind)).map((sessionUpdate) => ({ role, sessionUpdate })))
      })
      rmSync(journal, { force: true })
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('the session file and granted skill sources survive the run', async () => {
  await use('claude-turn', { grant: true }, (run) => {
    assert.ok(existsSync(run.sessionFile))
    for (const path of run.skills) assert.ok(existsSync(path))
  })
})

// ---- permission decisions: the effective definition's writes and the lane task directory ----

let calls = 0
const edit = (path, key = 'path') => ({ toolCallId: `edit-${++calls}`, kind: 'edit', title: 'write', rawInput: { [key]: path, content: 'after' } })
const shell = (command) => ({ toolCallId: `shell-${++calls}`, kind: 'execute', title: 'bash', rawInput: { command } })
const verdict = (reply) => (reply?.outcome === 'cancelled' ? 'cancelled' : reply?.optionId === 'yes' ? 'allow' : reply?.outcome === 'selected' ? 'reject' : reply)

// A worktree, a lane task directory and everything outside both, with the links an escape would use.
async function withPermissionTree(inspect) {
  const root = realpathSync(scratchDir('acp-seat-permission-'))
  const work = join(root, 'work'), task = join(root, 'task'), outside = join(root, 'outside')
  for (const dir of [work, task, outside, `${work}-sibling`]) mkdirSync(dir)
  writeFileSync(join(work, 'existing'), 'before')
  writeFileSync(join(task, 'existing'), 'before')
  symlinkSync(outside, join(work, 'escape'))
  symlinkSync(outside, join(task, 'escape'))
  symlinkSync(join(outside, 'absent'), join(task, 'dangling'))
  try { return await inspect({ root, work, task, outside }) } finally { rmSync(root, { recursive: true, force: true }) }
}

// Replays the permission requests through the real seat and returns one verdict per request.
async function decide(tree, writes, requests, { name = 'pi-turn', ...options } = {}) {
  const run = await replaySeat(name, { cwd: tree.work, taskDir: tree.task, permissions: requests, ...options, definition: { role: 'planner', writes, ...options.definition } })
  try {
    assert.equal(run.error, undefined)
    return { verdicts: run.replies.map(verdict), rows: run.rows.filter((row) => row.kind === 'permission'), run: { sent: run.sent, rows: run.rows, expected: run.expected, plugins: run.plugins, launches: run.launches } }
  } finally { run.cleanup() }
}

test('a granted edit with only usage updates stalls after 120 credited seconds', async () => {
  await withPermissionTree(async ({ work, task, outside }) => {
    const returnPath = join(task, 'reviewer-6.json'), journal = join(task, 'journal.jsonl')
    const progress = { sessionUpdate: 'future_recorded_update' }
    const grant = { ...edit(returnPath, 'file_path'), _update: progress }
    const usage = { sessionUpdate: 'usage_update', used: 500, size: 1000 }
    const sleepMs = 3_600_000, grantDelayMs = 1000, epoch = 1700000000123
    for (const [name, tail, next, replies, silenceS] of [
      ['usage only', [usage], [], ['allow'], 120],
      ['same-tick progress', [usage, progress], [], ['allow'], 125],
      ['execute', [usage], [shell('git status')], ['allow', 'allow'], 125],
      ['rejected edit', [usage], [edit(join(outside, 'fresh'))], ['allow', 'reject'], 125],
      ['cancelled edit', [usage], [{ ...edit(returnPath), _options: [] }], ['allow', 'cancelled'], 125],
    ]) {
      const stalls = silenceS === 120
      let elapsed = 0
      const wallNow = () => epoch + elapsed
      await use('claude-turn', {
        cwd: work, taskDir: task, definition: { role: 'reviewer', writes: 'task-dir', wait_s: 125 },
        permissions: [grant, ...next], pendingPromptUpdates: tail, clientNow: wallNow,
        onPrompt: () => { elapsed += grantDelayMs },
        deps: {
          recordNow: wallNow, now: () => elapsed,
          wait: (ms) => { elapsed += ms + (elapsed === 2000 ? sleepMs : 0) },
        },
      }, (run) => {
        assert.deepEqual(run.replies.map(verdict), replies, name)
        assert.equal(run.error?.reason, stalls ? 'acp-permission-stall' : 'acp-seat-deadline', name)
        assert.equal(run.sent.filter((frame) => frame.method === 'session/cancel').length, 1, name)
        assert.equal(elapsed - sleepMs, silenceS * 1000 + (stalls ? grantDelayMs : 0), name)
        assert.equal(run.error.sleep_credited_s, sleepMs / 1000, name)
        assert.deepEqual(run.error.usage_partial, { kind: 'context', used: 500 }, name)
        assert.ok(!existsSync(returnPath), name)
        const rows = readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse)
        const cuts = rows.filter((row) => row.acp_permission_stall)
        assert.deepEqual(cuts, stalls ? [{ at: wallNow(), acp_permission_stall: { role: 'reviewer', tool: 'edit', permission_at: epoch + grantDelayMs, silence_s: silenceS } }] : [], name)
        assert.ok(cuts.every((row) => stateless(rows, row, rows.indexOf(row))), name)
      })
      rmSync(journal)
    }
  })
})

test('read-only seat launches carry a launch-authoritative flag, repo seats disable it, and chains are decided per segment', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['git status --short && git diff --stat', 'git status && git push']
    mkdirSync(join(tree.work, 'child'))
    const requests = commands.map(shell)
    const scoped = [shell(`git -C '${tree.work}' status`), shell('git -C child ls-tree HEAD'), shell('git -C child add f'), shell('git -C .. status')]
    scoped[3].rawInput.seatRoot = tree.root
    const reads = [
      "grep -n 'foo$' f", 'grep -rn foo crew | sort | uniq -c', 'echo ---', String.raw`printf '%s\n' ok`,
      'sort -u f', 'cut -d: -f1 f', 'cat f | tr a b', 'uniq -c f', 'diff -u f g', 'shasum -a 256 f',
      'git cat-file -p HEAD', 'git ls-tree HEAD', 'git merge-base HEAD main', 'git rev-list --count HEAD', 'git range-diff A..B C..D',
    ].map(shell)
    const museSeat = { name: 'pi-turn', agent: 'muse', model: 'meta/muse-wonder-1.0', permissionsOnlyFirst: true, deps: { repoState: () => '' } }
    for (const options of [{ name: 'pi-turn' }, { name: 'claude-turn' }, museSeat]) for (const writes of ['none', 'task-dir', 'repo']) {
      const repo = writes === 'repo'
      if (repo && options === museSeat) continue
      const label = `${options.agent ?? options.name}/${writes}`
      const { verdicts, run } = await decide(tree, writes, repo ? requests : [...requests, ...scoped, ...reads], options)
      const expected = repo ? ['allow', 'allow'] : ['allow', 'reject', 'allow', 'allow', 'reject', 'reject', ...reads.map(() => 'allow')]
      assert.deepEqual(verdicts, expected, label)
      if (options === museSeat) {
        const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
        assert.match(prompts[1]?.params.prompt[0].text ?? '', /Not read-only: "git push" \(not on the read-only list\)/, label)
      }
      const env = run.launches[0][2].env
      assert.equal(env.CREW_READ_ONLY, repo ? '0' : '1', label)
      assert.equal(env.CREW_READ_ONLY_NODE, process.execPath)
      assert.ok(env.CREW_READ_ONLY_HOOK.endsWith('crew/adapters/claude-readonly.mjs'))
    }
  })
})

test('seat launches name their root directory for the read-only git check (#2351)', async () => {
  await withPermissionTree(async (tree) => {
    for (const name of ['pi-turn', 'claude-turn']) for (const writes of ['none', 'task-dir', 'repo']) {
      const { run } = await decide(tree, writes, [{ kind: 'execute', title: 'shell', rawInput: { command: 'git status' } }], { name })
      assert.equal(run.launches[0][2].env.CREW_READ_ONLY_ROOT, resolve(tree.work), `${name}/${writes}`)
    }
  })
})

test('task-dir seats write the lane task directory, new and nested files included, never the worktree (Pi path and Claude file_path)', async () => {
  await withPermissionTree(async (tree) => {
    for (const [name, key] of [['pi-turn', 'path'], ['claude-turn', 'file_path']]) {
      const allowed = [edit(join(tree.task, 'existing'), key), edit(join(tree.task, 'new', 'deep', 'gate.mjs'), key), edit(relative(tree.work, join(tree.task, 'plan.md')), key)]
      assert.deepEqual((await decide(tree, 'task-dir', allowed, { name })).verdicts, ['allow', 'allow', 'allow'], name)
      const denied = [edit(join(tree.work, 'existing'), key), edit('fresh.mjs', key)]
      assert.deepEqual((await decide(tree, 'task-dir', denied, { name })).verdicts, ['reject', 'reject'], name)
    }
  })
})

test('repo seats write the worktree and the lane task directory, nothing else', async () => {
  await withPermissionTree(async (tree) => {
    const { verdicts } = (await decide(tree, 'repo', [
      edit('existing'), edit(join(tree.work, 'new', 'code.mjs')), edit(join(tree.task, 'return.json')),
      edit(join(tree.outside, 'new')), edit(join(`${tree.work}-sibling`, 'new')), edit('../outside/new'),
      edit(join(tree.work, 'escape', 'new')), edit(join(tree.task, 'escape', 'new')), edit(join(tree.task, 'dangling')),
      edit(`${tree.task}/escape/../new`), edit(join(tree.work, 'existing', 'child')),
    ]))
    assert.deepEqual(verdicts, ['allow', 'allow', 'allow', ...Array(8).fill('reject')])
  })
})

test("a task-dir or repo seat never writes the lane journal or another seat's return, and its own return stays writable", async () => {
  await withPermissionTree(async (tree) => {
    writeFileSync(join(tree.task, 'journal.jsonl'), '')
    symlinkSync(join(tree.task, 'journal.jsonl'), join(tree.work, 'journal-alias'))
    const denied = [join(tree.task, 'journal.jsonl'), relative(tree.work, join(tree.task, 'journal.jsonl')), join(tree.task, 'JOURNAL.jsonl'), join(tree.work, 'journal-alias'), ...['reviewer-1.json', 'builder-2.json', 'tech-lead-1.json'].map((name) => join(tree.task, name))]
    const allowed = ['planner-1.json', 'plan.md', 'new/artifact.json', 'reviewer-notes.md'].map((name) => join(tree.task, name))
    for (const [name, key] of [['pi-turn', 'path'], ['claude-turn', 'file_path']]) for (const writes of ['task-dir', 'repo']) for (const kind of ['edit', 'write', 'delete']) {
      const { verdicts, run } = await decide(tree, writes, [...denied, ...allowed].map((path) => ({ ...edit(path, key), kind })), { name })
      const label = `${name}/${writes}/${kind}`
      if (name === 'claude-turn') assertClaudeApproval(run, TOOL_DEFAULTS[writes], writes, label)
      assert.deepEqual(verdicts, [...denied.map(() => 'reject'), ...allowed.map(() => 'allow')], label)
    }
  })
})

test('a task-dir or repo seat never edits, writes or deletes a lean session record, and the rest of the task directory stays writable', async () => {
  const root = realpathSync(scratchDir('acp-seat-lean-'))
  try {
    for (const placement of ['external', 'nested', 'symlinked']) {
      for (const existing of [false, true]) {
        const home = join(root, `${placement}-${existing}`)
        const work = join(home, 'work')
        const task = placement === 'nested' ? join(work, 'task') : join(home, 'task')
        mkdirSync(task, { recursive: true })
        mkdirSync(work, { recursive: true })
        const lean = join(task, 'lean')
        if (existing) {
          mkdirSync(join(lean, 'planner'), { recursive: true })
          writeFileSync(join(lean, 'planner', 'turn.jsonl'), 'trusted\n')
        }
        symlinkSync(lean, join(work, 'session-alias'))
        const taskDir = placement === 'symlinked' ? join(home, 'task-alias') : task
        if (placement === 'symlinked') symlinkSync(task, taskDir)
        const denied = [
          lean, join(lean, 'planner', 'turn.jsonl'), join(lean, 'new', 'deep.jsonl'), `${task}/./lean/planner/turn.jsonl`,
          relative(work, join(lean, 'planner', 'turn.jsonl')), join(work, 'session-alias', 'planner', 'turn.jsonl'),
          join(taskDir, 'lean', 'planner', 'turn.jsonl'), join(task, 'LEAN', 'planner', 'turn.jsonl'), join(task, 'Lean', 'new.jsonl'),
        ]
        const allowed = [
          join(task, 'plan.md'), join(task, 'gate.mjs'), join(task, 'return.json'), join(task, 'new', 'artifact.json'),
          join(task, 'leaner', 'keep.jsonl'), join(task, 'lean-other', 'keep.jsonl'),
        ]
        for (const [name, key] of [['pi-turn', 'path'], ['claude-turn', 'file_path']]) {
          for (const writes of ['task-dir', 'repo']) {
            for (const kind of ['edit', 'write', 'delete']) {
              const request = (path) => ({ ...edit(path, key), kind })
              const { verdicts, run } = await decide({ work, task: taskDir }, writes, [...denied, ...allowed].map(request), { name })
              const label = `${placement}/${existing}/${name}/${writes}/${kind}`
              if (name === 'claude-turn') assertClaudeApproval(run, TOOL_DEFAULTS[writes], writes, label)
              assert.deepEqual(verdicts, [...denied.map(() => 'reject'), ...allowed.map(() => 'allow')], label)
            }
          }
        }
        if (existing) assert.equal(readFileSync(join(lean, 'planner', 'turn.jsonl'), 'utf8'), 'trusted\n')
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('writes none rejects every file mutation in every root', async () => {
  await withPermissionTree(async (tree) => {
    const { verdicts } = (await decide(tree, 'none', [edit(join(tree.task, 'existing')), edit('existing'), edit(join(tree.outside, 'new'))]))
    assert.deepEqual(verdicts, ['reject', 'reject', 'reject'])
  })
})

test('missing, unknown or role-implied writes grant nothing', async () => {
  await withPermissionTree(async (tree) => {
    for (const writes of [undefined, null, 'admin', '']) {
      const { verdicts, rows } = (await decide(tree, writes, [edit('existing'), edit(join(tree.task, 'existing'))], { definition: { role: 'builder', writes } }))
      assert.deepEqual(verdicts, ['reject', 'reject'], String(writes))
      assert.deepEqual(rows.map((row) => row.writes), ['none', 'none'])
    }
  })
})

test('shell: repo seats run commands, others only the read-only allowlist', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['touch nope', 'cat existing > nope', 'git status', 'cat existing']
    for (const writes of ['task-dir', 'none']) {
      assert.deepEqual((await decide(tree, writes, commands.map(shell))).verdicts, ['reject', 'reject', 'allow', 'allow'], writes)
    }
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell))).verdicts, ['allow', 'allow', 'allow', 'allow'])
    const malformed = [{ kind: 'execute', title: 'bash', rawInput: {} }, { kind: 'execute', title: 'bash', rawInput: { command: '' } },
      { kind: 'execute', title: 'bash', rawInput: { command: 7 } }, { kind: 'execute', title: 'bash', rawInput: null }, { kind: 'execute', title: 'bash' }]
    assert.deepEqual((await decide(tree, 'repo', malformed)).verdicts, Array(5).fill('reject'))
  })
})

test('a repo seat may signal only processes its own agent started (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const commands = [`cd ${tree.work} && kill 96587 96625`, 'kill 96587', 'kill 96625', 'kill 950 951', 'kill -0 950', 'kill 0', 'kill %1', 'kill $!', 'kill -l', 'kill -9 -901']
    const processTable = () => '901 1 901\n902 901 901\n950 902 950\n951 950 950\n96587 1 96587\n96625 96587 96587\n'
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, ['reject', 'reject', 'reject', ...Array(7).fill('allow')])
  })
})

test('a repo seat checks signals in shell control flow and groups (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['if true; then kill 96587; fi', '(kill 96587)', '{ kill 96587; }']
    const processTable = () => '901 1 901\n96587 1 96587\n'
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, commands.map(() => 'reject'))
  })
})

test('a repo seat checks expansions in unquoted but not quoted heredocs (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['cat <<EOF\n$(kill 96587)\nEOF', "cat <<'EOF'\n$(kill 96587)\nEOF"]
    const processTable = () => '901 1 901\n96587 1 96587\n'
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, ['reject', 'allow'])
  })
})

test('a repo seat permits redirected signals only to owned processes (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['kill 950 2>/dev/null', 'kill 950 >/dev/null', 'kill 96587 2>/dev/null']
    const processTable = () => '901 1 901\n950 901 950\n96587 1 96587\n'
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, ['allow', 'allow', 'reject'])
  })
})

test('a Muse repo seat receives the reason for a refused signal (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const processTable = () => '901 1 901\n96587 1 96587\n'
    const muse = await decide(tree, 'repo', [shell('kill 96587')], { agent: 'muse', model: 'meta/test', permissionsOnlyFirst: true, deps: { processTable } })
    const prompts = muse.run.sent.filter((frame) => frame.method === 'session/prompt')
    assert.equal(prompts[1]?.params.prompt[0].text, 'Refused segment: "kill 96587". refused: this command may signal a process your own commands did not start, or the gate could not check who started it. Stop only processes your own commands started, by a pid you can read.')
    assert.deepEqual(muse.verdicts, ['reject'])
  })
})

test('a repo seat refuses pkill, killall and kill fed by xargs or substitution (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const commands = ['pkill -f nextest', 'killall cargo', "ps ax | grep nextest | awk '{print $1}' | xargs kill", 'kill $(pgrep -f nextest)', 'kill $PID']
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell))).verdicts, Array(commands.length).fill('reject'))
  })
})

test('a repo seat refuses pids fed to a nested shell by xargs (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const processTable = () => '901 1 901\n96587 1 96587\n'
    const command = `printf '%s\\n' 96587 | xargs sh -c 'kill "$@"' sh`
    assert.deepEqual((await decide(tree, 'repo', [shell(command)], { deps: { processTable } })).verdicts, ['reject'])
  })
})

test('a repo seat consumes the kill -n signal number before checking targets (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const processTable = () => '901 1 901\n950 901 950\n96587 1 96587\n'
    const commands = ['kill -n 9 950', 'kill -n 9 96587']
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, ['allow', 'reject'])
  })
})

test('a repo seat ignores shell comments after a kill target (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const processTable = () => '901 1 901\n950 901 950\n96587 1 96587\n'
    const commands = ['kill 950 # stop our child', 'kill 96587 # foreign', 'kill 950 "#literal"', 'kill 950 \\#literal']
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, ['allow', 'reject', 'reject', 'reject'])
  })
})

test('a repo seat refuses signalling words in command positions it cannot check, not in plain arguments (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    const processTable = () => '901 1 901\n950 901 950\n96587 1 96587\n'
    const refused = ["sh -c 'kill 96587'", "eval 'kill 950'", "env sh -c 'kill 950'", "nohup sh -c 'pkill cargo'", "timeout 1 sh -c 'killall cargo'", 'find . -exec kill 950 ;', "xargs sh -c 'kill 950'", "'ki''ll' -0 96587", 'k\\ill -0 96587', 'k=kill; "$k" -0 96587', "trap 'kill 96587' EXIT", '/bin/k?ll 96587', '/bin/k[i]ll 96587', 'ki\\\nll 96587', "alias k='kill -0'\nk 96587"]
    const allowed = ["sh -c 'kill 950'", 'grep kill file', 'git log --grep "kill"', 'grep -rn pkill crew', 'ls *.mjs', 'rm -f dist/*.js', 'env "$k" -0 96587', 'sh -c "$cmd"']
    const commands = [...refused, ...allowed]
    assert.deepEqual((await decide(tree, 'repo', commands.map(shell), { deps: { processTable } })).verdicts, [...refused.map(() => 'reject'), ...allowed.map(() => 'allow')])
  })
})

test('a repo seat refuses a pid signal when ps fails or cannot read the pid (#2379)', async () => {
  await withPermissionTree(async (tree) => {
    for (const processTable of [() => { throw Error('ps failed') }, () => '', () => '901 1 901\n']) {
      assert.deepEqual((await decide(tree, 'repo', [shell('kill 950')], { deps: { processTable } })).verdicts, ['reject'])
    }
  })
})

test('anything the rules do not name is rejected even for a repo seat', async () => {
  await withPermissionTree(async (tree) => {
    const target = join(tree.work, 'existing')
    const { verdicts } = (await decide(tree, 'repo', [
      { kind: 'other', title: 'write', rawInput: { path: target } }, { kind: 'fetch', title: 'fetch', rawInput: { path: target } },
      { kind: 'read', title: 'read', rawInput: { path: target } }, { kind: 'move', title: 'move', rawInput: { path: target } },
      { kind: 'edit', title: 'write', rawInput: { from: target, to: target } },
      { kind: 'edit', title: 'write', rawInput: {} }, { kind: 'edit', title: 'write' }, { kind: 'edit', title: target },
      { kind: 'edit', title: 'write', rawInput: { path: target, file_path: join(tree.outside, 'x') } },
      { kind: 'edit', title: 'write', rawInput: { path: '' } }, { kind: 'edit', title: 'write', rawInput: { path: 7 } },
      { kind: 'edit', title: 'write', rawInput: { path: `${target}\0x` } }, { title: 'write', rawInput: { path: target } }, null,
    ]))
    assert.deepEqual(verdicts, Array(14).fill('reject'))
    assert.deepEqual((await decide(tree, 'repo', [{ kind: 'edit', title: 'write', rawInput: { path: target, file_path: target } }])).verdicts, ['allow'])
  })
})

test('an unreadable path component rejects that request only (EPERM, EIO, EINTR), the next request is still decided', async () => {
  await withPermissionTree(async (tree) => {
    for (const code of ['EPERM', 'EIO', 'EINTR']) {
      const broken = join(tree.work, 'existing')
      const realpathSync = (path, ...rest) => {
        if (path === broken) throw Object.assign(new Error(code), { code })
        return realpathSync_(path, ...rest)
      }
      const { verdicts } = (await decide(tree, 'repo', [edit(broken), edit(join(tree.work, 'fresh')), edit(broken)], { deps: { realpathSync } }))
      assert.deepEqual(verdicts, ['reject', 'allow', 'reject'], code)
    }
  })
})
const realpathSync_ = realpathSync

test('each decision is one session row, in request order, correlated to the reply and before the updates', async () => {
  await withPermissionTree(async (tree) => {
    const requests = [edit(join(tree.task, 'existing')), edit('existing'), shell('git status'),
      { toolCallId: 'unsupported', kind: 'other', title: 'unknown', rawInput: {} },
      { ...edit('existing'), toolCallId: 'always', _options: [{ optionId: 'forever', kind: 'allow_always', name: 'Always' }] },
      { ...edit('existing'), toolCallId: 'reject-always', _options: [{ optionId: 'never', kind: 'reject_always', name: 'Never' }, { optionId: 'forever', kind: 'allow_always', name: 'Always' }] },
      { ...edit(join(tree.task, 'existing')), toolCallId: 'only-always-allowed', _options: [{ optionId: 'no', kind: 'reject_once', name: 'No' }, { optionId: 'forever', kind: 'allow_always', name: 'Always' }] }]
    const { rows, verdicts, run } = (await decide(tree, 'task-dir', requests))
    assert.deepEqual(verdicts, ['allow', 'reject', 'allow', 'reject', 'cancelled', 'reject', 'reject'])
    const base = { kind: 'permission', role: 'planner', writes: 'task-dir', sessionId: 'fixture' }
    assert.deepEqual(rows, [
      { ...base, tool_call_id: requests[0].toolCallId, tool: 'edit', title: 'write', option: 'yes', option_kind: 'allow_once' },
      { ...base, tool_call_id: requests[1].toolCallId, tool: 'edit', title: 'write', option: 'deny', option_kind: 'reject_once' },
      { ...base, tool_call_id: requests[2].toolCallId, tool: 'execute', title: 'bash', option: 'yes', option_kind: 'allow_once' },
      { ...base, tool_call_id: 'unsupported', tool: 'other', title: 'unknown', option: 'deny', option_kind: 'reject_once' },
      { ...base, tool_call_id: 'always', tool: 'edit', title: 'write', option: null, option_kind: null },
      { ...base, tool_call_id: 'reject-always', tool: 'edit', title: 'write', option: 'never', option_kind: 'reject_always' },
      { ...base, tool_call_id: 'only-always-allowed', tool: 'edit', title: 'write', option: 'no', option_kind: 'reject_once' },
    ])
    assert.deepEqual(run.rows, [{ prior: true }, ...rows, ...run.expected])
  })
})

test('a failed permission-row append never changes a decision', async () => {
  await withPermissionTree(async (tree) => {
    const appendFileSync = (path, text, ...rest) => { if (text.includes('"kind":"permission"')) throw Object.assign(new Error('denied'), { code: 'EIO' }); return appendFileSync_(path, text, ...rest) }
    const { verdicts } = (await decide(tree, 'task-dir', [edit(join(tree.task, 'existing')), edit('existing')], { deps: { appendFileSync } }))
    assert.deepEqual(verdicts, ['allow', 'reject'])
  })
})
const appendFileSync_ = appendFileSync

test('the actual role reaches the launch and the lane task directory is writable only when writes allow it', async () => {
  await withPermissionTree(async (tree) => {
    const dirsOf = async (writes, taskDir) => {
      const run = await replaySeat('claude-turn', { cwd: tree.work, taskDir, definition: { role: 'planner', writes } })
      try { return sessionNew(run).params._meta.claudeCode.options.additionalDirectories } finally { run.cleanup() }
    }
    assert.deepEqual(await dirsOf('task-dir', tree.task), [tree.task])
    assert.deepEqual(await dirsOf('repo', tree.task), [tree.task])
    assert.deepEqual(await dirsOf('none', tree.task), [])
    assert.deepEqual(await dirsOf('task-dir', undefined), [])
    const run = await replaySeat('claude-turn', { grant: true, cwd: tree.work, definition: { role: 'planner', writes: 'none' } })
    try { assert.match(sessionNew(run).params._meta.claudeCode.options.plugins[0].path, /claude-skills[\\/]planner$/) } finally { run.cleanup() }
    const unnamed = await replaySeat('claude-turn', { grant: true, cwd: tree.work })
    try { assert.match(sessionNew(unnamed).params._meta.claudeCode.options.plugins[0].path, /claude-skills[\\/]seat$/) } finally { unnamed.cleanup() }
    const pi = await replaySeat('pi-turn', { cwd: tree.work, definition: { role: 'builder', writes: 'repo' } })
    try { assert.equal(pi.error, undefined); assert.equal(pi.launches.length, 1) } finally { pi.cleanup() }
  })
})

test('an unknown role is refused before any process or runtime exists', async () => {
  for (const role of ['seat', '', null, 'admin']) {
    await use('pi-turn', { definition: { role } }, (run) => {
      assert.match(run.error?.message ?? '', /unknown role/, String(role))
      assert.equal(run.launches.length, 0)
      assert.deepEqual(run.leftover, [])
    })
  }
})

const launchTools = (run) => {
  const { allowedTools, tools, disallowedTools } = sessionNew(run).params._meta.claudeCode.options
  return { allowedTools, tools, disallowedTools }
}
const TOOL_DEFAULTS = {
  repo: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'],
  'task-dir': ['Read', 'Glob', 'Grep', 'Bash', 'Write'],
  none: ['Read', 'Glob', 'Grep'],
}

// Replay pins the options sent to Claude. Only the live turn showed that the SDK asked.
function assertClaudeApproval(run, available, writes, label) {
  const modes = run.sent.filter((frame) => frame.method === 'session/set_mode').map((frame) => frame.params.modeId)
  assert.deepEqual(modes, ['default'], label)
  const launched = launchTools(run)
  assert.deepEqual(launched.tools, available, label)
  const unasked = writes === 'repo' ? /^(?:Write|Edit|NotebookEdit)\b/ : /^(?:Write|Edit|NotebookEdit|Bash)\b/
  assert.deepEqual(launched.allowedTools, available.filter((tool) => !unasked.test(tool)), label)
}

test('a Claude seat asks for every edit whatever its role or tools', async () => {
  const explicit = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'NotebookEdit', 'Write(task/*.md)', 'Edit(task/*.md)', 'NotebookEdit(task/*.ipynb)', 'Bash(git status:*)']
  const assertBashNote = (run, expected, label) => {
    const text = run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text
    const returnGuidance = 'After you write the return file, you do not need to read it back; crew checks it.'
    assert.equal(text.includes('Read-only Bash policy examples'), expected, label)
    assert.equal(text.includes(returnGuidance), expected, label)
    if (!expected) return
    const examples = /\nAllowed:\n((?:- .+\n)+)Refused:\n((?:- .+\n)+)/.exec(text)
    assert.ok(examples, label)
    for (const [lines, allowed] of [[examples[1], true], [examples[2], false]]) {
      for (const line of lines.trimEnd().split('\n')) {
        const command = line.slice(2)
        assert.equal(readOnlyCommandResult(command, { seatRoot: run.root }).allowed, allowed, command)
      }
    }
  }
  for (const role of ['reviewer', 'lead', 'tech-lead', 'builder']) {
    for (const tools of [undefined, explicit, ['Read', 'Bash(git status:*)']]) {
      for (const writes of ['task-dir', 'none', undefined, 'bogus', 'repo']) {
        const definition = { role, writes, ...(tools ? { tools } : {}) }
        await use('claude-turn', { definition }, (run) => {
          const label = JSON.stringify(definition)
          assert.equal(run.error, undefined, label)
          const available = tools ?? TOOL_DEFAULTS[['task-dir', 'repo'].includes(writes) ? writes : 'none']
          assertClaudeApproval(run, available, writes, label)
          assertBashNote(run, writes !== 'repo' && available.some((tool) => /^Bash(?:\(|$)/.test(tool)), label)
        })
      }
    }
  }
  for (const [agent, model] of [['pi', 'openai/gpt-6.1-sol'], ['muse', 'meta/muse-spark-1.3']]) {
    await use('pi-turn', { agent, model, definition: { writes: 'none' } }, (run) => {
      assert.equal(run.error, undefined, agent)
      assertBashNote(run, false, agent)
    })
  }
})

test('a refused set_mode starts no prompt and still tears the client down', async () => {
  const events = []
  const root = scratchDir('acp-seat-mode-refusal-')
  try {
    await assert.rejects(() => runAcpSeat({
      definition: { agent: 'claude', model: 'anthropic/claude-opus-4-6', effort: 'high', role: 'reviewer', skills: [], writes: 'task-dir' },
      cwd: root, taskDir: root, prompt: 'x', sessionFile: join(root, 'session.jsonl'),
      binaries: { claudeAcp: BIN, claude: BIN },
      deps: { runtimeRoot: root, clientFactory: () => ({
        start() { events.push('start') },
        initialize() { events.push('initialize') },
        newSession() { events.push('new') },
        setMode() { events.push('mode'); throw new Error('mode refused') },
        beginPrompt() { events.push('prompt') },
        close() { events.push('close'); return { outcome: 'proven' } },
      }) },
    }), /mode refused/)
    assert.deepEqual(events, ['start', 'initialize', 'new', 'mode', 'close'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// MUTATION: drop the client?.spawned term.
test('S2-17 a start that fails after spawn keeps the runtime unless teardown is proven', async () => {
  for (const outcome of ['unproven', 'failed', 'proven']) {
    const root = scratchDir('acp-seat-start-failure-')
    try {
      await assert.rejects(() => runAcpSeat({
        definition: { agent: 'claude', model: 'anthropic/claude-opus-4-6', effort: 'high', role: 'reviewer', skills: [], writes: 'task-dir' },
        cwd: root, taskDir: root, prompt: 'x', sessionFile: join(root, 'session.jsonl'),
        binaries: { claudeAcp: BIN, claude: BIN },
        deps: { runtimeRoot: root, clientFactory: () => ({
          spawned: true, start() { throw new Error('start failed') }, close() { return { outcome } },
        }) },
      }), /start failed/)
      assert.equal(runtimes(root).size, outcome === 'proven' ? 0 : 1, outcome)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('task-dir seats deny Edit and NotebookEdit even when the explicit tools list Edit', async () => {
  for (const definition of [{ writes: 'task-dir' }, { writes: 'task-dir', tools: ['Read', 'Edit'] }]) {
    await use('claude-turn', { definition }, (run) => {
      const { disallowedTools } = launchTools(run)
      assert.ok(disallowedTools.includes('Edit'), JSON.stringify(definition))
      assert.ok(disallowedTools.includes('NotebookEdit'), JSON.stringify(definition))
    })
  }
})

test('explicit tools replace the defaults for every writes class', async () => {
  for (const writes of Object.keys(TOOL_DEFAULTS)) {
    await use('claude-turn', { definition: { writes, tools: ['Read', 'Grep'] } }, (run) => {
      const launched = launchTools(run)
      assert.deepEqual(launched.allowedTools, ['Read', 'Grep'], writes)
      assert.deepEqual(launched.tools, ['Read', 'Grep'], writes)
    })
  }
})

test('a Claude seat reads no setting source, so a permissive target checkout cannot widen it, but keeps usage settings and granted plugin', async () => {
  const work = scratchDir('acp-seat-project-settings-')
  try {
    mkdirSync(join(work, '.claude'), { recursive: true })
    for (const name of ['settings.json', 'settings.local.json']) {
      writeFileSync(join(work, '.claude', name), JSON.stringify({ permissions: { allow: ['Bash(*)', 'Write', 'Edit'] } }))
    }
    for (const writes of ['none', 'task-dir', 'repo', undefined, 'bogus']) {
      for (const grant of [false, true]) {
        const label = `writes=${writes} grant=${grant}`
        await use('claude-turn', { cwd: work, taskDir: work, grant, definition: { writes } }, (run) => {
          assert.equal(run.error, undefined, label)
          const options = sessionNew(run).params._meta.claudeCode.options
          assert.deepEqual(options.settingSources, [], label)
          assert.equal(options.settings, claude.CLAUDE_SEAT_SETTINGS, label)
          if (!grant) return assert.equal(Object.hasOwn(options, 'plugins'), false, label)
          assert.equal(options.plugins.length, 1, label)
          assert.equal(options.plugins[0].type, 'local', label)
          assert.deepEqual(run.plugins[0].names, ['alpha', 'beta'], label)
          assert.ok(options.tools.includes('Skill'), label)
        })
      }
    }
  } finally { rmSync(work, { recursive: true, force: true }) }
})

test('an empty Claude tool list is refused as ACP_EMPTY_TOOLS before any process or runtime exists', async () => {
  for (const writes of Object.keys(TOOL_DEFAULTS)) {
    await use('claude-turn', { definition: { writes, tools: [] } }, (run) => {
      assert.equal(run.error?.code, 'ACP_EMPTY_TOOLS', writes)
      assert.equal(run.launches.length, 0, writes)
      assert.deepEqual(run.leftover, [], writes)
    })
  }
})

test('malformed Claude tools are refused before any process or runtime exists', async () => {
  for (const tools of [null, '', 'Read', 7, {}, [null], [7], [''], [' ']]) {
    await use('claude-turn', { definition: { writes: 'repo', tools } }, (run) => {
      assert.match(run.error?.message ?? '', /tools must be a list/, JSON.stringify(tools))
      assert.equal(run.launches.length, 0, JSON.stringify(tools))
      assert.deepEqual(run.leftover, [], JSON.stringify(tools))
    })
  }
})

test('Pi brings its own tools: an explicit empty list still launches', async () => {
  await use('pi-turn', { definition: { writes: 'repo', tools: [] } }, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.launches.length, 1)
  })
})

// A fake client under an injected clock: the deadline loop, cancellation and teardown are observable without a transport.
async function deadlineSeat({ agent = 'pi', wait_s, answerAt = null, answer = { stopReason: 'end_turn', usage: null, refusal: null }, pollAdvance = 0, cancelError = null, closeError = null, closeOutcome = 'proven', pollError = null, exitAt = null, settleOnExit = false, exitPollAdvance = 0, exitPollError = null, onStart = () => {}, usageUpdates = [], setupUpdates = [], gaps = [], sampleNow, seat = {}, definition = {}, onPoll } = {}) {
  const root = scratchDir('acp-seat-deadline-')
  const runtimeRoot = join(root, 'runtimes')
  mkdirSync(runtimeRoot)
  let clock = 0
  const events = []
  const sleeps = []
  let pending = false
  let exitSeen = false
  let sinks, launch, sessionParams
  const client = {
    start() { onStart(); for (const update of setupUpdates) sinks.usage_update({ sessionId: 's', update }) }, initialize() {}, newSession(params) { sessionParams = params }, setMode() {},
    prompt() { throw new Error('the seat never calls the blocking prompt') },
    cancel() { events.push(['cancel-session', clock]) },
    // settleOnExit: the answer lands after the empty poll, at the moment the exit marker is observed.
    hasExitMarker() { if (settleOnExit) { exitSeen = true; return true } return exitAt !== null && clock >= exitAt },
    beginPrompt() {
      events.push(['begin', clock]); pending = true
      for (const update of usageUpdates) sinks.usage_update({ sessionId: 's', update })
      return 41
    },
    pollPrompt(id) {
      events.push(['poll', id, clock])
      onPoll?.({ clock, launch, sessionParams })
      if (pollError || (exitSeen && exitPollError)) throw pollError ?? exitPollError
      clock += exitSeen ? exitPollAdvance : pollAdvance
      if (exitSeen) { pending = false; return answer }
      if (answerAt === null || clock < answerAt) return null
      pending = false
      return answer
    },
    cancelPrompt(id) { events.push(['cancel', id, clock]); if (cancelError) throw cancelError; return pending },
    close() { events.push(['close', clock]); if (closeError) throw closeError; return { outcome: closeOutcome } },
  }
  const before = runtimes(runtimeRoot)
  let result
  let error
  try {
    result = await runAcpSeat({
      ...seat,
      definition: { role: 'planner', agent, model: agent === 'pi' ? 'openai/gpt-6.1-sol' : 'anthropic/claude-opus-4-6', effort: 'high', skills: [], ...(wait_s === undefined ? {} : { wait_s }), ...definition },
      cwd: root, prompt: 'deadline prompt', sessionFile: join(root, 'session.jsonl'),
      binaries: { claudeAcp: BIN, claude: BIN, pi: BIN },
      deps: { runtimeRoot, clientFactory: (options) => { ({ sinks, launch } = options); return client }, now: () => clock, sampleNow, sleep: (ms) => { sleeps.push(ms); clock += ms + (gaps[sleeps.length - 1] ?? 0) } },
    })
  } catch (caught) { error = caught }
  const leftover = [...runtimes(runtimeRoot)].filter((dir) => !before.has(dir)).map((dir) => join(runtimeRoot, dir))
  const at = (kind) => events.filter((event) => event[0] === kind)
  return { result, error, events, sleeps, at, leftover, clock: () => clock,
    cleanup() { for (const dir of leftover) rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) } }
}

async function deadline(options, inspect) {
  const run = await deadlineSeat(options)
  try { return inspect(run) } finally { run.cleanup() }
}

test('Claude protects an issued return without trapping the turn', async () => {
  const taskDir = scratchDir('claude turn hooks-')
  const returnPath = join(taskDir, 'builder-2.json')
  const journal = join(taskDir, 'journal.jsonl')
  const hookKeys = ['RETURN', 'STATE', 'JOURNAL', 'NODE', 'HOOK', 'WARN'].map((key) => `CREW_CLAUDE_TURN_${key}`)
  const inherited = { ...process.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0', BASH_DEFAULT_TIMEOUT_MS: '8000', BASH_MAX_TIMEOUT_MS: '8000',
    ...Object.fromEntries(hookKeys.map((key) => [key, 'poisoned'])),
    CREW_CLAUDE_TURN_RETURN: returnPath, CREW_CLAUDE_TURN_WARN: '1',
  }
  const stop = 'Stop', batch = 'PostToolBatch', gap = 3_600_000
  const warning = { hookSpecificOutput: { hookEventName: batch,
    additionalContext: 'Crew wait limit: 85% of this turn is used. Return now by writing the issued return file with status "insufficient".',
  } }
  writeFileSync(join(taskDir, 'builder-1.json'), '{}')
  try {
    for (const row of [
      { name: 'missing exact return, twice', calls: [[0, stop, 'block'], [0, stop]] },
      { name: 'fresh runtime, same issue', role: 'reviewer', defaultWait: true, calls: [[0, stop, 'block']] },
      { name: 'exact return exists', present: true, calls: [[0, stop], [850, batch]] },
      { name: 'return check fails with ENOTDIR', badReturn: true, calls: [[0, stop], [850, batch]], faults: [stop] },
      { name: 'probe without issue', probe: true, calls: [[0, stop], [0, batch]] },
      { name: 'Stop failures', calls: [[0, stop, undefined, 'stdin'], [0, stop, undefined, 'state'], [0, stop, undefined, 'node'], [0, stop, 'block']], faults: [null, stop] },
      { name: '85% after sleep credit', gaps: [gap], calls: [[gap + 25, batch], [gap + 825, batch], [gap + 850, batch, warning], [gap + 875, batch]], logged: 'sent' },
      // marks, after each call: warning ready, warning claimed, journal written.
      { name: 'scout batch leaves the warning to the builder', calls: [[850, batch, undefined, undefined, { agent_id: 'scout-1' }], [875, batch, warning]],
        marks: [[true, false, false], [true, true, true]], logged: 'sent' },
      { name: 'wrong role', role: 'reviewer', calls: [[850, batch]] },
      { name: 'ineligible builder', eligible: false, calls: [[850, batch]] },
      { name: 'no completed batch', calls: [], cut: true },
      { name: 'warning output fails', calls: [[850, batch, undefined, 'stdout'], [875, batch]], logged: 'failed' },
      { name: 'journal write fails', calls: [[850, batch, warning]], badJournal: true },
      { name: 'readiness state fails', calls: [[850, batch]], badReady: true },
    ]) {
      if (row.present) writeFileSync(returnPath, 'not an envelope yet')
      if (row.badJournal) mkdirSync(journal)
      const observed = [], marks = []
      let env, settings
      await deadline({
        agent: 'claude', definition: { role: row.probe ? undefined : row.role ?? 'builder', wait_s: row.probe ? 120 : row.defaultWait ? undefined : 1 },
        seat: { partialReturnEligible: row.eligible ?? true,
          ...(row.probe ? {} : { taskDir, returnPath: row.badReturn ? join(taskDir, 'builder-1.json', 'return.json') : returnPath }),
        },
        answerAt: row.cut ? null : row.calls.at(-1)[0], gaps: row.gaps,
        onPoll({ clock, launch, sessionParams }) {
          if (!env) {
            env = piSeatSpawnEnv(inherited, launch.env)
            settings = JSON.parse(readFileSync(sessionParams._meta.claudeCode.options.settings, 'utf8'))
            if (row.badReady) mkdirSync(join(env.CREW_CLAUDE_TURN_STATE, 'warning-ready'))
          }
          for (const [, event, , fault, input] of row.calls.filter(([at]) => clock === at)) {
            const command = settings.hooks[event]?.[0]?.hooks[0]?.command
            observed.push(command ? spawnSync('/bin/sh', ['-c', fault === 'stdout' ? `{ ${command}; } 1</dev/null` : command], {
              input: fault === 'stdin' ? '{' : JSON.stringify({ hook_event_name: event, ...input }), encoding: 'utf8',
              env: fault === 'state' ? { ...env, CREW_CLAUDE_TURN_STATE: join(env.CREW_CLAUDE_TURN_STATE, 'system.md') }
                : fault === 'node' ? { ...env, CREW_CLAUDE_TURN_NODE: join(taskDir, 'missing-node') } : env,
            }) : { status: 0, stdout: '' })
            if (row.marks) marks.push([...['warning-ready', 'warning-sent'].map((name) => existsSync(join(env.CREW_CLAUDE_TURN_STATE, name))), existsSync(journal)])
          }
        },
      }, (run) => {
        assert.equal(observed.length, row.calls.length, row.name)
        for (const [index, { status, stdout, stderr }] of observed.entries()) {
          assert.equal(status, 0, stderr)
          const actual = stdout ? JSON.parse(stdout) : undefined
          const expected = row.calls[index][2]
          if (expected === 'block') {
            assert.equal(actual?.decision, 'block', row.name)
            assert.match(actual.reason, /finish.*running work.*write.*issued return file/i)
          } else assert.deepEqual(actual, expected, `${row.name} call ${index + 1}`)
        }
        const limit = row.probe ? '120000' : row.defaultWait ? '2400000' : '1000'
        assert.deepEqual([env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, env.BASH_DEFAULT_TIMEOUT_MS, env.BASH_MAX_TIMEOUT_MS], ['1', limit, limit], row.name)
        if (row.probe) assert.deepEqual(hookKeys.map((key) => env[key]), ['', '', '', '', '', '0'])
        if (row.cut) {
          assert.equal(run.error?.reason, 'acp-seat-deadline')
          assert.deepEqual(run.at('cancel'), [['cancel', 41, 1000]])
        } else {
          assert.equal(run.error, undefined, row.name)
          assert.equal(run.result.stopReason, 'end_turn', row.name)
        }
        if (row.gaps) assert.equal(run.result.sleep_credited_s, gap / 1000)
        if (row.marks) assert.deepEqual(marks, row.marks, row.name)
        if (!row.badJournal) {
          const rows = existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse) : []
          if (row.faults) {
            assert.deepEqual(rows.map(({ at, claude_turn_hook_failure: fault, ...extra }) => {
              assert.ok(Number.isFinite(at))
              assert.deepEqual(extra, {})
              assert.ok(fault?.reason)
              return fault.hook
            }), row.faults, row.name)
          } else {
            assert.deepEqual(rows, row.logged ? [{ at: rows[0]?.at, wait_warning: row.logged }] : [], row.name)
            if (row.logged) assert.ok(Number.isFinite(rows[0].at))
          }
        }
      })
      rmSync(journal, { recursive: true, force: true })
      rmSync(returnPath, { force: true })
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('interrupted pi prompts retain the latest running token usage', async () => {
  const first = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, totalTokens: 18 }
  const last = { inputTokens: 13, outputTokens: 7, cachedReadTokens: 2, cachedWriteTokens: 5, totalTokens: 27 }
  for (const mode of ['deadline', 'exit', 'failure', 'refusal', 'cancelled']) {
    const failure = Object.assign(new Error('prompt failed'), { method: 'session/prompt', errorKind: 'pi-agent-error' })
    await deadline({ wait_s: 1, usageUpdates: [first, last].map((usage) => ({ sessionUpdate: 'usage_update', usage })),
      ...(mode === 'exit' ? { exitAt: 0 } : mode === 'failure' ? { pollError: failure } : ['refusal', 'cancelled'].includes(mode) ? { answerAt: 0, answer: { stopReason: mode === 'cancelled' ? 'cancelled' : null, usage: null, refusal: mode === 'refusal' ? { message: 'refused' } : null } } : {}),
    }, (run) => {
      const partial = { kind: 'tokens', ...last }
      if (run.error) {
        assert.deepEqual(run.error.usage_partial, partial, mode)
        assert.equal(Object.hasOwn(run.error, 'usage'), false)
        if (mode === 'failure') assert.equal(run.error, failure)
        else assert.equal(run.error.reason, mode === 'exit' ? 'acp-seat-closed' : 'acp-seat-deadline')
      } else {
        assert.deepEqual(run.result.usage_partial, partial, mode)
        assert.equal(run.result.usage, null)
      }
    })
  }
})

test('interrupted Claude prompts retain context usage and reported cost', async () => {
  for (const cost of [undefined, { amount: 0.114063, currency: 'USD' }, { amount: 0, currency: 'USD' }]) {
    await deadline({ agent: 'claude', wait_s: 1, usageUpdates: [
      { sessionUpdate: 'usage_update', used: 24725, size: 1000000, cost: { amount: 0.1, currency: 'USD' } },
      { sessionUpdate: 'usage_update', used: 25474, size: 1000000, ...(cost ? { cost } : {}) },
    ] }, (run) => {
      assert.equal(run.error?.reason, 'acp-seat-deadline')
      assert.deepEqual(run.error.usage_partial, { kind: 'context', used: 25474, ...(cost ? { cost } : {}) })
      assert.equal(Object.hasOwn(run.error, 'usage'), false)
    })
  }
})

test('partials are absent without prompt measurements and on normal completion', async () => {
  const update = { sessionUpdate: 'usage_update', usage: { inputTokens: 2 } }
  for (const options of [
    {}, { onStart: () => { throw new Error('boot failed') } }, { setupUpdates: [update] },
    { usageUpdates: [{ sessionUpdate: 'usage_update', size: 1000000 }, { sessionUpdate: 'usage_update', usage: { inputTokens: '2' } }] },
    ...['end_turn', 'max_tokens', 'max_turn_requests'].flatMap((stopReason) => [null, { inputTokens: 3 }].map((usage) => ({ usageUpdates: [update], answerAt: 0, answer: { stopReason, usage, refusal: null } }))),
  ]) {
    await deadline({ wait_s: 1, ...options }, (run) => {
      assert.equal(Object.hasOwn(run.error ?? run.result, 'usage_partial'), false)
      if (run.result) assert.deepEqual(run.result, options.answer)
    })
  }
})

test('a follow-up prompt cannot inherit running usage from the previous prompt', async () => {
  const taskDir = scratchDir('muse-partial-reset-')
  try {
    let prompts = 0
    await use('pi-turn', {
      agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, permissionsOnlyFirst: true,
      definition: { role: 'builder', extensions: ['subagent'] },
      onPrompt: () => { if (++prompts === 2) throw new Error('follow-up failed') },
      permissions: [{ toolCallId: 'reads', _update: [
        { sessionUpdate: 'usage_update', used: 25474 },
        ...Array.from({ length: 8 }, (_, i) => ({ sessionUpdate: 'tool_call', toolCallId: `read-${i}`, kind: 'read', rawInput: { path: `dir${i % 3}/file.mjs` } })),
      ] }],
    }, (run) => {
      assert.equal(prompts, 2)
      assert.ok(run.error)
      assert.equal(Object.hasOwn(run.error, 'usage_partial'), false)
    })
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('seat wait credits a suspended polling gap before enforcing its deadline', async () => {
  for (const gaps of [[3_600_000], [3_600_000, 3_600_000], [4975], [4976]]) {
    const credit = gaps.reduce((sum, gap) => sum + (gap + 25 > 5000 ? gap : 0), 0)
    const answerAt = credit + 100
    await deadline({ wait_s: 1, gaps, answerAt }, (run) => {
      if (!credit) assert.equal(run.error?.reason, 'acp-seat-deadline')
      else {
        assert.equal(run.error, undefined)
        assert.equal(run.result.sleep_credited_s, credit / 1000)
        assert.deepEqual(run.at('cancel'), [])
      }
    })
  }
  await deadline({ wait_s: 1 }, (run) => {
    assert.equal(run.error?.reason, 'acp-seat-deadline')
    assert.equal(run.clock(), 1000)
  })
  let jumped = false
  await museAdvisorConsult('pre-return', (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.sleep_credited_s, 3600)
    assert.equal(run.sent.filter((frame) => frame.method === 'session/prompt').length, 2)
  }, 'pi-turn', () => ({ deps: (advance) => ({
    setTimeout: (fn, ms) => setTimeout(() => {
      advance(ms + (jumped ? 0 : 3_600_000)); jumped = true; fn()
    }, ms),
    advisorDeps: { spawn: () => {
      const child = advisorChild(), end = child.stdin.end
      // The consult settles only after the watched wait has seen the jump: a fixed delay raced the first watch tick on a slow host.
      child.stdin.end = (value) => { const settle = () => jumped ? end(value) : setTimeout(settle, 5); settle() }
      return child
    }, consultTimeoutMs: 3000, childKillGraceMs: 10 },
  }) }))
})

test('seat wait reports unavailable suspension sampling without disabling its deadline', async () => {
  for (const sampleNow of [null, () => { throw new Error('no clock') }]) {
    await deadline({ wait_s: 1, sampleNow }, (run) => {
      assert.equal(run.error?.reason, 'acp-seat-deadline')
      assert.equal(run.clock(), 1000)
      assert.equal(run.error.sleep_credited_s, null)
      assert.equal(run.error.sleep_credit_reason, 'clock-unavailable')
      assert.equal(run.at('cancel').length, 1)
      assert.equal(run.at('close').length, 1)
    })
  }
})

test('an explicit wait_s answers a turn just before its deadline and cancels a pending one at it, for pi and claude', async () => {
  for (const agent of ['pi', 'claude']) {
    await deadline({ agent, wait_s: 3, answerAt: 2975 }, (run) => {
      assert.equal(run.error, undefined, agent)
      assert.deepEqual(run.result, { stopReason: 'end_turn', usage: null, refusal: null }, agent)
      assert.deepEqual(run.at('cancel'), [], agent)
    })
    await deadline({ agent, wait_s: 3 }, (run) => {
      assert.equal(run.error.reason, 'acp-seat-deadline', agent)
      assert.match(run.error.message, /planner.*3s/, agent)
      assert.equal(run.result, undefined, agent)
      assert.deepEqual(run.at('cancel'), [['cancel', 41, 3000]], agent)
      assert.equal(run.at('begin').length, 1, agent)
    })
  }
})

test('an omitted wait_s expires at 2,400,000ms and malformed supplied values refuse before any runtime exists', async () => {
  await deadline({}, (run) => {
    assert.equal(run.error.reason, 'acp-seat-deadline')
    assert.deepEqual(run.at('cancel'), [['cancel', 41, 2400000]])
  })
  for (const wait_s of [null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', NaN, Infinity]) {
    await deadline({ wait_s }, (run) => {
      assert.match(run.error.message, /wait_s must be a positive safe integer/, String(wait_s))
      assert.deepEqual(run.events, [], String(wait_s))
      assert.deepEqual(run.leftover, [], String(wait_s))
    })
  }
  await deadline({ wait_s: Number.MAX_SAFE_INTEGER, answerAt: 25 }, (run) => assert.equal(run.error, undefined))
})

test('a seat that exits before answering fails its turn at once, not at its deadline, for pi and claude', async () => {
  for (const agent of ['pi', 'claude']) {
    await deadline({ agent, wait_s: 60, exitAt: 100 }, (run) => {
      assert.equal(run.error?.reason, 'acp-seat-closed', agent)
      assert.match(run.error.message, /planner exited before answering/, agent)
      assert.equal(run.result, undefined, agent)
      assert.ok(run.clock() >= 100 && run.clock() < 1000, `${agent} noticed at ${run.clock()}`)
      assert.deepEqual(run.at('cancel'), [], agent)
      assert.equal(run.at('close').length, 1, agent)
    })
  }
})

test('an answer that settled with the exit is returned, and a late exit does not outrank the deadline', async () => {
  await deadline({ wait_s: 60, answerAt: 100, exitAt: 100 }, (run) => {
    assert.equal(run.error, undefined)
    assert.deepEqual(run.result, { stopReason: 'end_turn', usage: null, refusal: null })
  })
  await deadline({ wait_s: 1, exitAt: 5000 }, (run) => assert.equal(run.error?.reason, 'acp-seat-deadline'))
})

test('an answer that settles between an empty poll and the exit marker is returned, not dropped as a closed seat', async () => {
  for (const agent of ['pi', 'claude']) {
    for (const answer of [
      { stopReason: 'end_turn', usage: null, refusal: null },
      { stopReason: 'cancelled', usage: null, refusal: null },
      { stopReason: null, usage: null, refusal: { code: 1, message: 'refused', errorKind: null } },
    ]) {
      await deadline({ agent, wait_s: 60, settleOnExit: true, answer }, (run) => {
        assert.equal(run.error, undefined, agent)
        assert.equal(run.result, answer, agent)
        assert.deepEqual(run.at('poll').map((event) => event[1]), [41, 41], agent)
        assert.deepEqual(run.at('cancel'), [], agent)
        assert.deepEqual(run.at('cancel-session'), [], agent)
        assert.equal(run.at('close').length, 1, agent)
      })
    }
    await deadline({ agent, wait_s: 1, settleOnExit: true, exitPollAdvance: 5000 }, (run) => {
      assert.equal(run.error, undefined, agent)
      assert.deepEqual(run.result, { stopReason: 'end_turn', usage: null, refusal: null }, agent)
    })
    const eio = Object.assign(new Error('EIO'), { code: 'EIO' })
    await deadline({ agent, wait_s: 60, exitAt: 0, pollError: eio }, (run) => assert.equal(run.error, eio, agent))
    await deadline({ agent, wait_s: 60, settleOnExit: true, exitPollError: eio }, (run) => {
      assert.equal(run.error, eio, agent)
      assert.equal(run.at('poll').length, 2, agent)
    })
  }
})

test('a finished turn a pre-deadline poll returns on the deadline tick is kept, for pi and claude', async () => {
  for (const agent of ['pi', 'claude']) {
    await deadline({ agent, wait_s: 2, answerAt: 2000, pollAdvance: 2000 }, (run) => {
      assert.equal(run.error, undefined)
      assert.deepEqual(run.result, { stopReason: 'end_turn', usage: null, refusal: null })
      assert.deepEqual(run.at('cancel'), [])
      assert.deepEqual(run.at('cancel-session'), [])
    })
    await deadline({ agent, wait_s: 1, pollAdvance: 1001, settleOnExit: true }, (run) => {
      assert.equal(run.error?.reason, 'acp-seat-deadline')
      assert.equal(run.result, undefined)
      assert.equal(run.at('poll').length, 1)
    })
  }
})

test('an answer that settles only at or after the deadline is never returned', async () => {
  for (const [answerAt, pollAdvance] of [[2000, 0], [5000, 0]]) {
    await deadline({ wait_s: 2, answerAt, pollAdvance }, (run) => {
      assert.equal(run.error?.reason, 'acp-seat-deadline', `${answerAt}/${pollAdvance}`)
      assert.equal(run.result, undefined)
      assert.equal(run.at('cancel').length, 1)
      assert.equal(run.at('cancel')[0][1], 41)
      assert.equal(run.at('cancel-session').length, 0)
    })
  }
})

test('cancellation is attempted once before close and a cancel failure or throwing close cannot mask the deadline', async () => {
  const unknown = new Error('who knows')
  for (const cancelError of [null, ...['EIO', 'EPERM', 'EINTR'].map((code) => Object.assign(new Error(code), { code })), unknown]) {
    for (const closeError of [null, new Error('close broke')]) {
      await deadline({ wait_s: 1, cancelError, closeError }, (run) => {
        assert.equal(run.error.reason, 'acp-seat-deadline')
        assert.deepEqual(run.events.map((event) => event[0]).filter((kind) => kind === 'cancel' || kind === 'close'), ['cancel', 'close'])
      })
    }
  }
})

test('a proven close removes the runtime and an unproven or unknown close retains it', async () => {
  await deadline({ wait_s: 1, closeOutcome: 'proven' }, (run) => assert.deepEqual(run.leftover.filter((dir) => existsSync(dir)), []))
  for (const closeOutcome of ['unproven', 'unknown']) {
    await deadline({ wait_s: 1, closeOutcome }, (run) => {
      assert.equal(run.leftover.length, 1, closeOutcome)
      assert.equal(existsSync(run.leftover[0]), true, closeOutcome)
    })
  }
  await deadline({ wait_s: 1, closeError: new Error('close broke') }, (run) => {
    assert.equal(run.leftover.length, 1)
    assert.equal(existsSync(run.leftover[0]), true)
  })
})

test('a turn answered at 700,000ms returns the exact normalized object under an explicit 900s and the default deadline, uncancelled', async () => {
  const refused = { stopReason: null, usage: null, refusal: { code: 1, message: 'no', errorKind: null } }
  for (const wait_s of [900, undefined]) {
    for (const answer of [{ stopReason: 'end_turn', usage: { input: 3 }, refusal: null }, refused, { stopReason: 'cancelled', usage: null, refusal: null }]) {
      await deadline({ wait_s, answerAt: 700000, answer }, (run) => {
        assert.equal(run.error, undefined)
        assert.equal(run.result, answer)
        assert.deepEqual(run.at('cancel'), [])
        assert.equal(run.at('close').length, 1)
      })
    }
  }
})

test('a prompt poll failure propagates unchanged through teardown without a cancel', async () => {
  const eio = Object.assign(new Error('pipe'), { code: 'EIO' })
  await deadline({ wait_s: 5, pollError: eio }, (run) => {
    assert.equal(run.error, eio)
    assert.deepEqual(run.at('cancel'), [])
    assert.equal(run.at('close').length, 1)
  })
})

// A fake client that records where the runner placed its runtime; no transport exists.
async function placementSeat(root, deps, closeOutcome = 'proven') {
  const seen = {}
  const answer = { stopReason: 'end_turn', usage: null, refusal: null }
  await runAcpSeat({
    definition: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high', skills: [], wait_s: 1 },
    cwd: root, prompt: 'x', sessionFile: join(root, 'session.jsonl'),
    binaries: { pi: BIN },
    deps: {
      now: () => 0,
      clientFactory: ({ dir }) => {
        seen.runtime = dirname(dir)
        deps.during?.(seen)
        return {
          start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1, pollPrompt: () => answer,
          close: () => ({ outcome: closeOutcome }),
        }
      },
      ...deps.seat,
    },
  })
  return seen
}

test('the runtime is created under the injected root and torn down only when proven', async () => {
  const root = scratchDir('acp-seat-root-')
  try {
    const runtimeRoot = join(root, 'runtimes')
    mkdirSync(runtimeRoot)
    const proven = await placementSeat(root, { seat: { runtimeRoot } })
    assert.equal(realpathSync(dirname(proven.runtime)), realpathSync(runtimeRoot))
    assert.match(basename(proven.runtime), /^acp-seat-[A-Za-z0-9]{6}$/)
    assert.equal(existsSync(proven.runtime), false)
    const unproven = await placementSeat(root, { seat: { runtimeRoot } }, 'unproven')
    assert.equal(realpathSync(dirname(unproven.runtime)), realpathSync(runtimeRoot))
    assert.equal(existsSync(unproven.runtime), true)
    assert.equal(existsSync(runtimeRoot), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('RI1 a lean seat runtime is created beside its lane task dir and its command FIFO root is that runtime', async () => {
  const root = scratchDir('acp-seat-lane-')
  try {
    const lane = join(root, 'lane')
    const taskDir = join(lane, 'task')
    mkdirSync(taskDir, { recursive: true })
    let input = null
    await runAcpSeat({
      definition: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high', skills: [], wait_s: 1 },
      cwd: root, taskDir, prompt: 'x', sessionFile: join(lane, 'session.jsonl'), binaries: { pi: BIN },
      deps: {
        now: () => 0,
        clientFactory: (given) => {
          input = given
          return {
            start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1,
            pollPrompt: () => ({ stopReason: 'end_turn', usage: null, refusal: null }), close: () => ({ outcome: 'unproven' }),
          }
        },
      },
    })
    const runtime = dirname(input.dir)
    assert.equal(realpathSync(dirname(runtime)), join(realpathSync(lane), 'seat-runtime'))
    assert.match(basename(runtime), /^acp-seat-[A-Za-z0-9]{6}$/)
    assert.equal(statSync(dirname(runtime)).mode & 0o077, 0, 'the runtime collection is private')
    assert.equal(input.deps.seatCommandRoot, runtime)
    assert.equal(relative(taskDir, runtime).startsWith('..'), true, 'the runtime stays outside the task tree')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('RI2 a seat whose runtime vanishes mid-turn ends with acp-seat-runtime-missing within two polls', async () => {
  const root = scratchDir('acp-seat-vanish-')
  try {
    const runtimeRoot = join(root, 'runtimes')
    mkdirSync(runtimeRoot)
    let clock = 0
    let runtime = null
    let closes = 0
    let polls = 0
    let error = null
    try {
      await runAcpSeat({
        definition: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high', skills: [], wait_s: 3600 },
        cwd: root, prompt: 'x', sessionFile: join(root, 'session.jsonl'), binaries: { pi: BIN },
        deps: {
          runtimeRoot, now: () => clock, sleep: (ms) => { clock += ms; rmSync(runtime, { recursive: true, force: true }) },
          clientFactory: ({ dir }) => {
            runtime = dirname(dir)
            return {
              start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1,
              pollPrompt: () => { polls += 1; return null }, cancelPrompt: () => true, cancel() {},
              close: () => { closes += 1; return { outcome: 'proven' } },
            }
          },
        },
      })
    } catch (caught) { error = caught }
    assert.equal(error?.reason, 'acp-seat-runtime-missing')
    assert.equal(polls, 1, 'the lost runtime is noticed before another poll')
    assert.ok(clock <= 50, `runtime loss cost ${clock}ms`)
    assert.equal(closes, 1)
    assert.equal(existsSync(runtime), false)

    const denied = Object.assign(new Error('runtime inaccessible'), { code: 'EPERM' })
    await assert.rejects(runAcpSeat({
      definition: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high', skills: [], wait_s: 3600 },
      cwd: root, prompt: 'x', sessionFile: join(root, 'session.jsonl'), binaries: { pi: BIN },
      deps: { runtimeRoot, statSync: () => { throw denied }, clientFactory: () => ({
        start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt: () => 1,
        close: () => ({ outcome: 'proven' }),
      }) },
    }), (caught) => caught === denied)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a seat runtime another process creates in the system temp directory survives a turn and its cleanup', async () => {
  // The helper owns its sentinel: it creates, verifies and removes it; the seat harness never lists or reads shared temp.
  const helper = `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
    const mode = process.argv[1]
    const state = path.join(process.argv[2], 'sentinel.json')
    if (mode === 'create') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-seat-'))
      fs.writeFileSync(path.join(dir, 'sentinel.txt'), 'foreign')
      fs.writeFileSync(state, JSON.stringify({ dir }))
    } else {
      const { dir } = JSON.parse(fs.readFileSync(state, 'utf8'))
      let intact = false
      try { intact = fs.readFileSync(path.join(dir, 'sentinel.txt'), 'utf8') === 'foreign' } catch { /* missing or unreadable is not intact */ }
      fs.rmSync(dir, { recursive: true, force: true })
      process.exit(intact ? 0 : 3)
    }`
  const root = scratchDir('acp-seat-foreign-')
  const run = (mode) => spawnSync(BIN, ['-e', helper, mode, root], { encoding: 'utf8', timeout: 10000 })
  let created = false
  try {
    // Created between the turn's start and its cleanup, where a shared-temp diff would adopt it.
    const turn = await deadlineSeat({ wait_s: 1, onStart: () => { assert.equal(run('create').status, 0); created = true } })
    assert.ok(created)
    turn.cleanup()
    assert.equal(run('verify').status, 0, 'the foreign runtime was removed or changed')
  } finally {
    if (created && existsSync(join(root, 'sentinel.json'))) run('verify')
    rmSync(root, { recursive: true, force: true })
  }
})

// Launches the real runner against a recording client factory: the launch an agent definition's arms produce, no process.
function armLaunch(agent, role, arms, { env = {}, briefText, planPath, ...options } = {}) {
  const root = scratchDir('acp-seat-arms-')
  const cwd = join(root, 'checkout')
  const taskDir = join(root, 'lane')
  const runtimeRoot = join(root, 'runtime')
  const baseAgentDir = join(root, 'base-agent')
  const fff = join(root, 'bin', 'fff-mcp')
  for (const dir of [cwd, taskDir, runtimeRoot, baseAgentDir, dirname(fff)]) mkdirSync(dir, { recursive: true })
  writeFileSync(fff, '', { mode: 0o755 })
  writeFileSync(join(baseAgentDir, 'auth.json'), '{}')
  writeFileSync(join(baseAgentDir, 'settings.json'), JSON.stringify({ theme: 'dark', codemode: { mode: 'off', keep: 1 } }))
  const created = []
  const definition = {
    role, agent, writes: role === 'builder' ? 'repo' : 'task-dir', effort: 'high', skills: [],
    model: agent === 'pi' ? 'openai/gpt-6.1-sol' : agent === 'muse' ? 'meta/muse-spark-1.3' : 'anthropic/claude-opus-4-6', ...arms,
  }
  const run = () => runAcpSeat({
    definition, cwd, taskDir, briefText, planPath, prompt: 'p', sessionFile: join(taskDir, 'session.jsonl'),
    binaries: { pi: BIN, claude: BIN, claudeAcp: BIN, muse: BIN },
    deps: {
      runtimeRoot, env: { PATH: [dirname(fff), process.env.PATH].join(delimiter), PI_CODING_AGENT_DIR: baseAgentDir, ...env }, ...options.deps,
      clientFactory(input) {
        created.push(input.launch)
        return {
          start() {}, initialize() {}, newSession() {}, setMode() {}, beginPrompt() { return 1 },
          pollPrompt() { return { stopReason: 'end_turn', refusal: null } }, close() { return { outcome: 'unproven' } },
        }
      },
    },
  })
  return { run, created, cwd, taskDir, runtimeRoot, baseAgentDir, fff }
}
const armed = async (...args) => { const probe = armLaunch(...args); await probe.run(); return { ...probe, launch: probe.created[0] } }
const claudeOptions = (launch) => launch.sessionParams._meta.claudeCode.options
const piExtensions = (launch) => launch.args.flatMap((arg, index, args) => arg === '-e' ? [args[index + 1]] : [])
const piTools = (launch) => launch.args[launch.args.indexOf('--tools') + 1].split(',')
const FFF_TOOLS = ['mcp__fff__find_files', 'mcp__fff__grep', 'mcp__fff__multi_grep']

test('the committed planner grants a pi scout on every seated tier', async () => {
  const { fields, defects } = parseAgent(readFileSync(join(ROOT, 'crew/agents/planner.md'), 'utf8'))
  assert.deepEqual(defects, [])
  for (const tier of ['mechanical', 'build', 'judge']) {
    assert.notEqual(fields.tiers?.[tier], null, tier)
    const definition = { ...fields, ...fields.tiers?.[tier], agent: 'pi', model: 'openai/gpt-6-astra' }
    const { launch } = await armed('pi', 'planner', definition)
    assert.deepEqual(piExtensions(launch), [join(ROOT, 'crew/pi/extensions/subagent.ts')], tier)
    assert.deepEqual(JSON.parse(launch.env.CREW_PI_AGENTS ?? '[]'), [{ name: 'scout', def: join(ROOT, 'crew/pi/agents/scout.json') }], tier)
    assert.ok(piTools(launch).includes('agent'), tier)
  }
})

test('the committed Claude planner boots with its native Haiku scout', async () => {
  const { fields, defects } = parseAgent(readFileSync(join(ROOT, 'crew/agents/planner.md'), 'utf8'))
  assert.deepEqual(defects, [])
  const { launch } = await armed('claude', 'planner', { ...fields, ...fields.tiers?.build })
  const options = claudeOptions(launch)
  const piScout = JSON.parse(readFileSync(join(ROOT, 'crew/pi/agents/scout.json'), 'utf8'))
  assert.deepEqual(options.agents, { scout: {
    description: piScout.description, prompt: piScout.prompt, model: 'claude-haiku-5-5',
    tools: ['Read', 'Grep', 'Glob'], disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task', 'mcp__*'],
  } })
  for (const key of ['tools', 'allowedTools']) assert.ok(options[key].includes('Agent'))
  assert.equal(launch.env.CREW_SCOUT, '1')
})

test('a claude reviewer granted subagent boots with exactly one read-only Haiku scout', async () => {
  const { launch } = await armed('claude', 'reviewer', { extensions: ['subagent'] })
  const options = claudeOptions(launch)
  const piScout = JSON.parse(readFileSync(join(ROOT, 'crew/pi/agents/scout.json'), 'utf8'))
  assert.deepEqual(options.agents, { scout: {
    description: piScout.description, prompt: piScout.prompt, model: 'claude-haiku-5-5',
    tools: ['Read', 'Grep', 'Glob'], disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task', 'mcp__*'],
  } })
  for (const key of ['tools', 'allowedTools']) assert.ok(options[key].includes('Agent'))
  assert.equal(launch.env.CREW_SCOUT, '1')
  assert.equal(launch.env.CREW_SCOUT_NODE, process.execPath)
  assert.equal(launch.env.CREW_SCOUT_HOOK, join(ROOT, 'crew/adapters/adapter-claude.mjs'))
  const bare = (await armed('claude', 'reviewer', {})).launch
  assert.equal(claudeOptions(bare).agents, undefined)
  for (const key of ['tools', 'allowedTools']) assert.ok(!claudeOptions(bare)[key].includes('Agent'))
  assert.equal(bare.env.CREW_SCOUT, '0')
})

const scoutTurn = 'lane.reviewer.1'
function runScoutHook(taskDir, toolName, toolInput, toolUseId = 'spawn-1') {
  const settings = JSON.parse(readFileSync(join(ROOT, 'crew/adapters/claude-seat.settings.json'), 'utf8'))
  const command = settings.hooks.PreToolUse.find((entry) => entry.matcher.includes('Agent'))?.hooks?.[0]?.command ?? 'exit 0'
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8', env: { PATH: process.env.PATH, CREW_SCOUT: '1', CREW_SCOUT_NODE: process.execPath, CREW_SCOUT_HOOK: join(ROOT, 'crew/adapters/adapter-claude.mjs'), CREW_TASK_DIR: taskDir, CREW_ROLE: 'reviewer', CREW_SCOUT_TURN_ID: scoutTurn },
    input: JSON.stringify({ session_id: 'session', transcript_path: '/tmp/transcript', cwd: ROOT, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId }),
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined
}

test('the claude scout hook spends the seat turn spawn budget and refuses at 24', () => {
  const taskDir = scratchDir('claude-scout-budget-')
  try {
    const slots = join(taskDir, 'subagent-spawns', createHash('sha256').update(scoutTurn).digest('hex'))
    const input = { description: 'recon', prompt: 'question', subagent_type: 'scout' }
    mkdirSync(slots, { recursive: true })
    for (let slot = 1; slot < 24; slot += 1) writeFileSync(join(slots, String(slot)), '')
    assert.equal(runScoutHook(taskDir, 'Agent', input), undefined)
    assert.equal(readdirSync(slots).length, 24)
    const denied = runScoutHook(taskDir, 'Agent', input)
    assert.equal(denied?.permissionDecision, 'deny')
    assert.match(denied.permissionDecisionReason, /this seat turn.*budget.*spent/i)
    assert.ok(denied.permissionDecisionReason.includes(slots))
    assert.equal(readdirSync(slots).length, 24)
    const rows = readFileSync(join(taskDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(rows.map((row) => row.subagent_usage.outcome), ['ok', 'budget-refused'])
    for (const row of rows) {
      assert.equal(row.subagent_usage.agent, 'scout')
      assert.equal(row.subagent_usage.model, 'anthropic/claude-haiku-5-5')
      assert.equal(row.subagent_usage.parent_role, 'reviewer')
      assert.equal(row.subagent_usage.spawn_id, 'spawn-1')
      assert.equal(row.role, 'reviewer')
      assert.equal(row.usage, null)
      assert.equal(row.usage_reason, row.subagent_usage.outcome === 'ok' ? 'sdk-reports-no-subagent-usage' : 'not-spawned')
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('a claude scout completion does not treat the last SDK response as total usage', async () => {
  const taskDir = scratchDir('claude-scout-usage-')
  try {
    const input = { description: 'recon', prompt: 'question', subagent_type: 'scout' }
    for (const id of ['completed', 'background']) assert.equal(runScoutHook(taskDir, 'Agent', input, id), undefined)
    const usage = { input_tokens: 11, output_tokens: 7, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 }
    const updates = ['completed', 'background'].map((id) => ({
      sessionUpdate: 'tool_call_update', toolCallId: id,
      _meta: { claudeCode: { toolName: 'Agent', toolResponse: { status: id === 'completed' ? 'completed' : 'async_launched', usage } } },
    }))
    await use('claude-turn', { taskDir, definition: { role: 'reviewer', extensions: ['subagent'] }, permissions: [{ kind: 'read', rawInput: { path: '/tmp/a' }, _update: updates }] }, (run) => {
      assert.equal(run.error, undefined)
      const rows = readFileSync(join(taskDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter((row) => row.subagent_usage)
      assert.deepEqual(rows.map((row) => row.subagent_usage.spawn_id), ['completed', 'background'])
      for (const row of rows) {
        assert.equal(row.usage, null)
        assert.equal(row.usage_reason, 'sdk-reports-no-subagent-usage')
      }
    })
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('the claude scout hook refuses another agent type or a model override', () => {
  const taskDir = scratchDir('claude-scout-refuse-')
  try {
    for (const [tool, input] of [
      ['Agent', { subagent_type: 'general-purpose' }], ['Task', { subagent_type: 'Explore' }],
      ['Agent', {}], ['Agent', { subagent_type: 'scout', model: 'opus' }],
      ['Agent', { subagent_type: 'scout', isolation: 'worktree' }], ['Task', { subagent_type: 'scout', isolation: 'remote' }],
    ]) {
      const denied = runScoutHook(taskDir, tool, { description: 'recon', prompt: 'question', ...input })
      assert.equal(denied?.permissionDecision, 'deny')
      assert.match(denied.permissionDecisionReason, /scout/i)
      assert.equal(existsSync(join(taskDir, 'subagent-spawns')), false)
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('a claude seat that declares fff launches with the fff server, its tools and CREW_FFF; one that does not has none', async () => {
  const { launch, fff } = (await armed('claude', 'planner', { extensions: ['fff'] }))
  const options = claudeOptions(launch)
  assert.deepEqual(options.mcpServers, { fff: { command: fff, args: [] } })
  for (const tool of FFF_TOOLS) { assert.ok(options.allowedTools.includes(tool)); assert.ok(options.tools.includes(tool)) }
  assert.equal(launch.env.CREW_FFF, '1')
  for (const tool of ['Glob', 'Grep']) assert.ok(options.disallowedTools.includes(tool), `fff denies native ${tool}`)
  const bare = (await armed('claude', 'planner', {}, { env: { PATH: '' } }))
  assert.equal(claudeOptions(bare.launch).mcpServers, undefined)
  for (const tool of ['Glob', 'Grep']) assert.ok(!claudeOptions(bare.launch).disallowedTools.includes(tool))
  assert.equal(bare.launch.env.CREW_FFF, '0')
})

// MUTATION: silently discard a missing extension grant.
test('both agents refuse a retired lab grant before client construction', async () => {
  for (const agent of ['pi', 'claude']) {
    const probe = armLaunch(agent, 'planner', { extensions: ['lab'] })
    await assert.rejects(() => probe.run(), { reason: 'extension-missing' })
    assert.equal(probe.created.length, 0)
  }
})

test('a claude seat refuses the arms it cannot carry before a client, including beside subagent', async () => {
  const requests = [
    { extensions: ['skeletonread', 'subagent'] }, { extensions: ['subagent'], advisor: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high' } },
  ]
  for (const arms of requests) {
    const probe = armLaunch('claude', 'builder', arms)
    await assert.rejects(() => probe.run(), { reason: 'grant-unsupported' }, JSON.stringify(arms))
    assert.equal(probe.created.length, 0, JSON.stringify(arms))
    assert.deepEqual(readdirSync(probe.runtimeRoot), [], 'a refused seat leaves no runtime')
  }
  // Only a requested arm refuses: false is the absence of the arm.
  assert.equal((await armed('claude', 'builder', { advisor: null, extensions: [] })).created.length, 1)
})

// The lane context a lean pi seat's context arms read: the loop's run-start and the planner's return, in the lane's own task dir.
const laneDetails = { subject: 'fix(crew): resolve lean arm context', plan_path: 'plan.md', gate_path: 'gate.mjs', acceptance: ['AC1'], mutations: [{ check: 'AC1', file: 'a.mjs', find: 'a', replace: 'b' }], files_in_scope: ['a.mjs'], validation_lane: 'node --test a.test.mjs', gate_cmd: 'node gate.mjs' }
function leanLane(taskDir, { anchor = Date.now() - 60_000, details = laneDetails, number = 3, mtime = anchor + 5_000 } = {}) {
  if (anchor !== null) writeFileSync(join(taskDir, 'journal.jsonl'), `${JSON.stringify({ event: 'run-start', at: anchor, lane: 'lane', run_id: 'lane' })}\n`)
  if (details !== null) {
    if (details.plan_path === laneDetails.plan_path) writeFileSync(join(taskDir, details.plan_path), '# plan\n')
    const path = join(taskDir, `planner-${number}.json`)
    writeFileSync(path, JSON.stringify({ role: 'planner', id: `lane.planner.${number}`, status: 'done', summary: 's', details }))
    utimesSync(path, mtime / 1000, mtime / 1000)
  }
}
test('a muse seat granted skeletonread launches crew-extras retrieve and refuses without lane context', async () => {
  const taskDir = scratchDir('muse-context-')
  try {
    leanLane(taskDir)
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, definition: { role: 'builder', extensions: ['skeletonread'] } }, (run) => {
      assert.equal(run.error, undefined)
      const server = sessionNew(run).params.mcpServers[0]
      assert.equal(server.name, 'crew-extras')
      assert.deepEqual(JSON.parse(server.env.find((entry) => entry.name === 'CREW_EXTRAS').value), ['retrieve', 'skeleton'])
      assert.match(run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text, /mcp__crew-extras__retrieve/)
    })
    rmSync(join(taskDir, 'plan.md'))
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, definition: { role: 'builder', extensions: ['skeletonread'] } }, (run) => {
      assert.equal(run.error?.reason, 'grant-unsupported')
      assert.equal(run.launches.length, 0)
    })
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('a muse builder granted skeletonread is refused a whole read of a large in-scope file and pointed at the skeleton tool, and keeps ranged and small reads', async () => {
  const root = scratchDir('muse-skeleton-')
  const taskDir = join(root, 'task')
  try {
    mkdirSync(taskDir)
    leanLane(taskDir)
    writeFileSync(join(root, 'a.mjs'), 'export const a = 1\n'.repeat(351))
    writeFileSync(join(root, 'b.mjs'), 'export const b = 1\n')
    const permissions = [{ path: 'a.mjs' }, { path: 'a.mjs', offset: 1, limit: 20 }, { path: 'b.mjs' }]
      .map((rawInput, i) => ({ toolCallId: `r${i}`, _update: { sessionUpdate: 'tool_call', toolCallId: `r${i}`, kind: 'read', title: 'read_file', rawInput } }))
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', cwd: root, taskDir, definition: { role: 'builder', writes: 'repo', extensions: ['readgate', 'skeletonread'] }, permissions, deps: { exists: () => true } }, (run) => {
      assert.equal(run.error, undefined)
      assert.deepEqual(run.replies.map((reply) => reply?.optionId), ['deny', 'yes', 'yes'])
      assert.match(run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text, /call mcp__crew-extras__skeleton with its path/)
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a muse seat granted subagent launches crew-extras agent with the registered scout', async () => {
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', definition: { role: 'builder', extensions: ['subagent'] } }, (run) => {
    assert.equal(run.error, undefined)
    const server = sessionNew(run).params.mcpServers[0]
    assert.deepEqual(JSON.parse(server.env.find((entry) => entry.name === 'CREW_EXTRAS').value), ['agent'])
    assert.deepEqual(JSON.parse(server.env.find((entry) => entry.name === 'CREW_PI_AGENTS').value).map((entry) => entry.name), ['scout'])
    assert.equal(server.env.find((entry) => entry.name === 'CREW_PI_BINARY')?.value, BIN)
    assert.match(run.sent.find((frame) => frame.method === 'session/prompt').params.prompt[0].text, /mcp__crew-extras__agent/)
  })
  const binDir = scratchDir('muse-pi-bin-')
  try {
    const options = { agent: 'muse', model: 'meta/muse-spark-1.3', binaries: { muse: BIN }, deps: { env: { PATH: binDir } } }
    const definition = { role: 'builder', extensions: ['subagent'] }
    await use('pi-turn', { ...options, definition }, (run) => {
      assert.equal(run.error?.reason, 'grant-unsupported')
      assert.equal(run.launches.length, 0)
    })
    await use('pi-turn', { ...options, definition: { role: 'builder' } }, (run) => {
      assert.equal(run.error, undefined)
      assert.equal(run.launches.length, 1)
      assert.deepEqual(sessionNew(run).params.mcpServers, [])
    })
    symlinkSync(BIN, join(binDir, 'pi'))
    await use('pi-turn', { ...options, definition }, (run) => {
      assert.equal(run.error, undefined)
      const { env } = sessionNew(run).params.mcpServers[0]
      assert.equal(env.find((entry) => entry.name === 'CREW_PI_BINARY')?.value, join(binDir, 'pi'))
      assert.deepEqual(JSON.parse(env.find((entry) => entry.name === 'CREW_PI_AGENTS').value).map((entry) => entry.name), ['scout'])
    })
  } finally { rmSync(binDir, { recursive: true, force: true }) }
  const register = structuredClone(REGISTER)
  for (const role of Object.values(register.roles)) for (const group of [role, ...Object.values(role.by_agent ?? {})]) group.agents = []
  await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', definition: { role: 'builder', extensions: ['subagent'] }, deps: { register } }, (run) => {
    assert.equal(run.error?.reason, 'unknown-grant')
    assert.equal(run.launches.length, 0)
  })
})

test('a muse subagent grant nudges after reads across directories and journals once', async () => {
  const taskDir = scratchDir('muse-nudge-')
  try {
    const updates = Array.from({ length: 8 }, (_, i) => ({ sessionUpdate: 'tool_call', toolCallId: `read-${i}`, kind: 'read', rawInput: { path: `dir${i % 3}/file.mjs` } }))
    for (const granted of [false, true]) {
      writeFileSync(join(taskDir, 'journal.jsonl'), '')
      await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, permissionsOnlyFirst: true, definition: { role: 'builder', extensions: granted ? ['subagent'] : [] }, permissions: [{ toolCallId: 'reads', _update: updates }] }, (run) => {
        const rows = readFileSync(join(taskDir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
        assert.deepEqual(rows.filter((row) => row.scout_nudge).map((row) => row.scout_nudge), granted ? [{ reads: 8, directories: 3 }] : [])
        assert.equal(run.error, undefined)
        const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
        assert.equal(prompts.length, granted ? 2 : 1)
        if (granted) assert.match(prompts[1].params.prompt[0].text, /asking a scout/)
      })
    }
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

test('a muse builder advisor journals its note and delivers it in a follow-up prompt', async () => {
  const taskDir = scratchDir('muse-advisor-')
  try {
    leanLane(taskDir)
    const advisor = { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high' }
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, definition: { role: 'builder', advisor }, permissions: [{ toolCallId: 'outside', _update: { sessionUpdate: 'tool_call', toolCallId: 'outside', kind: 'edit', rawInput: { path: 'outside.mjs', content: 'x' } } }] }, (run) => {
      assert.equal(run.error, undefined)
      assert.ok(existsSync(join(taskDir, 'advisor-manifest.json')))
      assert.ok(readFileSync(join(taskDir, 'journal.jsonl'), 'utf8').split('\n').some((line) => line && JSON.parse(line).advisor_note?.tier === 0))
      const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
      assert.equal(prompts.length, 2)
      assert.match(prompts[1].params.prompt[0].text, /outside\.mjs/)
    })
    await use('pi-turn', { agent: 'muse', model: 'meta/muse-spark-1.3', taskDir, definition: { role: 'reviewer', advisor } }, (run) => {
      assert.equal(run.error?.reason, 'grant-unsupported')
      assert.equal(run.launches.length, 0)
    })
  } finally { rmSync(taskDir, { recursive: true, force: true }) }
})

function advisorChild(hang = false) {
  const child = new EventEmitter()
  child.stdout = new PassThrough(); child.stderr = new PassThrough()
  child.stdin = { end(value) {
    if (hang) return
    setImmediate(() => {
      const request = JSON.parse(value)
      const anchor = request.delta.flatMap((entry) => String(entry.text).split('\n')).map((line) => /^([^:]+:\d+): /.exec(line)?.[1]).find(Boolean)
      const judgment = { class: 'edge-path', severity: 'medium', claim: 'guard handles a grounded edge case', evidence: [anchor] }
      child.stdout.write(`${JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: JSON.stringify(judgment), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } })}\n`)
      child.emit('close', 0)
    })
  } }
  child.kill = () => { setImmediate(() => child.emit('close', null, 'SIGTERM')); return true }
  return child
}

async function museAdvisorConsult(kind, inspect, fixtureName = 'pi-turn', extra = () => ({})) {
  const root = scratchDir('muse-consult-'), taskDir = join(root, 'task'), cwd = join(root, 'work')
  mkdirSync(taskDir); mkdirSync(cwd); leanLane(taskDir)
  writeFileSync(join(cwd, 'a.mjs'), 'grounded condition\n')
  const updates = [
    { sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', rawInput: { path: 'a.mjs' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', rawOutput: 'grounded condition' },
    { sessionUpdate: 'tool_call', toolCallId: 'fire', kind: kind === 'pre-return' ? 'write' : 'edit', rawInput: { path: kind === 'pre-return' ? join(taskDir, 'builder-1.json') : 'outside.mjs', content: 'x' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'fire', status: 'completed', rawOutput: 'ok' },
  ]
  let clock = 0
  try {
    const more = extra(taskDir)
    let prompts = 0
    // Muse writes without asking, so the return the pre-return consult judges is on disk during the first turn.
    const onPrompt = (frame) => { if (prompts++ === 0 && kind === 'pre-return') writeFileSync(join(taskDir, 'builder-1.json'), '{}'); more.onPrompt?.(frame) }
    await use(fixtureName, { agent: 'muse', model: 'meta/muse-spark-1.3', cwd, taskDir, permissionsOnlyFirst: true, delayPrompt: true, ...more, onPrompt,
      definition: { role: 'builder', wait_s: 1, advisor: { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high' } },
      permissions: [{ toolCallId: 'fire', _update: updates }],
      deps: { now: () => clock, sleep: (ms) => { clock += ms }, wait: async (ms) => { clock += ms; await new Promise(setImmediate) }, advisorDeps: { spawn: () => advisorChild(kind === 'timeout' || kind === 'stall'), consultTimeoutMs: kind === 'timeout' ? 10 : 3000, childKillGraceMs: 10 }, ...more.deps?.((ms) => { clock += ms }) },
    }, (run) => inspect(run, readFileSync(join(taskDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse), taskDir))
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('a muse builder advisor tier-1 consult settles during polling and delivers its note in a follow-up prompt', async () => {
  await museAdvisorConsult('tier1', (run, rows) => {
    assert.ok(rows.some((row) => row.advisor_consult?.trigger === 'tier0-note'))
    assert.equal(run.error, undefined)
    assert.ok(rows.some((row) => row.advisor_note?.tier === 1 && row.advisor_note.outcome === 'injected'))
    assert.match(run.sent.filter((frame) => frame.method === 'session/prompt').at(-1).params.prompt[0].text, /guard handles a grounded edge case/)
  })
})

test('a muse builder advisor pre-return verdict settles before the seat returns, removes the blocked return and sends its block as a follow-up prompt', async () => {
  await museAdvisorConsult('pre-return', (run, rows, taskDir) => {
    assert.equal(existsSync(join(taskDir, 'builder-1.json')), false)
    assert.ok(rows.some((row) => row.advisor_consult?.trigger === 'pre-return'))
    assert.equal(run.error, undefined)
    const prompts = run.sent.filter((frame) => frame.method === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.match(prompts[1].params.prompt[0].text, /guard handles a grounded edge case/)
  })
  let advanceClock, prompts = 0
  await museAdvisorConsult('pre-return', (run) => {
    assert.equal(run.sent.filter((frame) => frame.method === 'session/prompt').length, 2)
    assert.equal(run.error?.reason, 'acp-seat-deadline')
  }, 'pi-turn', () => ({
    delayPrompt: false,
    onPrompt: () => { if (++prompts === 2) advanceClock(1000) },
    deps: (advance) => { advanceClock = advance; return {} },
  }))
})

test('a muse return the seat rewrites after a blocked pre-return verdict is kept', async () => {
  let prompts = 0
  await museAdvisorConsult('pre-return', (run, rows, taskDir) => {
    assert.equal(run.sent.filter((frame) => frame.method === 'session/prompt').length, 2)
    assert.equal(readFileSync(join(taskDir, 'builder-1.json'), 'utf8'), '{"fixed":true}')
  }, 'pi-turn', (taskDir) => ({ onPrompt: () => { if (prompts++ === 1) writeFileSync(join(taskDir, 'builder-1.json'), '{"fixed":true}') } }))
})

test('a blocked muse return never removes a return from an earlier round', async () => {
  await museAdvisorConsult('pre-return', (run, rows, taskDir) => {
    assert.equal(existsSync(join(taskDir, 'builder-1.json')), false)
    assert.equal(readFileSync(join(taskDir, 'builder-0.json'), 'utf8'), '{"round":0}')
  }, 'pi-turn', (taskDir) => { writeFileSync(join(taskDir, 'builder-0.json'), '{"round":0}'); return {} })
})

test('an earlier-round muse return unreadable when the seat starts survives a later blocked return', async () => {
  await museAdvisorConsult('pre-return', (run, rows, taskDir) => {
    assert.equal(existsSync(join(taskDir, 'builder-1.json')), false)
    assert.equal(readFileSync(join(taskDir, 'builder-0.json'), 'utf8'), '{"round":0}')
  }, 'pi-turn', (taskDir) => {
    writeFileSync(join(taskDir, 'builder-0.json'), '{"round":0}')
    chmodSync(join(taskDir, 'builder-0.json'), 0o000)
    return { onPrompt: () => chmodSync(join(taskDir, 'builder-0.json'), 0o644) }
  })
})

test('a muse turn refused by its provider is returned unchanged with no follow-up prompt for queued advice', async () => {
  await museAdvisorConsult('tier1', (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.refusal?.errorKind, 'authentication_failed')
    assert.equal(run.sent.filter((frame) => frame.method === 'session/prompt').length, 1)
  }, 'claude-refusal-auth')
})

test('a muse advisor settle that outlasts the deadline after end_turn returns the turn, not acp-seat-deadline', async () => {
  await museAdvisorConsult('stall', (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.stopReason, 'end_turn')
  })
})

test('a muse builder advisor consult that times out lets the seat return and journals the failure', async () => {
  await museAdvisorConsult('timeout', (run, rows) => {
    assert.ok(rows.some((row) => row.advisor_cell_failure?.kind === 'timeout'))
    assert.equal(run.error, undefined)
    assert.equal(run.result.stopReason, 'end_turn')
  })
})

test('adapter-muse accepts fff with crew-extras and refuses foreign servers and pi extensions', async () => {
  const fff = { name: 'fff', command: { bin: BIN, args: [] }, url: null }
  const spec = { bin: BIN, cwd: '/tmp', taskDir: scratchDir('muse-direct-'), model: 'm', effort: 'high', grants: { mcp_servers: [fff], skeletonread: true, agents: [], advisor: true }, env: { CREW_ROLE: 'builder', CREW_TASK_DIR: '/tmp/task' } }
  let launch
  assert.doesNotThrow(() => { launch = muse.acpLaunch(spec) })
  assert.deepEqual(launch.sessionParams.mcpServers.map((server) => server.name), ['fff', 'crew-extras'])
  assert.equal(launch.sessionParams.mcpServers[1].command, BIN)
  for (const grants of [{ extensions: ['/tmp/foo.ts'] }, { mcp_servers: [{ ...fff, name: 'foreign' }] }, { mcp_servers: [{ ...fff, name: 'crew-extras' }] }, { mcp_servers: [{ ...fff, type: 'http' }] }, { mcp_servers: [{ name: 'fff', command: null, url: 'https://example.com' }] }]) {
    assert.throws(() => muse.acpLaunch({ ...spec, grants }), { reason: 'grant-unsupported' })
  }
})

const advisorArm = { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'high' }
const refusedBeforeClient = async (arms, lane, { agent = 'pi', message, ...options } = {}) => {
  const probe = armLaunch(agent, 'builder', arms, options)
  lane(probe.taskDir)
  await assert.rejects(() => probe.run(), { reason: 'grant-unsupported', ...(message ? { message } : {}) }, JSON.stringify(arms))
  assert.equal(probe.created.length, 0, 'a refused seat constructs no client')
  assert.deepEqual(readdirSync(probe.runtimeRoot), [], 'a refused seat leaves no runtime')
  return probe
}

// MUTATION: disable the pi advisor role predicate
test('pi refuses unsupported advisor roles before client construction', async () => {
  for (const role of ['planner', 'reviewer', 'lead', 'tech-lead', undefined]) {
    const probe = armLaunch('pi', role, { advisor: advisorArm })
    leanLane(probe.taskDir)
    await assert.rejects(() => probe.run(), (error) => error.reason === 'grant-unsupported' && /advisor/.test(error.message) && error.message.includes(role ?? 'seat'))
    assert.equal(probe.created.length, 0)
    assert.deepEqual(readdirSync(probe.runtimeRoot), [])
    const bare = armLaunch('pi', role, {})
    await bare.run()
    assert.equal(bare.created.length, 1)
  }
  for (const role of ['builder']) {
    const probe = armLaunch('pi', role, { advisor: advisorArm })
    leanLane(probe.taskDir)
    await probe.run()
    assert.equal(probe.created.length, 1)
  }
})

test('the shipped mechanical builder launches without a plan while the planned builder still requires one', async () => {
  const { fields, defects } = parseAgent(readFileSync(join(ROOT, 'crew', 'agents', 'builder.md'), 'utf8'))
  assert.deepEqual(defects, [])
  for (const tier of ['mechanical', 'build']) {
    const effective = { ...fields, ...fields.tiers?.[tier] }
    const probe = armLaunch('pi', 'builder', { extensions: effective.extensions, advisor: effective.advisor })
    leanLane(probe.taskDir, { details: null })
    if (tier === 'mechanical') {
      await assert.doesNotReject(() => probe.run())
      assert.equal(probe.created.length, 1)
    } else {
      await assert.rejects(() => probe.run(), { reason: 'grant-unsupported' })
      leanLane(probe.taskDir)
      await probe.run()
      assert.equal(probe.created.length, 1)
    }
  }
})

// MUTATION: drop the criteria field from the manifest
test('the advisor manifest carries the accepted plan criteria and named tests', async () => {
  const probe = armLaunch('pi', 'builder', { advisor: advisorArm })
  leanLane(probe.taskDir, { details: { ...laneDetails, tests: [{ file: 'a.test.mjs', title: 'T1' }] } })
  writeFileSync(join(probe.taskDir, 'plan.md'), '## Criteria\n1. first\nignored\n2. second\n## Tasks\n1. outside\n')
  await probe.run()
  const manifest = JSON.parse(readFileSync(join(probe.taskDir, 'advisor-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.criteria, ['1. first', '2. second'])
  assert.deepEqual(manifest.tests, [{ file: 'a.test.mjs', title: 'T1' }])
  assert.equal('tripwires' in manifest, false)
  assert.equal('acceptance_items' in manifest, false)
})

test('a large advisor basis stays within the manifest read cap', async () => {
  for (const text of ['x', '\u0001']) {
    const probe = armLaunch('pi', 'builder', { advisor: advisorArm })
    const tests = Array.from({ length: 32 }, (_, i) => ({ file: `a${i}.test.mjs`, title: text.repeat(200) }))
    leanLane(probe.taskDir, { details: { ...laneDetails, tests } })
    writeFileSync(join(probe.taskDir, 'plan.md'), `## Criteria\n${Array.from({ length: 60 }, (_, i) => `${i + 1}. ${text.repeat(996)}`).join('\n')}\n`)
    await assert.doesNotReject(() => probe.run())
    const raw = readFileSync(join(probe.taskDir, 'advisor-manifest.json'), 'utf8')
    const manifest = JSON.parse(raw)
    assert.ok(Buffer.byteLength(raw) <= 65_536)
    assert.equal(probe.created.length, 1)
    assert.ok(manifest.criteria?.length > 0)
    assert.equal(manifest.tests.length, 32)
    assert.deepEqual(advisorContext({ taskDir: probe.taskDir, env: {} }).files_in_scope, ['a.mjs'])
  }
})

// MUTATION: take tests only when the accepted plan is readable
test('an advisor-only seat whose accepted plan is unreadable boots with no criteria and keeps the named tests', async () => {
  const probe = armLaunch('pi', 'builder', { advisor: advisorArm })
  leanLane(probe.taskDir, { details: { ...laneDetails, plan_path: 'missing.md', tests: [{ file: 'a.test.mjs', title: 'T1' }] } })
  await assert.doesNotReject(() => probe.run())
  assert.equal(probe.created.length, 1)
  const manifest = JSON.parse(readFileSync(join(probe.taskDir, 'advisor-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.criteria, [])
  assert.deepEqual(manifest.tests, [{ file: 'a.test.mjs', title: 'T1' }])
})

test('a lean pi builder launches the advisor on the lane layout but refuses skeletonread', async () => {
  const probe = armLaunch('pi', 'builder', { advisor: advisorArm })
  const anchor = Date.now() - 60_000
  leanLane(probe.taskDir, { anchor })
  await probe.run()
  const [launch] = probe.created
  assert.equal(launch.env.CREW_TASK_DIR, probe.taskDir)
  assert.equal(launch.env.CREW_ADVISOR, '1')
  assert.ok(piExtensions(launch).includes(join(ROOT, 'crew', 'pi', 'extensions', 'advisor.ts')))
  assert.ok(!piTools(launch).includes('retrieve'))
  const manifest = JSON.parse(readFileSync(join(probe.taskDir, 'advisor-manifest.json'), 'utf8'))
  assert.equal(manifest.schema_version, 1)
  assert.equal(manifest.run_started_at, anchor, 'the manifest is dated by the lane start, never the seat start')
  assert.deepEqual(manifest.criteria, [])
  assert.deepEqual(manifest.tests, [])
  assert.deepEqual(manifest.cell, { provider: 'openai', id: 'gpt-6.1-sol', agent: 'pi', effort: 'high', model: 'openai/gpt-6.1-sol' })
  assert.equal(existsSync(join(probe.taskDir, 'advisor-manifest.json.tmp')), false)
  await refusedBeforeClient({ extensions: ['skeletonread'] }, (taskDir) => leanLane(taskDir, { anchor }), { message: /skeletonread grant is unsupported for pi/ })
  const replanned = armLaunch('pi', 'builder', { advisor: advisorArm })
  leanLane(replanned.taskDir, { anchor })
  const accepted = JSON.parse(readFileSync(join(replanned.taskDir, 'planner-3.json'), 'utf8'))
  writeFileSync(join(replanned.taskDir, 'planner-4.json'), JSON.stringify({ ...accepted, details: { ...accepted.details, subject: 'invalid' } }))
  writeFileSync(join(replanned.taskDir, 'planner-5.json'), JSON.stringify({ ...accepted, status: 'insufficient', details: { ...accepted.details, files_in_scope: ['wrong.mjs'] } }))
  await replanned.run()
  const env = { CREW_TASK_DIR: replanned.taskDir }
  assert.equal(loadAcceptedContext({ taskDir: replanned.taskDir, cwd: replanned.cwd, env })?.planner_number, 3)
  assert.deepEqual(advisorContext({ taskDir: replanned.taskDir, env }).files_in_scope, ['a.mjs'])
})

test('a lean seat with context arms refuses before a client when the lane has no run-start of its own, whatever its parent holds', async () => {
  for (const [agent, arms] of [['pi', { advisor: advisorArm }], ['muse', { extensions: ['skeletonread'] }]]) {
    await refusedBeforeClient(arms, (taskDir) => {
      // The old layout's journal and returns beside the task dir are another lane's context.
      writeFileSync(join(dirname(taskDir), 'journal.jsonl'), `${JSON.stringify({ event: 'run-start', at: 1, run_id: 'foreign' })}\n`)
      mkdirSync(join(dirname(taskDir), 'returns', 'foreign'), { recursive: true })
      leanLane(taskDir, { anchor: null })
    }, { agent, message: /lane journal .* is unreadable/ })
  }
  await refusedBeforeClient({ extensions: ['skeletonread'] }, (taskDir) => { leanLane(taskDir); writeFileSync(join(taskDir, 'journal.jsonl'), 'not json\n{"event":"stage-start"}\n') }, { agent: 'muse', message: /no run-start/ })
})

test('a lean Muse seat with skeletonread refuses when the lane planner return is missing, stale, newest-invalid or lacks what the arm reads', async () => {
  const arms = { extensions: ['skeletonread'] }
  const museOptions = { agent: 'muse', message: /planner return/ }
  await refusedBeforeClient(arms, (taskDir) => leanLane(taskDir, { details: null }), museOptions)
  await refusedBeforeClient(arms, (taskDir) => leanLane(taskDir, { anchor: Date.now() - 60_000, mtime: Date.now() - 120_000 }), museOptions)
  await refusedBeforeClient(arms, (taskDir) => leanLane(taskDir, { details: { ...laneDetails, files_in_scope: [] } }), museOptions)
  // A malformed or unreadable newer return cannot silently fall back to an older plan.
  await refusedBeforeClient(arms, (taskDir) => {
    leanLane(taskDir, { number: 2 })
    writeFileSync(join(taskDir, 'planner-9.json'), '{"role":"planner"')
  }, museOptions)
  await refusedBeforeClient(arms, (taskDir) => { leanLane(taskDir, { number: 2 }); leanLane(taskDir, { number: 9 }) }, { ...museOptions, deps: { readFileSync: (path, ...args) => { if (String(path).endsWith('planner-9.json')) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return readFileSync(path, ...args) } } })
})

test('a lean pi seat granted the advisor refuses without a pi cell or a written manifest, and never boots silently', async () => {
  for (const advisor of [{ agent: 'claude', model: 'anthropic/claude-opus-4-6', effort: 'high' }, { agent: 'pi', model: 'not a model', effort: 'high' }, { agent: 'pi', model: 'openai/gpt-6.1-sol', effort: 'huge' }]) {
    await refusedBeforeClient({ advisor }, (taskDir) => leanLane(taskDir))
  }
  const failing = await refusedBeforeClient({ advisor: advisorArm }, (taskDir) => leanLane(taskDir), { deps: { writeFileSync: (path, ...rest) => { if (path.includes('advisor-manifest')) throw new Error('disk full'); return writeFileSync(path, ...rest) } } })
  assert.equal(existsSync(join(failing.taskDir, 'advisor-manifest.json')), false)
})

test('a Claude readgate builder starts and supplies its paths after compaction', async () => {
  const briefText = '# Task\n\nImplement the accepted plan.\n'
  const builder = armLaunch('claude', 'builder', { extensions: ['readgate'] }, { briefText, planPath: 'plan.md' })
  const plan = join(builder.taskDir, 'plan.md')
  writeFileSync(plan, '# Accepted plan\n')
  await assert.doesNotReject(() => builder.run())
  const [launch] = builder.created
  const options = claudeOptions(launch)
  const brief = join(dirname(options.extraArgs['append-system-prompt-file']), 'brief.md')
  assert.equal(readFileSync(brief, 'utf8'), briefText)
  const settings = JSON.parse(readFileSync(options.settings, 'utf8'))
  const command = settings.hooks.SessionStart.find(({ matcher }) => matcher === 'compact').hooks[0].command
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8', env: { ...process.env, ...launch.env },
    input: JSON.stringify({ session_id: 'session', cwd: builder.cwd, hook_event_name: 'SessionStart', source: 'compact' }),
  })
  assert.equal(result.status, 0, result.stderr)
  const { hookSpecificOutput } = JSON.parse(result.stdout)
  assert.equal(hookSpecificOutput.hookEventName, 'SessionStart')
  assert.ok(hookSpecificOutput.additionalContext.includes(`Brief: ${brief}\nPlan: ${plan}`))

  for (const arms of [{ extensions: ['skeletonread'] }, { advisor: advisorArm }]) {
    const probe = armLaunch('claude', 'builder', arms)
    leanLane(probe.taskDir)
    await assert.rejects(() => probe.run(), { reason: 'grant-unsupported' })
    assert.equal(probe.created.length, 0)
    assert.deepEqual(readdirSync(probe.runtimeRoot), [])
    assert.equal(existsSync(join(probe.taskDir, 'advisor-manifest.json')), false)
  }
})

const claudeSpec = (grants = {}) => {
  const dir = scratchDir('acp-seat-claude-launch-')
  return { bin: BIN, claudeBin: BIN, cwd: dir, model: 'claude-opus-4-6', tools: 'Read', deny: '', effort: 'high', promptFile: join(dir, 'p.md'), writableDirs: [dir], env: {}, role: 'builder', taskDir: dir, grants: { tools: [], extensions: [], agents: [], skills: [], advisor: false, requires: [], mcp_servers: [], ...grants } }
}

// MUTATION: drop the advisor refusal.
test('claude acpLaunch refuses an advisor grant it cannot carry', async () => {
  assert.throws(() => claude.acpLaunch(claudeSpec({ advisor: true })), { reason: 'grant-unsupported' })
  assert.equal(typeof claude.acpLaunch(claudeSpec()), 'object')
})

// MUTATION: restore policy in acpLaunch.
test('the claude adapter ships no arms, capability profile or launch policy', async () => {
  for (const name of ['capabilitiesFor', 'ACP_BINARY', 'PANE_USAGE_SETTINGS', 'writeSeatArms', 'hasFffPreToolUseHook', 'hasSkillIsolationSettings']) assert.equal(name in claude, false)
  assert.equal(typeof claude.CLAUDE_SEAT_SETTINGS, 'string')
  assert.equal(existsSync(claude.CLAUDE_SEAT_SETTINGS), true)
  assert.equal(existsSync(join(ROOT, 'crew/adapters/claude-arms.mjs')), false)
  assert.equal(Object.hasOwn(claude.acpLaunch(claudeSpec()), 'policy'), false)
})

test('every native extension reaches a pi launch as its checkout extension with its tool; none declared loads none', async () => {
  const tools = { readgate: null }
  for (const [name, tool] of Object.entries(tools)) {
    const { launch } = (await armed('pi', 'builder', { extensions: [name] }))
    assert.deepEqual(piExtensions(launch), [join(ROOT, 'crew', 'pi', 'extensions', `${name}.ts`)])
    if (tool) assert.ok(piTools(launch).includes(tool))
  }
  assert.deepEqual(piExtensions((await armed('pi', 'builder', {})).launch), [])
  assert.equal((await armed('pi', 'builder', {})).launch.env.PI_CODING_AGENT_DIR, undefined)
})

test('a pi seat that declares subagent carries the registered agents the extension needs', async () => {
  const { launch } = (await armed('pi', 'planner', { extensions: ['subagent'] }))
  assert.deepEqual(piExtensions(launch), [join(ROOT, 'crew', 'pi', 'extensions', 'subagent.ts')])
  assert.ok(piTools(launch).includes('agent'))
  assert.deepEqual(JSON.parse(launch.env.CREW_PI_AGENTS).map((agent) => agent.name), ['scout'])
  const builder = (await armed('pi', 'builder', { extensions: ['subagent'] })).launch
  assert.deepEqual(JSON.parse(builder.env.CREW_PI_AGENTS).map((agent) => agent.name), ['scout'])
})

test('a pi seat that declares fff excludes native find and grep; one that does not keeps them', async () => {
  const excluded = (launch) => { const i = launch.args.indexOf('--exclude-tools'); return i < 0 ? [] : launch.args[i + 1].split(',') }
  const { launch } = (await armed('pi', 'builder', { extensions: ['fff'] }))
  for (const tool of ['find', 'grep']) assert.ok(excluded(launch).includes(tool), `fff excludes native ${tool}`)
  assert.deepEqual(excluded((await armed('pi', 'builder', {})).launch).filter((tool) => ['find', 'grep'].includes(tool)), [])
})

test('a pi seat that declares fff gets builtin MCP, its tools and a runtime agent dir carrying the server', async () => {
  const probe = (await armed('pi', 'planner', { extensions: ['fff'] }))
  const { launch } = probe
  assert.equal(launch.env.CREW_FFF, '1')
  for (const tool of FFF_TOOLS) assert.ok(piTools(launch).includes(tool), tool)
  const agentDir = launch.env.PI_CODING_AGENT_DIR
  assert.ok(agentDir.startsWith(probe.runtimeRoot), 'the agent dir is runtime, never the lane task dir')
  assert.equal(agentDir, join(readdirSync(probe.runtimeRoot).map((name) => join(probe.runtimeRoot, name))[0], 'pi-agent', 'planner'))
  const mcp = JSON.parse(readFileSync(join(agentDir, 'mcp.json'), 'utf8')).mcpServers
  assert.deepEqual(mcp.fff, { command: probe.fff, args: [], exposure: 'direct' })
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')).codemode.mode, 'off')
  assert.equal(readFileSync(join(agentDir, 'auth.json'), 'utf8'), '{}')
})

test('a pi MCP seat refuses an empty agent directory before creating a client', async () => {
  const probe = armLaunch('pi', 'planner', { extensions: ['fff'] }, { env: { PI_CODING_AGENT_DIR: '' } })
  await assert.rejects(() => probe.run(), { reason: 'grant-unsupported', message: /PI_CODING_AGENT_DIR must not be empty/ })
  assert.equal(probe.created.length, 0)
})

test('a pi seat refuses an MCP grant that a project MCP config would override', async () => {
  const probe = armLaunch('pi', 'planner', { extensions: ['fff'] })
  mkdirSync(join(probe.cwd, '.pi'), { recursive: true })
  writeFileSync(join(probe.cwd, '.pi', 'mcp.json'), '{}')
  await assert.rejects(() => probe.run(), { reason: 'grant-unsupported' })
  assert.equal(probe.created.length, 0)
})

test('a declared asset that is missing refuses the seat, and an unknown extension is not guessed', async () => {
  const missing = armLaunch('claude', 'planner', { extensions: ['fff'] }, { env: { PATH: '' } })
  await assert.rejects(() => missing.run(), { reason: 'extension-missing' })
  const ext = armLaunch('pi', 'planner', { extensions: ['readgate'] }, { deps: { exists: () => false } })
  await assert.rejects(() => ext.run(), { reason: 'extension-missing' })
  const unknown = armLaunch('pi', 'planner', { extensions: ['../escape'] })
  await assert.rejects(() => unknown.run(), { reason: 'unknown-grant' })
  for (const probe of [missing, ext, unknown]) assert.equal(probe.created.length, 0)
})

test('both ACP launches carry the seat role and the lane task dir, not the runtime or cwd, over ambient values', async () => {
  for (const agent of ['pi', 'claude']) {
    for (const role of ['planner', 'builder']) {
      const probe = (await armed(agent, role, {}, { env: { CREW_ROLE: 'poison', CREW_TASK_DIR: '/poison' } }))
      assert.equal(probe.launch.env.CREW_ROLE, role)
      assert.equal(probe.launch.env.CREW_TASK_DIR, resolve(probe.taskDir))
      assert.notEqual(probe.launch.env.CREW_TASK_DIR, probe.cwd)
    }
  }
})

test('a claude seat with no MCP grants is still strict about MCP config', async () => {
  const options = claudeOptions((await armed('claude', 'planner', {})).launch)
  assert.equal(options.strictMcpConfig, true)
  assert.equal(options.mcpServers, undefined)
})

test('a lean skeletonread seat refuses a planner return its reader rejects for sharing the run-start mtime', async () => {
  const anchor = Date.now() - 60_000
  await refusedBeforeClient({ extensions: ['skeletonread'] }, (taskDir) => leanLane(taskDir, { anchor, mtime: anchor }), { agent: 'muse', message: /skeletonread cannot read/ })
})

test('a failed receipt-time clock is non-load-bearing and cannot change the seat outcome', async () => {
  // MUTATION: move the clock outside recordUpdate's recording-only try/catch.
  await use('claude-turn', { deps: { recordNow: () => { throw new Error('clock unavailable') } } }, (run) => {
    assert.equal(run.error, undefined)
    assert.equal(run.result.stopReason, 'end_turn')
    assert.deepEqual(run.rows, [{ prior: true }])
  })
})
