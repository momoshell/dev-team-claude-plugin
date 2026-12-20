import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { ROOT, scratchDir } from '../../../test/helpers.mjs'

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as mod from './subagent.ts'

const EXTENSION = fileURLToPath(new URL('./subagent.ts', import.meta.url))
const FINDINGS = {
  summary: 'one sentence',
  findings: [{ claim: 'a fact', evidence: ['crew/crew.mjs:1'], confidence: 'verified' }],
}
const MULTIBYTE = 'orbit 🛰 relay → done'
const USAGE = {
  input: 100, output: 20, cacheRead: 5, cacheWrite: 7, totalTokens: 132,
  cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
}

function messageEnd(text, usage) {
  const message = { role: 'assistant', content: [{ type: 'text', text }] }
  if (usage !== undefined) message.usage = usage
  return JSON.stringify({ type: 'message_end', message })
}

function childLines(payload, usage = USAGE) {
  const text = JSON.stringify(payload)
  return [
    JSON.stringify({ type: 'session', id: 'x' }),
    messageEnd(text, usage),
    JSON.stringify({ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text }], usage } }),
    JSON.stringify({ type: 'agent_end', message: { role: 'assistant', content: [{ type: 'text', text }], usage } }),
  ]
}

function asChunks(lines) {
  return [Buffer.from(`${lines.join('\n')}\n`, 'utf8')]
}

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kills = []
  child.kill = (signal) => { child.kills.push(signal); return true }
  return child
}

function textOf(result) {
  return result?.content?.[0]?.text ?? ''
}

function refusedOf(result) {
  return result?.details?.refused ?? ''
}

function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

function lineCount(value) {
  return String(value ?? '').split('\n').length
}

async function drive(extension, {
  env = {},
  params = { agent: 'scout', task: 'find the thing' },
  ctx,
  chunks = asChunks(childLines(FINDINGS)),
  stderrChunks = [],
  code = 0,
  spawnMode = 'ok',
  defFile,
  defBody,
  signal,
  killGraceMs = 1234,
  cwd,
  mkTempDir,
  root: sharedRoot,
  writeFile,
  now = () => '2026-08-20T00:00:00.000Z',
} = {}) {
  const root = sharedRoot || scratchDir('subagent-suite-')
  const taskDir = join(root, 'task')
  mkdirSync(taskDir, { recursive: true })
  let definitionPath = defFile === undefined ? join(ROOT, 'crew/pi/agents/scout.json') : defFile
  if (defBody !== undefined) {
    definitionPath = join(root, 'scout.json')
    writeFileSync(definitionPath, defBody)
  }
  const seatEnv = {
    CREW_ROLE: 'planner',
    CREW_TASK_DIR: taskDir,
    CREW_SCOUT_TURN_ID: 'lane.planner.1',
    [extension.AGENTS_ENV]: JSON.stringify([{ name: 'scout', def: definitionPath }]),
    ...env,
  }
  for (const key of Object.keys(seatEnv)) if (seatEnv[key] === undefined) delete seatEnv[key]

  const calls = []
  const timers = []
  const child = fakeChild()
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    if (spawnMode === 'throw') throw new Error(`SPAWN_THROW_MARKER ${'W'.repeat(64)}`)
    if (spawnMode === 'hang') return child
    if (spawnMode === 'async-error') {
      setImmediate(() => {
        for (const chunk of chunks) child.stdout.emit('data', chunk)
        child.emit('error', new Error('child EPERM'))
      })
      return child
    }
    setImmediate(() => {
      for (const chunk of chunks) child.stdout.emit('data', chunk)
      for (const chunk of stderrChunks) child.stderr.emit('data', chunk)
      child.emit('close', code, null)
    })
    return child
  }

  const deps = {
    env: seatEnv,
    spawn,
    argv: [process.execPath, '/abs/pi-cli.js'],
    execPath: process.execPath,
    existsSync: () => true,
    now,
    randomId: () => 's1',
    setTimeout: (fn, ms) => {
      const timer = { fn, ms, cleared: false, fired: false }
      timers.push(timer)
      return timer
    },
    clearTimeout: (timer) => { if (timer) timer.cleared = true },
    killGraceMs,
  }
  if (mkTempDir) deps.mkTempDir = mkTempDir
  if (writeFile) deps.writeFile = writeFile
  const tool = extension.createAgentTool(deps)
  const context = ctx === undefined
    ? { cwd: cwd === undefined ? root : cwd, model: { provider: 'openai-codex', id: 'gpt-5.6-luna' }, thinkingLevel: 'medium' }
    : ctx
  const settled = { done: false }
  const promise = tool.execute('call-1', params, signal, undefined, context).then((value) => {
    settled.done = true
    return value
  })
  const readJournal = () => {
    const path = join(taskDir, 'journal.jsonl')
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []
  }
  const fire = (timer) => { timer.fired = true; timer.fn() }
  return { promise, settled, calls, timers, child, readJournal, root, taskDir, tool, context, fire }
}

