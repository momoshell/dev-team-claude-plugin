// Pure presentation for lean lanes (ADR-052). Stage boundaries and checks carry timestamps;
// unrecorded values remain absent with their reason.
import { leanStatus } from './fleet.js'
import { formatLaneDuration, formatLeanDuration, leanTime } from './timeline.js'

const parts = (...values) => values.filter((value) => value != null && value !== '').map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' · ')
const progressDetail = (row) => parts(row.id, row.progressTurns != null ? `${row.progressTurns} progress turns` : null) || 'progress not recorded'

function stageEndDetail({ outcome }) {
  if (typeof outcome?.status === 'string' && outcome.status.trim()) return outcome.status
  if (typeof outcome?.code === 'number') return `exit ${outcome.code}`
  if (outcome?.halt) return parts(outcome.halt.status || 'stopped', outcome.halt.reason)
  if (outcome?.held) return parts('held', outcome.held.reason)
  if (outcome?.envelope) return typeof outcome.envelope.status === 'string' && outcome.envelope.status.trim() ? parts(outcome.envelope.role, outcome.envelope.status) : 'envelope records no status'
  if (outcome?.threw) return parts('threw', outcome.threw.message)
  return outcome == null ? 'outcome not recorded' : 'outcome records no status'
}

function prDetail(row) {
  let detail = row.pr?.url ?? (row.pr?.number != null ? `#${row.pr.number}` : 'pull request not recorded')
  if (row.actor === 'operator') detail += ' · recorded by operator · hand-finished'
  return detail
}

export const leanOverlapDetail = (row) => parts(row.choice, Array.isArray(row.mergeOrder) && row.mergeOrder.length ? `merge order: ${row.mergeOrder.join(' → ')}` : row.choice === 'accept' ? 'merge order not recorded' : null) || 'overlap decision not recorded'

const namedDetails = new Map([
  ['claude_compaction', (row) => parts(row.claude_compaction?.role, row.claude_compaction?.turn_id)],
  ['scout_nudge', (row) => parts(row.role, row.scout_nudge?.reads != null ? `${row.scout_nudge.reads} reads` : null, row.scout_nudge?.directories != null ? `${row.scout_nudge.directories} directories` : null)],
  ['subagent_usage', (row) => parts(row.role, row.subagent_usage?.agent, row.subagent_usage?.outcome)],
])
const eventDetails = new Map([
  ['envelope', (row) => parts(row.role, row.parsed?.status, ...(Array.isArray(row.defects) ? row.defects : []), row.error?.message ?? row.error) || 'envelope details not recorded'],
  ['seat-turn', (row) => parts(row.role, row.model, row.seconds != null ? `${row.seconds}s` : null, row.tool_calls != null ? `${row.tool_calls} tool calls` : null, row.stop_reason, row.status, row.usage?.totalTokens != null ? `${row.usage.totalTokens} tokens` : row.unmeasured?.usage ?? 'usage not recorded')],
  ['builder-continue', progressDetail],
  ['lead-bound-refund', progressDetail],
  ['tier-raised', (row) => parts(row.from, row.to, row.reason) || 'tier change not recorded'],
  ['roster', (row) => parts(row.tier, ...Object.keys(row.seats ?? {})) || 'roster not recorded'],
  ['commit', (row) => parts(row.head) || 'head not recorded'],
  ['finish-ready', (row) => parts(row.status, row.head) || 'finish details not recorded'],
  ['finish-decision', (row) => parts(row.choice) || 'choice not recorded'],
  ['memory-empty', (row) => parts(row.role, row.reason) || 'memory reason not recorded'],
  ['lane-overlap-decision', leanOverlapDetail],
  ['pre-check-base-move', (row) => parts(row.from && `from ${row.from}`, row.onto && `onto ${row.onto}`, row.review && `review: ${row.review}`, typeof row.counted === 'boolean' ? (row.counted ? 'counted' : 'not counted') : null) || 'base move details not recorded'],
  ['recheck-scope', (row) => parts(row.scope && `scope: ${row.scope}`, row.review && `review: ${row.review}`, row.suite && `suite: ${row.suite}`, row.reason) || 'recheck scope not recorded'],
  ['review-reused', (row) => parts(row.role, row.tree && `tree: ${row.tree}`, row.verdict) || 'reused review details not recorded'],
  ['lead-rulings', (row) => Array.isArray(row.rulings) && !row.rulings.length ? 'rulings cleared' : parts(...(Array.isArray(row.rulings) ? row.rulings.map((ruling) => parts(ruling?.id, ruling?.summary)) : [])) || 'lead rulings not recorded'],
  ['worktree-setup', (row) => parts(row.command, row.status, row.reason) || 'worktree setup details not recorded'],
  ['loop-result', (row) => parts(row.status, row.reason) || 'loop result not recorded'],
  ['run-end-command', (row) => parts(row.ending, row.status, row.reason, Number.isFinite(row.code) ? `exit ${row.code}` : null, row.signal, typeof row.timedOut === 'boolean' ? (row.timedOut ? 'timed out' : 'did not time out') : null) || 'run-end command outcome not recorded'],
  ['finish-uncommit', (row) => parts(row.head && `head: ${row.head}`, row.onto && `onto ${row.onto}`, row.committed && `committed: ${row.committed}`) || 'uncommit details not recorded'],
  ['check', (row) => row.check === 'base-ci' ? `base-ci: ${parts(row.state ?? 'Outcome not recorded', row.reason)}` : `${row.check ?? 'check'}: ${leanCheckStatus(row).label}`],
  ['stage-end', stageEndDetail],
  ['verdict', (row) => parts(row.status, row.verdict, row.reason, row.observation) || 'verdict fields not recorded'],
  ['pr', prDetail],
])

