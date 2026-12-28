import { tokenCell } from './fleet.js'
import { ciStops, leanBuildStage, leanCheckStatus, leanCiLabel, leanLabel, leanOpenPhases, leanOverlapDetail, leanPhaseOpen, leanPhaseTiming, leanRunActive, leanStageStatus } from './lean.js'
import { formatLaneDuration, leanTime } from './timeline.js'

const steps = ['Plan', 'Build', 'Checks', 'Review', 'Final review', 'Pull request', 'CI']
// stage → progress step, heading on the lane page, short words for the task list
const work = {
  plan: ['Plan', 'Planning the change', 'Planning'], replan: ['Plan', 'Revising the plan', 'Revising the plan'],
  build: ['Build', 'Building the change', 'Building'], 'suite-repair': ['Build', 'Fixing the failing project suite', 'Fixing the suite'],
  conflict: ['Build', 'Resolving a rebase conflict', 'Resolving a conflict'], 'ci-repair': ['Build', 'Repairing CI failures', 'Repairing CI'],
  'fast-check': ['Checks', 'Running the fast check', 'Fast check'], 'base-fast-check': ['Checks', 'Checking the base branch', 'Checking the base'],
  proof: ['Checks', 'Testing the change against the old code', 'Proving tests'], suite: ['Checks', 'Running the project suite', 'Running the suite'],
  review: ['Review', 'Reviewing the change', 'Reviewing'], 'second-review': ['Review', 'Reviewing the change with the tech lead', 'Second review'],
  lead: ['Review', 'Deciding how the lane should continue', 'Lead deciding'],
  'outward-review': ['Final review', 'Looking for problems beyond the change', 'Final review'],
  'outward-check': ['Final review', 'Testing the problems the final review reported', 'Testing findings'],
  'outward-rerun': ['Final review', 'Running the saved tests for reported problems', 'Retesting'],
  commit: ['Pull request', 'Recording the change', 'Committing'], publish: ['Pull request', 'Publishing the pull request', 'Publishing'],
  'republish-checkout': ['Pull request', 'Preparing to update the pull request', 'Preparing the update'],
  ci: ['CI', 'Waiting for CI on the pull request', 'Waiting for CI'],
}
const stageWork = (name) => Object.hasOwn(work, name) ? work[name] : ['Checks', `Running ${leanLabel(name)}`]
const stageStarted = (phase) => phase.recorded_start !== false
const timeLabel = (ms) => formatLaneDuration(ms) ?? 'not recorded'
const text = (value) => typeof value === 'string' && value.trim() ? value : null
const age = (at, nowMs) => {
  const start = leanTime(at)
  return start != null && Number.isFinite(nowMs) && nowMs >= start ? nowMs - start : null
}

// A CI stop reason names a CI stop only with the matching CI state; a local suite can stop with
// red-after-environment-rerun too.
const ciStopped = (run) => Object.hasOwn(ciStops, run.reason) && run.ci?.state === run.reason
const laneStopped = (run) => run.status === 'stopped' || run.process_alive === false
// The loop consults the lead from inside another seat's stage (crew/loop.mjs consultLead). A nested
// lead takes the step of the stage it is open inside; only a lone lead stands for itself.
const steering = (open) => open.some(({ name }) => name !== 'lead') ? open.filter(({ name }) => name !== 'lead') : open

function laneState(run, open) {
  if (run.archived) return 'Archived'
  if (laneStopped(run)) return 'Stopped'
  if (run.status === 'ready-for-operator') return 'Ready for operator'
  if (run.status === 'done') return 'Finished'
  if (!leanRunActive(run)) return run.status === 'returned' ? 'Returned' : run.status === 'abandoned' ? 'Abandoned' : 'State not recorded'
  const leading = steering(open)
  return steps.findLast((step) => leading.some(({ name }) => stageWork(name)[0] === step)) ?? 'Between steps'
}

// The phase the lane stopped in: the stage on the stop verdict, or, for a run that died, the last
// stage still open. A stop recorded in the lead belongs to the stage the lead was consulted from.
// A phase merely left pending, such as a check after an unmeasured fast check, is never chosen.
function stopIndex(run, phases, passStart, rows) {
  const inPass = (index) => index >= passStart
  const enclosing = (index) => phases.findLastIndex((phase, i) => i < index && inPass(i) && phase.name !== 'lead' && leanPhaseOpen(phase))
  // Only a stage started in the pass that died counts; an older pass can leave starts open behind it.
  const lastOpen = () => Array.isArray(run.open_phase_ids)
    ? phases.findLastIndex((phase) => phase.name !== 'lead' && run.open_phase_ids.includes(phase.id)) : -1
  // A dead run writes no stop row: it stopped in the stage it left open.
  if (run.reason === 'run-died' || run.process_alive === false) return lastOpen()
  // A CI stop's verdict names no stage; the CI wait it ended is the recorded evidence.
  if (run.status === 'stopped' && ciStopped(run)) return phases.findLastIndex((phase, i) => inPass(i) && phase.name === 'ci')
  if (run.status === 'stopped' && Array.isArray(rows)) {
    // A check stop after its rerun names its stage only in the observation (crew/loop.mjs stopAfterRerun).
    const stop = rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
    const stage = text(stop?.stage) || text(stop?.observation?.stage)
    if (!stage) return -1
    const index = phases.findLastIndex((phase, i) => inPass(i) && phase.name === stage)
    return index >= 0 && stage === 'lead' ? enclosing(index) : index
  }
  return -1
}

export const leanTabState = (run) => laneState(run, leanOpenPhases(run))

const buildRounds = (run) => (run.phases ?? []).filter((phase) => leanBuildStage(phase.name) && stageStarted(phase)).length