async function driven(extension, options) {
  const run = await drive(extension, options)
  const result = await run.promise
  return { ...run, result, journal: run.readJournal() }
}

test('the module is zero-dep, erasable, and carries the vendored MIT notice', () => {
  const source = readFileSync(EXTENSION, 'utf8')
  const importsOf = (text) => [...text.matchAll(/^(?:import[\s\S]*?|export\s+\{[^}]*\}\s*)from\s+["']([^"']+)["']/gm)].map((match) => match[1])
  const imports = importsOf(source)
  assert.ok(imports.length > 0)
  assert.ok(imports.every((specifier) => specifier.startsWith('node:') || ['../../adapters/adapter-pi.mjs', '../compaction-record.mjs', '../context-layout.mjs', '../pi-child.mjs', '../text-bounds.mjs', '../../acp/resolve-binary.mjs'].includes(specifier)), imports.join(', '))
  const compactionSource = readFileSync(new URL('../compaction-record.mjs', import.meta.url), 'utf8')
  assert.deepEqual(importsOf(compactionSource).filter((specifier) => !specifier.startsWith('node:')), ['./context-layout.mjs', './pi-child.mjs'])
  for (const leaf of ['../context-layout.mjs', '../pi-child.mjs', '../text-bounds.mjs']) {
    const leafSource = readFileSync(new URL(leaf, import.meta.url), 'utf8')
    assert.deepEqual(importsOf(leafSource).filter((specifier) => !specifier.startsWith('node:')), [], leaf)
  }
  const adapterSource = readFileSync(join(dirname(EXTENSION), '../../adapters/adapter-pi.mjs'), 'utf8')
  assert.deepEqual(importsOf(adapterSource).filter((specifier) => !specifier.startsWith('node:')), ['../acp/resolve-binary.mjs', '../acp/refusal.mjs'])
  const resolverSource = readFileSync(join(dirname(EXTENSION), '../../acp/resolve-binary.mjs'), 'utf8')
  assert.deepEqual(importsOf(resolverSource).filter((specifier) => !specifier.startsWith('node:')), [])
  assert.doesNotMatch(readFileSync(join(dirname(EXTENSION), '../../acp/refusal.mjs'), 'utf8'), /^\s*import\b|\bimport\s*\(|\bfrom\s+['"]/m)
  assert.doesNotMatch(source, /^\s*enum\s/m)
  assert.doesNotMatch(source, /^\s*namespace\s/m)
  for (const phrase of [
    'MIT License',
    'Copyright (c) 2025 Mario Zechner',
    'Permission is hereby granted, free of charge',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND',
    'MERCHANTABILITY',
    'NONINFRINGEMENT',
    '@earendil-works/pi-coding-agent',
  ]) assert.ok(source.includes(phrase), phrase)
})

test('the parameters schema constrains nothing and execute enforces the arguments', async () => {
  const schema = mod.AGENT_PARAMS
  assert.equal(schema.additionalProperties, true)
  assert.equal(Object.hasOwn(schema, 'required'), false)
  for (const property of Object.values(schema.properties)) {
    for (const key of ['type', 'enum', 'const', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'items', 'format', 'anyOf', 'oneOf', 'allOf']) {
      assert.equal(Object.hasOwn(property, key), false, key)
    }
  }
  for (const params of [{}, { task: 'x' }, { agent: 12, task: 'x' }, { agent: 'scout' }]) {
    const run = await driven(mod, { params })
    assert.ok(run.result.details.refused, JSON.stringify(params))
    assert.equal(run.calls.length, 0)
  }
  const extra = await driven(mod, { params: { agent: 'scout', task: 'x', extra: 'ignored' } })
  assert.equal(extra.result.details.refused, undefined)
  assert.equal(extra.calls.length, 1)
})

test('the findings validator returns closed payload-free codes', () => {
  const allowed = new Set(mod.FINDINGS_ERROR_CODES)
  const malformed = [
    null,
    [],
    { unknown_marker: 'X'.repeat(1000) },
    { summary: '', findings: [] },
    { summary: 'ok', findings: [{}] },
    { summary: 'ok', findings: [{ claim: 'x', evidence: [1], confidence: 'maybe' }] },
    { summary: 'ok', findings: [{ claim: 'x', evidence: ['e'], confidence: 'verified', extra_marker: 'X' }] },
    { summary: 'ok', findings: [{ claim: 'x', evidence: ['e'], confidence: 'verified' }], gaps: [1] },
  ]
  for (const value of malformed) {
    const errors = mod.validateFindings(value)
    assert.ok(errors.length)
    assert.ok(errors.every((code) => allowed.has(code)), errors.join(', '))
    assert.equal(errors.some((code) => code.includes('X')), false)
  }
  assert.deepEqual(mod.validateFindings(FINDINGS), [])
})

test('extractFindings classifies every malformed reply payload-free', () => {
  assert.equal(mod.extractFindings('').error, 'the child returned no text')
  assert.deepEqual(mod.extractFindings(JSON.stringify(FINDINGS)).value, FINDINGS)
  assert.equal(mod.extractFindings('{"marker":"QQQ"').error, "the child's JSON did not parse")
  assert.equal(mod.extractFindings('ordinary prose').error, 'the child returned prose, not a findings payload')
  assert.deepEqual(mod.extractFindings(`before\n\`\`\`json\n${JSON.stringify(FINDINGS)}\n\`\`\``).value, FINDINGS)
  assert.match(mod.extractFindings('```json\n{}\n```\n```json\n{}\n```').error, /exactly one/)
  assert.equal(mod.extractFindings('```json\n{"marker":\n```').error, "the child's fenced JSON did not parse")
})

test('parseAgentAllowlist treats every malformed allowlist as no capability', () => {
  for (const raw of [undefined, null, '', '   ', '{', '{}', '[]', 'null', '42']) {
    assert.deepEqual(mod.parseAgentAllowlist(raw), [], String(raw))
  }
  const parsed = mod.parseAgentAllowlist(JSON.stringify([
    { name: 'scout', def: '/tmp/scout.json' },
    null,
    { name: 'missing-def' },
    { def: '/tmp/missing-name.json' },
    { name: 4, def: '/tmp/wrong-name.json' },
  ]))
  assert.deepEqual(parsed, [{ name: 'scout', def: '/tmp/scout.json' }])
})

test('loadAgentDefinition mirrors the register four refusal classes', () => {
  const unreadable = mod.loadAgentDefinition({ name: 'scout', def: '/missing' }, { readFile: () => { throw new Error('EPERM') } })
  assert.match(unreadable.error, /unreadable/)
  const unparseable = mod.loadAgentDefinition({ name: 'scout', def: '/bad' }, { readFile: () => '{' })
  assert.match(unparseable.error, /unparseable/)
  const wrongName = mod.loadAgentDefinition({ name: 'scout', def: '/wrong' }, { readFile: () => JSON.stringify({ name: 'other', prompt: 'p' }) })
  assert.match(wrongName.error, /expected name/)
  const badPrompt = mod.loadAgentDefinition({ name: 'scout', def: '/prompt' }, { readFile: () => JSON.stringify({ name: 'scout', prompt: '' }) })
  assert.match(badPrompt.error, /non-empty prompt/)
  const bare = mod.loadAgentDefinition({ name: 'scout', def: '/bare' }, {
    readFile: () => JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: 'anthropic/claude-opus-5' }),
  })
  assert.match(bare.error, /found a bare string/)
  assert.match(bare.error, /declare a cell/)
  const accepted = mod.loadAgentDefinition({ name: 'scout', def: '/ok' }, {
    readFile: () => JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'anthropic', id: 'claude-opus-5' }, thinking: 'high' }),
  })
  assert.deepEqual(accepted.definition, { name: 'scout', prompt: 'p', tools: ['read'], model: 'anthropic/claude-opus-5', thinking: 'high' })
  const unknown = mod.loadAgentDefinition({ name: 'scout', def: '/unknown' }, {
    readFile: () => JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'unknown', id: 'x' } }),
  })
  assert.match(unknown.error, /refusing a guessed passthrough/)
  const noThinking = mod.loadAgentDefinition({ name: 'scout', def: '/no-thinking' }, {
    readFile: () => JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'anthropic', id: 'claude-opus-5', effort: 'low' } }),
  })
  assert.equal(noThinking.definition.thinking, 'low')
  const ownThinkingWins = mod.loadAgentDefinition({ name: 'scout', def: '/own-thinking' }, {
    readFile: () => JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'anthropic', id: 'claude-opus-5', effort: 'low' }, thinking: 'high' }),
  })
  assert.equal(ownThinkingWins.definition.thinking, 'high')
  const defaults = mod.loadAgentDefinition({ name: 'scout', def: '/defaults' }, { readFile: () => JSON.stringify({ name: 'scout', prompt: 'p' }) })
  assert.deepEqual(defaults.definition.tools, ['read', 'grep', 'find', 'ls'])
})

