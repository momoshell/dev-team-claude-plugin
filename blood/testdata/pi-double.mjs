#!/usr/bin/env node
// A test double for `pi --mode rpc` with the forwarder loaded. It speaks only
// the records crew.pi.turn reads: after a prompt it asks about two bash calls,
// reports each answer in the assistant text, and settles.
// The first argument is the mode: `turn`, `exit` (exit right after the prompt) or `refuse`.
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const MODE = process.argv[2]
const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`)
const waiting = new Map()
const ask = (id, command) => new Promise((resolve) => {
  waiting.set(id, resolve)
  send({ type: 'extension_ui_request', id, method: 'input', title: 'crew.tool_call', placeholder: JSON.stringify({ id, tool: 'bash', input: { command } }) })
})
const say = (delta, totalTokens) => {
  send({ type: 'message_update', usage: { totalTokens: 0 }, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } })
  send({ type: 'message_end', message: { role: 'assistant', usage: { totalTokens } } })
}

async function run(record) {
  send({ id: record.id, type: 'response', command: 'prompt', success: MODE !== 'refuse', ...(MODE === 'refuse' ? { error: 'no model' } : { data: { disposition: 'started' } }) })
  if (MODE === 'exit') process.exit(0)
  if (MODE === 'refuse') return
  send({ type: 'message_end', message: { role: 'user' } })
  send({ type: 'extension_ui_request', id: 'note-1', method: 'notify', message: 'not a question' })
  const first = JSON.parse((await ask('q-1', 'echo crew-allowed')).value)
  say(`first:${first.allow} `, 40)
  const second = JSON.parse((await ask('q-2', 'touch crew-refused')).value)
  say(`second:${second.allow} ${second.reason}`, 90)
  send({ type: 'agent_end' })
  send({ type: 'agent_settled', aborted: false })
}

// A whole seat: `--mode rpc` loads the real extension it is given (the forwarder, or Node's ACP
// server) into a stand-in pi and plays one scripted run, so both runtimes drive the same events.
async function seat() {
  const handlers = {}
  const commands = {}
  const fire = async (name, event) => {
    let result
    for (const handler of handlers[name] ?? []) {
      result = (await handler(event, ctx)) ?? result
      if (result?.block) break
    }
    return result
  }
  const emit = async (event) => { send(event); return fire(event.type, event) }
  let asked = 0
  const ui = {
    notify: (message) => send({ type: 'extension_ui_request', id: `n-${++asked}`, method: 'notify', message }),
    input: (title, placeholder) => new Promise((resolve) => {
      const id = `q-${++asked}`
      waiting.set(id, (record) => resolve(record.value))
      send({ type: 'extension_ui_request', id, method: 'input', title, placeholder })
    }),
  }
  const ctx = { ui, isIdle: () => false, abort: () => {}, sessionManager: { getSessionId: () => 'sess-1' } }
  const verdicts = []
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 }
  const assistant = { role: 'assistant', usage, stopReason: 'stop' }
  async function script(text) {
    await emit({ type: 'agent_start' })
    await emit({ type: 'turn_start', turnIndex: 0 })
    await emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hm' } })
    await emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: `got ${text.split('\n')[0]}` } })
    if (process.env.AGENT_SCRIPT) await agents(process.env.AGENT_SCRIPT)
    const calls = [['bash', { command: 'ls' }], ['bash', { command: 'kill 1' }], ['edit', { path: 'inside' }], ['edit', { path: '/etc/outside' }]]
    for (const [index, [toolName, args]] of calls.entries()) {
      const toolCallId = `t${index}`
      await emit({ type: 'tool_execution_start', toolCallId, toolName, args })
      const verdict = await fire('tool_call', { toolCallId, toolName, input: args })
      verdicts.push(verdict?.block ? verdict.reason : 'allowed')
      await emit({ type: 'tool_execution_end', toolCallId, toolName, isError: Boolean(verdict?.block), result: { content: [] } })
    }
    await emit({ type: 'message_end', message: assistant })
    await emit({ type: 'agent_end', messages: [assistant] })
    await fire('agent_before_settle', { outcome: 'completed' })
    if (process.env.SEAT_LOG) writeFileSync(process.env.SEAT_LOG, JSON.stringify(verdicts))
    await emit({ type: 'agent_settled', aborted: false })
  }
  // The opt-in `agent` scripts of a granted seat.
  const tools = {}
  const warned = []
  const call = async (id, params, signal) => {
    const context = { ...ctx, cwd: process.cwd(), model: { provider: 'openai-codex', id: 'parent' }, thinkingLevel: 'low' }
    const result = await tools.agent.execute(id, params, signal, undefined, context)
    const patch = await fire('tool_result', { toolCallId: id, toolName: 'agent', input: params, content: result.content, details: result.details, isError: result.isError === true })
    return { content: result.content, details: result.details, usage: result.usage, isError: patch?.isError ?? result.isError === true }
  }
  const until = async (done) => { while (!done()) await new Promise((resolve) => setTimeout(resolve, 20)) }
  async function agents(script) {
    const dir = process.env.AGENT_DIR
    const log = (value) => writeFileSync(`${process.env.SEAT_LOG}.agent`, JSON.stringify(value))
    const ask = (task) => ({ agent: 'scout', task })
    if (script === 'results') {
      const seen = []
      for (const [index, task] of ['ok a', 'fenced b', 'prose c', 'nousage d', 'fail e', ''].entries()) seen.push(await call(`a${index}`, ask(task)))
      seen.push(await call('a9', { agent: 'other', task: 'x' }))
      log(seen)
    }
    if (script === 'queue') {
      const order = []
      const abort = new AbortController()
      const held = ['one', 'two', 'three'].map((name) => call(name, ask(`hold ${name}`)).then((result) => { order.push(`${name}:${result.isError}`) }))
      const queued = call('four', ask('hold four'), abort.signal).then((result) => { order.push(`four:${result.details.refused}`) })
      await until(() => ['one', 'two', 'three'].every((name) => existsSync(`${dir}/${name}.pid`)))
      const verdict = await fire('tool_call', { toolCallId: 'sibling', toolName: 'bash', input: { command: 'ls' } })
      order.push(`sibling:${verdict?.block === true}`)
      await until(() => warned.includes('crew-wait-limit-warning'))
      order.push('warned')
      abort.abort()
      await queued
      order.push(`launched-four:${existsSync(`${dir}/four.argv`)}`)
      writeFileSync(`${dir}/release`, '')
      await Promise.all(held)
      log(order)
    }
    if (script === 'leave') {
      call('left', ask('stubborn left'))
      await until(() => existsSync(`${dir}/left.pid`))
    }
  }
  const pi = {
    registerTool: (tool) => { tools[tool.name] = tool },
    on: (name, handler) => { (handlers[name] ??= []).push(handler) },
    registerCommand: (name, command) => { commands[name] = command },
    sendUserMessage: (content) => { script(content.map((part) => part.text).join('')) },
    sendMessage: (message) => { warned.push(message.customType) },
  }
  const loaded = process.argv.find((arg) => arg.endsWith('/forwarder.ts') || arg.endsWith('/acp-server.ts'))
  createInterface({ input: process.stdin }).on('line', (line) => {
    const record = JSON.parse(line)
    if (record.type === 'extension_ui_response') waiting.get(record.id)?.(record)
    else if (record.type === 'get_state') send({ id: record.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'sess-1' } })
    else if (record.type === 'prompt') {
      const [, name, args] = record.message.match(/^\/(\S+) (.*)$/s)
      commands[name].handler(args, ctx)
    }
  })
  if (process.env.SEAT_LOG) {
    // The launch as both runtimes should give it: the gate extension and the runtime folder differ by design,
    // and only Node names its hook script.
    const NODE_HOOK = ['CREW_READ_ONLY_NODE', 'CREW_READ_ONLY_HOOK']
    const args = process.argv.slice(2).map((arg) => arg === loaded ? 'GATE' : arg.replace(/\S*acp-seat-[^/]+/, 'RUNTIME'))
    const env = Object.entries(process.env).filter(([key]) => /^(CREW_|PI_CODING)/.test(key) && !['CREW_SEAT_PID', 'CREW_ACP_SOCKET', ...NODE_HOOK].includes(key))
    const root = process.env.CREW_READ_ONLY_ROOT.replace(/\/work$/, '')
    writeFileSync(`${process.env.SEAT_LOG}.launch`, JSON.stringify({ args, env: env.sort() }).replaceAll(root, 'ROOT'))
  }
  ;(await import(loaded)).default(pi)
  // Only Node's launch names its `agent` extension; Blood's forwarder registers the tool itself.
  const legacy = process.argv.find((arg) => arg.endsWith('/extensions/subagent.ts'))
  if (legacy) (await import(legacy)).default(pi)
  await fire('session_start', {})
}

// The child of an `agent` call (`--mode json`). Its task picks the behaviour: `<kind> [name]`, with
// marker files for `hold` and `stubborn` under AGENT_DIR.
async function scout() {
  const [kind, name] = process.argv.at(-1).replace(/^Task: /, '').split(' ')
  const dir = process.env.AGENT_DIR
  const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
  const mark = (suffix, value) => writeFileSync(`${dir}/${name}.${suffix}`, value)
  if (dir && name) {
    mark('argv', JSON.stringify({ args: process.argv.slice(2), depth: process.env.CREW_PI_SUBAGENT_DEPTH, agents: process.env.CREW_PI_AGENTS ?? null, cwd: process.cwd() }))
  }
  if (kind === 'stubborn') {
    process.on('SIGTERM', () => mark('term', ''))
    const below = spawn('/bin/sh', ['-c', "trap '' TERM; sleep 60"], { stdio: 'ignore' })
    mark('pid', `${process.pid} ${below.pid}`)
    setInterval(() => {}, 1000)
    return
  }
  if (kind === 'hold') {
    mark('pid', `${process.pid}`)
    while (!existsSync(`${dir}/release`)) await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (kind === 'fail') {
    process.stderr.write('boom')
    process.exit(3)
  }
  if (kind === 'ok') {
    emit({ type: 'compaction_start', reason: 'threshold' })
    emit({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, result: { tokensBefore: 9, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } })
    emit({ type: 'compaction_end', reason: 'overflow', errorMessage: 'no room' })
  }
  const findings = JSON.stringify({ summary: 'é found', findings: [{ claim: 'c', evidence: ['a:1'], confidence: 'verified' }], gaps: [] })
  const usage = kind === 'nousage' ? undefined : { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, totalTokens: 26, cost: { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.75 } }
  const text = kind === 'prose' ? 'just words' : kind === 'fenced' ? `here\n\`\`\`json\n${findings}\n\`\`\`\n` : findings
  const message = { role: 'assistant', content: [{ type: 'text', text }], usage }
  emit({ type: 'message_end', message })
  emit({ type: 'turn_end', message })
}

// A line handler, not `for await`: the answers arrive while `run` is waiting.
if (MODE === '--mode' && process.argv[3] === 'json') scout()
else if (MODE === '--mode') seat()
else createInterface({ input: process.stdin }).on('line', (line) => {
  const record = JSON.parse(line)
  if (record.type === 'extension_ui_response') waiting.get(record.id)?.(record)
  else if (record.type === 'prompt') run(record)
})
