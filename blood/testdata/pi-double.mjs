// A test double for `pi --mode rpc` with the forwarder loaded. It speaks only
// the records crew.pi.turn reads: after a prompt it asks about two bash calls,
// reports each answer in the assistant text, and settles.
// The first argument is the mode: `turn`, `exit` (exit right after the prompt) or `refuse`.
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

// A line handler, not `for await`: the answers arrive while `run` is waiting.
createInterface({ input: process.stdin }).on('line', (line) => {
  const record = JSON.parse(line)
  if (record.type === 'extension_ui_response') waiting.get(record.id)?.(record)
  else if (record.type === 'prompt') run(record)
})