test('every pre-spawn refusal is bounded, payload-free, spawns nothing and journals nothing', async () => {
  const cap = mod.OUTPUT_CAP_BYTES
  const huge = 'A'.repeat(cap + 4096)
  const arms = [
    { params: { agent: `REQUEST_MARKER_${huge}`, task: 'go' } },
    { env: { [mod.DEPTH_ENV]: `1${'0'.repeat(cap + 4096)}` } },
    { env: { [mod.AGENTS_ENV]: undefined } },
    { defBody: JSON.stringify({ name: 'scout', prompt: [huge] }) },
    { params: { agent: 'scout', task: '' } },
  ]
  for (const options of arms) {
    const run = await driven(mod, options)
    assert.ok(run.result.details.refused)
    assert.ok(byteLength(textOf(run.result)) <= cap)
    assert.ok(byteLength(refusedOf(run.result)) <= cap)
    assert.ok(!textOf(run.result).includes('�'))
    assert.ok(!refusedOf(run.result).includes('�'))
    assert.equal(run.calls.length, 0)
    assert.equal(Object.hasOwn(run.result, 'usage'), false)
    assert.equal(run.journal.length, 0)
  }
  const wide = mod.boundRefusalText(`refused: ${'→'.repeat(cap)}`)
  assert.ok(byteLength(wide) <= cap)
  assert.equal(wide.includes('�'), false)
  const tall = mod.boundRefusalText(`refused:\n${'x\n'.repeat(mod.OUTPUT_CAP_LINES + 500)}`)
  assert.ok(lineCount(tall) <= mod.OUTPUT_CAP_LINES)
})