// Journal rows → recorded-order lines. No time is read or invented.
function journalLines(rows = []) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const stage = row.stage ?? '—'
    const named = !row.event ? Object.keys(row).find((key) => key.startsWith('advisor_') || namedDetails.has(key)) : null
    const event = row.event ?? named ?? 'unknown'
    const detail = named ? namedDetails.get(named)?.(row) ?? row.role ?? '' : eventDetails.get(event)?.(row) ?? ''
    return { index: row.index, event, stage, detail }
  })
}

export function leanLatestStage(run = {}) {
  return run.open_stages?.length ? run.open_stages.join(' · ') : run.latest_stage ?? null
}

export function leanView(run = {}, journal = null) {
  const stage = leanLatestStage(run)
  return {
    lane: run.goal ?? null, status: leanStatus(run), stage,
    stageReason: stage ? null : 'no stage recorded',
    seats: Array.isArray(run.seats) ? run.seats : [],
    lines: journalLines(journal?.rows),
    pr: run.pr ?? null,
    pending: Object.entries(run.pending ?? {}).map(([field, reason]) => ({ field, reason })),
  }
}

const displayName = value => typeof value === 'string' && value ? value.replaceAll(/[_-]/g, ' ') : 'Not recorded'
export function leanStageStatus(value) {
  if (value==='green') return {label:'Checks passed',tone:'ok'}
  if (value==='red') return {label:'Checks failed',tone:'fail'}
  if (value==='done') return {label:'Stage ended',tone:'ok'}
  if (['ok','pass','passed','done','completed','success','reviewed'].includes(value)) return { label: displayName(value), tone:'ok' }
  if (['failed','fail','error'].includes(value)) return { label:displayName(value),tone:'fail' }
  if (['stopped','blocked','escalated','changes-needed'].includes(value)) return {label:displayName(value),tone:'attention'}
  if (value==='escalate') return {label:'Escalated',tone:'attention'}
  if (value==='bounce') return {label:'Bounced',tone:'attention'}
  if (value==='accept') return {label:'Accepted',tone:'ok'}
  if (value==='held') return {label:'Held',tone:'attention'}
  if (value==='insufficient') return {label:'Insufficient',tone:'attention'}
  if (value==='unmeasured') return {label:'Unmeasured',tone:'quiet'}
  if (value==='unknown') return {label:'Outcome unknown',tone:'quiet'}
  if (value==='running') return {label:'No stage-end record',tone:'quiet'}
  if (value==='skipped') return {label:'Skipped',tone:'quiet'}
  return {label:value ? displayName(value) : 'Outcome not recorded',tone:'quiet'}
}
const bookkeeping = new Set(['build-paths', 'review-paths', 'suite-stage', 'checked-tree', 'check-base', 'paths', 'base-paths', 'base-commit', 'uncommit', 'publish-paths', 'base-unstage', 'publish-unstage', 'fetch'])

