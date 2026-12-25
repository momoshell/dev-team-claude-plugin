// The pause request for one running invocation, shared by the loop, `crew pause` and `crew lanes`.
// Each run owns a fresh directory in its task dir, so a request cannot outlive the run it was made for.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePidRecord, probeAlive, recordAlive } from './run-pid.mjs'

const INVOCATION = /^pause-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.closed)?$/
const OWNER = 'invocation.json'
const REQUEST = 'request'

// The rename is the handoff: a request written after it fails with ENOENT and is refused.
function close(dir) {
  try {
    const closed = dir.endsWith('.closed') ? dir : `${dir}.closed`
    if (closed !== dir) renameSync(dir, closed)
    rmSync(closed, { recursive: true, force: true })
  } catch { /* A later run removes what this one could not. */ }
}

// Null where the task dir cannot hold a request: that run cannot be paused.
export function openInvocation(taskDir, pid = process.pid) {
  try {
    for (const name of readdirSync(taskDir)) if (INVOCATION.test(name)) close(join(taskDir, name))
    const token = randomUUID(), dir = join(taskDir, `pause-${token}`)
    mkdirSync(dir)
    writeFileSync(join(dir, OWNER), JSON.stringify({ pid }))
    return { token, requested: () => existsSync(join(dir, REQUEST)), close: () => close(dir) }
  } catch { return null }
}

// The invocation owned by the process run.pid names, only while that process is proven alive.
export function liveInvocation(taskDir, alive = probeAlive) {
  try {
    const record = parsePidRecord(readFileSync(join(taskDir, 'run.pid'), 'utf8'))
    if (!record || recordAlive(alive, record) !== true) return null
    for (const name of readdirSync(taskDir)) {
      if (!INVOCATION.test(name) || name.endsWith('.closed')) continue
      const dir = join(taskDir, name)
      try {
        if (JSON.parse(readFileSync(join(dir, OWNER), 'utf8')).pid === record.pid) return { dir, requested: existsSync(join(dir, REQUEST)) }
      } catch { /* a closing or partly written invocation is not live */ }
    }
  } catch { /* no run.pid or no task dir */ }
  return null
}

// False when the run ended between discovery and the write.
export function requestPause({ dir }) {
  try { writeFileSync(join(dir, REQUEST), `${new Date().toISOString()}\n`, { flag: 'wx' }) } catch (error) {
    if (error?.code === 'ENOENT') return false
    if (error?.code !== 'EEXIST') throw error
  }
  return true
}