test('the child is spawned under a deadline that escalates to SIGKILL', async () => {
  for (const usage of [undefined, USAGE]) {
    const run = await drive(mod, { spawnMode: 'hang' })
    await new Promise((resolve) => setImmediate(resolve))
    if (usage) for (const chunk of asChunks([messageEnd('observed', usage)])) run.child.stdout.emit('data', chunk)
    const deadline = run.timers.find((timer) => timer.ms === mod.CHILD_TIMEOUT_MS)
    assert.ok(deadline)
    assert.equal(run.settled.done, false)
    run.fire(deadline)
    assert.ok(run.child.kills.includes('SIGTERM'))
    const escalation = run.timers.find((timer) => timer.ms === 1234 && !timer.cleared)
    assert.ok(escalation)
    run.fire(escalation)
    assert.ok(run.child.kills.includes('SIGKILL'))
    run.child.emit('close', null, 'SIGKILL')
    const result = await run.promise
    assert.match(`${textOf(result)} ${refusedOf(result)}`, /deadline|timeout|timed out/i)
    if (usage) assert.deepEqual(result.usage, usage)
    else assert.equal(Object.hasOwn(result, 'usage'), false)
    const [row] = run.readJournal().map(JSON.parse)
    assert.equal(row.subagent_usage.outcome, 'refused')
    assert.equal(row.usage_partial, true)
    assert.equal(row.usage_reason, usage ? 'usage-incomplete' : 'usage-unavailable')
    assert.deepEqual(row.usage, usage ? {
      billed_input_tokens: 100, billed_output_tokens: 20, billed_cache_read_tokens: 5, billed_cache_write_tokens: 7,
    } : null)
  }
})

