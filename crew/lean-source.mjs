// Read-only view of lean lanes (ADR-052): ~/.crew/dt-<lane>/<lane>/{crew.json,task/...}.
// Lanes are found live, then as the newest sibling <lane>.archive-*, then under the separate
// archive root ordered by the first journal row's time. Nothing here writes, spawns, or trusts a path the lane's own files name.
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { baseCiCheck, stateless, supersededReturn } from './lean-journal-order.mjs'
import { deadRun, openTail, parsePidRecord, probeAlive, recordAlive } from './run-pid.mjs'
import { deriveMembers, MAX_OUTWARD_CHECKS } from './protocols.mjs'
import { githubRepo, isObject, journalTime, LANE, validOid, within } from './lane-core.mjs'
import { CHECK_REASONS, CI_TIMEOUT_DEFAULT_MS, MAX_CI_REPAIRS, validTimeout } from './checks.mjs'

const LEAN_SPEC_FILE = 'lean.json'
const VERDICT_EVENT = 'verdict'
const LEAN_JOURNAL_FILE = 'journal.jsonl'
const LEAN_SESSIONS_DIR = 'lean'
export const CLOSEOUT_MODE_FILE = 'closeout-mode.json'

// A receipt is only read inside its own copy. Its destination is compared, never followed.
export function readCloseoutMode({ lane, dir }) {
  const file = join(dir, 'task', CLOSEOUT_MODE_FILE)
  let stat
  try { stat = lstatSync(file) } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error }
  if (!stat.isFile() || !within(dir, file)) throw new Error('invalid closeout receipt file')
  const row = JSON.parse(readFileSync(file, 'utf8'))
  if (!isObject(row) || row.lane !== lane || typeof row.destination !== 'string' || !isAbsolute(row.destination)
    || !['merged', 'discarded'].includes(row.mode) || (row.mode === 'merged' && typeof row.pr !== 'string')
    || (row.pr !== undefined && typeof row.pr !== 'string')
    || (row.headRefOid !== undefined && !(row.mode === 'merged' && validOid(row.headRefOid)))
    || Object.keys(row).length !== 3 + Number(row.pr !== undefined) + Number(row.headRefOid !== undefined)) throw new Error('invalid closeout receipt')
  return row
}

const ROLE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
const PREFIX = 'lean:'
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''
const seatCut = /(?:^|[^\w-])acp-(?:seat-deadline|permission-stall)(?![\w-])/
const phaseRows = (rows) => rows.filter((row) => row.event !== 'start-locator' && !baseCiCheck(row))
// Seat stages follow the stage(...seatTurn(...)) calls in crew/loop.mjs.
const SEAT_STAGES = { plan: 'planner', replan: 'planner', build: 'builder', 'suite-repair': 'builder', 'ci-repair': 'builder', conflict: 'builder', review: 'reviewer', 'outward-review': 'reviewer', 'outward-check': 'reviewer', lead: 'lead', 'second-review': 'tech-lead' }
const BILLED_FIELDS = ['billed_input_tokens', 'billed_output_tokens', 'billed_cache_write_tokens', 'billed_cache_read_tokens']

// The title line the run brief writes after its front matter; the same words inside the quoted ask are not it.
const ISSUE_TITLE = /^# Task\r?\n(?:<!-- crew:bound-issue #\d+ -->\r?\n)?\r?\n[^\S\r\n]*---[^\S\r\n]*\r?\n[\s\S]*?\r?\n[^\S\r\n]*---[^\S\r\n]*\r?\nIssue title: ([^\r\n]+)/
const PROJECT_RECORD = /[\\/]projects[\\/]github\.com[\\/]([A-Za-z0-9_.-]+)[\\/]([A-Za-z0-9_.-]+)[\\/]?$/
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

// `owner/repo` in lower case, or null. Also used on rows another machine sent.
export const projectSlug = (value) => typeof value === 'string' && REPO_NAME.test(value)
  && !value.split('/').some((part) => part === '.' || part === '..') ? value.toLowerCase() : null

// Display fields from what the lane saved. Missing or unreadable evidence is null.
function presentation(spec, pr, baseRepository) {
  const title = typeof spec.brief === 'string' ? ISSUE_TITLE.exec(spec.brief)?.[1].trim() : null
  const issue = Array.isArray(spec.closes) ? spec.closes[0] : null
  const record = typeof spec.projectDir === 'string' ? PROJECT_RECORD.exec(spec.projectDir) : null
  const pull = typeof pr?.url === 'string' ? /^(.+)\/pull\/\d+$/.exec(pr.url)?.[1] : null
  return {
    issue_title: title || null,
    issue_number: Number.isSafeInteger(issue) && issue > 0 ? issue : null,
    project_slug: projectSlug(record ? `${record[1]}/${record[2]}` : null) ?? projectSlug(pull ? githubRepo(pull) : null) ?? projectSlug(baseRepository),
  }
}

function sideUsage(rows, getUsage) {
  if (!rows.length) return null
  const measured = rows.map(getUsage).filter((usage) => BILLED_FIELDS.every((field) => Number.isFinite(usage?.[field]) && usage[field] >= 0))
  return { measured: measured.length, total: rows.length, billed_tokens: measured.length ? measured.reduce((sum, usage) => sum + BILLED_FIELDS.reduce((n, field) => n + usage[field], 0), 0) : null }
}

// Accept epoch milliseconds and older ISO journal times; invalid dates are unknown.
const rowTime = (value) => {
  const ms = typeof value === 'string' && value.trim() ? Date.parse(value) : value
  return Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? new Date(ms).toISOString() : null
}

const leanIdentity = (lane) => `${PREFIX}${lane}`
const isLeanIdentity = (id) => typeof id === 'string' && id.startsWith(PREFIX)
const isLeanSlug = (slug) => typeof slug === 'string' && slug.startsWith('dt-')

