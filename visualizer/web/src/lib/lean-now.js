import { ciStops, leanBuildStage, leanCiLabel, leanLabel, leanOpenPhases, leanPhaseOpen, leanPhaseTiming, leanRunActive, leanStageStatus } from './lean.js'
import { formatLaneDuration, leanTime } from './timeline.js'

const steps = ['Plan', 'Build', 'Checks', 'Review', 'Final review', 'Pull request', 'CI']
const work = {
  plan: ['Plan', 'Planning the change'], replan: ['Plan', 'Revising the plan'],
  build: ['Build', 'Building the change'], 'suite-repair': ['Build', 'Fixing the failing project suite'],
  conflict: ['Build', 'Resolving a rebase conflict'], 'ci-repair': ['Build', 'Repairing CI failures'],
  'fast-check': ['Checks', 'Running the fast check'], 'base-fast-check': ['Checks', 'Checking the base branch'],
  proof: ['Checks', 'Testing the change against the old code'], suite: ['Checks', 'Running the project suite'],
  review: ['Review', 'Reviewing the change'], 'second-review': ['Review', 'Reviewing the change with the tech lead'],
  lead: ['Review', 'Deciding how the lane should continue'],
  'outward-review': ['Final review', 'Looking for problems beyond the change'],
  'outward-check': ['Final review', 'Testing the problems the final review reported'],
  'outward-rerun': ['Final review', 'Retesting confirmed problems after the fix'],
  commit: ['Pull request', 'Recording the change'], publish: ['Pull request', 'Publishing the pull request'],
  'republish-checkout': ['Pull request', 'Preparing to update the pull request'],
  ci: ['CI', 'Waiting for CI on the pull request'],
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
      for (const check of end.checks) if (text(check?.turnId)) issued.add(check.turnId)
    }
  }
  if (!Array.isArray(report?.items) || report.items.some((item) => !text(item?.summary))) return null
  let doc = 0, nonDoc = 0
  const points = report.items.map((item) => item.kind === 'docs'
    ? { item, docId: list(report.docsIds)[doc++] }
    : { item, check: checks?.[nonDoc], slot: nonDoc++ })
  const total = Math.min(nonDoc, available)
  const attempts = [...interim.values()].slice(0, total)
  // Interim reports precede scratch verification; only the stage-end checks are results.
  const tested = checks ? Math.min(total, new Set(checks.map((check) => check?.turnId).filter(text)).size) : null
  const results = points.flatMap(({ item, slot, check }) => {
    if (slot == null) return []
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

function journalNotes(rows, limit, before = rows.length) {
  const reviews = new Map(), findings = new Map(), blockers = new Map(), closedDocs = new Set()
  let measured = false, builder = [], publication, fixing = false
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
      else if (!publication) builder = notes ? [notes] : []
    }
    if (row.event === 'finish-ready') {
      measured = true
      const recorded = text(row.builderNotes?.text)
      if (recorded) builder = [recorded]
    }
    if (row.event === 'pr') publication = row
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
  const outwardNotes = outward?.points.filter(({ docId, check }) => docId ? !closedDocs.has(docId)
    : check?.verdict !== 'refuted' && check?.repro?.rerun?.state !== 'green') ?? []
  return { measured: measured || outward != null, blockers: [...blockers.values()].flat(),
    openFixes: [...[...findings.values()].filter(({ severity }) => severity === 'should-fix').map(({ summary }) => summary),
      ...outwardNotes.filter(({ docId, check }) => docId || (check?.verdict === 'reproduced' && text(check.repro?.writer) && !check.repro.rerun)).map(({ item }) => item.summary)],
    notes: [...[...findings.values()].map(({ role, summary }) => ({ label: leanLabel(role), summary })),
      ...outwardNotes.map(({ item, docId, check }) => ({ label: `Final review · ${docId ? 'Docs' : check?.reason === 'over-limit' ? 'Not tested' : check ? verdictState(check.verdict).label : 'Result not recorded'}`, summary: item.summary })),
      ...builder.map((summary) => ({ label: 'Builder', summary }))] }
}

function history(run, summary, nowMs) {
  const out = []
  let round = 0
  const fresh = new Map(summary.items.map((item) => [item.phase.id, item]))
  for (const pass of summary.passes) {
    if (pass.decision) out.push({ key: `decision:${pass.index}`, decision: pass.decision })
    const groups = summary.matched || pass.index !== -1 || pass.label === 'Initial pass' ? pass.groups : []
    // On the first read the round boundaries from operator decisions aren't known yet.
    if (!groups.length) for (const item of pass.groups.flatMap((group) => group.items)) {
      if (!groups.length || (leanBuildStage(item.name) && stageStarted(item.phase))) groups.push({ number: Number(leanBuildStage(item.name)), items: [] })
      groups.at(-1).items.push(item)
    }
    for (const group of groups) {
      const all = group.items.map((item) => {
        if (summary.matched || !item.open) return item
        const current = fresh.get(item.phase.id)
        if (current) return { ...item, ...current, summaries: item.summaries, rerun: item.rerun, cut: item.cut }
        const timing = leanPhaseTiming(run, item.phase, nowMs)
        return { ...item, ...timing }
      })
      const terminal = group.end
      if ((!all.length || all.every((item) => item.hidden)) && !terminal) continue
      const items = all.filter((item) => !item.hidden).map((item) => item.name === 'outward-check' && summary.rows && item.endIndex != null
        ? { ...item, outward: outwardEvidence(summary.rows, run.max_outward_checks, item.endIndex + 1) } : item)
      const number = group.number ? ++round : null
      const first = all[0]
      const label = number ? `Round ${number}` : all.some(({ name }) => stageWork(name)[0] === 'Plan') ? 'Plan' : pass.label === 'Initial pass' ? 'Before build' : pass.label
      const relevant = all.findLast((item) => ['changes-needed', 'escalate', 'bounce'].includes(item.status))
        ?? all.findLast((item) => ['fail', 'attention'].includes(item.state.tone))
      const reason = text(terminal?.summary) ?? relevant?.summaries.at(-1)
        ?? (!terminal && !relevant ? all.findLast((item) => item.summaries.length)?.summaries.at(-1) : null)
      const startValues = all.map((item) => item.start).filter(Number.isFinite)
      const endValues = [...all.map((item) => item.end), leanTime(terminal?.at)].filter(Number.isFinite)
      const start = startValues.length ? Math.min(...startValues) : null
      const end = endValues.length ? Math.max(...endValues) : null
      const running = all.some((item) => item.running) && !terminal
      const span = start != null && end != null && end >= start ? end - start : null
      const uncertain = !terminal && all.some((item) => item.open && !item.running)
      const state = terminal ?? (running ? { label: 'In progress', tone: 'busy' }
        : relevant?.state ?? (uncertain ? { label: 'Stopped', tone: 'attention' } : all.length && all.every(({ state }) => state.tone === 'ok')
          ? { label: 'Done', tone: 'ok' } : { label: 'Outcome not recorded', tone: 'quiet' }))
      out.push({ key: first ? `stage:${first.phase.id}` : `pass:${pass.index}`, items, label, span, duration: timeLabel(span),
        running, state, reason, start, end, partial: all.some(({ ms }) => ms == null) })
    }
  }
  const scale = Math.max(1, ...out.map(({ span }) => span ?? 0))
  const current = leanRunActive(run) ? out.findLast((row) => !row.decision) : null
  for (const row of out) if (row.items) {
    row.current = row === current
    const tracks = []
    row.bars = row.items.filter(({ ms }) => ms != null).sort((a, b) => a.start - b.start).map((item) => {
      let track = tracks.findIndex((end) => end <= item.start)
      if (track < 0) track = tracks.length
      tracks[track] = item.end
      return { id: item.phase.id, label: stageWork(item.name)[0], track, offset: 100 * (item.start - row.start) / scale, width: 100 * item.ms / scale }
    })
    row.tracks = tracks.length
  }
  return out.reverse()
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
              : state === 'Final review' ? 'Test reported problems if needed → pull request'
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