// The sessions read could not open the lane journal, so the run carries no phases. That is unknown, not empty.
export const leanRunJournalNotice = (run) => run?.journal_error ? `The task list could not read the journal: ${run.journal_error}. Use Refresh now.` : ''

export const leanRunActive = (run) => run.running && run.process_alive !== false && !run.archived
export const leanPhaseOpen = (phase) => phase.recorded_end === false || (phase.recorded_end == null && phase.status === 'running')
export const leanOpenPhases = (run) => leanRunActive(run) ? (run.phases ?? []).filter((phase) => leanPhaseOpen(phase)
  && (run.open_phase_ids ? run.open_phase_ids.includes(phase.id) : run.open_stages?.includes(phase.name))) : []

export function leanPhaseTiming(run, phase, nowMs, stop) {
  const open = leanPhaseOpen(phase)
  const running = open && !stop && leanRunActive(run) && (run.open_phase_ids ? run.open_phase_ids.includes(phase.id) : phase.status === 'running')
  const start = leanTime(phase.started_at), end = open ? (running ? leanTime(nowMs) : null) : leanTime(phase.ended_at)
  const ms = start != null && end != null && end >= start ? end - start : null
  const state = !open ? leanStageStatus(phase.status) : running ? { label: 'Running', tone: 'busy' } : { label: 'Stopped', tone: 'attention' }
  return { start, end: ms == null ? null : end, ms, running, open, state, duration: formatLaneDuration(ms) ?? 'not recorded', exact: formatLeanDuration(ms) ?? 'not recorded' }
}