// The task list's line: current work, round and how long the step has run. Null leaves the latest stage,
// for a lane that is not running and for one from a machine that recorded no open stages.
export function leanActivityLine(run, nowMs) {
  if (!leanRunActive(run)) return null
  const phase = steering(leanOpenPhases(run)).at(-1)
  if (!phase && (!Array.isArray(run.open_stages) || run.open_stages.length)) return null
  const rounds = buildRounds(run), round = rounds ? `round ${rounds}` : 'no build round yet'
  if (!phase) return `Between steps · ${round}`
  const ms = stageStarted(phase) ? leanPhaseTiming(run, phase, nowMs).ms : null
  return `${work[phase.name]?.[2] ?? stageWork(phase.name)[1]} · ${round} · ${formatLaneDuration(ms) ?? 'step time not recorded'}`
}

const stageDone = (phase) => !leanPhaseOpen(phase) && (leanStageStatus(phase.status).tone === 'ok'
  || (phase.name === 'build' && phase.status === 'skipped'))

function progress(run, open, state, summary) {
  const phases = run.phases ?? []
  const builds = phases.filter((phase) => leanBuildStage(phase.name) && stageStarted(phase))
  const passStart = phases.findLastIndex((phase) => stageStarted(phase) && (leanBuildStage(phase.name) || phase.name === 'republish-checkout'))
  const republishing = phases[passStart]?.name === 'republish-checkout'
  const carriedBuild = republishing ? builds.at(-1) : null
  const current = new Set(steering(open).map(({ name }) => stageWork(name)[0]))
  const latest = new Map()
  for (const [index, phase] of phases.entries()) {
    if (!Object.hasOwn(work, phase.name)) continue
    const [step] = stageWork(phase.name)
    if (index >= passStart || step === 'Plan' || phase === carriedBuild) latest.set(phase.name, { phase, step, index })
  }
  const complete = new Set(), unfinished = new Set()
  for (const { phase, step, index } of latest.values()) {
    const role = phase.name === 'review' ? 'reviewer' : phase.name === 'second-review' ? 'tech-lead' : null
    const endIndex = summary.items[index]?.endIndex
    // A held review released by the lead can record its verdict after the stage ends.
    const done = stageDone(phase) || (role && !leanPhaseOpen(phase) && endIndex != null && summary.rows?.findLast((row) => row.index > endIndex
      && row.event === 'verdict' && row.status === 'reviewed' && (row.role ?? 'reviewer') === role)?.verdict === 'pass')
    if (done) {
      if (!['lead', 'commit', 'republish-checkout', 'outward-check', 'outward-rerun'].includes(phase.name)) complete.add(step)
    } else {
      // A lead consultation is not a review verdict and may be nested in a build.
      if (phase.name !== 'lead') unfinished.add(step)
    }
  }
  for (const step of unfinished) complete.delete(step)
  if (republishing && !latest.has('review') && !latest.has('second-review')) {
    const rows = summary.rows
    const checkout = rows?.findLast((row) => row.event === 'stage-start' && row.stage === 'republish-checkout')
    // A measured disjoint rebase explicitly reuses the earlier review without starting a new one.
    if (checkout && rows.some((row) => row.index > checkout.index && row.event === 'recheck-scope'
      && row.scope === 'measured' && row.review === 'skipped' && row.reason === 'clean-disjoint')) complete.add('Review')
  }
  if (complete.has('Review') && !current.has('Review') && !unfinished.has('Final review')) {
    const earlier = phases.findLastIndex((phase, index) => index < passStart && phase.name === 'outward-review')
    if (earlier >= 0 && stageDone(phases[earlier])) {
      const check = latest.get('outward-check')?.phase ?? phases.slice(earlier + 1, passStart).findLast(({ name }) => name === 'outward-check')
      if (!check || stageDone(check)) complete.add('Final review')
    }
  }
  // The stable PR and CI records can belong to an earlier pass. Only a finished lane can use them as fallback.
  if (run.status === 'done') {
    const publish = latest.get('publish')?.phase, ci = latest.get('ci')?.phase
    if (run.pr && (!publish || !leanPhaseOpen(publish))) complete.add('Pull request')
    if (run.ci?.state === 'green' && (!ci || !leanPhaseOpen(ci))) complete.add('CI')
  }
  const shown = steps.filter((step) => (run.tier !== 'mechanical' || !['Plan', 'Final review'].includes(step))
    && (step !== 'CI' || run.suite_gate === 'ci' || run.ci))
  const stoppedPhase = laneStopped(run) ? phases[stopIndex(run, phases, Math.max(passStart, 0), summary.rows)] : null
  const stoppedStep = stoppedPhase ? stageWork(stoppedPhase.name)[0] : null
  const stopped = stoppedStep && shown.includes(stoppedStep) ? stoppedStep : null
  // In a gap between journaled stages, don't advance to an unobserved next step.
  const focus = stopped ?? (shown.includes(state) ? state : shown.findLast((step) => current.has(step) || complete.has(step)))
  return { round: builds.length || null, position: focus ? shown.indexOf(focus) + 1 : null, name: focus, stopped,
    steps: shown.map((name) => ({ name, current: current.has(name), stopped: name === stopped, done: complete.has(name) && !current.has(name) && name !== stopped })) }
}

function comparison(runs, name, elapsed) {
  const durations = [], lanes = new Set()
  for (const run of runs) for (const phase of run.phases ?? []) {
    if (phase.name !== name || leanPhaseOpen(phase)) continue
    const { ms } = leanPhaseTiming(run, phase)
    if (ms == null) continue
    durations.push(ms)
    lanes.add(run.adw_id)
  }
  const count = durations.length
  const sample = count === lanes.size ? `${count} lanes` : `${count} measurements from ${lanes.size} lanes`
  if (count < 5) return { typical: `Too few lanes to compare (${count === lanes.size ? count : sample})` }
  durations.sort((a, b) => a - b)
  const median = (durations[Math.floor((count - 1) / 2)] + durations[Math.floor(count / 2)]) / 2
  return { typical: `Usually about ${timeLabel(median)} (median of ${sample})`, longer: elapsed != null && elapsed > 2 * median }
}

