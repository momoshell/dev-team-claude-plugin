// crew show <lane> [<role>] [--json]
//
// Read-only view of a lane's recorded seat sessions (ADR-052 section 1). With a lane alone it
// shows the current stop, if any, with its open review findings, and lists each seat and its session files; with a role it prints that seat's
// sessions as readable text, or with --json the recorded JSONL bytes untouched. A lane is the
// live crew directory or, when that is gone, its newest archive. Nothing here launches a seat
// or writes a file.
//
// Lean ACP seats record JSONL under task/lean/<role>/<lane>.<role>.<turn>[.repair][.rerun][.retry-N].jsonl.
import { boardWarning, readLog } from './board.mjs'
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HEX_OID, LANE, isObject, journalTime, within } from './lane-core.mjs'
import { checkpointRef } from './checkpoint.mjs'
import { deriveMembers } from './protocols.mjs'
import { chainGuidance, createLeanSource, FAST_CHECK_TIMEOUT_WARNING, fastCheckTimedOut, journalState, sizeHint, sizeHintLine } from './lean-source.mjs'
import { deadRun } from './run-pid.mjs'
import { stoppedFindingsReport } from './finish.mjs'

const ROLE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
class ShowRefusal extends Error {}

const defaultDeps = () => ({ readFileSync, readdirSync, statSync, crewRoot: join(homedir(), '.crew') })

const pretty = (value) => JSON.stringify(value, null, 2)
const nonEmpty = (value) => typeof value === 'string' && value !== ''

function stopFacts({ reason, observation, at }) {
  const list = (label, value) => {
    const items = Array.isArray(value) ? value.filter(nonEmpty) : []
    return items.length ? [`${label}: ${JSON.stringify(items)}`] : []
  }
  switch (reason) {
    case 'dirty-worktree':
      return [...list('Paths', observation?.paths), ...list('Busy', observation?.busy)]
    case 'rebase-conflict':
      return [...list('Conflicts', observation?.conflicts), ...(nonEmpty(observation?.onto) ? [`Onto: ${JSON.stringify(observation.onto)}`] : [])]
    case 'run-died': {
      const { lastRow, unattributedMs } = observation ?? {}
      return [`Found at: ${new Date(journalTime(at)).toJSON() ?? 'unknown'}`,
        `Last row: ${isObject(lastRow) ? JSON.stringify(lastRow) : 'unknown'}`,
        `Unattributed: ${Number.isFinite(unattributedMs) && unattributedMs >= 0 ? `${unattributedMs} ms` : 'unknown'}`]
    }
    case 'proof-timeout':
      return Array.isArray(observation?.rows) ? observation.rows.flatMap((test) =>
        test?.proven !== true && [test?.base, test?.build].some((side) => side?.reason === 'timeout' && side.state === null)
        && nonEmpty(test?.file) && nonEmpty(test?.title) ? [`Test: ${JSON.stringify(test.file)} ${JSON.stringify(test.title)}`] : []) : []
    default:
      return []
  }
}

// ACP recordings: a {type:'prompt'} head record, then {sessionId, update} frames. Adjacent chunks of
// one kind are one utterance, so their text joins without separators.
function renderAcp(events) {
  const parts = []
  let open = null
  const chunk = (heading, text) => {
    if (open?.heading === heading) { open.text += text; return }
    open = { heading, text }
    parts.push(open)
  }
  for (const event of events) {
    const update = event?.update
    const kind = update?.sessionUpdate
    const text = update?.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : null
    if (event?.type === 'prompt' && typeof event.text === 'string') { open = null; parts.push({ heading: 'USER', text: event.text }) }
    else if (kind === 'user_message_chunk' && text !== null) chunk('USER', text)
    else if (kind === 'agent_message_chunk' && text !== null) chunk('ASSISTANT', text)
    else if (kind === 'agent_thought_chunk' && text !== null) chunk('THINKING', text)
    else {
      open = null
      if (kind === 'tool_call') parts.push({ heading: `TOOL ${update.title ?? update.kind ?? ''} ${update.toolCallId ?? ''}`.trimEnd(), text: pretty(update.rawInput ?? update.content ?? null) })
      else if (kind === 'tool_call_update') parts.push({ heading: `TOOL UPDATE ${update.toolCallId ?? ''}${update.status ? ` ${update.status}` : ''}`.trimEnd(), text: pretty(update.content ?? update.rawOutput ?? null) })
      else parts.push({ heading: 'EVENT', text: pretty(event) })
    }
  }
  return parts.map(({ heading, text }) => `${heading}\n${text}`)
}