export function leanStageSummary(run, journal, { lastMatched, journalError, journalLoading, settledMismatch, nowMs } = {}) {
  const phases = Array.isArray(run.phases) ? run.phases : []
  const { rows, stage_evidence: evidence } = journal ?? {}
  // The journal read's own failure wins: its Refresh journal button can clear it. run.journal_error comes from the task list read.
  const fetchError = journalError || journal?.error || (journal?.degraded ? 'incomplete journal response' : '')
  const readError = fetchError || run.journal_error
  // Do not splice decisions or detail from a failed read or a different snapshot into the phase order.
  const matched = !readError && Array.isArray(rows) && rows.length === run.journal_rows && journal.skipped_malformed === run.journal_skipped_malformed
    && Array.isArray(evidence) && evidence.length === phases.length && evidence.every(({ id, index, status, started_at, ended_at }, i) => {
      const phase = phases[i], row = rows[index]
      return id === phase.id && row && row.index === index && row.stage === phase.name && (i === 0 || index > evidence[i - 1].index)
        && status === phase.status && started_at === phase.started_at && ended_at === phase.ended_at
    })
  let notice = null
  // passRows are the rows the returned passes index into. A retained read's rows are never offered as `rows`,
  // which is the current snapshot.
  let retained, passRows
  if (!matched) {
    const cache = lastMatched?.id === run.adw_id ? lastMatched : null
    if (cache?.passes.length) { retained = cache.passes; passRows = cache.rows }
    if (readError || !journalLoading || settledMismatch || !cache) {
      const reason = fetchError ? `Could not read the journal: ${fetchError}`
        : run.journal_error ? leanRunJournalNotice(run)
        : !journal && journalLoading && !settledMismatch ? 'Waiting for the journal.'
        : !Array.isArray(evidence) ? 'The journal has no stage evidence.'
        : 'The run and journal snapshots differ.'
      notice = retained ? `Showing passes from the last matching journal read. ${reason}` : `Pass boundaries unavailable. ${reason}`
    }
  }
  const byRow = new Map()
  // Only crew start's base-ci row names the branch creation commit, before the loop starts.
  const initialBase = matched ? rows.find((row) => row.event === 'run-start' || row.event === 'stage-start'
    || (row.event === 'check' && row.check === 'base-ci'))?.baseCommit : null
  let seenRebase = false, previousOnto = null
  const items = phases.map((phase, index) => {
    const detail = matched ? evidence[index] : null
    const timing = leanPhaseTiming(run, phase, nowMs, detail?.stop)
    const recordedChecks = detail ? (detail.check_indices ?? []).map((i) => rows[i]).filter(Boolean) : phase.checks ?? []
    const checks = recordedChecks.map(leanCheckStatus)
    const failed = checks.some((check) => check.tone === 'fail')
    let rebase = null
    if (phase.name === 'rebase') {
      const result = recordedChecks.findLast((check) => check.check === 'rebase')?.result
      const onto = detail && typeof result?.onto === 'string' && result.onto.trim() ? result.onto : null
      if (result?.status === 'green' && onto && !timing.open && timing.state.tone !== 'fail' && !failed && !detail.stop) {
        // Head is recorded after the rebase, so prefer the creation commit when known.
        // With no creation commit, the issue's rule compares the first onto with head.
        const before = seenRebase ? previousOnto : initialBase || result.head
        rebase = onto === before ? 'already on base' : `rebased onto ${onto.slice(0, 8)}`
      }
      seenRebase = true
      previousOnto = onto
    }
    const reason = detail?.stop ?? phase.reason
    const endRow = detail ? rows[detail.end_index ?? detail.index] : null
    const outcome = endRow?.event === 'stage-end' ? endRow.outcome : null
    // A restart discards the build, then raises the tier (crew/loop.mjs restart).
    const restart = detail && phase.name === 'discard'
      ? rows.slice(detail.index + 1).find((row) => row.event === 'tier-raised' || (row.event === 'stage-start' && row.stage !== 'discard')) : null
    const envelopes = (detail?.envelope_indices ?? []).map((i) => rows[i]?.parsed).filter(Boolean)
    const summaries = [...new Set([...envelopes, outcome?.envelope, outcome?.held?.envelope, outcome?.halt?.observation?.envelope]
      .map((envelope) => envelope?.summary).filter((text) => typeof text === 'string' && text.trim()))]
    const item = { ...timing, index, name: phase.name, status: phase.status, phase, summaries, outcome, recordedChecks,
      // A CI wait that hands off to repair records no status (crew/checks.mjs diagnoseCi): its required checks failed.
      state: outcome?.repair ? { label: ciStops['ci-red'], tone: 'fail' } : { ...timing.state, label: parts(timing.state.label, reason === timing.state.label ? null : reason, rebase) },
      rerun: detail?.rerun, cut: detail?.cut, endIndex: detail?.end_index, openFindingsTurn: detail ? rows[detail.index]?.openFindingsTurn : undefined,
      restart: restart?.event === 'tier-raised' ? restart : undefined,
      hidden: bookkeeping.has(phase.name) && timing.state.tone === 'ok' && timing.ms != null && !failed && !reason
        && !checks.some((check) => check.tone === 'attention' || check.tone === 'quiet') }
    if (detail) byRow.set(detail.index, item)
    return item
  })
  if (!matched) {
    const passes = items.length ? [{ index: -1, label: 'Ungrouped stages', groups: [{ number: 0, label: 'Recorded stages', items }] }] : []
    return { matched, items, passes: retained ?? passes, passRows, notice, readError: Boolean(readError) }
  }

  // A detached return can append stage or stop rows before its parent's decision.
  const decisions = new Map()
  for (const row of rows) {
    if (row.event !== 'finish-decision') continue
    const { choice, launchedAt, index } = row
    const start = choice === 'return' && Number.isSafeInteger(launchedAt) && launchedAt >= 0 && launchedAt <= index ? launchedAt : index
    if (!decisions.has(start)) decisions.set(start, [])
    decisions.get(start).push(row)
  }
  const passes = []
  const startPass = (index, label, decision) => {
    const pass = { index, label, decision, overlaps: [], groups: [{ number: 0, label: 'Before build', items: [] }], end: null }
    passes.push(pass)
    return pass
  }
  let pass = startPass(-1, 'Initial pass'), awaitingCi = null
  const finishGroup = (result) => { pass.groups.at(-1).end = pass.end = result }
  for (const row of rows) {
    for (const decision of decisions.get(row.index) ?? []) {
      pass = startPass(decision.index, parts(`Finish pass ${passes.length}`, decision.choice), decision)
      awaitingCi = null
    }
    // crew finish --rebase starts with checkout rather than a finish-decision row. A run that died records
    // nothing more, so what follows it is a resumed run, even before its parent writes the decision row.
    const rebase = row.event === 'stage-start' && row.stage === 'republish-checkout'
    if (rebase || (pass.end?.writtenLater && ['stage-start', 'finish-ready', 'verdict'].includes(row.event))) {
      pass = startPass(row.index, parts(`Finish pass ${passes.length}`, rebase ? 'rebase' : null))
      awaitingCi = null
    }
    if (row.event === 'lane-overlap-decision') pass.overlaps.push(row)
    if (row.event === 'verdict' && row.status === 'stopped') {
      // A run-died verdict is stamped when the death was found (crew/run-died.mjs), not when the run ended.
      finishGroup({ label: parts('Stopped', row.reason), tone: 'attention', at: row.at, writtenLater: row.reason === 'run-died',
        summary: row.observation?.lead?.summary ?? row.observation?.envelope?.summary ?? row.observation?.question })
      awaitingCi = null
    } else if (row.event === 'finish-ready') {
      finishGroup({ label: 'Ready for an operator', tone: 'attention', at: row.at })
      awaitingCi = null
    } else if (row.event === 'pr' && row.pr && typeof row.pr === 'object' && !Array.isArray(row.pr)) {
      const pr = { label: row.pr.number != null ? `PR #${row.pr.number}` : 'PR recorded', tone: 'ok', at: row.at }
      if (row.awaitingCi === true) awaitingCi = pr
      else {
        const ended = pass.groups.at(-1).end
        // crew record-pr runs whenever the operator gets to it, so its time never ends a round.
        if (row.actor !== 'operator') finishGroup(pr)
        else if (ended?.tone !== 'attention') finishGroup({ ...pr, at: ended?.at, writtenLater: leanTime(ended?.at) == null })
        awaitingCi = null
      }
    } else if (row.event === 'verdict' && row.status === 'done') {
      finishGroup(awaitingCi ? { ...awaitingCi, at: row.at } : { label: 'Done', tone: 'ok', at: row.at })
      awaitingCi = null
    }
    const item = byRow.get(row.index)
    if (!item) continue
    if (leanBuildStage(item.name) && row.event === 'stage-start') pass.groups.push({ number: pass.groups.length, items: [] })
    pass.groups.at(-1).items.push(item)
  }
  return { matched, items, rows, passRows: rows, passes: passes.filter((pass) => pass.index !== -1 || pass.end || items.length || passes.length > 1), notice }
}