const verdicts = {
  reproduced: { label: 'Confirmed', mark: '!', tone: 'attention' },
  refuted: { label: 'Ruled out', mark: '✓', tone: 'ok' },
  unverified: { label: "Couldn't confirm", mark: '?', tone: 'quiet' },
}
const verdictState = (value) => Object.hasOwn(verdicts, value) ? verdicts[value] : verdicts.unverified
const notTested = { label: 'Not tested', mark: '–', tone: 'quiet' }
const awaitingVerification = { label: 'Reported, awaiting verification', mark: '…', tone: 'quiet' }
const unusableReport = { label: 'Report not usable', mark: '?', tone: 'quiet' }
const list = (value) => Array.isArray(value) ? value : []

function outwardEvidence(rows, limit, before = rows.length) {
  if (!Number.isSafeInteger(limit) || limit < 0) return null
  let report, reportId, checks, available = limit
  const issued = new Set(), interim = new Map()
  for (let i = 0; i < before; i++) {
    const row = rows[i]
    if (row.event === 'envelope' && row.outwardReview === true) {
      report = row.report; reportId = row.id; checks = null
      interim.clear(); available = Math.max(0, limit - issued.size)
    }
    if (['envelope', 'seat-turn'].includes(row.event) && row.outwardCheck === true && text(row.id)) {
      if (!issued.has(row.id) || interim.has(row.id)) interim.set(row.id, row)
      issued.add(row.id)
    }
    if (row.event === 'stage-end' && ['outward-check', 'outward-rerun'].includes(row.stage) && Array.isArray(row.outcome?.checks)) {
      const end = row.outcome
      if (reportId && end.outwardId === reportId) checks = end.checks
      for (const check of end.checks) if (!check?.answer && text(check?.turnId)) issued.add(check.turnId)
    }
    // Builder answers arrive on the batch's build stage and are no capped checker attempt.
    const answered = row.event === 'stage-end' && leanBuildStage(row.stage) && row.outcome?.outward
    if (reportId && answered?.outwardId === reportId && Array.isArray(answered.checks)) checks = answered.checks
  }
  if (!Array.isArray(report?.items) || report.items.some((item) => !text(item?.summary))) return null
  let doc = 0, nonDoc = 0
  const points = report.items.map((item) => item.kind === 'docs'
    ? { item, docId: list(report.docsIds)[doc++] }
    : { item, check: checks?.[nonDoc], slot: nonDoc++ })
  const total = checks?.some((check) => check?.answer) ? 0 : Math.min(nonDoc, available)
  const attempts = [...interim.values()].slice(0, total)
  // Interim reports precede scratch verification; only the stage-end checks are results.
  const tested = checks ? Math.min(total, new Set(checks.map((check) => check?.turnId).filter(text)).size) : null
  const results = points.flatMap(({ item, slot, check }) => {
    if (slot == null || check?.answer) return []
    if (check?.reason === 'over-limit' || (!checks && slot >= total)) return [{ summary: item.summary, ...notTested, slot }]
    if (!check) return []
    return [{ summary: item.summary, ...verdictState(check.verdict), detail: check.reason, slot }]
  })
  const reported = checks ? 0 : attempts.length
  return { points, checks, total, tested, reported, results, attempts: checks ? [] : attempts.map((row) =>
    row.error || row.turnError || row.defects?.length ? unusableReport : awaitingVerification),
    confirmed: results.filter(({ label }) => label === 'Confirmed').length,
    meter: Array.from({ length: total }, (_, i) => i < (tested ?? 0) ? 'Tested' : i < reported ? 'Reported' : i === (tested ?? reported) ? 'Next' : 'Pending') }
}

// A builder's test resolves its item only when it was measured red before the fix and green after it.
const passedCheck = (check) => check?.repro?.rerun?.state === 'green' && (!check.answer || check.repro.initial?.state === 'red')
// A builder's saved test is held to that rule; a left or untested answer has none. A check seat's repro is held to its rerun.
const rerunNotPassed = (check) => check?.answer ? check.answer === 'fixed' && !passedCheck(check) : Boolean(check?.repro?.rerun) && check.repro.rerun.state !== 'green'
// The pre-fix run is reported first: only a test that was red there can be still failing.
const answerLabel = ({ answer, repro }) => answer === 'left' ? 'Left' : answer === 'untested' ? 'Fixed without a test'
  : repro?.initial?.state === 'green' ? 'Not reproduced' : repro?.initial?.state === null ? 'Not measured before the fix'
    : repro?.rerun?.state === 'red' ? 'Still failing' : 'Fixed, not measured'
const failedReruns = (outward) => list(outward?.points).flatMap(({ item, slot, check }) => {
  if (!rerunNotPassed(check)) return []
  const { initial, rerun } = check.repro
  const redBefore = !check.answer || initial?.state === 'red'
  return [{ slot, summary: item.summary,
    label: !redBefore ? answerLabel(check) : rerun?.state === 'red' ? 'Still failing' : 'Rerun not measured',
    tone: redBefore && rerun?.state === 'red' ? 'fail' : 'quiet', detail: initial?.state === null ? initial.reason : rerun?.reason }]
})

