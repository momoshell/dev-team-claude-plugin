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
