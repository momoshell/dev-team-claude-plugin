// crew inbox [--all] [--json] — what needs the operator, on this machine and each DEVTEAM_VIZ_REMOTES peer.
// crew inbox snooze <id> <duration> | unsnooze <id> — hide an item here until it expires or its state changes.
//
// Reads local lane journals, `claude agents --json`, each project's CI learning and each peer's GET /api/inbox.
// Calls no model, writes no lane and signals no process. An unread source has null counts, never zero.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { suggestions } from './ci-learning.mjs'
import { PROOF_SCRATCH, UNSAFE_SCRIPT_CHAR, isObject, sleepSync } from './lane-core.mjs'
import { inboxReader, isTooBig, printable, sizeHintLine } from './lanes.mjs'
import { MAX_INBOX_BYTES, parseRemotes, remoteInbox } from './peer-read.mjs'
import { claimPidFile } from './run-died.mjs'
import { probeAlive } from './run-pid.mjs'

export const INBOX_VERSION = 1
// A peer name cannot hold a dot, so these never collide with one.
const LOCAL = '.local'
const CONFIG = '.remotes'
const STORE = 'inbox-snoozes.json'
const STORE_VERSION = 1
// A claim covers one read and one rename, so 100 tries 20 ms apart outlast any live holder.
const CLAIM_TRIES = 100
const CLAIM_WAIT_MS = 20
const DEFAULT_REMOTE_TIMEOUT_MS = 10_000
const MAX_REMOTE_TIMEOUT_MS = 60_000
const ROW_TYPE = Object.freeze({ lanes: 'lane', claude: 'session' })
const COUNTS = Object.freeze({
  lanes: Object.freeze(['needs_you', 'running_lanes', 'other_lanes']),
  claude: Object.freeze(['needs_you', 'busy_sessions', 'idle_sessions', 'lane_seats']),
})
// The text listing cuts a longer need: a stop question can run to pages. `--json` has all of it.
const MAX_NEED = 240
const LABELS = Object.freeze({ needs_you: 'Needs you', running_lanes: 'Running lanes', other_lanes: 'Returned or abandoned lanes', busy_sessions: 'Busy sessions', idle_sessions: 'Idle sessions', lane_seats: 'Lane seats', snoozed: 'Snoozed' })
const GROUPS = Object.freeze(['needs_you', 'running_lanes', 'other_lanes', 'busy_sessions', 'idle_sessions', 'lane_seats'])
const TEXT_FIELDS = Object.freeze(['name', 'state', 'need', 'reason', 'question', 'summary', 'pr', 'waiting_for', 'raw_state', 'directory'])
const KEY = /^(?:lane|session):[A-Za-z0-9_.!~*'()%-]+$/
const ID = /^(\.local|[A-Za-z0-9_-]+):((?:lane|session):[A-Za-z0-9_.!~*'()%-]+)$/
const DURATION = /^([1-9]\d{0,4})([mhd])$/
const UNIT_MS = Object.freeze({ m: 60_000, h: 3_600_000, d: 86_400_000 })
const USAGE = 'usage: crew inbox [--all] [--json] | crew inbox snooze <id> <duration, such as 30m, 2h or 1d> | crew inbox unsnooze <id>\n'

const text = (value) => typeof value === 'string' && value !== '' ? value : null
const shownValue = (value) => value == null ? null : typeof value === 'string' ? value : JSON.stringify(value)
const hash = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
// A timestamp a Date can hold: `toISOString` throws on any other number.
const isTime = (value) => typeof value === 'number' && !Number.isNaN(new Date(value).getTime())
const sameEntry = (a, b) => a?.signature === b.signature && a.until === b.until

// Only these fields of a row reach the output or the wire.
const rowFields = (row) => ({
  type: row.type, key: row.key, group: row.group, signature: row.signature,
  ...Object.fromEntries(TEXT_FIELDS.map((field) => [field, typeof row[field] === 'string' ? printable(row[field]) : null])),
  pause_requested: row.pause_requested === true,
  ambiguous: row.ambiguous === true,
  unreadable_rows: Number.isSafeInteger(row.unreadable_rows) ? row.unreadable_rows : 0,
  // Absent from most rows and from older peers. Only a running or stopped lane over the limit keeps it.
  ...(row.type === 'lane' && (row.group === 'running_lanes' || row.state === 'stopped') && isTooBig(row.first_review_must_fixes)
    ? { first_review_must_fixes: row.first_review_must_fixes } : {}),
})

// What a default listing shows until it is snoozed: what needs the operator, and a running lane with a size hint.
const attention = (row) => row?.group === 'needs_you' || (row?.group === 'running_lanes' && row.first_review_must_fixes !== undefined)

function laneEntry(run) {
  const lane = run.task_slug, pr = text(run.pr?.url), question = text(run.stop_question), summary = text(run.stop_summary)
  let group = 'needs_you', state = run.status, need = null
  if (run.journal_error) {
    state = 'unknown'
    need = `journal could not be read: ${run.journal_error}`
  } else if (run.inbox.active) {
    group = 'running_lanes'
    state = run.running ? run.status : 'running'
  } else if (run.inbox.earlier) need = `a later launch died before it recorded anything; the earlier ${run.inbox.earlier} result still stands in crew lanes and crew finish, so relaunch or act on that result`
  else if (run.inbox.unlaunched) need = `crew start launched no run; discard it with crew closeout ${lane} --discard`
  else if (run.status === 'stopped') need = question ?? summary ?? `stopped: ${run.reason ?? 'no reason recorded'}`
  else if (run.status === 'ready-for-operator') need = `run crew finish ${lane}`
  else if (run.status === 'done') {
    // Closeout refuses a done lane with no PR row; finish prints the repair when one was published.
    need = `${pr ? `merge the PR, or run crew closeout ${lane} if it has merged` : `no PR row is recorded; run crew finish ${lane}, which prints the repair if a PR was published`} (merge state is not recorded)`
  } else if (run.status === 'returned' || run.status === 'abandoned') group = 'other_lanes'
  else need = `state unknown: ${run.reason ?? run.status}`
  return {
    type: 'lane', key: `lane:${lane}`, group, name: lane, state, need, pr, question, summary, reason: run.reason,
    pause_requested: run.pause_requested, unreadable_rows: run.journal_skipped_malformed,
    first_review_must_fixes: run.first_review_must_fixes,
    // A running lane's state and last row move all the time: only a new stop or PR ends its snooze.
    signature: hash(group === 'running_lanes' ? [group, pr, run.inbox.generation[0], run.inbox.stopped_line]
      : [state, run.reason, question, summary, pr, run.journal_error, run.inbox.generation]),
  }
}

function sessionEntry(session) {
  const { kind = null, status = null, state: phase = null } = session
  // The recorded background row has an `id` and a `state`; a version that names no `kind` is read the same way.
  const background = kind === 'background' || (kind === null && !!text(session.id) && phase !== null && status === null)
  const field = background ? phase : kind === 'interactive' ? status : null
  const known = background ? field === 'blocked' : ['busy', 'idle', 'waiting'].includes(field)
  const state = known ? field : 'unknown'
  // With nothing to read as this kind's state, show whatever the row does carry.
  const raw = field ?? (status !== null && phase !== null ? { status, state: phase } : status ?? phase)
  const waiting = shownValue(session.waitingFor)
  const own = text(session.sessionId) ?? text(session.id)
  const pid = Number.isSafeInteger(session.pid) ? `pid-${session.pid}` : null
  // With neither, the directory and start time tell sessions apart: hashed, since the key crosses to peers.
  const identity = own ?? (pid ? `${pid}-${session.startedAt}` : `cwd-${hash([session.cwd ?? null, session.startedAt ?? null])}`)
  const directory = text(session.cwd) ? basename(session.cwd) : null
  const need = state === 'waiting' ? `waiting for ${waiting ?? 'a reason it did not record'}`
    : state === 'blocked' ? waiting ? `blocked: ${waiting}` : 'blocked'
      : state === 'unknown' ? `unknown session state ${JSON.stringify(raw)}` : null
  return {
    type: 'session', key: `session:${encodeURIComponent(identity.toWellFormed())}`,
    group: state === 'busy' ? 'busy_sessions' : state === 'idle' ? 'idle_sessions' : 'needs_you',
    name: text(session.name) ?? text(session.id) ?? (own || pid ? identity : directory || 'unnamed session'), state, need,
    waiting_for: waiting, raw_state: state === 'unknown' ? shownValue(raw) : null,
    directory,
    // `startedAt` too: a session resumed under the same id is another instance, with another dialog.
    signature: hash([state, kind, status, phase, session.waitingFor ?? null, session.startedAt ?? null]),
    // A directory alone is no identity.
    ambiguous: !own && !pid && session.startedAt == null,
  }
}

// Crew's own checkout, which no lane record names: `mkdtemp` adds six characters to the prefix.
const inScratch = (cwd) => basename(cwd) === PROOF_SCRATCH.leaf
  && basename(dirname(cwd)).startsWith(PROOF_SCRATCH.prefix) && basename(dirname(cwd)).length === PROOF_SCRATCH.prefix.length + 6

// A session in a live lane's worktree is that lane's seat, never the operator's session. A scratch checkout is
// told by its path alone, which is no proof: a session there keeps its row, and only a busy or idle one counts as a seat.
function sessionEntries({ sessions, error }, runs) {
  const source = (reason, laneSeats = null) => ({ source: 'claude', readable: reason === null, reason, lane_seats: laneSeats })
  if (error) return { source: source(error), rows: [] }
  if (!runs) return { source: source('lane worktrees are unread, so crew seats cannot be told from your sessions'), rows: [] }
  const worktrees = new Set(), unplaced = new Set()
  for (const { task_slug: lane, inbox } of runs) {
    if (inbox.worktree) worktrees.add(resolve(inbox.worktree))
    else unplaced.add(`dt-${lane}`)
  }
  let seats = 0, doubtful = 0
  const rows = []
  for (const session of sessions) {
    const cwd = typeof session.cwd === 'string' && isAbsolute(session.cwd) ? resolve(session.cwd) : null
    if (cwd && worktrees.has(cwd)) seats++
    // `crew start` names a worktree dt-<lane>: with the lane's own record unread this cannot be settled.
    else if (cwd && unplaced.has(basename(cwd))) doubtful++
    else {
      const row = sessionEntry(session)
      if (cwd && inScratch(cwd) && row.group !== 'needs_you') row.group = 'lane_seats'
      rows.push(row)
    }
  }
  // An id that two sessions share names neither of them.
  const keys = rows.map((row) => row.key)
  for (const row of rows) if (keys.indexOf(row.key) !== keys.lastIndexOf(row.key)) row.ambiguous = true
  return { source: doubtful ? source(`${doubtful} session(s) may be crew seats of a lane whose worktree is unread`) : source(null, seats), rows }
}

// One `claude agents --json` at a time, never signalled: a child that outlives its deadline is left to
// end on its own, and no second one starts until it has.
export function createClaudeReader({ env = process.env, timeoutMs = 2000, maxBytes = 1024 * 1024 } = {}) {
  let pending = null, child = null
  return () => {
    if (pending) return pending
    if (child) return Promise.resolve({ error: 'an earlier claude agents --json has not exited' })
    const read = new Promise((done) => {
      const chunks = []
      let size = 0, timer
      const settle = (result) => { clearTimeout(timer); done(result) }
      let probe
      try { probe = spawn('claude', ['agents', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] }) } catch (error) {
        return settle({ error: `claude agents --json could not run: ${error.code ?? error.message}` })
      }
      child = probe
      const exited = () => { if (child === probe) child = null }
      const abandon = (error) => { probe.stdout?.destroy(); probe.unref(); settle({ error }) }
      timer = setTimeout(() => abandon(`claude agents --json did not answer within ${timeoutMs / 1000} seconds`), timeoutMs)
      probe.on('exit', exited)
      probe.on('error', (error) => {
        exited()
        settle({ error: error.code === 'ENOENT' ? 'the claude command was not found' : `claude agents --json could not run: ${error.code ?? error.message}` })
      })
      probe.stdout?.on('data', (chunk) => {
        size += chunk.length
        if (size > maxBytes) abandon(`claude agents --json printed more than ${maxBytes} bytes`)
        else chunks.push(chunk)
      })
      probe.on('close', (code, signal) => {
        if (code !== 0) return settle({ error: `claude agents --json exited ${code ?? signal}` })
        let sessions = null
        try { sessions = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        settle(Array.isArray(sessions) && sessions.every(isObject) ? { sessions } : { error: 'claude agents --json printed no session list' })
      })
    })
    pending = read
    // Cleared here, not in `settle`: a spawn that throws settles inside the executor, before the assignment.
    read.then(() => { pending = null })
    return read
  }
}

// This machine's lanes, Claude sessions and CI-check suggestions. The peer route serves this through `peerReply`.
export async function collectLocal({ root, alive, readSessions }) {
  // Sessions first: a lane directory exists before its seats do.
  const claude = await readSessions()
  let runs = null, laneError = null
  try { runs = inboxReader({ root, alive, includeSizeHint: true }).live() } catch (error) { laneError = printable(error?.message || String(error)) }
  const sessions = sessionEntries(claude, runs)
  // Beside the version 1 `sources` and `rows`, so a peer of either age reads the other's.
  let learned
  try { learned = suggestions(root).map(cardFields) } catch (error) { learned = [cardFields({ project: 'unknown', error: error?.message || String(error) })] }
  return {
    sources: [{ source: 'lanes', readable: !laneError, reason: laneError }, sessions.source],
    rows: [...(runs ?? []).map(laneEntry), ...sessions.rows].map(rowFields),
    ...(learned.length ? { ci_learning: learned } : {}),
  }
}

// What `/api/inbox` answers. A peer refuses a reply over its limit whole, so a learning list that does not fit
// becomes one unread card, or nothing, and the lanes and sessions stay readable.
export function peerReply(body) {
  const fits = (reply) => Buffer.byteLength(JSON.stringify(reply)) <= MAX_INBOX_BYTES
  if (!body.ci_learning || fits(body)) return body
  const { ci_learning, ...rest } = body
  const short = { ...rest, ci_learning: [cardFields({ project: 'unknown', error: 'the learning list was too large to send; run crew inbox on that machine' })] }
  // With no room for the card either, the extension is left out: the lanes and sessions matter more.
  return fits(short) ? short : rest
}

// A suggestion, or a project whose learning could not be read. The command keeps its lines; `render` and
// `crew ci-checks` escape them.
const CARD_TEXT = Object.freeze(['project', 'workflow', 'job', 'step'])
function cardFields(card) {
  if (typeof card.error === 'string') return { project: printable(card.project), error: printable(card.error) }
  return {
    ...Object.fromEntries(CARD_TEXT.map((field) => [field, printable(card[field])])), id: card.id, lanes: card.lanes, seconds: card.seconds,
    tests_unknown: card.testsUnknown ?? card.tests_unknown,
    command: card.command === null ? null : card.command.replace(new RegExp(UNSAFE_SCRIPT_CHAR, 'gu'), ' '),
    command_reason: card.command === null ? printable(card.commandReason ?? card.command_reason ?? 'unknown') : null,
  }
}

const validCard = (card) => isObject(card) && typeof card.project === 'string' && (typeof card.error === 'string'
  || (CARD_TEXT.every((field) => typeof card[field] === 'string') && typeof card.id === 'string' && /^[0-9a-f]{16}$/.test(card.id)
    && Number.isSafeInteger(card.lanes) && card.lanes > 0 && Number.isSafeInteger(card.tests_unknown) && card.tests_unknown >= 0
    && (card.seconds === null || Number.isFinite(card.seconds))
    && (card.command === null ? typeof card.command_reason === 'string' : typeof card.command === 'string')))

const optionalText = (value) => value === null || typeof value === 'string'

function validSnapshot({ sources, rows }) {
  return Array.isArray(sources) && sources.length === 2
    && Object.keys(ROW_TYPE).every((name) => sources.some((entry) => isObject(entry) && entry.source === name
      && typeof entry.readable === 'boolean' && optionalText(entry.reason)
      && (name !== 'claude' || !entry.readable || (Number.isSafeInteger(entry.lane_seats) && entry.lane_seats >= 0))))
    && Array.isArray(rows) && rows.every((row) => isObject(row) && Object.values(ROW_TYPE).includes(row.type)
      && typeof row.key === 'string' && KEY.test(row.key) && row.key.startsWith(`${row.type}:`)
      && GROUPS.includes(row.group) && typeof row.signature === 'string' && typeof row.name === 'string' && typeof row.state === 'string'
      && TEXT_FIELDS.every((field) => optionalText(row[field])))
}

const unreadMachine = (machine, reason) => ({ machine, rows: [], sources: Object.keys(ROW_TYPE).map((source) => ({ source, readable: false, reason: printable(reason), lane_seats: null })) })

async function readPeer(remote, timeoutMs) {
  const { error, value } = await remoteInbox(remote, { version: INBOX_VERSION, timeoutMs })
  if (error) return unreadMachine(remote.name, error)
  if (!validSnapshot(value)) return unreadMachine(remote.name, 'unreadable inbox reply')
  // An absent extension says nothing and a malformed one is one unread card. The lanes and sessions stay.
  const { ci_learning: cards = [] } = value
  const learned = Array.isArray(cards) && cards.every(validCard) ? cards.map(cardFields)
    : [cardFields({ project: 'unknown', error: 'unreadable CI learning reply' })]
  return {
    machine: remote.name, rows: value.rows.map(rowFields), ci_learning: learned,
    sources: value.sources.map(({ source, readable, reason, lane_seats: seats }) => ({ source, readable, reason: reason === null ? null : printable(reason), lane_seats: seats ?? null })),
  }
}

const readLocal = async (d) => ({ machine: LOCAL, ...await collectLocal({ root: d.root, alive: d.alive, readSessions: d.readSessions }) })

function readSnoozes(root) {
  const path = join(root, STORE)
  try {
    // A symlink or other non-file is left alone.
    if (!lstatSync(path).isFile()) return { snoozes: {}, error: `${path} is not a regular file` }
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (value?.version !== STORE_VERSION || !isObject(value.snoozes)
      || !Object.values(value.snoozes).every((entry) => typeof entry?.signature === 'string' && isTime(entry.until))) {
      return { snoozes: {}, error: `${path} is not a version ${STORE_VERSION} snooze file` }
    }
    return { snoozes: value.snoozes, error: null }
  } catch (error) {
    return { snoozes: {}, error: error.code === 'ENOENT' ? null : `${path} unreadable: ${error.code ?? error.message}` }
  }
}

// Atomic replace. Only `updateSnoozes` calls it.
function writeSnoozes(root, snoozes, now) {
  mkdirSync(root, { recursive: true })
  const temp = join(root, `.${STORE}.${randomUUID()}.tmp`)
  const current = Object.fromEntries(Object.entries(snoozes).filter(([, entry]) => entry.until > now))
  try {
    writeFileSync(temp, `${JSON.stringify({ version: STORE_VERSION, snoozes: current }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temp, join(root, STORE))
  } finally { rmSync(temp, { force: true }) }
}

// The one way the store changes: read it, change it and replace it under a PID-owned claim, after any
// discovery, so a command that waited on a peer cannot write back what another has since removed. `change`
// edits the entries it is given. Returns why nothing was written, or null.
function updateSnoozes(d, change) {
  const io = { readFileSync, writeFileSync, rmSync, alive: d.alive ?? probeAlive }
  const held = (path) => Object.assign(new Error(`${path} is held by another snooze command`), { held: true })
  try {
    mkdirSync(d.root, { recursive: true })
    let claim
    for (let tries = 1; !claim; tries++) {
      try { claim = claimPidFile(io, d.root, STORE, held, (error) => error) } catch (error) {
        if (!error.held || tries >= CLAIM_TRIES) throw error
        sleepSync(CLAIM_WAIT_MS)
      }
    }
    try {
      const store = readSnoozes(d.root)
      if (store.error) return `${store.error}; not overwriting it`
      change(store.snoozes)
      writeSnoozes(d.root, store.snoozes, d.now())
      return null
    } finally { rmSync(claim, { force: true }) }
  } catch (error) {
    return `cannot write the snooze file: ${error.code ?? error.message}`
  }
}

// Marks snoozed rows. An item seen in another state loses its snooze; an unread one keeps it. Only an entry
// that was there before the sample (`before`) is judged stale by it: a newer one may record a newer state.
function applySnoozes(items, before, d) {
  const store = readSnoozes(d.root)
  if (store.error) return store.error
  const now = d.now()
  const stale = []
  for (const item of items) {
    if (item.ambiguous || !Object.hasOwn(store.snoozes, item.id)) continue
    const entry = store.snoozes[item.id]
    if (entry.signature !== item.signature) {
      if (sameEntry(before[item.id], entry)) stale.push([item.id, entry])
    } else if (attention(item) && now < entry.until) item.snoozed_until = new Date(entry.until).toISOString()
  }
  if (!stale.length) return null
  return updateSnoozes(d, (snoozes) => {
    for (const [id, entry] of stale) if (sameEntry(snoozes[id], entry)) delete snoozes[id]
  })
}

function snapshot(machines, d, { all, configError, before }) {
  const items = machines.flatMap(({ machine, rows }) => rows.map(({ type, key, ...row }) => ({ id: `${machine}:${key}`, machine, kind: type, ...row, snoozed_until: null })))
  const storeError = applySnoozes(items, before, d)
  const sources = machines.flatMap(({ machine, sources: read }) => read.map(({ source, readable, reason, lane_seats: seats }) => ({
    machine, source, readable, reason,
    counts: Object.fromEntries(COUNTS[source].map((key) => [key, !readable ? null : (key === 'lane_seats' ? seats : 0)
      + items.filter((item) => item.machine === machine && item.kind === ROW_TYPE[source] && item.group === key && !item.snoozed_until).length])),
  })))
  if (configError) sources.push({ machine: CONFIG, source: 'config', readable: false, reason: printable(configError), counts: {} })
  const total = (key) => {
    const parts = sources.filter((source) => Object.hasOwn(source.counts, key))
    return configError || parts.some((source) => source.counts[key] === null) ? null : parts.reduce((sum, source) => sum + source.counts[key], 0)
  }
  const counts = Object.fromEntries([...new Set(Object.values(COUNTS).flat())].map((key) => [key, total(key)]))
  const learned = machines.flatMap(({ machine, ci_learning: cards = [] }) => cards.map((card) => ({ machine, ...card })))
  // An unread project leaves what needs the operator unknown, not smaller.
  if (learned.some((card) => card.error)) counts.needs_you = null
  else if (counts.needs_you !== null) counts.needs_you += learned.length
  counts.snoozed = storeError || sources.some((source) => !source.readable) ? null : items.filter((item) => item.snoozed_until).length
  sources.push({ machine: LOCAL, source: 'snoozes', readable: !storeError, reason: storeError, counts: {} })
  const listed = all ? items : items.filter((item) => attention(item) && !item.snoozed_until)
  return {
    items: listed.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group)).map(({ signature, ...item }) => item),
    counts, sources,
    ...(learned.length ? { ci_learning: learned } : {}),
  }
}

function shortNeed(need) {
  const chars = [...need ?? '']
  return chars.length > MAX_NEED ? `${chars.slice(0, MAX_NEED).join('').trimEnd()}… (cut; --json has all of it)` : need
}

function itemLine(item) {
  const state = `${item.state}${item.reason && item.state !== 'running' ? ` (${item.reason})` : ''}${item.pause_requested ? ' (pause requested)' : ''}`
  return [item.machine, `${item.kind} ${item.name}${item.directory ? ` in ${item.directory}` : ''}`, state, shortNeed(item.need), item.pr,
    // Its own field, so a long need cannot cut it off.
    item.first_review_must_fixes ? sizeHintLine(item.first_review_must_fixes) : null,
    item.unreadable_rows > 0 ? `journal has ${item.unreadable_rows} unreadable rows` : null,
    item.snoozed_until ? `snoozed until ${item.snoozed_until}` : null, `id ${item.id}`].filter(Boolean).join(' | ')
}

// One line each. The command is printed as a JSON string, so its line breaks stay visible and nothing runs.
function cardLine(card) {
  // `accept` refuses a masked secret, so ask for the override as for a command that was never read.
  const masked = card.command?.includes('***')
  const command = card.command === null ? `no command recorded (${card.command_reason}); give it with --command`
    : `command ${JSON.stringify(card.command)}${masked ? ' holds a masked secret (***); give one without it with --command' : ''}`
  return [card.machine, `ci-step ${card.project} ${card.workflow} / ${card.job} / ${card.step}`, `failed in ${card.lanes} lanes${card.tests_unknown ? ` (failing tests unknown in ${card.tests_unknown}: log not read)` : ''}`,
    `CI time ${card.seconds === null ? 'unknown' : `${card.seconds}s`}`, command,
    `accept${card.machine === LOCAL ? '' : ` on ${card.machine}`}: crew ci-checks accept ${card.id}${card.command === null || masked ? ' --command <text>' : ''} --checkout <checkout of ${card.project}>`].join(' | ')
}

function render({ items, counts, sources, ci_learning: learned = [] }) {
  const unread = sources.filter((source) => !source.readable)
  const cards = learned.filter((card) => !card.error), failed = learned.filter((card) => card.error)
  const lines = [...items.map(itemLine), ...cards.map(cardLine)]
  if (!cards.length && !items.some((item) => item.group === 'needs_you' && !item.snoozed_until)) {
    lines.unshift(unread.length || failed.length ? 'No item found that needs you in what could be read; not every source was read.' : 'Nothing needs you.')
  }
  lines.push(Object.entries(counts).map(([key, value]) => `${LABELS[key]}: ${value ?? 'unknown'}`).join(' | '))
  for (const source of unread) lines.push(`Unread: ${source.machine} ${source.source}: ${source.reason}`)
  for (const card of failed) lines.push(`Unread: ${card.machine} CI learning ${card.project}: ${card.error}`)
  return `${lines.join('\n')}\n`
}

async function snooze(d, id, duration, { remotes, configError, timeoutMs }) {
  const [, machine, key] = ID.exec(id)
  const refuse = (why) => { d.stderr(`crew inbox: ${why}\n`); return 1 }
  const store = readSnoozes(d.root)
  if (store.error) return refuse(`${store.error}; not overwriting it`)
  // One bad entry leaves no peers at all: name the setting, not the machine.
  if (machine !== LOCAL && configError) return refuse(configError)
  const remote = remotes.find((entry) => entry.name === machine)
  if (machine !== LOCAL && !remote) return refuse(`unknown machine ${machine}`)
  const read = remote ? await readPeer(remote, timeoutMs) : await readLocal(d)
  const matches = read.rows.filter((entry) => entry.key === key)
  if (matches.some((entry) => entry.ambiguous)) return refuse(`${id} may name more than one session; not snoozing it`)
  const [row] = matches
  if (!attention(row)) {
    const unread = read.sources.find((source) => ROW_TYPE[source.source] === key.split(':')[0] && !source.readable)
    return refuse(unread && !row ? `cannot read ${machine} ${unread.source}: ${unread.reason}` : `no item ${id} needs you now`)
  }
  const [, amount, unit] = DURATION.exec(duration)
  const until = d.now() + Number(amount) * UNIT_MS[unit]
  const failed = updateSnoozes(d, (snoozes) => { snoozes[id] = { signature: row.signature, until } })
  if (failed) return refuse(failed)
  d.stdout(`snoozed ${id} until ${new Date(until).toISOString()}\n`)
  return 0
}

function unsnooze(d, id) {
  const refuse = (why) => { d.stderr(`crew inbox: ${why}\n`); return 1 }
  const store = readSnoozes(d.root)
  if (store.error) return refuse(`${store.error}; not overwriting it`)
  if (!Object.hasOwn(store.snoozes, id)) return refuse(`${id} is not snoozed`)
  const failed = updateSnoozes(d, (snoozes) => { delete snoozes[id] })
  if (failed) return refuse(failed)
  d.stdout(`unsnoozed ${id}\n`)
  return 0
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env
  const d = { root: join(homedir(), '.crew'), now: Date.now, readSessions: createClaudeReader({ env }), stdout: (value) => process.stdout.write(value), stderr: (value) => process.stderr.write(value), ...deps }
  const [verb, id, duration] = argv
  const listing = argv.every((arg) => arg === '--all' || arg === '--json')
  const muting = (verb === 'snooze' && argv.length === 3 && ID.test(id) && DURATION.test(duration))
    || (verb === 'unsnooze' && argv.length === 2 && ID.test(id))
  if (!listing && !muting) {
    d.stderr(USAGE)
    return 2
  }
  if (verb === 'unsnooze') return unsnooze(d, id)
  const override = env.DEVTEAM_INBOX_REMOTE_TIMEOUT_MS
  const timeoutMs = override ? Number(override) : DEFAULT_REMOTE_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REMOTE_TIMEOUT_MS) {
    d.stderr(`crew inbox: DEVTEAM_INBOX_REMOTE_TIMEOUT_MS must be an integer from 1 to ${MAX_REMOTE_TIMEOUT_MS}\n`)
    return 2
  }
  const { remotes = [], error: configError } = parseRemotes(env.DEVTEAM_VIZ_REMOTES)
  if (verb === 'snooze') return snooze(d, id, duration, { remotes, configError, timeoutMs })
  const before = readSnoozes(d.root).snoozes
  const machines = await Promise.all([readLocal(d), ...remotes.map((remote) => readPeer(remote, timeoutMs))])
  const result = snapshot(machines, d, { all: argv.includes('--all'), configError, before })
  d.stdout(argv.includes('--json') ? `${JSON.stringify(result)}\n` : render(result))
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