// The tree of the commit the latest finish report or PR describes; null before either is recorded.
function publication(rows) {
  let rebased, published, head = null
  for (const row of rows) {
    if (row.event === 'stage-end' && row.stage === 'rebase' && row.outcome?.status === 'green') rebased = row.outcome.head
    else if (row.event === 'stage-end' && row.stage === 'publish') published = row.outcome?.head
    else if (row.event === 'finish-ready') head = row.head
    else if (row.event === 'pr') head = row.head ?? head ?? published ?? rebased
    else if (row.event === 'check' && row.check === 'push' && row.result?.status === 'green') head = row.result.head
  }
  if (head === null) return null
  const reading = rows.findLast((row) => row.event === 'check' && row.check === 'outward-published-tree' && head && row.head === head)
  return { tree: reading?.result?.status === 'green' ? text(reading.result.stdout)?.trim() : undefined }
}
// A rerun that names its tree counts for a publication only when that commit's tree was read and matches.
const stalePass = (check, latest) => !latest || !passedCheck(check) || check.repro.rerun.tree === undefined || check.repro.rerun.tree === latest.tree ? null
  : latest.tree ? 'Passed on an earlier tree' : 'Published tree not measured'

function journalNotes(rows, limit, before = rows.length) {
  const reviews = new Map(), findings = new Map(), blockers = new Map(), closedDocs = new Set()
  let measured = false, builder = [], recordedPr, fixing = false
  for (let i = 0; i < before; i++) {
    const row = rows[i]
    const reviewStage = row.stage === 'review' ? 'reviewer' : row.stage === 'second-review' ? 'tech-lead' : null
    if (row.event === 'stage-start') {
      if (reviewStage) reviews.delete(reviewStage)
      if (['republish-checkout', 'base-paths', 'publish'].includes(row.stage)) reviews.clear()
      if (row.stage === 'republish-checkout') fixing = true
    }
    if (row.event === 'envelope' && row.outwardReview === true) closedDocs.clear()
    if (row.event === 'stage-end' && reviewStage && !row.outcome?.reused && !row.outcome?.halt && row.outcome?.envelope?.status === 'done') {
      reviews.set(reviewStage, row.outcome.envelope.details)
    }
    if (row.event === 'stage-end' && leanBuildStage(row.stage) && row.outcome?.envelope?.status === 'done') {
      const notes = text(row.outcome.envelope.details?.notes)
      measured = true
      if (row.outcome.openFindingsFix || fixing) { if (notes) builder.push(notes) }
      else if (!recordedPr) builder = notes ? [notes] : []
    }
    if (row.event === 'finish-ready') {
      measured = true
      const recorded = text(row.builderNotes?.text)
      if (recorded) builder = [recorded]
    }
    if (row.event === 'pr') recordedPr = row
    const reused = row.event === 'review-reused' && row.role === 'tech-lead' && row.verdict === 'pass' && Array.isArray(row.findings)
    if (!reused && !(row.event === 'verdict' && row.status === 'reviewed')) continue
    const role = row.role ?? 'reviewer', review = reviews.get(role)
    if (!['reviewer', 'tech-lead'].includes(role)) continue
    if (!reused) {
      reviews.delete(role)
      blockers.delete(role)
      measured = true
      if (review?.verdict === row.verdict && JSON.stringify(review.findings) === JSON.stringify(row.findings ?? [])) {
        for (const closure of list(review.closed)) if (text(closure?.id)) {
          findings.delete(`${role}:${closure.id}`)
          if (role === 'reviewer' && text(closure.evidence)) closedDocs.add(closure.id)
        }
      }
      for (const [key, note] of findings) if (note.role === role && note.severity === 'consider') findings.delete(key)
    }
    for (const finding of list(row.findings)) if (text(finding?.id) && text(finding.summary)) {
      if (['consider', 'should-fix'].includes(finding.severity)) findings.set(`${role}:${finding.id}`, { ...finding, role })
      if (row.verdict === 'changes-needed' && finding.severity === 'must-fix') blockers.set(role, [...(blockers.get(role) ?? []), finding.summary])
    }
  }
  const outward = outwardEvidence(rows, limit, before)
  const latest = publication(rows.slice(0, before))
  // The batch starting at `before` owes every non-doc item, whatever a check seat had found.
  const owesAnswers = rows[before]?.owesAnswers === true
  const outwardNotes = outward?.points.filter(({ docId, check }) => docId ? !closedDocs.has(docId)
    : owesAnswers || (check?.verdict !== 'refuted' && (!passedCheck(check) || stalePass(check, latest) !== null))) ?? []
  return { measured: measured || outward != null, blockers: [...blockers.values()].flat(),
    openFixes: [...[...findings.values()].filter(({ severity }) => severity === 'should-fix').map(({ summary }) => summary),
      ...outwardNotes.filter(({ docId, check }) => docId || owesAnswers || (check?.verdict === 'reproduced' && text(check.repro?.writer) && !check.repro.rerun)).map(({ item }) => item.summary)],
    notes: [...[...findings.values()].map(({ role, summary }) => ({ label: leanLabel(role), summary })),
      ...outwardNotes.map(({ item, docId, check }) => ({ label: `Final review · ${docId ? 'Docs' : stalePass(check, latest) ?? (check?.answer ? answerLabel(check) : check?.reason === 'over-limit' ? 'Not tested' : check ? verdictState(check.verdict).label : 'Result not recorded')}`,
        summary: check?.answer === 'left' ? `${item.summary} (left: ${check.reason}; ${check.citation})` : item.summary })),
      ...builder.map((summary) => ({ label: 'Builder', summary }))] }
}

// The loop consults the lead (consultLead) and restarts a mechanical build (restart) from inside another stage
// (crew/loop.mjs). What was settled there is not how the round ended: what that stage and the round did next is.
const nestable = (name) => name === 'lead' || name === 'discard'
const settledInside = (item, items) => nestable(item.name)
  && items.some((other) => !nestable(other.name) && other.index < item.index && (other.open || other.end > (item.start ?? Infinity)))