test('the child is spawned into a validated cwd from an absolutely resolved executable', async () => {
  const tier1 = mod.resolvePiBinary({ argv: [process.execPath, '/script.js'], execPath: process.execPath, existsSync: () => true })
  assert.deepEqual(tier1, { command: process.execPath, args: ['/script.js'] })
  const compiled = mod.resolvePiBinary({ argv: ['/abs/pi', '/$bunfs/root/pi'], execPath: '/abs/pi', existsSync: () => true })
  assert.deepEqual(compiled, { command: '/abs/pi', args: [] })
  assert.ok(mod.resolvePiBinary({ argv: ['node', 'cli.js'], execPath: 'node', existsSync: () => false }).error)
  for (const cwd of ['/gone/nowhere/really', 'crew', '']) {
    const run = await driven(mod, { cwd })
    assert.ok(run.result.details.refused, cwd)
    assert.equal(run.calls.length, 0)
    assert.equal(run.journal.length, 0)
  }
  const valid = await driven(mod)
  assert.equal(valid.calls.length, 1)
  assert.equal(valid.calls[0].command, process.execPath)
  assert.equal(valid.calls[0].options.cwd, valid.context.cwd)
  assert.equal(valid.calls[0].options.shell, false)
  assert.deepEqual(valid.calls[0].options.stdio, ['ignore', 'pipe', 'pipe'])
})

test('the ndjson reader is byte-incremental across a split utf-8 sequence', async () => {
  const payload = { summary: MULTIBYTE, findings: [{ claim: MULTIBYTE, evidence: [MULTIBYTE], confidence: 'verified' }] }
  const raw = Buffer.from(`${childLines(payload, null).join('\n')}\n`, 'utf8')
  let cut = -1
  for (let i = 1; i < raw.length; i += 1) {
    if ((raw[i] & 0xC0) === 0x80) { cut = i; break }
  }
  assert.ok(cut > 0, 'fixture must contain a UTF-8 continuation byte')
  assert.equal((raw[cut] & 0xC0) === 0x80, true, 'split must be inside a multibyte sequence')
  const split = await driven(mod, { chunks: [raw.subarray(0, cut), raw.subarray(cut)] })
  assert.equal(split.result.details.refused, undefined)
  assert.equal(JSON.stringify(split.result).includes('�'), false)
  assert.deepEqual(split.result.details.findings, payload)
  const tail = await driven(mod, { chunks: [Buffer.from(childLines(FINDINGS, null).join('\n'), 'utf8')] })
  assert.equal(tail.result.details.refused, undefined)
})

test('the stream cap counts raw bytes, not decoded characters', async () => {
  const cap = mod.STREAM_CAP_BYTES
  assert.ok(Number.isSafeInteger(cap))
  const pad = '→'.repeat(Math.ceil(cap / 3) + 1024)
  const stream = Buffer.from(`${JSON.stringify({ type: 'noise', pad })}\n${childLines(FINDINGS).join('\n')}\n`, 'utf8')
  assert.ok(stream.length > cap)
  assert.ok(stream.toString('utf8').length < cap)
  const run = await driven(mod, { chunks: [stream] })
  assert.ok(run.result.details.refused)
  assert.ok(byteLength(textOf(run.result)) <= mod.OUTPUT_CAP_BYTES)
})

test('the result caps refuse rather than silently truncate a findings payload', async () => {
  const oversized = { summary: 'x'.repeat(mod.OUTPUT_CAP_BYTES), findings: FINDINGS.findings }
  const byBytes = await driven(mod, { chunks: asChunks(childLines(oversized, null)) })
  assert.match(refusedOf(byBytes.result), /result cap|over/i)
  assert.equal(byBytes.result.details.findings, undefined)
  const byLines = { summary: 'small', findings: FINDINGS.findings, gaps: Array(mod.OUTPUT_CAP_LINES + 50).fill('x') }
  const lineRun = await driven(mod, { chunks: asChunks(childLines(byLines, null)) })
  assert.match(refusedOf(lineRun.result), /lines/i)
  assert.equal(lineRun.result.details.findings, undefined)
})

