import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateless, supersededReturn } from './lean-journal-order.mjs'

const RUN_PID_FILE = 'run.pid'
// Allow whole-second lstart and loaded Node boot delay; pid reuse requires free + reuse within this window.
const START_TOLERANCE_MS = 60_000
export function parsePidRecord(text) {
  const match = /^(\d+)(?: (\d+)( rebase)?)?\n?$/.exec(text)
  const pid = Number(match?.[1])
  if (!match || !Number.isSafeInteger(pid) || pid <= 0 || (match[2] !== undefined && !Number.isSafeInteger(Number(match[2])))) return null
  return match[2] === undefined ? { pid } : { pid, startedAt: Number(match[2]), ...(match[3] ? { rebase: true } : {}) }
}
// Only a rebase's launch claim carries the tag; run.pid and ownership claims remain plain PID records.
export const pidRecord = (pid, startedAt, rebase = false) => Number.isFinite(startedAt) ? `${pid} ${startedAt}${rebase ? ' rebase' : ''}\n` : `${pid}\n`
export const LAUNCH_PENDING = 'launch pending\n'

export function provenQuiet(read, alive, path) {
  let owner
  try { owner = parsePidRecord(read(path, 'utf8')) } catch (error) { return error?.code === 'ENOENT' }
  return owner !== null && alive(owner.pid, owner.startedAt) === false
}

export const selfStartedAt = () => Math.round(performance.timeOrigin)

export function probeAlive(pid, startedAt, ps = spawnSync) {
  let alive
  try { process.kill(pid, 0); alive = true } catch (error) {
    if (error?.code === 'ESRCH') return false
    alive = null
  }
  if (Number.isFinite(startedAt)) {
    const result = ps('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } })
    const start = result.status === 0 ? Date.parse(`${result.stdout.trim()} UTC`) : NaN
    if (!Number.isFinite(start)) return null
    if (Math.abs(start - startedAt) > START_TOLERANCE_MS) return false
  }
  return alive
}
export function writeRunPid(taskDir, pid, { writeFileSync: write = writeFileSync, rmSync: rm = rmSync } = {}, startedAt) {
  const path = join(taskDir, RUN_PID_FILE)
  try { write(path, pidRecord(pid, startedAt)); return true } catch {
    try { rm(path, { force: true }) } catch { /* best effort */ }
    return false
  }
}
export function openTail(rows) {
  const last = rows.findLast((row, index) => !stateless(rows, row, index) && !supersededReturn(rows, row, index))
  return !!last && !(last.event === 'verdict' && ['stopped', 'done'].includes(last.status)) && !(last.event === 'pr' && last.awaitingCi !== true)
    && last.event !== 'finish-ready' && !(last.event === 'finish-decision' && last.choice !== 'return')
}
export function deadRun({ rows, taskDir, readFileSync: read = readFileSync, alive = probeAlive }) {
  try {
    if (!openTail(rows)) return null
    const text = read(join(taskDir, RUN_PID_FILE), 'utf8')
    const record = parsePidRecord(text)
    if (!record || alive(record.pid, record.startedAt) !== false) return null
    return record
  } catch { return null }
}