const restartCauses = {
  'protected-path': 'The mechanical build touched a protected path, so it was discarded',
  'builder-insufficient': 'The mechanical builder could not finish, so its build was discarded',
  'lead-bounce-planner': 'The lead sent the mechanical build back to planning, so it was discarded',
}
// Only a restart runs a discard stage, so a tier raise alone is not one.
function restarted(discards) {
  const row = discards.findLast((item) => item.restart)?.restart
  const cause = !row ? 'The build was discarded and the lane restarted'
    : Object.hasOwn(restartCauses, row.reason) ? restartCauses[row.reason] : `The build was discarded: ${row.reason ?? 'reason not recorded'}`
  const paths = list(row?.paths).join(', ')
  return { state: { label: row?.to ? `Restarted as ${row.to}` : 'Restarted', tone: 'attention' }, reason: paths ? `${cause} (${paths})` : cause }
}

// A round's badge and reason come from one place, so the two cannot disagree: a recorded end, then a recorded
// hand-off to the next build, then the last stage that did not pass. Stages that all passed do not say how a round
// ended, so Done needs the build a plan was for. A round that simply succeeded has no reason.
// `current` is the newest group of the newest pass, from a matched read. `next` is the group after this one in its pass.
function roundOutcome(all, { terminal, next, running, current, stopReason, built, sentBack }) {
  const items = all.filter((item) => !settledInside(item, all))
  // A stage that failed and passed later in the round did not end it.
  const cause = items.findLast((item, i) => ['fail', 'attention'].includes(item.state.tone)
    && !items.slice(i + 1).some((later) => later.name === item.name && later.state.tone === 'ok'))
  // A check stage has no summary, so its outcome stands in.
  const causeReason = cause && (cause.summaries.at(-1) ?? cause.state.label)
  // A running round has not ended, so it shows the latest of what was said.
  if (running) return { state: { label: 'In progress', tone: 'busy' }, reason: causeReason ?? all.findLast((item) => item.summaries.length)?.summaries.at(-1) ?? null }
  const discards = items.filter((item) => item.name === 'discard')
  const repair = all.findLast((item) => item.outcome?.repair)
  const ended = terminal ? { state: terminal, reason: text(terminal.summary) ?? terminal.label }
    : discards.length && discards.every(({ state }) => state.tone === 'ok') ? restarted(discards)
      : next?.items[0]?.openFindingsTurn ? { state: { label: 'Findings sent back', tone: 'attention' }, reason: 'Open review findings went back to the builder' }
        : repair ? { state: repair.state, reason: repair.state.label }
          // Not running and not ended: the lane stopped here, whatever its stages say.
          : current ? { state: { label: 'Stopped', tone: 'attention' }, reason: stopReason }
            : cause ? { state: cause.state, reason: causeReason }
              : next && sentBack ? { state: { label: 'Sent back to the builder', tone: 'attention' }, reason: null }
                : built && items.length && items.every(({ state }) => state.tone === 'ok') ? { state: { label: 'Done', tone: 'ok' }, reason: null }
                  : { state: { label: 'Outcome not recorded', tone: 'quiet' }, reason: null }
  return ended.state.tone === 'ok' ? { state: ended.state, reason: null } : ended
}

function history(run, summary, nowMs) {
  const out = []
  let round = 0
  const fresh = new Map(summary.items.map((item) => [item.phase.id, item]))
  for (const pass of summary.passes) {
    if (pass.decision) out.push({ key: `decision:${pass.index}`, decision: { at: pass.decision.at, label: leanLabel(pass.decision.choice) } })
    const groups = summary.matched || pass.index !== -1 || pass.label === 'Initial pass' ? pass.groups : []
    // On the first read the round boundaries from operator decisions aren't known yet.
    if (!groups.length) for (const item of pass.groups.flatMap((group) => group.items)) {
      if (!groups.length || (leanBuildStage(item.name) && stageStarted(item.phase))) groups.push({ number: Number(leanBuildStage(item.name)), items: [] })
      groups.at(-1).items.push(item)
    }
    for (const [position, group] of groups.entries()) {
      const all = group.items.map((item) => {
        if (summary.matched || !item.open) return item
        const current = fresh.get(item.phase.id)
        if (current) return { ...item, ...current, summaries: item.summaries, rerun: item.rerun, cut: item.cut }
        const timing = leanPhaseTiming(run, item.phase, nowMs)
        return { ...item, ...timing }
      })
      const terminal = group.end
      // A stale or missing read cannot say which group the lane is in now.
      const current = summary.matched && pass === summary.passes.at(-1) && position === groups.length - 1
      const live = current && leanRunActive(run)
      // The newest group shows even with only housekeeping stages so far.
      if ((!all.length || all.every((item) => item.hidden)) && !terminal && !(current && (live || all.length))) continue
      const items = all.filter((item) => !item.hidden).map((item) => {
        if (!batchStage(item.name) || !summary.passRows || item.endIndex == null) return item
        const outward = outwardEvidence(summary.passRows, run.max_outward_checks, item.endIndex + 1)
        return item.name === 'outward-check' ? { ...item, outward } : { ...item, reruns: failedReruns(outward) }
      })
      const number = group.number ? ++round : null
      const first = all[0]
      const label = number ? `Round ${number}` : all.some(({ name }) => stageWork(name)[0] === 'Plan') ? 'Plan' : pass.label === 'Initial pass' ? 'Before build' : pass.label
      const startValues = all.map((item) => item.start).filter(Number.isFinite)
      const endValues = [...all.map((item) => item.end), terminal?.writtenLater ? null : leanTime(terminal?.at)].filter(Number.isFinite)
      const start = startValues.length ? Math.min(...startValues) : null
      // A live lane is still in its newest group between stages, unless CI has already handed it a repair.
      const running = !terminal && (all.some((item) => item.running) || (live && !all.some((item) => item.outcome?.repair)))
      const last = running && live ? nowMs : endValues.length ? Math.max(...endValues) : null
      const span = start != null && last != null && last >= start ? last - start : null
      const { state, reason } = roundOutcome(all, { terminal, next: groups[position + 1], running, current, stopReason: text(run.reason),
        built: Boolean(groups[position + 1]) && !group.number,
        // Without any read the groups are cut at each build, so two in a row do not show a send-back.
        sentBack: Boolean(group.number) && !(pass.index === -1 && pass.label !== 'Initial pass') })
      // The last stage's end is not the round's end when the lane stopped without recording one.
      const unended = !running && (terminal ? Boolean(terminal.writtenLater) : all.some((item) => item.open) || (current && !leanRunActive(run)))
      out.push({ key: first ? `stage:${first.phase.id}` : `pass:${pass.index}`, items, label, span, duration: timeLabel(span),
        running, state, reason, start, end: unended ? null : last, unended, partial: unended || all.some(({ ms }) => ms == null) })
    }
    // An overlap choice comes after the stop that asked for it. It starts no pass and is not a round.
    for (const row of pass.overlaps ?? []) out.push({ key: `overlap:${row.index}`, decision: { at: row.at, label: `Lane overlap · ${leanOverlapDetail(row)}` } })
  }
  return out.reverse()
}

