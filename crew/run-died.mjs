import { constants } from 'node:fs'
import { join } from 'node:path'
import { journalTime } from './lane-core.mjs'
import { captureIdentity, deadRun, parsePidRecord, pidRecord, recordAlive, selfStartedAt } from './run-pid.mjs'

export function claimPidFile(d, taskDir, stem, running, unreadable, canReclaim = () => true) {
  const claim = join(taskDir, `${stem}.claim`)
  const self = pidRecord(process.pid, selfStartedAt(), false, captureIdentity(process.pid, d.pidIdentityIO))
  try { d.writeFileSync(claim, self, { flag: 'wx' }) } catch (error) {
    if (error?.code !== 'EEXIST') throw unreadable(error)
    let text, record
    try {
      text = d.readFileSync(claim, 'utf8')
      record = parsePidRecord(text)
      if (!record || text === self || recordAlive(d.alive, record) !== false) throw running(claim)
    } catch { throw running(claim) }
    const lock = join(taskDir, `${stem}.reclaim`)
    try { d.writeFileSync(lock, self, { flag: 'wx' }) } catch { throw running(claim) }
    try {
      if (d.readFileSync(claim, 'utf8') !== text || recordAlive(d.alive, record) !== false || !canReclaim()) throw running(claim)
      d.rmSync(claim)
      d.writeFileSync(claim, self, { flag: 'wx' })
    } catch { throw running(claim) } finally { d.rmSync(lock, { force: true }) }
  }
  return claim
}

// Claim the stop's journal index, including a prospective stop that has not been written yet.
export function claimStopFile(d, taskDir, at, running, unreadable) {
  return claimPidFile(d, taskDir, `finish-${at}`, running, unreadable)
}

export function recordDeadRun({ lane, taskDir, journal, text, rows }, d, { changed, unreadable }) {
  const probe = () => deadRun({ rows, taskDir, readFileSync: d.readFileSync, alive: d.alive })
  const died = probe()
  if (!died) return { text, rows }
  const claim = claimStopFile(d, taskDir, rows.length, changed, unreadable)
  try {
    let current
    try { current = d.readFileSync(journal, 'utf8') } catch (error) { throw unreadable(error) }
    // The parsed rows still describe the journal only if the bytes have not changed.
    if (current !== text) throw changed()
    const confirmed = probe()
    if (JSON.stringify(confirmed) !== JSON.stringify(died)) throw changed()
    const at = d.now()
    const { event, stage, role, at: lastAt } = rows.at(-1)
    const previous = journalTime(lastAt), found = journalTime(at)
    const unmeasured = lastAt == null ? 'missing-last-row-time' : !Number.isFinite(previous) ? 'invalid-last-row-time'
      : !Number.isFinite(found) ? 'invalid-discovery-time' : previous > found ? 'last-row-after-discovery' : null
    const stringOrNull = (value) => typeof value === 'string' ? value : null
    const row = { event: 'verdict', lane, stage: null, status: 'stopped', reason: 'run-died', at, observation: {
      ...died,
      lastRow: { index: rows.length - 1, event: stringOrNull(event), stage: stringOrNull(stage), role: stringOrNull(role), at: Number.isFinite(lastAt) ? lastAt : stringOrNull(lastAt) },
      unattributedMs: unmeasured === null ? found - previous : null,
      ...(unmeasured === null ? {} : { unmeasured: { unattributedMs: unmeasured } }),
    } }
    const suffix = `${text.endsWith('\n') ? '' : '\n'}${JSON.stringify(row)}\n`
    try { d.appendFileSync(journal, suffix, { flag: constants.O_WRONLY | constants.O_APPEND }) } catch (error) { throw unreadable(error) }
    return { text: text + suffix, rows: [...rows, row] }
  } finally { d.rmSync(claim, { force: true }) }
}