function sessionEvents({ rel, raw }) {
  return raw.split('\n').flatMap((line, index) => {
    if (!line.trim()) return []
    try { return [JSON.parse(line)] } catch (error) { throw new ShowRefusal(`${rel} line ${index + 1} is not a complete JSON record (${error.message})`) }
  })
}

const TOKEN_LABELS = ['input', 'output', 'cache read', 'cache write']
const SEAT_TOKENS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens']
const SCOUT_TOKENS = ['billed_input_tokens', 'billed_output_tokens', 'billed_cache_read_tokens', 'billed_cache_write_tokens']
const measuredToken = (value) => Number.isFinite(value) && value >= 0
const tokenText = (counts) => TOKEN_LABELS.map((label, i) => `${label} ${measuredToken(counts[i]) ? counts[i] : 'unmeasured'}`).join(', ')
const stamp = (at) => typeof at === 'string' ? Date.parse(at) : at

function turnMeasurements(sessions, rows, lane, role, agent, journalIncomplete) {
  const laneRows = rows.filter((row) => row.lane === undefined || row.lane === lane)
  const turns = laneRows.filter((row) => row.event === 'seat-turn' && row.role === role)
  const attempts = sessions.map((session) => {
    const { id, events } = session
    const matching = turns.filter((row) => row.id === id)
    const journal = matching.length === 1 && sessions.filter((file) => file.id === id).length === 1 ? matching[0] : null
    const turn = events.findLast((event) => event?.type === 'turn')
    const updates = events.filter((event) => event?.update)
    const times = updates.map((event) => stamp(event.at)).filter(Number.isFinite)
    return {
      ...session, journal, turn, scouts: [], agent: journal?.agent ?? agent,
      first: times[0], last: times.at(-1),
      spawnIds: new Set(updates.map((event) => event.update.rawOutput?.details?.spawn_id).filter(nonEmpty)),
      callIds: new Set(updates.map((event) => event.update.toolCallId).filter(nonEmpty)),
    }
  })
  let unattributed = false
  for (const row of laneRows) {
    const scout = row.subagent_usage
    if (scout?.parent_role !== role || (row.role !== undefined && row.role !== role)) continue
    let matches
    if (Object.hasOwn(scout, 'parent_recording')) {
      // A journal identifier can match a listed file, never cause a path to be read.
      matches = attempts.filter((attempt) => attempt.file === scout.parent_recording)
    } else {
      matches = attempts.filter((attempt) => attempt.spawnIds.has(scout.spawn_id) || (attempt.agent === 'claude' && attempt.callIds.has(scout.spawn_id)))
      if (!matches.length) {
        const at = stamp(row.at)
        // Bracket the spend with frames from the same session. Split reviewers can
        // overlap, so a sibling with no bounding frames is not evidence of absence.
        if (Number.isFinite(at)) matches = attempts.filter((attempt) => attempt.first < at && at < attempt.last
          && (role !== 'reviewer' || attempts.every((peer) => peer.id === attempt.id || stamp(peer.journal?.at) < at)))
      }
    }
    if (matches.length === 1) matches[0].scouts.push(row.usage_partial === true ? null : row.usage)
    else unattributed = true
  }
  return new Map(attempts.map(({ rel, turn, journal, agent, scouts }) => {
    if (agent !== 'pi' && !turn && !journal && !scouts.length && !unattributed) return [rel, '']
    const usage = turn ? turn.usage : journal?.usage
    const counts = SEAT_TOKENS.map((key) => usage?.[key])
    const measured = scouts.filter((usage) => SCOUT_TOKENS.every((key) => measuredToken(usage?.[key])))
    const scoutCounts = SCOUT_TOKENS.map((key) => measured.reduce((sum, usage) => sum + usage[key], 0))
    const coverage = scouts.length ? `${measured.length} of ${scouts.length} scouts measured` : 'no attributable scout usage recorded'
    return [rel, `Seat tokens: ${counts.some(measuredToken) ? tokenText(counts) : 'unmeasured'}${agent === 'pi' || turn?.cost_reason === 'not-reported' ? '; cost unmeasured' : ''}`
      + `\nScout tokens: ${measured.length ? tokenText(scoutCounts) : 'unmeasured'} (${coverage}${unattributed ? '; attribution incomplete' : ''}${journalIncomplete ? '; journal incomplete' : ''})`]
  }))
}