// Known stages outside the progress steps still belong in one of its columns. Any other name is its own column.
const aside = {
  paths: 'Build', 'build-paths': 'Build', 'conflict-head': 'Build', 'conflict-paths': 'Build',
  'suite-stage': 'Checks', 'checked-tree': 'Checks', 'check-base': 'Checks', 'base-paths': 'Checks', 'base-commit': 'Checks', 'base-unstage': 'Checks', uncommit: 'Checks',
  discard: 'Build', 'review-paths': 'Review',
  rebase: 'Pull request', 'post-rebase-clean': 'Pull request', fetch: 'Pull request', 'publish-paths': 'Pull request', 'publish-unstage': 'Pull request',
}
export const leanColumn = (name) => Object.hasOwn(work, name) ? work[name][0] : Object.hasOwn(aside, name) ? aside[name] : name
export function leanColumns(rows) {
  const present = new Set(rows.flatMap((row) => row.items?.map((item) => leanColumn(item.name)) ?? []))
  return [...steps.filter((step) => present.has(step)).map((step) => ({ key: step, label: step })),
    ...[...present].filter((key) => !steps.includes(key)).map((key) => ({ key, label: leanLabel(key) }))]
}

const batchStage = (name) => name === 'outward-check' || name === 'outward-rerun'
// A final review batch ends 'done' whatever it found. It passes when every finding was ruled out, and a
// rerun after a fix passes when rerunNotPassed holds for none of its checks. Without its recorded checks it has not passed.
const batchPassed = ({ name, outcome }) => !batchStage(name) || Array.isArray(outcome?.checks)
  && outcome.checks.every((check) => name === 'outward-check' ? check?.verdict === 'refuted' : !rerunNotPassed(check))

export const leanCheckPassed = (check) => leanCheckStatus(check).tone === 'ok'
// Neither passed nor failed: a completed baseline comparison or rerun is a step toward a result, and a
// scratch command the loop called off (crew/outward-check.mjs) never had one.
const judged = (check) => leanCheckStatus(check).label !== 'Completed'
  && !(['outward-warmup', 'outward-command'].includes(check.check) && (check.result?.status ?? check.status) === 'cancelled')

// A passed stage: it ended well and every check it recorded did too. The loop counts a skipped required
// check as green (crew/checks.mjs), and a CI repair carries the checks that sent it there, not its own.
export const leanItemPassed = (item) => item.state.tone === 'ok' && batchPassed(item) && item.recordedChecks.filter(judged).every(leanCheckPassed)
  && (item.name === 'ci-repair' || (item.phase.ci_checks ?? []).every((check) => ['pass', 'skipping'].includes(check.bucket)))

// What a history cell says. A stage that ended well with a check that did not is not shown as passed, and an
// ended batch without its recorded checks has no result to judge.
export function leanCellState(item) {
  const { label, tone } = item.state
  if (batchStage(item.name) && !item.open && !Array.isArray(item.outcome?.checks)) return { label: `${label} · result not available`, tone: tone === 'ok' ? 'quiet' : tone }
  return tone === 'ok' && !leanItemPassed(item) ? { label: `${label} · a check did not pass`, tone: 'attention' } : { label, tone }
}

// A cell is one line per step. Steps of one kind that plainly passed fold into one counted line; the panel below
// the grid still lists each of them.
export function leanCellLines(items) {
  const lines = []
  for (const item of items) {
    const passed = leanItemPassed(item), plain = passed && !item.running && !item.rerun && !item.cut
    const same = plain && lines.find((line) => line.plain && line.steps[0].name === item.name)
    if (same) same.steps.push(item)
    else lines.push({ passed, plain, steps: [item] })
  }
  return lines.map(({ passed, plain, steps: folded }) => {
    const [first] = folded, cell = leanCellState(first)
    // The mark already says a stage ended or its checks passed.
    const words = plain ? '' : [...cell.label.split(' · ').filter((word) => !['Checks passed', 'Stage ended'].includes(word)),
      ...(first.rerun ? ['Rerun'] : []), ...(first.cut ? ['Cut'] : [])].join(' · ')
    const times = folded.map(({ ms }) => ms).filter(Number.isFinite)
    const total = folded.length === 1 ? `${first.duration}${first.running && first.ms != null ? ' so far' : ''}`
      : `${timeLabel(times.length ? times.reduce((sum, ms) => sum + ms, 0) : null)}${times.length && times.length < folded.length ? ' (partial)' : ''}`
    return { key: first.phase.id, passed, tone: cell.tone, words: words || null, time: total,
      name: folded.length === 1 ? leanLabel(first.name) : `${leanLabel(first.name)} ×${folded.length}` }
  })
}