test('the call blocks until close, including on an asynchronous child error', async () => {
  const run = await drive(mod, { spawnMode: 'async-error' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(run.settled.done, false)
  run.child.emit('close', -2, null)
  const result = await run.promise
  assert.match(refusedOf(result), /fail|EPERM|spawn/i)
  assert.doesNotMatch(refusedOf(result), /exited -2/)
  assert.equal(run.readJournal().length, 1)
})

test('abort sends SIGTERM then a cancellable SIGKILL', async () => {
  const controller = new AbortController()
  const run = await drive(mod, { spawnMode: 'hang', signal: controller.signal })
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(run.child.kills.includes('SIGTERM'))
  const escalation = run.timers.find((timer) => timer.ms === 1234 && !timer.cleared)
  assert.ok(escalation)
  run.fire(escalation)
  assert.ok(run.child.kills.includes('SIGKILL'))
  run.child.emit('close', null, 'SIGTERM')
  const result = await run.promise
  assert.match(refusedOf(result), /aborted/i)

  const cancelledController = new AbortController()
  const cancelled = await drive(mod, { spawnMode: 'hang', signal: cancelledController.signal })
  await new Promise((resolve) => setImmediate(resolve))
  cancelledController.abort()
  await new Promise((resolve) => setImmediate(resolve))
  const cancelledEscalation = cancelled.timers.find((timer) => timer.ms === 1234 && !timer.cleared)
  assert.ok(cancelledEscalation)
  cancelled.child.emit('close', null, 'SIGTERM')
  await cancelled.promise
  assert.equal(cancelledEscalation.cleared, true)
  assert.equal(cancelled.child.kills.includes('SIGKILL'), false)
})

test('cleanup removes the prompt file and its temp dir on every path', async () => {
  const temp = scratchDir('subagent-cleanup-')
  const run = await driven(mod, { mkTempDir: () => temp })
  assert.equal(existsSync(temp), false)
  assert.equal(run.journal.length, 1)
  const temp2 = scratchDir('subagent-cleanup-')
  const thrown = await driven(mod, { mkTempDir: () => temp2, spawnMode: 'throw' })
  assert.ok(thrown.result.details.refused)
  assert.equal(existsSync(temp2), false)
})

// Budget refusals interpolate `at ${path}`. Every assertion in this block
// therefore uses a sentence this file owns or structured data; no refusal
// assertion may match a bare token that can occur in a filesystem path.
test('the last allowance spawns and the next does not', async () => {
  const root = scratchDir('subagent-budget-last-')
  for (let slot = 0; slot < 24; slot += 1) {
    const run = await driven(mod, { root })
    assert.equal(run.calls.length, 1)
    assert.equal(run.result.details.refused, undefined)
  }
  const denied = await driven(mod, { root })
  assert.equal(denied.calls.length, 0)
  const next = await driven(mod, { root, env: { CREW_SCOUT_TURN_ID: 'lane.planner.2' } })
  assert.equal(next.calls.length, 1, 'the next turn of the same seat starts with a fresh allowance')
  assert.equal(next.result.details.refused, undefined)
  assert.equal((await driven(mod, { root })).calls.length, 0, 'the next turn did not reset the earlier turn')
  assert.match(refusedOf(denied.result), /^refused: this seat turn has spent its subagent spawn budget/)
  assert.match(refusedOf(denied.result), /The seat is fine and nothing failed; the budget is spent/)
  const row = JSON.parse(denied.journal[24])
  assert.equal(row.usage, null)
  assert.equal(row.subagent_usage.outcome, 'budget-refused')
  assert.equal(row.usage_reason, 'not-spawned')
})

test('a file blocking the spawn reservation directory refuses rather than being replaced', async () => {
  const root = scratchDir('subagent-budget-blocked-')
  const taskDir = join(root, 'task')
  mkdirSync(taskDir, { recursive: true })
  const path = join(taskDir, 'subagent-spawns')
  writeFileSync(path, 'existing file')
  const run = await driven(mod, { root })
  assert.equal(run.calls.length, 0)
  assert.equal(refusedOf(run.result).startsWith('refused: '), true)
  assert.equal(readFileSync(path, 'utf8'), 'existing file')
})

test('an unset CREW_TASK_DIR or CREW_SCOUT_TURN_ID refuses because the budget cannot be scoped', async () => {
  for (const key of ['CREW_TASK_DIR', 'CREW_SCOUT_TURN_ID']) {
    const run = await driven(mod, { env: { [key]: undefined } })
    assert.equal(run.calls.length, 0)
    assert.equal(refusedOf(run.result).startsWith('refused: '), true)
    assert.equal(refusedOf(run.result).includes('cannot be scoped'), true)
  }
})

test('a spawn reservation that cannot be written refuses', async () => {
  const run = await driven(mod, {
    writeFile: () => {
      const error = new Error('reservation denied')
      error.code = 'EACCES'
      throw error
    },
  })
  assert.equal(run.calls.length, 0)
  assert.equal(refusedOf(run.result).startsWith('refused: '), true)
  assert.equal(refusedOf(run.result).includes('reservation could not be recorded'), true)
})

test('toolResultPatch flags a refusal and only a refusal', () => {
  assert.deepEqual(mod.toolResultPatch({ toolName: 'agent', details: { refused: 'refused: nope' } }), { isError: true })
  assert.equal(mod.toolResultPatch({ toolName: 'agent', details: { findings: FINDINGS } }), undefined)
  assert.equal(mod.toolResultPatch({ toolName: 'bash', details: { refused: 'x' } }), undefined)
  assert.equal(mod.toolResultPatch(null), undefined)
})

test('the committed scout definition runs the child on gpt-6-luna at medium', () => {
  const loaded = mod.loadAgentDefinition({ name: 'scout', def: join(ROOT, 'crew/pi/agents/scout.json') })
  assert.equal(loaded.error, undefined)
  const args = mod.childArgs({ def: loaded.definition, task: 'probe', promptFile: '/tmp/probe', model: loaded.definition.model, thinking: loaded.definition.thinking })
  assert.equal(args[args.indexOf('--model') + 1], 'openai-codex/gpt-6-luna')
  assert.equal(args[args.indexOf('--thinking') + 1], 'medium')
})

test('ctx supplies the child model, thinking level and cwd', async () => {
  const run = await driven(mod, { defBody: JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'] }) })
  const args = run.calls[0].args
  assert.equal(args[args.indexOf('--model') + 1], 'openai-codex/gpt-5.6-luna')
  assert.equal(args[args.indexOf('--thinking') + 1], 'medium')
  assert.equal(run.calls[0].options.cwd, run.context.cwd)
  for (const flag of ['--no-context-files', '--no-extensions', '--no-skills']) assert.ok(args.includes(flag), flag)
  const pinned = await driven(mod, {
    defBody: JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'anthropic', id: 'custom' } }),
  })
  assert.equal(pinned.calls[0].args[pinned.calls[0].args.indexOf('--model') + 1], 'anthropic/custom')
  assert.equal(pinned.calls[0].args.includes('--thinking'), false)
  const pinnedThinking = await driven(mod, {
    defBody: JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'anthropic', id: 'custom' }, thinking: 'high' }),
  })
  assert.equal(pinnedThinking.calls[0].args[pinnedThinking.calls[0].args.indexOf('--model') + 1], 'anthropic/custom')
  assert.equal(pinnedThinking.calls[0].args[pinnedThinking.calls[0].args.indexOf('--thinking') + 1], 'high')
  const unresolved = await driven(mod, {
    defBody: JSON.stringify({ name: 'scout', prompt: 'p', tools: ['read'], model: { provider: 'no-such-provider', id: 'x' } }),
  })
  assert.equal(unresolved.calls.length, 0)
  assert.match(`${textOf(unresolved.result)} ${refusedOf(unresolved.result)}`, /refusing a guessed passthrough/)
})