function dirs(path) {
  try { return readdirSync(path).sort() } catch { return [] }
}
function isDir(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}
function leanRolesOf(dir) {
  const leanDir = join(dir, 'task', LEAN_SESSIONS_DIR)
  return within(dir, leanDir) ? dirs(leanDir).filter((name) => isDir(join(leanDir, name)) && within(dir, join(leanDir, name))) : []
}
// A lane file is read only when it resolves inside the lane: a symlink out of the lane reads as absent.
function readJson(path, laneDir) {
  if (!within(laneDir, path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
function firstRowTime(path) {
  try {
    // Check the first row only. The base-ci run list can exceed the usual 8 KiB bound.
    let bytes = Buffer.alloc(8 * 1024 + 1)
    const baseCiLimit = 16 * 1024 * 1024 // bounded by the start subprocess's output buffer
    const prefix = Buffer.from('{"event":"check","check":"base-ci",')
    const fd = openSync(path, 'r')
    try {
      for (let end = 0; end < bytes.length;) {
        const count = readSync(fd, bytes, end, Math.min(end < 8192 ? 1024 : 65536, bytes.length - end), null)
        const lf = bytes.subarray(end, end + count).indexOf(0x0a)
        if (lf !== -1 || count === 0) {
          const at = JSON.parse(bytes.toString('utf8', 0, lf === -1 ? end : end + lf))?.at
          return Number.isFinite(at) ? at : null
        }
        end += count
        if (end === bytes.length && bytes.length < baseCiLimit && bytes.subarray(0, prefix.length).equals(prefix)) {
          const larger = Buffer.alloc(Math.min(bytes.length * 2, baseCiLimit))
          bytes.copy(larger)
          bytes = larger
        }
      }
    } finally { closeSync(fd) }
  } catch { /* An unreadable first row has unknown time. */ }
  return null
}

export function journalState(rows) {
  // Ignore stage ends, advisor rows and in-flight checks after a stop when choosing the state.
  let lastIndex = rows.findLastIndex((row, index) => !stateless(rows, row, index) && !supersededReturn(rows, row, index))
  if (lastIndex < 0) lastIndex = rows.findLastIndex((row) => row.event !== 'ci-progress' && row.event !== 'start-locator' && row.event !== 'closeout-checkpoint' && row.event !== 'base-proof-discard' && !baseCiCheck(row))
  // `crew finish --accept` appends a `pr` row then a `finish-decision` row: a pr row after the last
  // finish-ready, followed only by those, is the lane's state.
  const ready = rows.findLastIndex((row) => row.event === 'finish-ready')
  if (rows[lastIndex]?.event === 'finish-decision') {
    const tailIndex = rows.findLastIndex((row, index) => !stateless(rows, row, index) && row.event !== 'finish-decision')
    const tail = rows[tailIndex]
    // A returned finish can start or stop before its parent records the decision.
    if ((tail?.event === 'pr' && isObject(tail.pr) && tailIndex > ready)
      || (rows[lastIndex].choice === 'return' && ready >= 0 && tailIndex > ready)) lastIndex = tailIndex
  }
  const last = rows[lastIndex]
  const terminalIndex = rows.findLastIndex((row, index) => row.event === 'finish-ready' || (row.event === 'finish-decision' && !supersededReturn(rows, row, index)))
  const terminal = rows[terminalIndex]
  let status = 'unknown', reason = null, running = false
  if (!last) return { last, status, reason, running, stop: null }
  // A recorded PR supersedes finish-ready, including during subsequent rebases of that PR.
  if (terminal?.event === 'finish-ready' && !(last.event === VERDICT_EVENT && last.status === 'stopped' && lastIndex > terminalIndex)
    && !rows.some((row, index) => index > terminalIndex && row.event === 'pr' && isObject(row.pr) && row.actor === 'operator')
    && !rows.some((row, index) => index > terminalIndex && row.launchedAt > terminalIndex && supersededReturn(rows, row, index))) {
    status = 'ready-for-operator'
  } else if (terminal?.choice === 'abandon') {
    status = 'abandoned'
  } else if (terminal?.choice === 'return' && !rows.slice(ready >= 0 ? ready + 1 : terminalIndex + 1).some((row) => row.event === 'stage-start' || (row.event === VERDICT_EVENT && row.status === 'stopped'))) {
    status = 'returned'
  } else if (last.event === VERDICT_EVENT) {
    status = nonEmpty(last.status) ? last.status : 'unknown'
    reason = typeof last.reason === 'string' ? last.reason : null
    if (!nonEmpty(last.status)) reason = 'final verdict records no status'
    running = status === 'reviewed'
  } else if (last.event === 'pr' && isObject(last.pr) && last.awaitingCi !== true) {
    status = 'done'
  } else {
    status = 'running'; running = true
  }
  return { last, status, reason, running, stop: status === 'stopped' ? stopDetails(last.observation) : null }
}

// A starting value from ten lanes (#3047), not a proven limit.
const TOO_BIG_MUST_FIXES = 9
export const isTooBig = (count) => Number.isSafeInteger(count) && count >= TOO_BIG_MUST_FIXES
export const sizeHintLine = (count) => `first review: ${count} must-fixes; this lane may be too big, consider splitting it`

const readableFinding = (finding) => isObject(finding) && ['must-fix', 'should-fix', 'consider'].includes(finding.severity)
  && typeof finding.location === 'string' && typeof finding.summary === 'string'

// A review stage that ends with a new envelope, neither reused nor halted, owes a verdict row.
const freshReturn = (row) => row.event === 'stage-end' && row.stage === 'review'
  && Boolean(row.outcome?.envelope) && !row.outcome.reused && !row.outcome.halt

// The first review round's must-fix count when it reaches the limit, else null: unknown is not "small".
// The round is the first reviewer verdict, with split parts already joined, and the tech-lead verdict written after it.
export function sizeHint({ rows, skipped_line_numbers }) {
  const reviewed = (row) => row?.event === VERDICT_EVENT && row.status === 'reviewed'
  const first = (row) => reviewed(row) && (row.role ?? 'reviewer') === 'reviewer'
  const starts = (row) => row?.event === 'stage-start' && row.stage === 'review'
  const returned = rows.findIndex((row) => first(row) || freshReturn(row))
  // That return's verdict comes before the next review starts, or it was lost or is not written yet.
  const at = rows.findIndex((row, index) => index >= returned && (first(row) || starts(row)))
  if (!first(rows[at])) return null
  const next = rows.slice(at + 1).find((row) => [VERDICT_EVENT, 'stage-start', 'run-start', 'finish-ready'].includes(row.event))
  const second = reviewed(next) && next.role === 'tech-lead' ? next : null
  // A tech-lead stage in this round with no verdict is unmeasured, however it ended; a reused pass adds nothing.
  const batch = rows.slice(rows.slice(0, at).findLastIndex(starts) + 1, at)
  const techLead = batch.findLast((row) => row.stage === 'second-review' && ['stage-start', 'stage-end'].includes(row.event))
  if (!second && techLead && !techLead.outcome?.reused) return null
  // A skipped line could hide an earlier round, or this round's tech-lead verdict.
  const end = (second ?? rows[at + 1])?.line_number ?? Infinity
  if (skipped_line_numbers.some((line) => line < end)) return null
  const round = second ? [rows[at], second] : [rows[at]]
  if (!round.every((row) => Array.isArray(row.findings) && row.findings.every(readableFinding))) return null
  const count = round.flatMap((row) => row.findings).filter((finding) => finding.severity === 'must-fix').length
  return isTooBig(count) ? count : null
}

export const FAST_CHECK_TIMEOUT_WARNING = 'fast-check timeout'
export const fastCheckTimedOut = (row) => row.event === 'check' && row.check === 'fast-check'
  && row.result?.status === 'unmeasured' && row.result.reason === 'timeout'

export const overlapDecision = (rows, stopAt) => rows.findLast((row, index) => index > stopAt && row.event === 'lane-overlap-decision' && row.stopAt === stopAt)

export function chainGuidance(rows, stop) {
  if (stop?.event !== VERDICT_EVENT || stop.status !== 'stopped' || stop.reason !== 'lane-overlap') return null
  const decision = overlapDecision(rows, rows.lastIndexOf(stop))
  if (decision?.choice !== 'chain') return null
  const at = rowTime(decision.at)
  return `Chain recorded${at ? ` at ${at}` : ''}; after the holders merge, return with ordinary guidance.`
}

export function stopDetails(observation) {
  const lead = isObject(observation?.lead)
  const envelope = lead ? observation.lead : observation?.envelope
  const text = (value) => nonEmpty(value) ? value : null
  return {
    seat: lead ? 'lead' : text(observation?.role),
    decision: text(envelope?.details?.decision) ?? (lead ? null : text(envelope?.status)),
    summary: text(envelope?.summary),
    question: text(observation?.question),
  }
}

export function createLeanSource({ crewRoot, archiveRoot, alive = probeAlive, now = Date.now, includeStopText = false, visualizerDetail = false, includeInbox = false, includeSizeHint = false } = {}) {
  if (!nonEmpty(crewRoot)) throw new TypeError('crewRoot must be a non-empty path')
  const root = resolve(crewRoot)
  const archive = resolve(archiveRoot ?? join(dirname(root), '.crew-journal-archive'))
  const cache = new Map(), probes = new Map()
  function memoAlive(...args) {
    const [pid, startedAt, , options] = args
    const key = `${pid}:${startedAt}:${JSON.stringify(options?.linuxIdentity)}`, previous = probes.get(key), at = now()
    if (previous && (previous.value === false || at - previous.at < 60000)) return previous.value
    const value = alive(...args)
    probes.set(key, { value, at })
    return value
  }
  function cacheEntry(path, laneDir) {
    try {
      if (!within(laneDir, path)) return null
      const { mtimeMs, size } = statSync(path)
      let entry = cache.get(path)
      if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
        entry = { mtimeMs, size }
        cache.set(path, entry)
      }
      return entry
    } catch { return null }
  }

  // Live lanes and their sibling archives come first, followed by the newest closeout archive.
  function candidates(lane, archiveNames, orderByJournal = true) {
    const out = []
    for (const base of [root, archive]) {
      const prefix = `dt-${lane}.archive-`
      // First-row times survive later journal appends; suffixes break ties and order unknown times.
      const outer = base === archive ? archiveNames.filter((name) => name === `dt-${lane}` || (name.startsWith(prefix) && /^[1-9]\d*$/.test(name.slice(prefix.length))))
        .map((name) => {
          const laneDir = join(base, name, lane), path = join(laneDir, 'task', LEAN_JOURNAL_FILE)
          let at = null
          try {
            if (orderByJournal && within(base, laneDir) && within(laneDir, path)) {
              const entry = cacheEntry(path, laneDir)
              if (entry && Object.hasOwn(entry, 'at')) at = entry.at
              else {
                at = firstRowTime(path)
                if (entry && at !== null) entry.at = at
              }
            }
          } catch { /* An unreadable first row has unknown time. */ }
          return { name, at, suffix: name === `dt-${lane}` ? 1 : Number(name.slice(prefix.length)) }
        })
        .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || b.suffix - a.suffix).map(({ name }) => name) : [`dt-${lane}`]
      for (const dirName of outer) {
        const laneDir = join(base, dirName)
        const siblings = dirs(laneDir).filter((name) => name.startsWith(`${lane}.archive-`)).reverse()
        for (const name of [lane, ...siblings]) out.push({ base, dir: join(laneDir, name), archived: name !== lane || base === archive })
      }
    }
    return out
  }

  function resolveLane(lane) { return resolveIn(lane, dirs(archive)) }
  function resolveIn(lane, archiveNames) { return validRuns(lane, archiveNames).next().value ?? null }
  function* validRuns(lane, archiveNames) {
    if (typeof lane !== 'string' || !LANE.test(lane)) return
    const choices = archiveNames === null ? [{ base: root, dir: join(root, `dt-${lane}`, lane), archived: false }] : candidates(lane, archiveNames)
    for (const candidate of choices) {
      if (!isDir(candidate.dir) || !within(candidate.base, candidate.dir)) continue
      const spec = readJson(join(candidate.dir, 'task', LEAN_SPEC_FILE), candidate.dir)
      if (!isObject(spec) || spec.id !== lane) continue
      const crew = readJson(join(candidate.dir, 'crew.json'), candidate.dir)
      if (!isObject(crew) || !isObject(crew.members)) continue
      const seats = Object.entries(crew.members)
      if (!seats.length || seats.some(([name, member]) => !ROLE.test(name) || !isObject(member))) continue
      yield { lane, dir: candidate.dir, base: candidate.base, archived: candidate.archived, spec, members: crew.members }
    }
  }

  // A root that does not exist holds no lanes; any other read failure (not a directory, permission denied)
  // is thrown so the caller reports the source unreadable rather than an empty list.
  function laneNames(base) {
    try { return readdirSync(base).sort() } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw new Error(`lean root ${base} unreadable: ${error?.code ?? error?.message}`)
    }
  }

  function allLaneNames() {
    const names = new Set()
    const archiveNames = laneNames(archive)
    for (const base of [root, archive]) for (const name of base === archive ? archiveNames : laneNames(base)) {
      const lane = (base === archive ? name.replace(/\.archive-[1-9]\d*$/, '') : name).slice(3)
      if (name.startsWith('dt-') && LANE.test(lane)) names.add(lane)
    }
    return { names: [...names].sort(), archiveNames }
  }

  function lanes(liveOnly = false) {
    if (liveOnly) return laneNames(root).filter((name) => name.startsWith('dt-')).map((name) => resolveIn(name.slice(3), null)).filter(Boolean)
    const { names, archiveNames } = allLaneNames()
    return names.map((lane) => resolveIn(lane, archiveNames)).filter(Boolean)
  }

  function* allRuns() {
    const { names, archiveNames } = allLaneNames(), seen = new Set()
    for (const lane of names) for (const found of validRuns(lane, archiveNames)) {
      let path
      try { path = realpathSync(found.dir) } catch { continue }
      if (seen.has(path)) continue
      seen.add(path)
      yield found
    }
  }

  // Archives may predate the spec or have been moved before start wrote it.
  function* archivedCopies() {
    const { names, archiveNames } = allLaneNames(), seen = new Set()
    for (const lane of names) {
      try { seen.add(realpathSync(join(root, `dt-${lane}`, lane))) } catch { /* no live copy */ }
    }
    for (const lane of names) for (const copy of candidates(lane, archiveNames, false)) {
      if (!copy.archived || !isDir(copy.dir) || !within(copy.base, copy.dir)) continue
      let path
      try { path = realpathSync(copy.dir) } catch { continue }
      if (seen.has(path)) continue
      seen.add(path)
      let tier
      const file = join(path, 'task', LEAN_SPEC_FILE)
      try {
        if (within(path, file) && statSync(file).isFile()) {
          const spec = readJson(file, path)
          if (spec?.id === lane) tier = spec.tier
        }
      } catch { /* The spec is optional. */ }
      yield { lane, dir: copy.dir, path, tier }
    }
  }

  // Resolve a request's identity: all three of repo_slug, task_slug and adw_id must name the same lane.
  function identify({ repo_slug, task_slug, adw_id } = {}) {
    const wanted = isLeanIdentity(adw_id) ? adw_id.slice(PREFIX.length) : null
    const bare = wanted === null && !adw_id && isLeanSlug(repo_slug) && repo_slug === `dt-${task_slug}` && resolveLane(task_slug) !== null
    if (wanted === null && !bare) return { lean: false }
    const lane = wanted ?? task_slug
    if (lane !== task_slug || repo_slug !== `dt-${lane}`) return { lean: true, error: 'lean identity does not match repo_slug and task_slug' }
    const found = resolveLane(lane)
    if (!found) return { lean: true, error: `no lean lane ${lane}` }
    return { lean: true, lane: found }
  }

  function readJournalRows(found, text) {
    const out = { rows: [], skipped_malformed: 0, skipped_line_numbers: [], error: null }
    if (text === undefined) {
      const path = join(found.dir, 'task', LEAN_JOURNAL_FILE)
      try {
        // A missing journal makes within() false too; statSync tells the two apart by throwing ENOENT.
        if (!within(found.dir, path) && statSync(path)) { out.error = 'task journal resolves outside the lane'; return out }
        text = readFileSync(path, 'utf8')
      } catch (error) {
        out.error = error?.code === 'ENOENT' ? 'task journal was not recorded' : `task journal unreadable: ${error?.code ?? error?.message}`
        return out
      }
    }
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].trim()) continue
      let row
      try { row = JSON.parse(lines[i]) } catch { row = null }
      if (!isObject(row)) { out.skipped_malformed += 1; out.skipped_line_numbers.push(i + 1); continue }
      out.rows.push({ ...row, index: out.rows.length, line_number: i + 1 })
    }
    return out
  }

  function seatSessionFiles(roleDir, role) {
    const turn = new RegExp(`^([A-Za-z0-9._-]+\\.${role}\\.([0-9]+))((?:\\.[A-Za-z0-9-]+)*)\\.jsonl$`)
    return dirs(roleDir).flatMap((name) => {
      const match = name.match(turn)
      if (!match) return []
      const [, id, number, suffix] = match
      return [{ name, id, number: Number(number), suffixes: suffix.split('.') }]
    })
  }

  function seatActivity(found, role) {
    if (!ROLE.test(role)) return null
    const roleDir = join(found.dir, 'task', LEAN_SESSIONS_DIR, role)
    if (!within(found.dir, roleDir)) return null
    let newest = -Infinity
    for (const { name } of seatSessionFiles(roleDir, role)) {
      const path = join(roleDir, name)
      if (!within(found.dir, path)) continue
      try {
        const stat = statSync(path)
        if (stat.isFile()) newest = Math.max(newest, stat.mtimeMs)
      } catch { return null }
    }
    return rowTime(newest)
  }

  // Seat recordings of one role, numeric turn order, confined to the resolved lane.
  function readSeatSessions(found, role) {
    if (typeof role !== 'string' || !ROLE.test(role)) return { status: 400, error: `${JSON.stringify(role)} is not a member of lane ${found.lane}` }
    if (!Object.hasOwn(found.members, role)) {
      const rows = readJournalRows(found).rows
      const { members } = deriveMembers({ members: found.members, rows, leanRoles: leanRolesOf(found.dir), tier: found.spec.tier })
      if (!Object.hasOwn(members, role)) return { status: 400, error: `${JSON.stringify(role)} is not a member of lane ${found.lane}` }
    }
    const roleDir = join(found.dir, 'task', LEAN_SESSIONS_DIR, role)
    const files = seatSessionFiles(roleDir, role).map(({ name, number, suffixes }) =>
      [number, (suffixes.includes('repair') ? 2 : 0) + (suffixes.includes('rerun') ? 1 : 0), Number(suffixes.find((s) => /^retry-[1-9]\d*$/.test(s))?.slice(6) ?? 0), name],
    ).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0))
    const sessions = [], errors = []
    for (const [, , , name] of files) {
      const path = join(roleDir, name)
      const file = `task/${LEAN_SESSIONS_DIR}/${role}/${name}`
      if (!within(found.dir, path)) { errors.push({ file, error: 'recording resolves outside the lane' }); continue }
      try { sessions.push({ file, raw: readFileSync(path, 'utf8') }) } catch (error) { errors.push({ file, error: `unreadable: ${error?.code ?? error?.message}` }) }
    }
    return {
      status: 200, role, sessions,
      absent: sessions.length ? null : errors.length ? 'recordings exist but could not be read' : `no ${role} recording under task/${LEAN_SESSIONS_DIR}/${role}`,
      ...(errors.length ? { errors } : {}),
      source: found.archived ? 'archive' : 'live',
    }
  }

  const pendingReasons = {
    duration_ms: 'lean journal rows after run-start carry no timestamps', ended_at: 'lean journal rows after run-start carry no timestamps',
    last_heartbeat_at: 'lean lanes record no heartbeat', cost: 'lean lanes record no cost',
    mode: 'lean lanes record no mode',
  }

  function summarizeCheckResult(result) {
    if (!isObject(result)) return null
    return {
      accepted: result.accepted,
      status: result.status,
      code: result.code,
      ...(nonEmpty(result.reason) ? { reason: result.reason } : {}),
      ...(Array.isArray(result.rows) ? { rows: result.rows.filter(isObject).map((row) => ({ file: row.file ?? null, title: row.title ?? null, proven: row.proven ?? null, reason: row.reason ?? null })) } : {}),
      ...(isObject(result.result) ? { result: { status: result.result.status } } : {}),
    }
  }

  function stageOutcome(outcome) {
    if (nonEmpty(outcome?.status)) return { status: outcome.status, reason: nonEmpty(outcome.reason) ? outcome.reason : null }
    if (typeof outcome?.code === 'number') return { status: outcome.code !== 0 ? 'failed' : 'done', reason: null }
    if (outcome?.halt) return { status: nonEmpty(outcome.halt.status) ? outcome.halt.status : 'stopped', reason: outcome.halt.reason ?? null }
    if (outcome?.held) return { status: 'held', reason: outcome.held.reason ?? null }
    if (nonEmpty(outcome?.skippedOpenFindings)) return { status: 'skipped', reason: 'The open-findings turn left the checked build unchanged.' }
    if (visualizerDetail && outcome?.reused === true) return { status: 'pass', reason: 'Reused a recorded review pass.' }
    if (outcome?.envelope) {
      const { status, details } = outcome.envelope
      if (!nonEmpty(status)) return { status: 'unknown', reason: 'envelope records no status' }
      return { status: status === 'done' ? (nonEmpty(details?.verdict) ? details.verdict : nonEmpty(details?.decision) ? details.decision : status) : status, reason: null }
    }
    if (outcome?.threw) return { status: 'failed', reason: 'stage threw' }
    return { status: 'unknown', reason: outcome == null ? 'stage-end records no outcome' : 'stage-end outcome records no status' }
  }

  function foldPhases(rows, ciSnapshots, detail, activeSince) {
    const phases = [], openPhases = [], startedHere = new Set()
    const addPhase = (row, phase) => {
      phases.push(phase)
      detail?.byId.set(phase.id, { index: row.index })
      if (activeSince !== undefined) {
        phase.recorded_start = row.event === 'stage-start'
        phase.recorded_end = row.event === 'stage-end'
        if (phase.recorded_start && row.index >= activeSince) startedHere.add(phase.id)
      }
    }
    let latest_stage = null
    for (const row of rows) {
      const at = rowTime(row.at)
      const stage = nonEmpty(row.stage) ? row.stage : null
      if (stage && row.event !== 'ci-progress') latest_stage = stage
      if (row.event === 'stage-start' && stage) {
        const phase = { id: phases.length + 1, name: stage, status: 'running', checks: [], started_at: at, ended_at: null }
        addPhase(row, phase); openPhases.push(phase)
      } else if (row.event === 'stage-end' && stage) {
        const index = openPhases.findLastIndex((entry) => entry.name === stage)
        const phase = index < 0 ? phases.findLast((entry) => entry.name === stage && entry.status === 'running') : openPhases.splice(index, 1)[0]
        const outcome = stageOutcome(row.outcome)
        if (phase) {
          Object.assign(phase, outcome); phase.ended_at = at
          if (activeSince !== undefined) phase.recorded_end = true
          const evidence = detail?.byId.get(phase.id)
          if (evidence) evidence.end_index = row.index
        } else addPhase(row, { id: phases.length + 1, name: stage, ...outcome, checks: [], started_at: null, ended_at: at })
      } else if (row.event === 'envelope' && stage && nonEmpty(row.role)) {
        const phase = phases.findLast((entry) => entry.name === stage)
        if (phase) phase.role = row.role
      } else if (row.event === 'seat-turn' && stage && nonEmpty(row.role)) {
        const phase = phases.findLast((entry) => entry.name === stage)
        const seconds = Number.isFinite(row.seconds) && row.seconds >= 0 ? row.seconds : null
        if (phase) (phase.turns ??= []).push({ role: row.role, seconds, reason: seconds !== null ? null : nonEmpty(row.unmeasured?.seconds) ? row.unmeasured.seconds : 'seconds-malformed' })
      } else if (row.event === 'check' && stage) {
        const phase = phases.findLast((entry) => entry.name === stage)
        const check = { check: row.check ?? null, result: summarizeCheckResult(row.result),
          ...(row.check === 'ci' && nonEmpty(row.action) ? { action: row.action } : {}),
          ...(row.check === 'proof' && validTimeout(row.timeoutMs) ? { timeoutMs: row.timeoutMs } : {}),
          ...(row.check === 'proof' && validTimeout(row.retryOfTimeoutMs) ? { retryOfTimeoutMs: row.retryOfTimeoutMs } : {}),
          ...(row.check === 'fast-check' && row.retry === true ? { retry: true } : {}),
          ...(row.check === 'outward-test' && nonEmpty(row.measurementReason) ? { measurementReason: row.measurementReason } : {}),
          ...(row.check === 'outward-test' && nonEmpty(row.testReason) ? { testReason: row.testReason } : {}) }
        if (phase) phase.checks.push(check)
        else addPhase(row, { id: phases.length + 1, name: stage, status: 'running', checks: [check], started_at: null, ended_at: null })
      } else if (row.event === VERDICT_EVENT && stage && !phases.some((entry) => entry.name === stage)) {
        addPhase(row, { id: phases.length + 1, name: stage, status: nonEmpty(row.status) ? row.status : 'unknown', checks: [], started_at: null, ended_at: null })
      }
      const stopped = row.event === VERDICT_EVENT && row.status === 'stopped'
      const seat = row.event === 'seat-turn' || row.event === 'envelope'
      if (detail && stage && (stopped || seat || row.event === 'check')) {
        // An inner occurrence may already have ended while the outer one is still writing.
        const phase = openPhases.findLast((entry) => entry.name === stage) ?? phases.findLast((entry) => entry.name === stage)
        const evidence = detail.byId.get(phase?.id)
        if (evidence && row.event === 'check') (evidence.check_indices ??= []).push(row.index)
        else if (evidence && stopped) evidence.stop = nonEmpty(row.reason) ? row.reason : 'stopped'
        else if (evidence && seat) {
          const values = row.event === 'seat-turn' ? [row.stop_reason] : [row.turnError?.code, row.turnError?.message]
          if (values.some((value) => typeof value === 'string' && seatCut.test(value))) evidence.cut = true
          if (detail.rerun(row)) evidence.rerun = true
          if (row.event === 'envelope') (evidence.envelope_indices ??= []).push(row.index)
        }
      }
      // Attach snapshots at their journal position, before fields from later rows.
      if (ciSnapshots?.has(row)) {
        const phase = phases.findLast((entry) => entry.name === stage)
        if (phase) phase.ci_checks = ciSnapshots.get(row)
      }
    }
    const open_stages = openPhases.map((phase) => phase.name)
    const open_phase_ids = openPhases.filter((phase) => startedHere.has(phase.id)).map((phase) => phase.id)
    return { phases, open_stages, open_phase_ids, latest_stage: open_stages.at(-1) ?? latest_stage }
  }

  function readStageEvidence(found, rows) {
    const idsByRole = new Map(), byId = new Map()
    const rerun = ({ role, id }) => {
      if (typeof role !== 'string' || !ROLE.test(role) || !nonEmpty(id)) return false
      if (!idsByRole.has(role)) {
        const roleDir = join(found.dir, 'task', LEAN_SESSIONS_DIR, role)
        const ids = new Set()
        if (within(found.dir, roleDir)) for (const file of seatSessionFiles(roleDir, role)) {
          if (!file.suffixes.includes('rerun')) continue
          const path = join(roleDir, file.name)
          try { if (within(found.dir, path) && statSync(path).isFile()) ids.add(file.id) } catch { /* recording no longer present */ }
        }
        idsByRole.set(role, ids)
      }
      return idsByRole.get(role).has(id)
    }
    const { phases } = foldPhases(phaseRows(rows), null, { byId, rerun })
    // The detail and run summary are read separately; include the phase boundaries and status for matching.
    return phases.map(({ id, started_at, ended_at, status }) => ({ id, started_at, ended_at, status, ...byId.get(id) }))
  }

  function summarizeCi(rows, ciTimeoutMs, { status, reason, running, last }) {
    const ciSnapshots = new Map()
    let ci, ciSettled = false
    for (const row of rows) {
      if (row.event === 'run-start') ciSettled = false
      if (row.event === VERDICT_EVENT && ['done', 'stopped'].includes(row.status)) ciSettled = true
      const { stage } = row
      if (stage !== 'ci' && stage !== 'ci-repair') continue
      if (row.event === 'stage-start') ciSettled = false
      if (ciSettled) continue
      ci ??= { state: null, checks: null, head: null, repair_round: 0, max_repairs: MAX_CI_REPAIRS, updated_at: null,
        timeout_ms: validTimeout(ciTimeoutMs) ? ciTimeoutMs : CI_TIMEOUT_DEFAULT_MS }
      const at = rowTime(row.at)
      if (row.event === 'stage-start') {
        if (stage === 'ci-repair') {
          Object.assign(ci, { state: 'repair', repair_round: ci.repair_round + 1, updated_at: at })
          ciSnapshots.set(row, ci.checks)
        } else Object.assign(ci, { state: 'waiting', checks: null, head: null, updated_at: at })
      } else if (stage === 'ci') {
        const checkRow = row.event === 'check' && row.check === 'ci'
        const wait = checkRow && (row.action == null || row.action === 'wait')
        const rerun = checkRow && row.action === 'rerun' && row.result?.status === 'green'
        const stageResult = row.event === 'stage-end' && !['green', 'red'].includes(ci.state)
          && ['green', 'red'].includes(row.outcome?.status) ? row.outcome : null
        if (row.event === 'ci-progress' || wait || rerun || stageResult) {
          const snapshot = stageResult ?? (wait ? row.result : row)
          const state = wait || stageResult ? snapshot?.status : 'waiting'
          Object.assign(ci, { state: ['waiting', 'green', 'red'].includes(state) ? state : null,
            checks: Array.isArray(snapshot?.checks) ? snapshot.checks.filter(isObject) : null,
            head: nonEmpty(snapshot?.head) ? snapshot.head : null, updated_at: at })
          // Keep the measured failure on this phase until the rerun reports new checks.
          if (!rerun) ciSnapshots.set(row, ci.checks)
        }
      }
    }
    if (ci && status === 'stopped') {
      if ((reason?.startsWith('ci-') && CHECK_REASONS.includes(reason)) || reason === 'red-after-environment-rerun') {
        const observation = last?.observation
        ci.state = reason
        ci.updated_at = rowTime(last?.at)
        if (nonEmpty(observation?.head)) ci.head = observation.head
        if (Array.isArray(observation?.checks)) ci.checks = observation.checks.filter(isObject)
      }
    }
    if (!running && (ci?.state === 'waiting' || ci?.state === 'repair')) ci.state = null
    return { ci, ciSnapshots }
  }

  const diedReason = 'run-died: discovery does not establish when the run ended'
  function runState(found, { rows, skipped_malformed, error }) {
    // `crew inbox` and `crew wait` read no run into rows that carry no state; the board shows the newest of them.
    const stated = !includeInbox || rows.some((row, index) => !stateless(rows, row, index))
    let { last, status, reason, running, stop } = journalState(stated ? rows : [])
    if (error || !last) {
      reason = error ?? (rows.length ? 'task journal has no state rows' : skipped_malformed ? 'task journal has no readable rows' : 'task journal is empty')
    }
    let inferredEndReason = null, process_alive = null
    if (found.archived && running) {
      status = 'stopped'; reason = 'archived-without-terminal-row'; running = false
      inferredEndReason = 'the lane was archived without a terminal row'
    }
    if (!found.archived && !error && deadRun({ rows, taskDir: join(found.dir, 'task'), alive: (...args) => {
      const result = memoAlive(...args)
      process_alive = typeof result === 'boolean' ? result : null
      return result
    }, readFileSync: (path, encoding) => {
      if (!within(found.dir, path)) throw new Error('run pid resolves outside the lane')
      return readFileSync(path, encoding)
    } })) { status = 'stopped'; reason = 'run-died'; running = false; stop = null; inferredEndReason = diedReason }
    // For `crew inbox` and `crew wait`: a returned run can start stages before its parent records the
    // decision, leaving the journal ready-for-operator. `checkFinishActivity` (crew/finish.mjs) reads these
    // rows as a run at work, whatever its PID says; a proven death has already taken the status above.
    const returning = includeInbox && !found.archived && !error && status === 'ready-for-operator' && openTail(rows)
      && rows.slice(rows.findLastIndex((row) => row.event === 'finish-ready') + 1).some((row) => row.event === 'run-start' || row.event === 'stage-start')
    // For `crew inbox` and `crew wait`: a launched invocation that died before it journaled a state row
    // leaves the previous result, or none, standing in the journal. With no state row, only this lane's
    // start-locator shows that there was a launch to speak of: a damaged journal stays unknown.
    const launched = includeInbox && !found.archived && !error && !running && (last || startLocator(rows, found.lane))
      ? launchedSince(found.dir, last, status) : null
    // A closed tail keeps its result for every other reader: `earlier` names it when only the newer launch died.
    let earlier = null
    if (launched?.alive === false) {
      if (last && !openTail(rows)) earlier = status
      status = 'stopped'; reason = 'run-died'; stop = null; inferredEndReason = diedReason
    }
    const unlaunched = includeInbox && !found.archived && !error && running && neverLaunched(found, rows)
    if (unlaunched) { status = 'unknown'; reason = 'crew start launched no run'; running = false }
    return { last, status, reason, running, stop, inferredEndReason, process_alive, returning, launched, earlier, unlaunched }
  }

  function baseRedLinks(rows, last) {
    const links = new Set()
    if (last?.event === VERDICT_EVENT) {
      const add = (link) => {
        if (typeof link === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*$/.test(link)) links.add(link)
      }
      const { head, baseLink } = last.observation ?? {}
      add(baseLink)
      // Include the other matches from this wait, not earlier waits on the same head.
      if (nonEmpty(head)) for (let i = last.index - 1; i >= 0; i--) {
        const row = rows[i]
        if (row.stage !== 'ci') continue
        if (row.event === 'stage-start' || (row.event === 'check' && row.check === 'ci' && (row.action == null || row.action === 'wait'))) break
        if (row.event === 'check' && row.check === 'ci' && row.action === 'base-comparison' && row.head === head
          && row.result?.reason === 'ci-base-red' && row.result.comparison === 'same') add(row.result.baseLink)
      }
    }
    return [...links]
  }

  function usageMetrics(rows) {
    const turns = rows.filter((row) => row.event === 'seat-turn')
    const fields = { inputTokens: 'billed_input_tokens', outputTokens: 'billed_output_tokens', cachedReadTokens: 'billed_cache_read_tokens', cachedWriteTokens: 'billed_cache_write_tokens' }
    const validUsage = (row) => Object.keys(fields).every((field) => Number.isFinite(row.usage?.[field]) && row.usage[field] >= 0)
    const measured = turns.filter(validUsage).length
    const missing = turns.find((row) => !validUsage(row))
    const metrics = Object.fromEntries(Object.entries(fields).map(([source, target]) => [target, turns.length && !missing ? turns.reduce((sum, row) => sum + row.usage[source], 0) : null]))
    const usage_turns = turns.length ? { measured, total: turns.length } : null
    const tokens = !turns.length ? 'no seat-turn rows recorded' : missing ? (nonEmpty(missing.unmeasured?.usage) ? missing.unmeasured.usage : 'usage-malformed') : null
    return { metrics, usage_turns, tokens }
  }

  function timingEvidence(rows, inferredEndReason) {
    let started_at = null, lastAt = null, runDied = false
    for (const row of rows) {
      const at = rowTime(row.at)
      if (row.event === 'run-start') { started_at = at; lastAt = null; runDied = false }
      else if (row.event === VERDICT_EVENT && row.status === 'stopped' && row.reason === 'run-died') { runDied = true; lastAt = null }
      else {
        // Finish passes do not emit run-start. An operator decision or PR alone does not resume the run.
        if (runDied && (row.event === 'stage-start' || row.event === 'finish-ready'
          || (row.event === VERDICT_EVENT && ['done', 'stopped'].includes(row.status)))) runDied = false
        if (!runDied && at !== null && row.event !== 'ci-progress' && row.event !== 'base-proof-discard') lastAt = at
      }
    }
    return { started_at, lastAt, unmeasuredEnd: inferredEndReason ?? (runDied ? diedReason : null) }
  }

  function timing({ started_at, lastAt, unmeasuredEnd }, running) {
    const ended_at = running || unmeasuredEnd ? null : lastAt
    const duration_ms = started_at !== null && ended_at !== null ? Date.parse(ended_at) - Date.parse(started_at) : null
    return { started_at, ended_at, duration_ms }
  }

  function pendingFor(rows, { last, reason, running }, error, tokens, { started_at, ended_at, duration_ms }, unmeasuredEnd) {
    const pending = { ...pendingReasons, ...(tokens === null ? {} : { tokens }) }
    const startIndex = rows.findLastIndex((row) => row.event === 'run-start')
    const endReason = error || !last ? reason : unmeasuredEnd ? unmeasuredEnd
      : running ? 'the lane is still open: no terminal row recorded'
        : startIndex >= 0 && startIndex === rows.length - 1 ? 'the lane journal records no row after run-start'
          : 'lean journal rows after run-start carry no timestamps'
    if (ended_at !== null) delete pending.ended_at
    else pending.ended_at = endReason
    if (duration_ms !== null) delete pending.duration_ms
    else pending.duration_ms = !unmeasuredEnd && started_at === null ? 'the lane journal records no valid run-start time' : endReason
    if (started_at === null) pending.started_at = 'the lane journal records no valid run-start time'
    return pending
  }

  // The row `crew start` writes before the lane has a spec, or null.
  const startLocator = (rows, lane) => rows[0]?.event === 'start-locator' && rows[0].lane === lane ? rows[0] : null

  // `crew start` that cannot launch clears launch.pending and writes no run.pid, leaving rows that read as
  // running. It takes a dead starter and neither file to say so, as for `crew closeout --discard`.
  function neverLaunched(found, rows) {
    const locator = startLocator(rows, found.lane)
    if (!locator || !rows.slice(1).every((row) => row.event === 'worktree-setup' || row.event === 'closeout-checkpoint' || baseCiCheck(row))) return false
    if (!(Number.isSafeInteger(locator.pid) && locator.pid > 0 && Number.isSafeInteger(locator.startedAt)) || recordAlive(memoAlive, locator) !== false) return false
    // The starter writes run.pid before it clears launch.pending: look for them in the reverse order.
    return ['launch.pending', 'run.pid'].every((name) => {
      try { lstatSync(join(found.dir, 'task', name)); return false } catch (error) { return error?.code === 'ENOENT' }
    })
  }

  // The invocation run.pid names, when it is newer than the journal's state: before its first state row,
  // after a return and before its first stage, or during a rebase. `alive` is false only on proof of death.
  function launchedSince(dir, last, status) {
    let record
    try {
      const path = join(dir, 'task', 'run.pid')
      record = within(dir, path) ? parsePidRecord(readFileSync(path, 'utf8')) : null
    } catch { return null }
    if (!record || (last && status !== 'returned' && !(record.startedAt > journalTime(last.at)))) return null
    return { ...record, alive: recordAlive(memoAlive, record) }
  }

  // What `crew inbox` and `crew wait` need beyond the board's row. `worktree` is only compared, never opened.
  // `generation` tells two stops or publications with the same text apart.
  function inboxView(found, rows, { last, running, returning, launched, earlier, unlaunched }) {
    const published = rows.findLast((row) => row.event === 'pr' && isObject(row.pr))
    const cwd = found.spec ? found.spec.cwd : startLocator(rows, found.lane)?.worktree
    return {
      // Unknown liveness is no proof of death: the invocation still counts as at work.
      active: running || !!returning || (!!launched && launched.alive !== false),
      worktree: typeof cwd === 'string' && isAbsolute(cwd) ? cwd : null,
      earlier, unlaunched,
      stopped_line: rows.findLast((row) => row.event === VERDICT_EVENT && row.status === 'stopped')?.line_number ?? null,
      generation: [rows[0]?.at, last?.line_number, last?.at, published?.line_number, published?.at, launched?.pid, launched?.startedAt].map((value) => value ?? null),
    }
  }

  // A live lane directory, even one whose metadata `lanes(true)` drops. Null only when it is proven absent.
  function liveDir(lane) {
    if (typeof lane !== 'string' || !LANE.test(lane)) return null
    const dir = join(root, `dt-${lane}`, lane)
    try { if (!statSync(dir).isDirectory()) return null } catch (error) {
      return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? null : dir
    }
    return within(root, dir) ? dir : null
  }

  // A live lane whose spec or members cannot be read: being started, or in need of the operator.
  function unreadRun(lane, dir) {
    const { rows, error, skipped_malformed } = readJournalRows({ dir })
    const locator = startLocator(rows, lane)
    const starting = !!locator && recordAlive(memoAlive, locator) === true
    const inbox = inboxView({ lane, dir }, rows, { ...journalState(rows), running: starting })
    return {
      task_slug: lane, status: starting ? 'running' : 'unknown', running: starting, latest_stage: null,
      reason: starting ? null : 'lane metadata is missing or unreadable', stop_summary: null, stop_question: null, pr: null,
      archived: false, journal_error: error, journal_skipped_malformed: skipped_malformed, base_ci: null, inbox,
    }
  }

  // The live copy of a lane, never an archived one. Null when there is none, or when it is gone by the time
  // it has been read: `crew closeout` can move it meanwhile.
  function readLive(lane) {
    const dir = liveDir(lane)
    if (!dir) return null
    const read = () => {
      const found = resolveIn(lane, null)
      return found ? summarize(found) : unreadRun(lane, dir)
    }
    let run = read()
    // A run can write its last row and exit between the journal read and the PID probe. The proof of death
    // is remembered, so a second read sees the journal as that run left it.
    if (run.reason === 'run-died') run = read()
    return liveDir(lane) ? run : null
  }

  // One lane by name: its live copy, else its newest archived one. Null when neither exists.
  function readRun(lane) {
    const live = readLive(lane)
    if (live) return live
    const found = resolveLane(lane)
    return found ? summarize(found) : null
  }

  // Every live lane. Archives are not listed.
  function liveRuns() {
    return laneNames(root).filter((name) => name.startsWith('dt-')).map((name) => readLive(name.slice(3))).filter(Boolean)
  }

  function summarize(found) {
    const journal = readJournalRows(found)
    const { rows, skipped_malformed, error } = journal
    const leanRoles = rows.some((row) => row.event === 'tier-raised') ? leanRolesOf(found.dir) : []
    const { members, tier } = deriveMembers({ members: found.members, rows, leanRoles, tier: found.spec.tier })
    const folded = phaseRows(rows)
    const state = runState(found, journal)
    const { last, status, reason, running, stop } = state
    const { ci, ciSnapshots } = summarizeCi(folded, found.spec.ciTimeoutMs, state)
    // An interrupted pass may leave open starts behind when another pass begins. While the lane's
    // current state is the death verdict recorded for its run (crew/run-died.mjs), that verdict ends
    // no pass: the stages the run left open stay open. Once a later run starts, it is a boundary again.
    const death = last?.event === VERDICT_EVENT && last.status === 'stopped' && last.reason === 'run-died' ? last : null
    const boundary = visualizerDetail ? rows.findLast((row, index) => row.event === 'run-start' || row.event === 'finish-ready'
      || (row.event === VERDICT_EVENT && row.status === 'stopped' && row !== death)
      || (row.event === 'stage-start' && row.stage === 'republish-checkout')
      || (row.event === 'finish-decision' && !supersededReturn(rows, row, index))) : null
    const { phases, open_stages, open_phase_ids, latest_stage } = foldPhases(folded, ciSnapshots, null, visualizerDetail ? boundary?.index ?? 0 : undefined)
    for (const phase of phases) {
      if (!nonEmpty(phase.role)) phase.role = Object.hasOwn(SEAT_STAGES, phase.name) ? SEAT_STAGES[phase.name] : null
      phase.kind = phase.role ? 'seat' : 'check'
    }
    const baseCheck = rows.findLast(baseCiCheck)
    const base_ci = baseCheck ? { state: nonEmpty(baseCheck.state) ? baseCheck.state : null,
      reason: nonEmpty(baseCheck.reason) ? baseCheck.reason : null, sha: nonEmpty(baseCheck.baseCommit) ? baseCheck.baseCommit : null,
      recorded_at: rowTime(baseCheck.at), override: baseCheck.override === true } : null
    const base_red_links = status === 'stopped' && reason === 'ci-base-red' ? baseRedLinks(rows, last) : []
    // Keep the latest object-valued PR record visible regardless of the lane's current state.
    const published = rows.findLast((row) => row.event === 'pr' && isObject(row.pr))
    const pr = published?.pr ?? null
    const hand_finished = published?.actor === 'operator' || published?.handFinished === true
    const pr_actor = !published ? null : published.actor === 'operator' ? 'operator' : 'loop'
    const { metrics, usage_turns, tokens } = usageMetrics(rows)
    const evidence = timingEvidence(folded, state.inferredEndReason)
    const times = timing(evidence, running)
    const pending = pendingFor(rows, state, error, tokens, times, evidence.unmeasuredEnd)
    const seats = Object.entries(members).map(([role, member]) => ({
      role, agent: nonEmpty(member.agent) ? member.agent : null, model: nonEmpty(member.model) ? member.model : null,
      transport: nonEmpty(member.transport) ? member.transport : null,
    }))
    const firstReviewMustFixes = includeSizeHint ? sizeHint(journal) : null
    const chain = includeStopText && status === 'stopped' && reason === 'lane-overlap' ? chainGuidance(rows, last) : null
    const mergeOrders = includeStopText && !visualizerDetail ? rows.flatMap((row) => row.event === 'lane-overlap-decision' && row.choice === 'accept' && Array.isArray(row.mergeOrder) ? [row.mergeOrder] : []) : []
    const activity = new Map()
    if (visualizerDetail && running) for (const { id, role } of phases) {
      if (role && open_phase_ids.includes(id) && !activity.has(role)) activity.set(role, Object.hasOwn(members, role) ? seatActivity(found, role) : null)
    }
    const decision = status === 'ready-for-operator' ? rows.findLast((row) => row.event === 'finish-ready')
      : status === 'stopped' && !state.inferredEndReason ? last : null
    return {
      source: 'lean', adw_id: leanIdentity(found.lane), goal: found.lane, repo_slug: `dt-${found.lane}`, task_slug: found.lane,
      // A pause inside nested stages leaves the outer one unfinished; its verdict names the last one that finished.
      latest_stage: status === 'stopped' && reason === 'paused' && !visualizerDetail && typeof last.stage === 'string' ? last.stage : latest_stage,
      open_stages, status, reason, running, phases, seats, pr, hand_finished, pr_actor,
      ...(includeStopText ? { stop_summary: chain ?? stop?.summary ?? null, stop_question: chain ? null : stop?.question ?? null } : {}),
      ...(includeInbox ? { inbox: inboxView(found, rows, state) } : {}),
      ...(visualizerDetail ? { suite_gate: found.spec.suiteGate ?? null, activity_by_role: Object.fromEntries(activity), open_phase_ids,
        process_alive: state.process_alive, decision_at: rowTime(decision?.at), max_outward_checks: MAX_OUTWARD_CHECKS,
        ...presentation(found.spec, pr, baseCheck?.repository) } : {}),
      ...(chain ? { overlap_chained: true } : {}),
      ...(firstReviewMustFixes ? { first_review_must_fixes: firstReviewMustFixes } : {}),
      ...(rows.some(fastCheckTimedOut) ? { warning: FAST_CHECK_TIMEOUT_WARNING } : {}),
      ...(mergeOrders.length ? { merge_orders: mergeOrders } : {}),
      ...(ci ? { ci } : {}),
      base_ci, base_ci_repository: nonEmpty(baseCheck?.repository) ? baseCheck.repository : null,
      base_ci_branch: nonEmpty(baseCheck?.base) ? baseCheck.base : null,
      base_red_links,
      archived: found.archived, journal_rows: rows.length, journal_skipped_malformed: skipped_malformed, journal_error: error ?? null,
      tier: nonEmpty(tier) ? tier : null, shape: nonEmpty(found.spec.shape) ? found.spec.shape : null,
      mode: null, ...times, last_heartbeat_at: null,
      pending, metrics, usage_turns,
      usage_subagents: sideUsage(rows.filter((row) => Object.hasOwn(row, 'subagent_usage')), (row) => isObject(row.subagent_usage) && row.usage_partial !== true ? row.usage : null),
      usage_advisor: sideUsage(rows.filter((row) => Object.hasOwn(row, 'advisor_usage')), (row) => row.advisor_usage?.usage),
      ship: { state: 'unmeasured', reason: pr ? 'pull request recorded; merge state is not recorded in the lane' : 'lean lanes record no ship state', stale: false },
    }
  }

  // Filters match what the lean rows carry: status by equality, the time window by the run-start time. Lean
  // lanes record no mode, so a mode filter matches none; a lane with no start time cannot be placed in a window.
  function listRuns(filters = {}) {
    const inWindow = (run) => {
      if (!filters.since && !filters.until) return true
      if (run.started_at === null) return false
      const at = Date.parse(run.started_at)
      return (!filters.since || at >= Date.parse(filters.since)) && (!filters.until || at < Date.parse(filters.until))
    }
    return lanes(filters.liveOnly).map((found) => {
      const entry = found.archived ? cacheEntry(join(found.dir, 'task', LEAN_JOURNAL_FILE), found.dir) : null
      const fingerprint = entry ? JSON.stringify([found.members, found.spec, dirs(join(found.dir, 'task', LEAN_SESSIONS_DIR))]) : null
      if (entry?.summary && entry.fingerprint === fingerprint) return entry.summary
      const summary = summarize(found)
      // A read failure is not cached and clears the last good summary: a permission fix leaves size and mtime unchanged.
      if (entry) { const failed = Boolean(summary.journal_error); entry.summary = failed ? null : summary; entry.fingerprint = failed ? null : fingerprint }
      return summary
    }).filter((run) => !filters.mode && (!filters.status || filters.status === run.status) && inWindow(run))
  }

  return { lanes, allRuns, archivedCopies, listRuns, identify, readJournalRows, readStageEvidence, readSeatSessions, resolveLane, readRun, liveRuns }
}