const measured = (label, value, detail = null) => ({ label, value: String(value), detail })
const unmeasured = (label, detail) => ({ label, value: null, detail })

const CI_UNMEASURED = ['ci-unmeasured', 'ci-timeout', 'ci-no-required-checks', 'ci-base-red']

// A test that never ran carries a placeholder proven:false (crew/proof.mjs), so only these two reasons are a
// verdict. Even they are none when the base side was never read (crew/loop.mjs baseProofUnmeasured) and the
// build side did not fail.
const PROOF_VERDICTS = ['proof-not-red-on-base', 'proof-not-green']
const proofVerdict = ({ proven, reason, base, build }) => proven ? true
  : !PROOF_VERDICTS.includes(reason) || (base?.state === null && build?.state !== 'red' && ['base-build-unmeasured', 'base-report-malformed'].includes(base.reason)) ? null : false

// The numbers on top of the lane page. A number without evidence is null with the reason, never zero.
export function leanKeyNumbers(run, summary, nowMs) {
  const active = leanRunActive(run)
  const elapsed = active ? age(run.started_at, nowMs) : run.duration_ms
  const total = Number.isFinite(elapsed) ? measured('Total time', timeLabel(elapsed), active ? 'so far' : null)
    : unmeasured('Total time', (active ? run.pending?.started_at : run.pending?.duration_ms) ?? 'start or end not recorded')

  const skipped = run.journal_skipped_malformed
  const broken = run.journal_error ? `The journal could not be read: ${run.journal_error}`
    : skipped > 0 ? `${skipped} malformed journal ${skipped === 1 ? 'row was' : 'rows were'} omitted` : null
  const rounds = broken || !run.phases?.length ? unmeasured('Rounds', broken ?? 'No stage was recorded')
    : measured('Rounds', buildRounds(run), 'build rounds')

  const rows = summary.rows
  const gap = broken ?? (Array.isArray(rows) ? null : summary.readError ? 'The journal could not be read' : 'No matching journal read yet')
  const checks = gap ? [] : rows.filter((row) => row.event === 'check' && row.check !== 'base-ci')
  const proofs = checks.filter((row) => row.check === 'proof')
  const tests = proofs.flatMap((row) => list(row.result?.rows)).filter((test) => typeof test?.proven === 'boolean')
  // The latest verdict per test; a run without one does not overwrite it.
  const latest = new Map()
  for (const test of tests) {
    const key = JSON.stringify([test.file, test.title])
    latest.set(key, proofVerdict(test) ?? latest.get(key) ?? null)
  }
  const results = [...latest.values()]
  const unread = results.filter((verdict) => verdict == null).length
  const why = () => {
    const { reason, base } = tests.findLast((test) => proofVerdict(test) == null) ?? {}
    return text(PROOF_VERDICTS.includes(reason) ? base?.reason : reason) ?? text(proofs.at(-1)?.result?.reason) ?? 'reason not recorded'
  }
  const proven = gap || unread === results.length
    ? unmeasured('Tests proven', gap ?? (!proofs.length ? 'No proof run recorded' : tests.length ? `No test was measured: ${why()}` : `The proof recorded no per-test result: ${why()}`))
    : measured('Tests proven', results.filter(Boolean).length, `of ${latest.size} named${unread ? ` · ${unread} not measured` : ''}`)
  const runs = checks.filter(judged)
  const failed = gap || !runs.length ? unmeasured('Checks not passed', gap ?? 'No check outcome recorded')
    : measured('Checks not passed', runs.filter((row) => !leanCheckPassed(row)).length, `of ${runs.length} check runs`)

  const label = leanCiLabel(run.ci)
  // A stop that could not measure CI names why, not a result.
  const ci = label && !CI_UNMEASURED.includes(run.ci.state) ? measured('CI', label) : unmeasured('CI', label ?? 'No CI result recorded')
  const cell = tokenCell(run)
  const tokens = cell.dashed ? unmeasured('Tokens', cell.text)
    : measured('Tokens', Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(cell.value), cell.turns ?? 'seat turns only')
  const notes = gap ? null : journalNotes(rows, run.max_outward_checks)
  const open = notes?.measured ? measured('Open notes', notes.notes.length) : unmeasured('Open notes', gap ?? 'No build or review result recorded')
  return [total, rounds, proven, failed, ci, tokens, open]
}