export function showLane({ lane, role, json = false, deps = {} }) {
  const d = { ...defaultDeps(), ...deps }
  if (typeof lane !== 'string' || !LANE.test(lane)) throw new ShowRefusal(`${JSON.stringify(lane)} is not a lane name: lowercase letters, digits and -`)
  if (json && role === undefined) throw new ShowRefusal('--json needs a role')
  if (role !== undefined && !ROLE.test(role)) throw new ShowRefusal(`${JSON.stringify(role)} is not a role name`)

  // Only a missing path is absence; a denied or interrupted read must not turn into "no such lane".
  const attempt = (path, read) => {
    try { return read(path) } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw new ShowRefusal(`cannot read ${path}: ${error?.code ?? error?.message}`)
    }
  }
  const stat = (path) => attempt(path, d.statSync)
  // shortcut: whole-session buffering, including listing for usage; stream frames if recordings outgrow CLI memory
  const text = (path) => attempt(path, (file) => d.readFileSync(file, 'utf8'))

  const laneDir = join(d.crewRoot, `dt-${lane}`)
  let crewDir = null, archived = false
  const liveStat = stat(join(laneDir, lane))
  if (liveStat) {
    if (!liveStat.isDirectory()) throw new ShowRefusal(`lane ${lane}: ${join(laneDir, lane)} is not a directory`)
    crewDir = join(laneDir, lane)
  } else {
    const archives = (attempt(laneDir, d.readdirSync) ?? []).filter((name) => name.startsWith(`${lane}.archive-`)).sort().reverse()
    crewDir = archives.map((name) => join(laneDir, name)).find((path) => stat(path)?.isDirectory()) ?? null
    archived = crewDir !== null
  }
  const archiveRoot = d.archiveRoot ?? join(dirname(d.crewRoot), '.crew-journal-archive')
  const source = createLeanSource({ crewRoot: d.crewRoot, archiveRoot })
  if (!crewDir) {
    const found = source.resolveLane(lane)
    crewDir = found?.dir ?? null
    archived = found?.archived ?? false
  }
  if (!crewDir) throw new ShowRefusal(`unknown lane ${lane}: no crew directory ${join(laneDir, lane)}, no ${lane}.archive-* beside it, and none in ${archiveRoot}`)

  const crewPath = join(crewDir, 'crew.json')
  const crewText = text(crewPath)
  if (crewText === null) throw new ShowRefusal(`lane ${lane}: ${crewPath} is missing`)
  let members
  try { members = JSON.parse(crewText).members } catch (error) { throw new ShowRefusal(`lane ${lane}: ${crewPath} is not valid JSON (${error.message})`) }
  if (!isObject(members)) throw new ShowRefusal(`lane ${lane}: ${crewPath} has no members object`)
  let seats = Object.entries(members)
  if (seats.length === 0) throw new ShowRefusal(`lane ${lane}: ${crewPath} lists no members`)
  for (const [name, member] of seats) {
    if (!ROLE.test(name)) throw new ShowRefusal(`lane ${lane}: ${crewPath} names unsafe member ${JSON.stringify(name)}`)
    if (!isObject(member)) throw new ShowRefusal(`lane ${lane}: member ${name} in ${crewPath} is not an object`)
  }
  const taskDir = join(crewDir, 'task'), journalPath = join(taskDir, 'journal.jsonl')
  const journal = text(journalPath)
  const read = source.readJournalRows({ dir: crewDir }, journal ?? '')
  const { rows, skipped_malformed, skipped_line_numbers } = read
  const journalIncomplete = journal === null || skipped_malformed > 0
  const leanRoles = rows.some((row) => row.event === 'tier-raised')
    ? (attempt(join(crewDir, 'task', 'lean'), (path) => d.readdirSync(path, { withFileTypes: true })) ?? []).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : []
  members = deriveMembers({ members, rows, leanRoles }).members
  seats = Object.entries(members)
  if (role !== undefined && !Object.hasOwn(members, role)) throw new ShowRefusal(`lane ${lane} has no role ${role}; it has ${seats.map(([name]) => name).join(', ')}`)

  const sessionsOf = (name, transport) => {
    if (transport === 'lean-acp') {
      const turn = new RegExp(`^([A-Za-z0-9._-]+\\.${name}\\.([0-9]+))(\\.repair)?(\\.rerun)?(?:\\.retry-([1-9][0-9]*))?\\.jsonl$`)
      const turns = (attempt(join(crewDir, 'task', 'lean', name), d.readdirSync) ?? []).flatMap((file) => {
        const match = file.match(turn)
        return match ? [[Number(match[2]), (match[3] ? 2 : 0) + (match[4] ? 1 : 0), Number(match[5] ?? 0), file, match[1]]] : []
      }).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0))
      return { files: turns.map(([, , , file, id]) => ({ file, id, rel: `task/lean/${name}/${file}` })), reason: 'no session file recorded' }
    }
    return { files: [], reason: `no session file: transport ${transport} records none this reads` }
  }
  const seatOf = (name) => {
    const member = members[name]
    const field = (key) => (typeof member[key] === 'string' && member[key] !== '' ? member[key] : 'unknown')
    return { agent: field('agent'), model: field('model'), transport: field('transport') }
  }

  if (role === undefined) {
    const { last: current, reason, stop } = journalState(rows)
    const contained = (path, encoding) => {
      // A missing file also fails within(); lstatSync then throws ENOENT.
      if (!within(crewDir, path) && lstatSync(path)) throw new Error('resolves outside the lane')
      return d.readFileSync(path, encoding)
    }
    const died = !archived && within(crewDir, journalPath) && deadRun({ rows, taskDir, alive: d.alive, readFileSync: contained })
    const findings = (stopAt, stopReason) => stoppedFindingsReport({ readFileSync: contained }, { taskDir, rows, stopAt, reason: stopReason,
      skippedLines: skipped_line_numbers.filter((line) => !(line > rows[stopAt]?.line_number)) }).map((line) => `${line}\n`).join('')
    let heading = died ? `Stop reason: run-died\n${findings(rows.length, 'run-died')}\n` : ''
    if (!died && stop) {
      heading = `Stop reason: ${reason || 'unknown'}\n`
      const chain = chainGuidance(rows, current)
      if (chain !== null) heading += `${chain}\n`
      else if (reason === 'seat-escalated' || reason === 'lead-escalated') {
        const missing = 'not recorded'
        heading += `Seat: ${stop.seat ?? missing}\nDecision: ${stop.decision ?? missing}\nSummary: ${stop.summary ?? missing}\nQuestion:\n${stop.question ?? missing}\n`
      } else if (reason === 'lane-overlap' && stop.question !== null) {
        heading += `Question:\n${stop.question}\n`
      } else {
        const facts = stopFacts(current)
        if (!facts.length && current.observation != null) facts.push(`see the observation in journal row ${current.line_number}`)
        if (facts.length) heading += `${facts.join('\n')}\n`
      }
      heading += `${findings(rows.indexOf(current), reason)}\n`
    }
    const mustFixes = sizeHint(read)
    if (mustFixes) heading += `${sizeHintLine(mustFixes)}\n\n`
    if (rows.some(fastCheckTimedOut)) heading += `Warning: ${FAST_CHECK_TIMEOUT_WARNING}\n\n`
    const unlabeled = rows.findLast((row) => row.event === 'wave-label-failed')
    if (unlabeled) heading += `Warning: PR ${unlabeled.pr} label ${unlabeled.label} failed at ${unlabeled.operation}: ${unlabeled.reason}\n\n`
    let board = null
    const boardPath = join(taskDir, 'board.jsonl')
    try {
      // Contain before reading: readLog refuses a link only at the last component. A missing log also fails within(); lstatSync then throws ENOENT.
      board = !within(crewDir, boardPath) && lstatSync(boardPath) ? 'board log unreadable: outside the lane' : boardWarning(readLog(boardPath))
    } catch (error) {
      // Only a missing log is quiet: an unreadable one must not look like no failed attempt.
      if (error?.code !== 'ENOENT') board = `board log unreadable: ${error?.code ?? error?.message}`
    }
    if (board) heading += `Warning: ${board}\n\n`
    const hasSha = (row) => typeof row.checkpoint === 'string' && HEX_OID.test(row.checkpoint)
    const captures = rows.filter((row) => (row.event === 'verdict' && row.status === 'stopped' && Object.hasOwn(row, 'checkpoint'))
      || (row.event === 'closeout-checkpoint' && hasSha(row)))
    const last = captures.findLast(hasSha)
    const checkpoint = captures.length === 0 ? '' : `${archived ? 'historical checkpoint' : 'checkpoint'} ${checkpointRef(lane)}`
      + `${last ? ` (last recorded: ${last.checkpoint})` : ' (no SHA recorded)'}`
      + `${captures.at(-1).checkpoint === null ? '; latest capture failed' : ''}\n`
    return heading + checkpoint + seats.map(([name]) => {
      const { agent, model, transport } = seatOf(name)
      const { files, reason } = sessionsOf(name, transport)
      const sessions = files.map((file) => {
        const path = join(crewDir, file.rel)
        let events = []
        // A broken recording does not hide the rest of the inventory.
        try { if (within(crewDir, path)) events = sessionEvents({ ...file, raw: text(path) ?? '' }) } catch {}
        return { ...file, events }
      })
      const measurements = turnMeasurements(sessions, rows, lane, name, agent, journalIncomplete)
      return `${name}  ${agent}  ${model}  ${transport}\n${files.length ? files.map(({ rel }) => {
        const usage = measurements.get(rel)
        return `  ${rel}\n${usage ? usage.replace(/^/gm, '    ') + '\n' : ''}`
      }).join('') : `  ${reason}\n`}`
    }).join('')
  }

  const { agent, transport } = seatOf(role)
  const { files, reason } = sessionsOf(role, transport)
  if (files.length === 0) throw new ShowRefusal(`lane ${lane} role ${role} has no session: ${reason}`)
  const streams = files.map((file) => {
    const raw = text(join(crewDir, file.rel))
    if (raw === null) throw new ShowRefusal(`lane ${lane} role ${role}: ${file.rel} disappeared while reading`)
    return { ...file, raw }
  })
  if (streams.every((session) => session.raw.trim() === '')) throw new ShowRefusal(`lane ${lane} role ${role} recorded no events: ${streams.map((session) => session.rel).join(', ')} is empty`)
  if (json) return streams.map((session) => session.raw).join('')
  const sessions = streams.map((session) => ({ ...session, events: sessionEvents(session) }))
  const measurements = turnMeasurements(sessions, rows, lane, role, agent, journalIncomplete)
  return sessions.map(({ rel, events }) => {
    const usage = measurements.get(rel)
    return `=== ${rel} ===\n${usage ? `${usage}\n\n` : ''}${(events.length ? renderAcp(events) : ['no recorded events']).join('\n\n')}\n`
  }).join('\n')
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const flags = argv.filter((arg) => arg.startsWith('-'))
  const [lane, role, ...extra] = argv.filter((arg) => !arg.startsWith('-'))
  const asJson = flags.length === 1 && flags[0] === '--json'
  if (lane === undefined || extra.length > 0 || (flags.length > 0 && !asJson) || (asJson && role === undefined)) {
    d.stderr('usage: crew show <lane> [<role>] [--json]\n')
    return 2
  }
  try {
    d.stdout(showLane({ lane, role, json: asJson, deps }))
    return 0
  } catch (error) {
    if (!(error instanceof ShowRefusal)) throw error
    d.stderr(`crew show: ${error.message.replace(/\p{Cc}+/gu, ' ')}\n`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
