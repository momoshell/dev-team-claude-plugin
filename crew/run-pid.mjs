import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateless, supersededReturn } from './lean-journal-order.mjs'

const RUN_PID_FILE = 'run.pid'
// Allow whole-second lstart and loaded Node boot delay; pid reuse requires free + reuse within this window.
const START_TOLERANCE_MS = 60_000
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export function parsePidRecord(text) {
  // A Linux suffix counts only with its newline: a short write can stop partway through the ticks.
  const match = /^(\d+)(?: (\d+)( rebase)?)?(?:( linux=(?:unknown|([0-9a-f-]+):(\d+)))\n|( (?:l[^\n]*)?)|\n)?$/.exec(text)
  const pid = Number(match?.[1])
  if (!match || !Number.isSafeInteger(pid) || pid <= 0 || (match[2] !== undefined && !Number.isSafeInteger(Number(match[2])))) return null
  return {
    pid,
    ...(match[2] === undefined ? {} : { startedAt: Number(match[2]), ...(match[3] ? { rebase: true } : {}) }),
    ...((match[4] ?? match[7]) === undefined ? {} : { linuxIdentity: match[5] ? { bootId: match[5], ticks: match[6] } : null }),
  }
}
// Only a rebase's launch claim carries `rebase`. `linuxIdentity` is absent off Linux and in older records.
export function pidRecord(pid, startedAt, rebase = false, linuxIdentity) {
  const time = Number.isFinite(startedAt) ? ` ${startedAt}${rebase ? ' rebase' : ''}` : ''
  const identity = linuxIdentity === undefined ? '' : ` linux=${linuxIdentity ? `${linuxIdentity.bootId}:${linuxIdentity.ticks}` : 'unknown'}`
  return `${pid}${time}${identity}\n`
}
export const LAUNCH_PENDING = 'launch pending\n'

export function provenQuiet(read, alive, path) {
  let owner
  try { owner = parsePidRecord(read(path, 'utf8')) } catch (error) { return error?.code === 'ENOENT' }
  return owner !== null && recordAlive(alive, owner) === false
}

export const selfStartedAt = () => Math.round(performance.timeOrigin)

const isIdentity = (value) => typeof value?.bootId === 'string' && BOOT_ID.test(value.bootId) && typeof value.ticks === 'string' && /^\d+$/.test(value.ticks)

// Boot id plus start ticks: unlike `lstart`, neither moves with the clock or the reported boot time.
function readIdentity(pid, readProc) {
  try {
    // procfs lists the PIDs of the namespace that mounted it and `kill` takes ours. A single NSpid entry means they match.
    if (!/^NSpid:[ \t]+\d+$/m.test(String(readProc('/proc/self/status', 'utf8')))) return null
    const bootId = String(readProc('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
    // Field 22 of stat. comm (field 2) may hold spaces and parentheses, so count from the last `)`.
    const ticks = /^\d+ \(.*\) \S(?: -?\d+){18} (\d+) /s.exec(String(readProc(`/proc/${pid}/stat`, 'utf8')))?.[1]
    const identity = { bootId, ticks }
    return isIdentity(identity) ? identity : null
  } catch { return null }
}

// Undefined off Linux (the record carries no identity); null when Linux could not read one.
export function captureIdentity(pid, { platform = process.platform, readProc = readFileSync } = {}) {
  return platform === 'linux' ? readIdentity(pid, readProc) : undefined
}

// Records without an identity keep the two-argument call that `alive` seams already take.
export const recordAlive = (alive, { pid, startedAt, linuxIdentity }) => linuxIdentity === undefined
  ? alive(pid, startedAt) : alive(pid, startedAt, undefined, { linuxIdentity })

export function probeAlive(pid, startedAt, ps = spawnSync, { linuxIdentity, platform = process.platform, readProc = readFileSync, kill = process.kill } = {}) {
  let alive
  try { kill(pid, 0); alive = true } catch (error) {
    if (error?.code === 'ESRCH') return false
    alive = null
  }
  const linux = platform === 'linux'
  if (linux && linuxIdentity !== undefined) {
    const current = isIdentity(linuxIdentity) ? readIdentity(pid, readProc) : null
    if (!current) return null
    return current.bootId === linuxIdentity.bootId && current.ticks === linuxIdentity.ticks ? alive : false
  }
  if (Number.isFinite(startedAt)) {
    const result = ps('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } })
    const start = result.status === 0 ? Date.parse(`${result.stdout.trim()} UTC`) : NaN
    if (!Number.isFinite(start)) return null
    // A Linux host that slept moves `lstart`, so a mismatch there proves nothing.
    if (Math.abs(start - startedAt) > START_TOLERANCE_MS) return linux ? null : false
  }
  return alive
}
export function writeRunPid(taskDir, pid, { writeFileSync: write = writeFileSync, rmSync: rm = rmSync } = {}, startedAt, linuxIdentity) {
  const path = join(taskDir, RUN_PID_FILE)
  try { write(path, pidRecord(pid, startedAt, false, linuxIdentity)); return true } catch {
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
    if (!record || recordAlive(alive, record) !== false) return null
    return record
  } catch { return null }
}