const STOP_NEXT = 'Fix the pull request by hand, then run crew closeout after merge.'
const UNNAMED_PR_NEXT = 'The journal records a pull request without its number or link. Check whether the lane was published; crew finish refuses it either way.'
const JOURNAL_PENDING_NEXT = 'The lane journal is not read yet. crew finish is offered once it shows no recorded pull request.'
const JOURNAL_FAILED_NEXT = 'The lane journal could not be read, so whether a pull request was recorded is not verified. Use Refresh journal.'
const JOURNAL_MALFORMED_NEXT = 'The lane journal has a malformed row, and crew finish refuses it (finish-unreadable). Inspect the journal before continuing.'
export function leanLaneNow(run, runs, summary, nowMs) {
  const open = leanOpenPhases(run), state = laneState(run, open)
  const path = progress(run, open, state, summary)
  const active = leanRunActive(run), archived = state === 'Archived'
  const ciRepair = open.some(({ name }) => name === 'ci-repair'), ciWait = open.some(({ name }) => name === 'ci')
  const testingOutward = open.some(({ name }) => name === 'outward-check')
  const decision = state === 'Stopped' || state === 'Ready for operator'
  // crew finish refuses a lane with a recorded PR (finish-published); its fix is by hand on the open PR.
  // Any pr row blocks finish; only a well-formed one gives a link.
  const recordedPr = summary.rows?.findLast((row) => row.event === 'pr' && row.pr && typeof row.pr === 'object' && !Array.isArray(row.pr))?.pr ?? null
  const prMarker = summary.rows?.some((row) => row.event === 'pr') === true
  const published = run.pr != null || prMarker
  // A PR marker can block finish even without a usable PR, so wait until the journal is read.
  // crew finish also refuses a journal with a malformed row.
  const journalRead = Array.isArray(summary.rows), malformed = run.journal_skipped_malformed > 0
  const finishNext = malformed ? JOURNAL_MALFORMED_NEXT : !journalRead ? summary.readError ? JOURNAL_FAILED_NEXT : JOURNAL_PENDING_NEXT
    : 'Use crew finish to choose how to continue.'
  const ciStop = ciStopped(run)
  const manualCi = (decision || archived) && (ciStop || published)
  const chained = decision && run.overlap_chained === true
  const finished = state === 'Finished'
  // Stage times are compared within one machine only.
  const sameMachine = runs.filter((other) => (other.machine ?? null) === (run.machine ?? null))
  const work = open.map((phase) => {
    const timing = leanPhaseTiming(run, phase, nowMs)
    const owner = phase.role ? leanLabel(phase.role) : phase.name === 'suite' ? 'Project suite' : 'Lane runner'
    const model = phase.role ? run.seats?.find(({ role }) => role === phase.role)?.model ?? 'Model not recorded' : null
    return { id: phase.id, heading: stageWork(phase.name)[1], owner, model, duration: timing.duration,
      activity: phase.role ? age(run.activity_by_role?.[phase.role], nowMs) : null, ...comparison(sameMachine, phase.name, timing.ms) }
  })
  const activities = work.map(({ activity }) => activity).filter(Number.isFinite)
  const activity = activities.length ? Math.min(...activities) : null
  const hasCi = path.steps.some(({ name }) => name === 'CI')
  // Ready to merge only when CI passed, or a loop-published lane with no CI gate passed its suite.
  const ready = run.pr && (run.ci?.state === 'green' || (!hasCi && run.pr_actor === 'loop'))
  const quiet = active && activity != null && activity > 600000 && activities.length === work.filter(({ model }) => model != null).length
  const headline = archived ? laneStopped(run) ? 'Archived: the lane was stopped' : run.status === 'done' ? 'Archived: the lane finished' : 'Archived: the lane is closed'
    : chained ? 'Stopped: waiting for the overlapping lanes to merge'
      : decision ? 'Stopped: the lane needs your decision' : finished && ready ? 'Finished: the pull request is ready to merge' : finished && run.pr ? 'Finished: pull request recorded'
    : finished ? 'Finished: no pull request recorded' : ciWait ? 'Waiting for CI on the pull request' : ciRepair ? 'Repairing CI failures'
      : testingOutward ? stageWork('outward-check')[1]
        : work.at(0)?.heading ?? (active ? 'Between recorded steps' : state)
  const next = archived || chained ? null : decision ? manualCi ? prMarker && (run.pr ?? recordedPr) == null ? UNNAMED_PR_NEXT : STOP_NEXT : finishNext
    : finished ? run.pr ? 'Merge status is not recorded here.' : 'Inspect the recorded stages and outputs.'
      : ciRepair ? 'Rerun the checks on the updated pull request.' : ciWait ? 'Review the pull request when the required checks finish.'
        : testingOutward ? `Finish testing → fix confirmed problems if needed → pull request${hasCi ? ' → CI' : ''}`
          : state === 'Plan' ? 'Build → checks → review' : state === 'Build' ? 'Checks → review'
            : state === 'Checks' ? 'Review the checked change' : state === 'Review' ? run.tier === 'mechanical' ? 'Pull request if checks and review pass' : 'Final review if needed → pull request if checks and review pass'
              : state === 'Final review' ? 'Fix reported problems if needed → pull request'
                : state === 'Pull request' && hasCi ? 'Wait for CI after publication' : null
  const rows = summary.rows, limit = run.max_outward_checks
  const start = rows?.findLast((row) => row.event === 'stage-start' && leanBuildStage(row.stage))
  const building = open.some(({ name }) => leanBuildStage(name))
  const addressingOutward = building && Number.isSafeInteger(start?.openFindingsTurn)
  const context = building && start ? journalNotes(rows, limit, start.index) : null
  const fixes = addressingOutward ? context?.openFixes : context?.blockers
  const previousBuild = summary.matched ? summary.items.findLast((item) => leanBuildStage(item.name) && item.summaries.length) : null
  const notes = (finished || archived) && rows ? journalNotes(rows, limit) : null
  const pr = run.pr ?? recordedPr
  return { path, work, headline, next, quiet, active, archived, decision, finished, chained, ciRepair, ciWait, state, pr,
    command: decision && !manualCi && journalRead && !malformed ? `crew finish ${run.task_slug ?? run.goal}` : null,
    reason: decision || archived ? ciStop ? ciStops[run.reason] : run.reason : null,
    wait: decision ? timeLabel(age(run.decision_at, nowMs)) : null,
    activity, total: timeLabel(active ? age(run.started_at, nowMs) : run.duration_ms),
    ci: leanCiLabel(run.ci) ?? 'CI result not recorded', notes: notes?.notes,
    notesMeasured: notes?.measured && !run.journal_skipped_malformed,
    fixes, context: state === 'Review' ? previousBuild?.summaries.at(-1) : null,
    testingOutward, outward: testingOutward && rows ? outwardEvidence(rows, limit) : null,
    history: history(run, summary, nowMs), }
}