// Which pi frame carries a seat's own spend: every row is asserted against the
// exported rule and against what the reducer actually folds.
//
// Usage values are plain non-negative integers on purpose: the rule under test
// is which frame is admitted, not how each reducer coerces a scalar.
const OWN_SPEND_TABLE = [
  { name: "an assistant message_end is the seat's own spend", frame: { type: 'message_end', message: { role: 'assistant', usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } } }, own: true },
  { name: 'a nested tool result message_end is not', frame: { type: 'message_end', message: { role: 'toolResult', toolName: 'agent', usage: { input: 500, output: 400, cacheRead: 300, cacheWrite: 200 } } }, own: false },
  { name: 'a user message_end is not', frame: { type: 'message_end', message: { role: 'user' } }, own: false },
  { name: 'a message_end stating no role is not', frame: { type: 'message_end', message: { usage: { input: 5, output: 6 } } }, own: false },
  { name: 'a message_end with no message is not', frame: { type: 'message_end' }, own: false },
  { name: 'a turn_end replay is not', frame: { type: 'turn_end', message: { role: 'assistant', usage: { input: 7, output: 8 } } }, own: false },
  { name: 'an agent_end replay is not', frame: { type: 'agent_end', message: { role: 'assistant', usage: { input: 9, output: 10 } } }, own: false },
  { name: 'a non-frame is not', frame: null, own: false },
]

