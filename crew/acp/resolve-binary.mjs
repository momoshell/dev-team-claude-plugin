import { accessSync, appendFileSync, constants as fsConstants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

const executable = (path) => { try { accessSync(path, fsConstants.X_OK); return statSync(path).isFile() } catch { return false } }

export function resolveBinary(label, explicit, name, env) {
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !isAbsolute(explicit)) throw new Error(`${label} binary must be an absolute path, got ${JSON.stringify(explicit)}`)
    if (!executable(explicit)) throw new Error(`${label} binary ${JSON.stringify(explicit)} is not an executable file`)
    return explicit
  }
  for (const dir of String(env?.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (executable(candidate)) return candidate
  }
  throw Object.assign(new Error(`${label} binary "${name}" was not found on an absolute PATH directory`), { code: 'ACP_BINARY_MISSING' })
}

export function resolveNodeBinary(current, env, journalPath = null) {
  if (typeof current === 'string' && isAbsolute(current) && executable(current)) return current
  const node = resolveBinary(`Node executable ${JSON.stringify(current)} is unavailable; replacement`, undefined, 'node', env)
  if (journalPath) {
    try {
      appendFileSync(journalPath, `${JSON.stringify({ at: Date.now(), node_binary_substitution: { old_path: current, new_path: node } })}\n`)
    } catch { /* diagnostic I/O never changes the launch */ }
  }
  return node
}
