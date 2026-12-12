#!/usr/bin/env node
// Claude PreToolUse hook for read-only seats: a refused Bash command is denied with a reason that
// names its first non-read-only segment. Git is also refused when the payload cwd is not CREW_READ_ONLY_ROOT.
// Allowed commands print nothing, so the ACP gate still decides.
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hookDeny, invokedDirectly, readHookInput } from '../../hooks/hook-helpers.mjs'
import { readOnlyCommandResult } from '../acp-permission.mjs'
import { signalCommandResult } from '../acp-signal.mjs'

const MALFORMED = 'Refusing Bash: unable to verify the command is read-only.'

export function readOnlyHookDecision(payload, env = process.env, deps = {}) {
  if (env?.CREW_READ_ONLY === '0') {
    let value = payload
    if (typeof value === 'string') { try { value = JSON.parse(value) } catch { return undefined } }
    const input = value?.tool_input ?? value?.toolInput ?? value?.input
    if ((value?.tool_name ?? value?.toolName) === 'Bash' && typeof input?.command === 'string') {
      const verdict = signalCommandResult(input.command, { root: Number(env.CREW_SEAT_PID), processTable: deps.processTable, refuseNested: true })
      if (!verdict.allowed) return hookDeny(verdict.reason)
    }
    return undefined
  }
  if (env?.CREW_READ_ONLY !== '1') return undefined
  let value = payload
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return hookDeny(MALFORMED) }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return hookDeny(MALFORMED)
  const name = value.tool_name ?? value.toolName
  if (name === undefined) return hookDeny(MALFORMED)
  if (name !== 'Bash') return undefined
  const input = value.tool_input ?? value.toolInput ?? value.input
  if (!input || typeof input !== 'object' || typeof input.command !== 'string') return hookDeny(MALFORMED)
  const root = env.CREW_READ_ONLY_ROOT
  let atRoot = false
  try {
    atRoot = isAbsolute(value.cwd) && isAbsolute(root) && realpathSync.native(value.cwd) === realpathSync.native(root)
  } catch { /* unverifiable paths are not the root */ }
  const gitRefusal = atRoot ? undefined : `git runs only in the seat's root directory${root ? ` ${root}` : ''}; cd there in a call of its own first`
  const result = readOnlyCommandResult(input.command, { seatRoot: root, gitRefusal })
  return result.allowed ? undefined : hookDeny(result.reason)
}

if (invokedDirectly(fileURLToPath(import.meta.url))) {
  let raw
  try { raw = readHookInput() } catch { raw = undefined }
  const decision = readOnlyHookDecision(raw ?? '')
  if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`)
}