export const leanBuildStage = (name) => ['build', 'suite-repair', 'ci-repair'].includes(name)

export const ciStops = Object.freeze({
  'ci-red': 'Required CI checks failed',
  'ci-base-red': 'CI stopped: main fails the same check',
  'ci-timeout': 'CI timed out',
  'ci-unmeasured': 'CI could not be verified',
  'ci-no-required-checks': 'No required CI checks reported',
  'red-after-environment-rerun': 'CI still failed after rerunning failed jobs',
})

export function leanCiLabel(ci) {
  if (ci?.state === 'waiting') return 'Waiting on CI'
  if (ci?.state === 'repair') return `Repairing CI failure, round ${ci.repair_round} of ${ci.max_repairs}`
  if (ci?.state === 'green') return 'CI green'
  if (ci?.state === 'red') return 'CI checks failed'
  return Object.hasOwn(ciStops, ci?.state) ? ciStops[ci.state] : null
}

export function leanCiPresentation(run) {
  const ci = run.ci
  if (!run.running || !ci) return null
  // A repair still carries the failed checks that triggered it.
  if (ci.state === 'repair') {
    const headline = 'repairing CI'
    const detail = `round ${ci.repair_round ?? 'not recorded'} of ${ci.max_repairs ?? 'not recorded'}`
    return { headline, detail, label: `${headline} · ${detail}`, tone: 'busy' }
  }
  const checks = Array.isArray(ci.checks) ? ci.checks : null
  const failed = checks?.find((check) => check.bucket === 'fail')
  if (failed) {
    const name = typeof failed.name === 'string' ? failed.name.trim() : ''
    const href = leanHttpUrl(failed.link)
    return { label: `CI failed: ${name || 'check name not recorded'}`, tone: 'fail', failed: { name, href } }
  }
  if (ci.state === 'waiting') {
    const total = checks?.length
    const passed = checks?.filter((check) => check.bucket === 'pass').length
    const absent = total === 0 ? 'no required checks reported yet' : 'checks not yet measured'
    const headline = 'waiting on CI'
    const detail = total ? `${passed} of ${total} passed` : absent
    return {
      headline,
      detail,
      label: `${headline} · ${detail}`,
      compact: `Waiting on CI · ${total ? `${passed}/${total}` : absent}`,
      tone: 'waiting',
    }
  }
  const label = leanCiLabel(ci)
  return label ? { label, tone: ci.state === 'green' ? 'ok' : ci.state === 'red' ? 'fail' : 'quiet' } : null
}

