// One `crew serve` child, one JSON message per line each way; blood/README.md lists the messages.
// The binary owns every crew rule. When it is missing, ends or says something unreadable, every call
// fails with the reason, and it is started again after a growing, bounded wait. A request that is only
// slow is refused on its own, and the child is then tested with a request its reading workers do not serve.
import { spawn } from 'node:child_process'
import { INBOX_GROUPS, INBOX_KEY, INBOX_TEXT_FIELDS } from './crew-values.mjs'

export class CrewUnavailableError extends Error {
  constructor(reason) { super(`crew binary unavailable: ${reason}`); this.name = 'CrewUnavailableError' }
}

// Request bytes a child that is not reading may be owed; one more request is refused with its reason.
const MAX_UNSENT = 8 * 1024 * 1024

// The shape of each result, derived from what `blood/serve.blood` and `blood/lane_view.blood` build: the
// presence and type of every field they type themselves, and references that stay in bounds. Whether a
// well-typed value is the right one is the binary's rule. A value copied unchanged from a lane's files is
// not judged. One that fails is the binary's fault.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => typeof value === 'string'
const flag = (value) => typeof value === 'boolean'
// Not finiteness: a lane file can hold 1e999.
const number = (value) => typeof value === 'number'
const count = (value) => Number.isSafeInteger(value) && value >= 0
const positive = (value) => count(value) && value > 0
// Present, whatever it holds.
const present = (value) => value !== undefined
const nil = (sound) => (value) => value === null || sound(value)
// A key the binary may leave out, checked when it is there.
const maybe = (sound) => (value) => value === undefined || sound(value)
const list = (sound) => (value) => Array.isArray(value) && value.every(sound)
const isEmpty = (value) => Array.isArray(value) && value.length === 0
const values = (sound) => (value) => isObject(value) && Object.values(value).every(sound)
const record = (fields) => (value) => isObject(value) && Object.entries(fields).every(([key, sound]) => sound(value[key]))
const each = (keys, sound) => Object.fromEntries(keys.split(' ').map((key) => [key, sound]))
const increasing = (positions) => positions.every((position, i) => i === 0 || position > positions[i - 1])

const isCheckResult = record({
  rows: maybe(list(record(each('file title proven reason', present)))),
  result: maybe(isObject),
})
const isPhase = record({
  ...each('name status kind', text), ...each('started_at ended_at role', nil(text)), ...each('recorded_start recorded_end', flag),
  checks: list(record({ check: present, result: nil(isCheckResult), retry: maybe(flag) })),
  turns: maybe(list(record({ role: text, seconds: nil(number), reason: nil(text) }))),
  ci_checks: maybe(nil(list(isObject))),
})
const usage = { measured: count, total: count }
const isRunFields = record({
  ...each('source adw_id goal repo_slug task_slug status', text),
  ...each('running hand_finished archived', flag),
  ...each('reason latest_stage journal_error stop_summary stop_question pr_actor decision_at issue_title project_slug tier shape mode started_at ended_at last_heartbeat_at base_ci_repository base_ci_branch', nil(text)),
  ...each('max_outward_checks journal_rows journal_skipped_malformed', count),
  issue_number: nil(positive),
  process_alive: nil(flag),
  duration_ms: nil(number),
  suite_gate: present,
  ...each('open_stages base_red_links', list(text)),
  activity_by_role: values(nil(text)),
  // Why a field is null. Three are never recorded, so their reasons are always there.
  pending: (value) => values(text)(value) && record(each('last_heartbeat_at cost mode', text))(value),
  metrics: record(each('billed_input_tokens billed_output_tokens billed_cache_read_tokens billed_cache_write_tokens', nil(number))),
  usage_turns: nil(record(usage)),
  ...each('usage_subagents usage_advisor', nil(record({ ...usage, billed_tokens: nil(number) }))),
  ship: record({ state: text, reason: text, stale: flag }),
  pr: nil(isObject),
  overlap_chained: maybe(flag),
  warning: maybe(text),
  seats: list(record({ role: text, ...each('agent model transport', nil(text)) })),
  phases: list(isPhase),
  open_phase_ids: list(count),
  ci: maybe(record({ ...each('state head updated_at', nil(text)), checks: nil(list(isObject)), repair_round: count, max_repairs: count, timeout_ms: number })),
  base_ci: nil(record({ ...each('state reason sha recorded_at', nil(text)), override: flag })),
})
// A phase's id is its place; an open one is a phase of this run, named once.
const isRun = (run) => isRunFields(run) && run.phases.every((phase, i) => phase.id === i + 1)
  && run.open_phase_ids.every((id) => id >= 1 && id <= run.phases.length) && new Set(run.open_phase_ids).size === run.open_phase_ids.length

