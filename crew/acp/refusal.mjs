export const CAPABILITY_REFUSALS = Object.freeze([
  'register-invalid', 'unknown-grant', 'grant-unsupported', 'extension-missing', 'agent-def-invalid',
])

export function refuse(reason, message) {
  if (!CAPABILITY_REFUSALS.includes(reason)) throw new Error(`unknown capability refusal reason ${JSON.stringify(reason)}`)
  return Object.assign(new Error(`${message} [${reason}]`), { reason })
}