test('the reducer folds what the rule claims', () => {
  for (const row of OWN_SPEND_TABLE) {
    const usage = row.frame?.message?.usage
    const want = row.own && usage
      ? {
        billed_input_tokens: usage.input ?? 0, billed_output_tokens: usage.output ?? 0,
        billed_cache_write_tokens: usage.cacheWrite ?? 0, billed_cache_read_tokens: usage.cacheRead ?? 0,
      }
      : null
    const reducer = mod.createStreamReducer()
    reducer.push(row.frame)
    assert.deepEqual(reducer.usage(), want, `subagent.ts folded: ${row.name}`)
  }
  const zeros = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
  const incomplete = { input: 1 }
  for (const usages of [
    [zeros], [{}], [undefined], [USAGE, incomplete], [incomplete, USAGE],
    ...['1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1, null].map((input) => [{ ...zeros, input }]),
  ]) {
    const reducer = mod.createStreamReducer()
    for (const [index, usage] of usages.entries()) reducer.push(JSON.parse(messageEnd(`reply ${index}`, usage)))
    assert.deepEqual(reducer.usage(), usages[0] === zeros ? {
      billed_input_tokens: 0, billed_output_tokens: 0, billed_cache_write_tokens: 0, billed_cache_read_tokens: 0,
    } : null)
    assert.deepEqual(reducer.piUsage(), usages[0] === zeros ? {
      ...zeros, totalTokens: 0, cost: { ...zeros, total: 0 },
    } : null)
    assert.equal(reducer.text(), `reply ${usages.length - 1}`)
  }
})


// --- scout nudge ---------------------------------------------------------
function nudgeFixture(overrides = {}) {
  const taskDir = join(scratchDir('scout-nudge-'), 'task')
  mkdirSync(taskDir, { recursive: true })
  const env = { CREW_ROLE: 'planner', CREW_TASK_DIR: taskDir }
  const sends = []
  const nudge = mod.createScoutNudge({ env, send: (message, options) => sends.push({ message, options }), now: () => '2026-10-29T00:00:00.000Z', ...overrides })
  const journal = join(taskDir, 'journal.jsonl')
  const rows = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.scout_nudge) : [])
  return { nudge, sends, rows, journal }
}
const DIRS = ['a', 'b', 'c']
function readRun(nudge, n, dirs = DIRS) {
  for (let i = 0; i < n; i += 1) {
    assert.equal(nudge.onToolCall({ toolName: 'read', input: { path: `${dirs[i % dirs.length]}/f${i}.mjs` } }), undefined)
  }
}

test('SN3: reads confined to one or two directories send nothing; grep/find/ls count', () => {
  const narrow = nudgeFixture()
  readRun(narrow.nudge, 12, ['x', 'y'])
  assert.equal(narrow.sends.length, 0)
  const mixed = nudgeFixture()
  for (const [toolName, path] of [['grep', 'a'], ['find', 'b'], ['ls', 'c'], ['grep'], ['read', 'a/x'], ['read', 'b/x'], ['find', 'c'], ['ls', 'a']]) {
    assert.equal(mixed.nudge.onToolCall({ toolName, input: { path } }), undefined)
  }
  assert.equal(mixed.sends.length, 1)
})

test('the scout nudge never throws into the seat: a failing journal or send still behaves', () => {
  const journalFails = nudgeFixture({ appendFile: () => { throw new Error('disk full') } })
  readRun(journalFails.nudge, 8)
  assert.equal(journalFails.sends.length, 1)
  const sendFails = nudgeFixture({ send: () => { throw new Error('gone') } })
  readRun(sendFails.nudge, 8)
  assert.equal(sendFails.rows().length, 1)
  assert.equal(sendFails.nudge.onToolCall(null), undefined)
})

test('the nudge handlers register only when the agent tool is granted', () => {
  const saved = process.env[mod.AGENTS_ENV]
  const register = () => {
    const events = []
    mod.default({ registerTool: () => {}, on: (event) => events.push(event), sendMessage: () => {} })
    return events
  }
  try {
    delete process.env[mod.AGENTS_ENV]
    assert.deepEqual(register(), ['tool_result'])
    process.env[mod.AGENTS_ENV] = JSON.stringify([{ name: 'scout', def: join(ROOT, 'crew/pi/agents/scout.json') }])
    assert.deepEqual(register(), ['tool_result', 'tool_call'])
  } finally {
    if (saved === undefined) delete process.env[mod.AGENTS_ENV]; else process.env[mod.AGENTS_ENV] = saved
  }
})
