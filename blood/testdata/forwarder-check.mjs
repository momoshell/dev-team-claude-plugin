// Loads the real pi forwarder with a stand-in UI and prints what it does with each kind of answer.
import forwarder from '../bridges/pi/forwarder.ts'

const handlers = {}
forwarder({ on: (name, handler) => { handlers[name] = handler }, registerCommand: () => {} })
const cases = {
  unanswered: async () => undefined,
  cancelled: async () => { throw new Error('cancelled') },
  unreadable: async () => 'yes',
  shapeless: async () => '{"allow":"true"}',
  refused: async () => '{"allow":false,"reason":"no"}',
  allowed: async () => '{"allow":true}',
}
const seen = []
for (const [name, input] of Object.entries(cases)) {
  const got = await handlers.tool_call({ toolCallId: 't', toolName: 'bash', input: { command: 'ls' } }, { ui: { input, notify: () => {} } })
  seen.push(`${name}:${got === undefined ? 'allow' : got.block ? 'block' : 'other'}${name === 'refused' ? `:${got.reason}` : ''}`)
}
console.log(seen.join(' '))

// The `agent` tool: registered only when declared, with its own reply wait.
process.env.CREW_PI_AGENT_TOOL = JSON.stringify({ name: 'agent', parameters: {} })
process.env.CREW_PI_AGENT_REPLY_TIMEOUT_MS = '14628000'
let tool
const told = []
forwarder({ on: () => {}, registerCommand: () => {}, registerTool: (given) => { tool = given } })
const reply = { content: [{ type: 'text', text: 'r' }], details: {}, usage: { input: 1 }, isError: false }
const run = async (id, answer, signal) => {
  let asked
  const input = async (title, question, options) => {
    asked = { title, ...JSON.parse(question), timeout: options.timeout }
    return answer()
  }
  const ui = { input, notify: (message) => told.push(JSON.parse(message)) }
  const result = await tool.execute(id, { agent: 'scout', extra: 1 }, signal, undefined, { ui, cwd: '/w', model: { provider: 'p', id: 'm' }, thinkingLevel: 'high' })
  return { asked, result }
}
const good = await run('a', async () => JSON.stringify(reply))
const bad = await Promise.all([async () => undefined, async () => 'x', async () => '{}'].map((answer, index) => run(`b${index}`, answer)))
const late = new AbortController()
await run('c', async () => { late.abort(); return JSON.stringify(reply) }, late.signal)
const early = await run('d', async () => JSON.stringify(reply), AbortSignal.abort())
console.log(JSON.stringify([
  tool.name, tool.executionMode, good.asked.title, good.asked.id, good.asked.cwd, good.asked.model.id, good.asked.thinking,
  good.asked.params.extra, good.asked.timeout, JSON.stringify(good.result) === JSON.stringify(reply),
  bad.every(({ result }) => result.isError === true), told.map((one) => `${one.crew}:${one.id}`).join(), early.asked.aborted,
]))
