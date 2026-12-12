// Lane context lives inside the task directory.
import { join } from 'node:path'

export const plannerReturnsDirOf = (taskDir) => String(taskDir || '')
export const journalPathOf = (taskDir) => join(String(taskDir || ''), 'journal.jsonl')
export const spawnCountPathOf = (taskDir, file) => join(String(taskDir || ''), file)
export function plannerReturnNumber(name) {
  const match = /^planner-(\d+)\.json$/.exec(String(name))
  return match ? Number(match[1]) : null
}

export function newestAcceptedPlannerReturn({
  taskDir, since, strict = false, exclusive = false, readDir, fileMtime, readFile, validateEnvelope,
  maxEntries, maxBytes,
}) {
  try {
    const dir = plannerReturnsDirOf(taskDir)
    const names = readDir(dir)
    if (maxEntries !== undefined && (!Array.isArray(names) || names.length > maxEntries)) return null
    const candidates = []
    for (const name of names || []) {
      const number = plannerReturnNumber(name)
      if (number === null) continue
      const path = join(dir, String(name))
      const mtime = fileMtime(path)
      if (!Number.isFinite(mtime)) throw new Error(`invalid mtime for ${path}`)
      if (exclusive ? mtime > since : mtime >= since) candidates.push({ number, path })
    }
    candidates.sort((a, b) => b.number - a.number)
    for (const entry of candidates) {
      let raw = readFile(entry.path, 'utf8')
      if (maxBytes !== undefined) {
        raw = String(raw ?? '')
        if (Buffer.byteLength(raw, 'utf8') > maxBytes) return null
      }
      const envelope = JSON.parse(raw)
      if (envelope?.status === 'done' && validateEnvelope('planner', envelope, { archived: true }).defects.length === 0) {
        return { ...entry, envelope }
      }
    }
    return null
  } catch (error) {
    if (strict) throw error
    return null
  }
}

export function normalizeScopePath(value, { trim = false } = {}) {
  const path = String(value ?? '').replaceAll('\\', '/')
  return trim ? path.trim().replace(/^\.\/+/, '') : path.replace(/^\.\//, '')
}

export function matchesFencePath(entry, target) {
  return entry.endsWith('/') ? target.startsWith(entry) : target === entry
}