export function leanHttpUrl(value) {
  try {const url=new URL(value);return ['https:','http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null}catch{return null}
}
export const leanPullRequestUrl = (pr) => leanHttpUrl(pr?.url)
export const leanLabel = (value) => value === 'ci' ? 'CI' : value === 'ci-repair' ? 'CI repair' : displayName(value)

const budget = (value) => Number.isSafeInteger(value) && value > 0

export function leanCheckStatus(check = {}) {
  // A green warm-up carries its status on the row itself and no result (crew/loop.mjs onOutwardWarmup).
  const result=check.result ?? (check.check === 'outward-warmup' && check.status ? { status: check.status } : undefined)
  if(result?.accepted===true){const state=leanStageStatus(result.result?.status);return {label:`Baseline accepted · ${state.label.toLowerCase()}`,tone:state.tone==='fail'?'attention':state.tone}}
  if(result?.accepted===false)return {label:'Baseline rejected',tone:'fail'}
  if (result?.status === 'green' && ['rerun', 'base-comparison'].includes(check.action)) return { label: 'Completed', tone: 'quiet' }
  // The loop writes outward-test only when the named test was not measured; result is just the runner's exit. An
  // older machine sends the row without its reasons, so the check's kind decides.
  if (check.check === 'outward-test') {
    const reasons = [check.measurementReason, check.testReason].filter(Boolean)
    return { label: ['Unmeasured', ...(reasons.length ? reasons : ['reason not recorded'])].join(' · '), tone: 'quiet' }
  }
  const state = result?.status ? leanStageStatus(result.status)
    : Number.isFinite(result?.code) ? { label: `Exit code ${result.code} recorded`, tone: result.code === 0 ? 'quiet' : 'fail' }
      : { label: 'Outcome not recorded', tone: 'quiet' }
  const hasBudget = budget(check.timeoutMs)
  const timedOut = result?.status === 'unmeasured'
    && ((check.check === 'proof' && result.reason === 'proof-timeout') || (check.check === 'fast-check' && result.reason === 'timeout'))
  if (timedOut) state.label += ` · timed out${check.check === 'proof' && hasBudget ? ` (${check.timeoutMs} ms budget)` : ''}`
  if (check.check === 'proof' && budget(check.retryOfTimeoutMs)) {
    state.label += ` · retry after ${check.retryOfTimeoutMs} ms budget · ${hasBudget ? `new budget ${check.timeoutMs} ms` : 'new budget not recorded'}`
  }
  if (check.check === 'fast-check' && check.retry === true) state.label += ' · retry'
  return state
}

export const JOURNAL_PAGE_SIZE = 50
// The journal lines that match, in recorded order and keeping their numbers, one page at a time.
export function leanJournalPage(lines, { query = '', event = '', page = 1 } = {}) {
  const needle = query.trim().toLowerCase()
  const shown = (line) => `${leanLabel(line.event)} ${line.stage === '—' ? '' : leanLabel(line.stage)} ${line.detail ?? ''}`.toLowerCase()
  const matches = lines.filter((line) => (!event || line.event === event) && (!needle || shown(line).includes(needle)))
  const pages = Math.max(1, Math.ceil(matches.length / JOURNAL_PAGE_SIZE))
  const current = Math.min(Math.max(1, page), pages)
  return { events: [...new Set([...lines.map((line) => line.event), ...(event ? [event] : [])])].sort(), total: matches.length, pages, page: current,
    lines: matches.slice((current - 1) * JOURNAL_PAGE_SIZE, current * JOURNAL_PAGE_SIZE) }
}

// Counts for an unreadable journal are unknown, never zero.
export function leanStageCountLabel(run, { long = false } = {}) {
  if (run?.journal_error) return 'not measured'
  const count = Array.isArray(run?.phases) ? run.phases.length : 0
  return long ? `${count} recorded ${count === 1 ? 'stage' : 'stages'}` : `${count} recorded`
}

// The detail journal read decides its own count: a pending read is not zero, a failed one is not measured.
export function leanJournalEventLabel({ lines = 0, loading = false, error = '' } = {}) {
  if (lines) return `${lines} events`
  if (loading) return 'reading'
  return error ? 'not measured' : '0 events'
}