const isListRuns = record({ runs: list(isRun), degraded: flag, sources: record({ lean: record({ readable: flag, absent: nil(text), runs: nil(count) }) }) })
const isRunList = (result) => isListRuns(result) && result.sources.lean.runs === (result.sources.lean.readable ? result.runs.length : null)

const isJournalFields = record({
  dir: nil(text), verified: flag, degraded: flag, skipped_malformed: count, skipped_line_numbers: list(positive), error: maybe(text),
  rows: list(record({ index: count, line_number: positive })),
  stage_evidence: maybe(list(isObject)),
})
// The evidence the page follows into `rows`: every reference is a row's place, in the order rows come.
function isEvidence(stages, length) {
  const position = (value) => count(value) && value < length
  const positions = maybe((value) => list(position)(value) && increasing(value))
  const isStage = record({ status: text, ...each('started_at ended_at', nil(text)), index: position, end_index: maybe(position), check_indices: positions, envelope_indices: positions, stop: maybe(text), cut: maybe(flag), rerun: maybe(flag) })
  return stages.every((stage, i) => isStage(stage) && stage.id === i + 1 && (stage.end_index ?? stage.index) >= stage.index)
    && increasing(stages.map((stage) => stage.index))
}
const isJournal = (result) => isJournalFields(result) && result.rows.every((row, i) => row.index === i)
  && (result.stage_evidence === undefined ? !result.verified || result.degraded : isEvidence(result.stage_evidence, result.rows.length))

const isSeats = record({
  role: text, source: text, absent: nil(text),
  sessions: list(record({ file: text, raw: text })),
  errors: maybe(list(record({ file: text, error: text }))),
})

// `crew inbox --json`: the two sources, each once, and the rows of their two types.
const INBOX_TYPES = { lanes: 'lane', claude: 'session' }
const isSource = (source) => record({ readable: flag, reason: nil(text) })(source)
  && (source.source !== 'claude' || !source.readable || count(source.lane_seats))
const isInboxRow = (row) => record({ ...each(INBOX_TEXT_FIELDS.join(' '), nil(text)), ...each('key group signature name state', text) })(row)
  && Object.values(INBOX_TYPES).includes(row.type) && INBOX_KEY.test(row.key) && row.key.startsWith(`${row.type}:`) && INBOX_GROUPS.includes(row.group)
const isInbox = (result) => record({ sources: list(isSource), rows: list(isInboxRow) })(result) && result.sources.length === 2
  && Object.keys(INBOX_TYPES).every((name) => result.sources.some((source) => source.source === name))

// One machine of the board's inbox section.
const isBoardMachine = record({
  name: text,
  sessions: list(record({ ...each('id what state', text), need: nil(text) })),
  checks: list(record(each('id what failed time command on accept', text))),
  problems: list(record({ ...each('source reason', text), project: nil(text) })),
})

const SHAPES = {
  listRuns: isRunList,
  identify: record({ lean: flag, lane: maybe(record({ lane: text, dir: text, archived: flag })), error: maybe(text) }),
  journal: isJournal,
  // `status` becomes the HTTP status. A 404 lists no sessions; a 400 for a role may leave the list out.
  seatSessions: (result) => (result.status === 200 ? isSeats(result) : text(result.error)
    && (result.status === 404 ? isEmpty(result.sessions) : result.status === 400 && maybe(isEmpty)(result.sessions))),
  localInbox: isInbox,
  boardLocalInbox: isBoardMachine,
  boardPeerInbox: isBoardMachine,
  validateSkillMap: record({ valid: flag }),
  parseAgent: record({ fields: isObject, defects: list(text) }),
  subscribe: record({ subscribed: flag }),
}

export function createCrewBridge({ crewRoot, archiveRoot, env = process.env, crewSpawn = spawn, crewTimers = { setTimeout, clearTimeout }, crewRequestMs = 12_000, crewCheckMs = 5000, crewRetryBaseMs = 250, crewRetryMaxMs = 8000, crewShutdownGraceMs = 500 }) {
  const command = env.DEVTEAM_CREW_BIN || 'crew'
  const listeners = new Set()
  let generation = null, reason = null, delay = crewRetryBaseMs, retry = null, closed = false, nextId = 0

  const notify = (event) => { for (const listener of listeners) listener(event) }

  function fail(current, why) {
    if (generation !== current) return
    generation = null
    reason = why
    crewTimers.clearTimeout(current.steady)
    current.child.kill('SIGKILL')
    const error = new CrewUnavailableError(why)
    for (const request of current.pending.values()) { crewTimers.clearTimeout(request.timer); request.reject(error) }
    current.pending.clear()
    current.wake?.()
    if (closed) return
    process.stderr.write(`visualizer: ${error.message}\n`)
    notify({ type: 'outage', reason: why })
    retry = crewTimers.setTimeout(() => { retry = null; probe() }, delay)
    delay = Math.min(delay * 2, crewRetryMaxMs)
  }

  // Only a child that answers and stays up earns the short wait again: one may answer and then die on every read.
  const answered = (current) => { current.steady ??= crewTimers.setTimeout(() => { delay = crewRetryBaseMs }, crewRetryMaxMs) }

  function receive(current, line) {
    let message
    try { message = JSON.parse(line) } catch { return fail(current, 'it wrote a line that is not JSON') }
    if (!isObject(message)) return fail(current, 'it wrote a message that is not an object')
    if (message.id === undefined) {
      if (message.type === 'journal' && typeof message.lane === 'string') return notify({ type: 'journal', lane: message.lane })
      return fail(current, 'it wrote an unknown event')
    }
    const request = current.pending.get(message.id)
    // The late answer to a request already refused is dropped.
    if (!request && current.late.delete(message.id)) return answered(current)
    if (!request) return fail(current, 'it answered a request that was not made')
    // One of `result` and `error`, never both: a reply with both says two things.
    if (('result' in message) === ('error' in message)) return fail(current, `its ${request.method} answer is unreadable`)
    if (typeof message.error === 'string') {
      current.pending.delete(message.id)
      crewTimers.clearTimeout(request.timer)
      answered(current)
      return request.reject(new Error(`crew: ${message.error}`))
    }
    if (!isObject(message.result) || !SHAPES[request.method](message.result)) return fail(current, `its ${request.method} answer is unreadable`)
    current.pending.delete(message.id)
    crewTimers.clearTimeout(request.timer)
    answered(current)
    // An outage is over once the listeners have their notices again: a `subscribe` they asked for is held,
    // or nobody is listening.
    if (reason !== null && (request.enabling ? message.result.subscribed : !listeners.size)) { reason = null; notify({ type: 'recovered' }) }
    request.resolve(message.result)
  }

  function start() {
    const childEnv = { ...env, ...(archiveRoot ? { DEVTEAM_CREW_ARCHIVE_ROOT: archiveRoot } : {}) }
    const current = { child: null, pending: new Map(), late: new Set() }
    generation = current
    try {
      current.child = crewSpawn(command, ['serve', '--crew-root', crewRoot], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      current.child = { kill() {} }
      queueMicrotask(() => fail(current, `${command} did not start: ${error.code ?? error.message}`))
      return current
    }
    const { child } = current
    let parts = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      let from = 0
      for (let at = chunk.indexOf('\n'); at >= 0; at = chunk.indexOf('\n', from)) {
        parts.push(chunk.slice(from, at))
        const line = parts.join('')
        parts = []
        from = at + 1
        if (generation === current) receive(current, line)
      }
      if (from < chunk.length) parts.push(chunk.slice(from))
    })
    child.stderr.pipe(process.stderr, { end: false })
    child.stdin.on('error', (error) => fail(current, `writing to it failed: ${error.code ?? error.message}`))
    child.once('error', (error) => fail(current, `${command} did not start: ${error.code ?? error.message}`))
    // `close`, not `exit`: what it wrote before ending is read first.
    child.once('close', (code, signal) => fail(current, parts.length ? 'its output ended inside a message' : `it ended with ${signal ?? `exit ${code}`}`))
    // A replacement child knows nothing of the last one's subscription.
    if (listeners.size) subscribe(current)
    return current
  }

  function send(current, method, params, bound = crewRequestMs) {
    return new Promise((resolve, reject) => {
      // A `subscribe` is how a child that is not reading is found out, so it is written whatever is owed.
      if (method !== 'subscribe' && current.child.stdin?.writableLength > MAX_UNSENT) return reject(new Error('crew: too many requests are waiting'))
      const id = ++nextId
      const timer = crewTimers.setTimeout(() => {
        const why = `it did not answer ${method} within ${bound} ms`
        // `subscribe` reads no lane and waits behind none of the reads: unanswered, the child is stuck.
        if (method === 'subscribe') return fail(current, why)
        current.pending.delete(id)
        current.late.add(id)
        reject(new Error(`crew: ${why}`))
        check(current)
      }, bound)
      current.pending.set(id, { method, enabling: method === 'subscribe' && params.enabled, resolve, reject, timer })
      current.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  // Is a child that let a request run out still answering? A `subscribe` already waiting asks that.
  function check(current) {
    if ([...current.pending.values()].some((request) => request.method === 'subscribe')) return
    send(current, 'subscribe', { enabled: listeners.size > 0 }, crewCheckMs).catch(() => {})
  }

  // Asks the child for the subscription the listeners want now, and again after a growing wait while it
  // refuses. Settles once the child holds it, or no longer runs.
  function subscribe(current) {
    current.subscribing ??= (async () => {
      let wait = crewRetryBaseMs
      while (generation === current) {
        const enabled = listeners.size > 0
        let held = false
        try { held = (await send(current, 'subscribe', { enabled })).subscribed === enabled } catch { /* refused, or the child is gone */ }
        if (held && enabled === listeners.size > 0) break
        if (held || generation !== current) continue
        await new Promise((resolve) => {
          const timer = crewTimers.setTimeout(resolve, wait)
          current.wake = () => { crewTimers.clearTimeout(timer); resolve() }
        })
        wait = Math.min(wait * 2, crewRetryMaxMs)
      }
      current.subscribing = null
    })()
    return current.subscribing
  }

  // Starts a child unless one runs or its wait is not over; then there is nothing to wait for.
  const reconcile = () => (closed || (!generation && retry !== null) ? Promise.resolve() : subscribe(generation ?? start()))

  function call(method, params = {}) {
    if (closed) return Promise.reject(new CrewUnavailableError('the server is closing'))
    // Waiting out the delay: the reason is the answer, never an older reply.
    if (!generation && retry !== null) return Promise.reject(new CrewUnavailableError(reason))
    return send(generation ?? start(), method, params)
  }

  // Also how a recovery is noticed when nobody is asking.
  const probe = () => { if (!closed && !generation) { const current = start(); if (!listeners.size) send(current, 'subscribe', { enabled: false }).catch(() => {}) } }
  let first = null

  return {
    call,
    // The outage in force, or null. The first call waits for the first child's answer.
    async outage() {
      first ??= call('subscribe', { enabled: listeners.size > 0 }).catch(() => {})
      await first
      return reason
    },
    // `listener` gets journal, outage and recovered events; returns the unsubscribe, whose `ready` settles
    // once the binary holds the subscription or has failed, and at once during an outage.
    listen(listener) {
      const wasIdle = !listeners.size
      listeners.add(listener)
      if (reason !== null) listener({ type: 'outage', reason })
      if (wasIdle) reconcile()
      const stop = () => {
        if (listeners.delete(listener) && !listeners.size && generation) subscribe(generation)
      }
      // During an outage there is nothing to wait for: the listener has been told, and hears of the recovery.
      Object.defineProperty(stop, 'ready', { get: () => (reason === null && generation?.subscribing) || Promise.resolve() })
      return stop
    },
    close() {
      if (closed) return
      closed = true
      if (retry !== null) crewTimers.clearTimeout(retry)
      const current = generation
      if (!current) return
      crewTimers.clearTimeout(current.steady)
      const { child } = current
      const kill = crewTimers.setTimeout(() => child.kill('SIGKILL'), crewShutdownGraceMs)
      child.once?.('close', () => crewTimers.clearTimeout(kill))
      child.stdin?.end()
      for (const request of current.pending.values()) { crewTimers.clearTimeout(request.timer); request.reject(new CrewUnavailableError('the server is closing')) }
      current.pending.clear()
      generation = null
      current.wake?.()
    },
  }
}
