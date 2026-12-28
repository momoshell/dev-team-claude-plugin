import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { leanView, leanStageStatus, leanStageSummary, leanStageCountLabel, leanJournalEventLabel } from '../visualizer/web/src/lib/lean.js'
import { sessionsFeedState } from '../visualizer/web/src/lib/activity.js'
import { leanStatus } from '../visualizer/web/src/lib/fleet.js'
import { publishedOpenPoints } from '../crew/finish.mjs'

test('leanStageStatus gives every phase status the server sends a tone and a label', () => {
  for (const [status, label, tone] of [['escalate', 'Escalated', 'attention'], ['held', 'Held', 'attention'], ['insufficient', 'Insufficient', 'attention'], ['unmeasured', 'Unmeasured', 'quiet'], ['unknown', 'Outcome unknown', 'quiet'], ['running', 'No stage-end record', 'quiet'], ['done', 'Stage ended', 'ok'], ['failed', 'failed', 'fail'], ['stopped', 'stopped', 'attention']]) assert.deepEqual(leanStageStatus(status), { label, tone })
})

test('Stages explains unavailable and retained passes until the journal matches', () => {
  const outward = { id: 'outward-0', name: 'outward-check', status: 'running', started_at: '2026-12-17T09:00:00Z' }
  const checkout = { id: 'checkout-1', name: 'republish-checkout', status: 'running', started_at: '2026-12-17T09:17:00Z' }
  const run = { adw_id: 'lean:first', running: true, phases: [outward], open_stages: [outward.name], journal_rows: 2, journal_skipped_malformed: 0 }
  const current = { ...run, phases: [outward, checkout], journal_rows: 3 }
  const journal = { rows: [{ event: 'stage-start', stage: outward.name, index: 0 },
    { event: 'check', stage: outward.name, index: 1, check: 'build-head', result: { status: 'green' } }],
    skipped_malformed: 0, stage_evidence: [{ ...outward, index: 0, check_indices: [1] }] }
  const fresh = { ...journal, rows: [...journal.rows, { event: 'stage-start', stage: checkout.name, index: 2 }],
    stage_evidence: [...journal.stage_evidence, { ...checkout, index: 2 }] }
  const degraded = { degraded: true, error: 'journal unreadable: EACCES', rows: [] }
  const older = /last matching journal read/
  const pending = leanStageSummary(run, null, { journalLoading: true })
  assert.match(pending.notice, /Waiting for the journal/)
  assert.equal(pending.matched, false)
  assert.deepEqual(pending.passes.map(({ label }) => label), ['Ungrouped stages'])
  const good = leanStageSummary(run, journal, { nowMs: Date.parse(checkout.started_at) })
  assert.equal(good.matched, true)
  assert.equal(good.notice, null)
  assert.deepEqual(good.passes.map(({ label }) => label), ['Initial pass'])
  const [item] = good.passes[0].groups[0].items
  assert.deepEqual(item.state, { label: 'Running', tone: 'busy' })
  assert.equal(item.ms, 17 * 60 * 1000)
  assert.equal(item.duration, '17 min')
  const lastMatched = { id: run.adw_id, passes: good.passes }
  const refreshing = leanStageSummary(current, journal, { lastMatched, journalLoading: true })
  assert.equal(refreshing.matched, false)
  assert.equal(refreshing.passes, good.passes)
  assert.equal(refreshing.notice, null)
  const failedRun = { ...run, phases: [], journal_error: 'task journal unreadable: EACCES' }
  const failed = leanStageSummary(failedRun, journal, { lastMatched, journalLoading: true })
  assert.equal(failed.matched, false)
  assert.equal(failed.passes, good.passes)
  assert.match(failed.notice, older)
  assert.match(failed.notice, /task journal unreadable: EACCES/)
  // The run-level cause names the task list read and the recovery; the journal read's own failure keeps its wording.
  assert.match(failed.notice, /The task list could not read the journal: task journal unreadable: EACCES\. Use Refresh now\./)
  assert.doesNotMatch(failed.notice, /Could not read the journal/)
  const bothFailed = leanStageSummary(failedRun, null, { lastMatched, journalError: 'request failed (503)', journalLoading: false })
  assert.match(bothFailed.notice, /Could not read the journal: request failed \(503\)/)
  assert.doesNotMatch(bothFailed.notice, /task list/)
  // An unreadable journal is unknown, never a match with an empty read.
  const unknown = leanStageSummary({ ...failedRun, journal_rows: 0 }, { rows: [], skipped_malformed: 0, stage_evidence: [] })
  assert.equal(unknown.matched, false)
  assert.match(unknown.notice, /The task list could not read the journal: task journal unreadable: EACCES/)
  for (const [snapshot, read, error, reason] of [
    [current, journal, '', /run and journal snapshots differ/],
    [run, journal, 'request failed (503)', /request failed \(503\)/],
    [current, degraded, '', /journal unreadable: EACCES/],
  ]) {
    const retained = leanStageSummary(snapshot, read, { lastMatched, journalError: error, journalLoading: false })
    assert.equal(retained.matched, false)
    assert.equal(retained.passes, good.passes)
    assert.match(retained.notice, older)
    assert.match(retained.notice, reason)
    const fallback = leanStageSummary(snapshot, read, { journalError: error })
    assert.equal(fallback.matched, false)
    assert.deepEqual(fallback.passes.map(({ label }) => label), ['Ungrouped stages'])
    assert.match(fallback.notice, /Pass boundaries unavailable/)
    assert.match(fallback.notice, reason)
    assert.doesNotMatch(fallback.notice, older)
  }
  const emptyCache = leanStageSummary(run, { rows: [] }, { lastMatched: { ...lastMatched, passes: [] } })
  assert.deepEqual(emptyCache.passes.map(({ label }) => label), ['Ungrouped stages'])
  assert.match(emptyCache.notice, /no stage evidence/)
  assert.doesNotMatch(emptyCache.notice, older)
  const recovered = leanStageSummary(current, fresh, { lastMatched })
  assert.equal(recovered.matched, true)
  assert.equal(recovered.notice, null)
  assert.deepEqual(recovered.passes.map(({ label }) => label), ['Initial pass', 'Finish pass 1 · rebase'])
  const switched = leanStageSummary({ ...run, adw_id: 'lean:second', phases: [] }, null, { lastMatched, journalLoading: true })
  assert.deepEqual(switched.passes, [])
  assert.match(switched.notice, /Waiting for the journal/)
  assert.doesNotMatch(switched.notice, older)

  const detail = readFileSync(new URL('../visualizer/web/src/lib/LeanRunDetail.svelte', import.meta.url), 'utf8')
  assert.match(detail, /<h2[^>]*>What happened<\/h2>[^\n]*\n\s*\{#if stageSummary\.notice\}<p[^>]*>\{stageSummary\.notice\}<\/p>/)
  assert.match(detail, /\{#if !lane\.history\.length && !run\.journal_error\}<p class="empty">No stages were recorded\. Refresh the journal/)
  assert.match(detail, /getJournal\(run\.repo_slug,run\.goal,identity,\{signal:AbortSignal\.timeout\(15000\)\}\)/)
  assert.match(detail, /if \(identity === run\.adw_id && !run\.journal_error && !queuedPulse\) settledMismatch = !stageSummary\.matched/)
  assert.match(detail, /journalPulse\.subscribe\(\(\)=>\{if\(journalLoading\)queuedPulse=true;else void loadJournal\(\)/)
  assert.match(detail, /if \(queuedPulse\) \{ queuedPulse = false; void loadJournal\(\) \}/)
  const waterfall = readFileSync(new URL('../visualizer/web/src/lib/LeanWaterfall.svelte', import.meta.url), 'utf8')
  assert.match(waterfall, /\{:else if run\.journal_error\}\s*<p>\{leanRunJournalNotice\(run\)\}<\/p>\s*\{:else\}\s*<p>No stages recorded yet\.<\/p>/)
  const taskList = readFileSync(new URL('../visualizer/web/src/lib/TaskList.svelte', import.meta.url), 'utf8')
  assert.match(taskList, /<td class="execution">\{#if run\.journal_error\}<strong>Not measured<\/strong><small[^>]*>\{run\.journal_error\}<\/small>\{:else\}/)
})

test('a stage-end line states its envelope, halt, held or threw outcome', () => {
  const cases = [
    [{ envelope: { role: 'planner', status: 'done' } }, 'planner · done'],
    [{ halt: { status: 'stopped', reason: 'lead-escalated' } }, 'stopped · lead-escalated'],
    [{ held: { reason: 'insufficient', envelope: { status: 'insufficient' } } }, 'held · insufficient'],
    [{ threw: { message: 'failure' } }, 'threw · failure'],
    [{ envelope: {} }, 'envelope records no status'], [{}, 'outcome records no status'], [null, 'outcome not recorded'],
    [{ status: 'done', code: 1 }, 'done'], [{ code: 1, halt: {} }, 'exit 1'],
  ]
  assert.deepEqual(leanView({}, { rows: cases.map(([outcome]) => ({ event: 'stage-end', outcome })) }).lines.map(line => line.detail), cases.map(([, expected]) => expected))
})

test('scout_nudge and subagent_usage rows are named with their role', () => {
  const rows = [{ role: 'reviewer', scout_nudge: { reads: 8, directories: 7 } }, { role: 'reviewer', subagent_usage: { agent: 'scout', outcome: 'ok' } }]
  assert.deepEqual(leanView({}, { rows }).lines.map(({ event, detail }) => [event, detail]), [['scout_nudge', 'reviewer · 8 reads · 7 directories'], ['subagent_usage', 'reviewer · scout · ok']])
})

test("journal lines detail every loop event, show a verdict's observation and name advisor rows", () => {
  const rows = [
    { event: 'envelope', role: 'builder', parsed: { status: 'insufficient' }, defects: ['missing gap'] },
    { event: 'envelope', role: 'builder', error: { message: 'seat failed' } },
    { event: 'seat-turn', role: 'builder', model: 'model', seconds: 2, tool_calls: 3, stop_reason: 'end_turn', status: 'done', usage: { totalTokens: 42 } },
    { event: 'seat-turn', role: 'builder', usage: null, unmeasured: { usage: 'not-reported' } },
    { event: 'builder-continue', id: 'a', progressTurns: 1 }, { event: 'lead-bound-refund', id: 'b', progressTurns: 2 },
    { event: 'tier-raised', from: 'build', to: 'judge', reason: 'risk' }, { event: 'roster', tier: 'build', seats: { builder: {} } },
    { event: 'commit', head: 'abc' }, { event: 'finish-ready', status: 'ready', head: 'abc' }, { event: 'finish-decision', choice: 'return' },
    { event: 'memory-empty', role: 'builder', reason: 'empty' }, { event: 'verdict', status: 'stopped', observation: { question: 'Ship it?' } },
    { at: 1, advisor_consult: {}, role: 'builder' }, { event: 'stage-start' }, { event: 'run-start' },
  ]
  const decisions = [
    ['lane-overlap-decision', { choice: 'accept', mergeOrder: ['lane:peer', 'pr:42', 'lane:current'] }, 'accept · merge order: lane:peer → pr:42 → lane:current', 'overlap decision not recorded'],
    ['pre-check-base-move', { from: 'abc', onto: 'def', review: 'none', counted: false }, 'from abc · onto def · review: none · not counted', 'base move details not recorded'],
    ['recheck-scope', { scope: 'unmeasured', review: 'full', reason: 'diff-unmeasured' }, 'scope: unmeasured · review: full · diff-unmeasured', 'recheck scope not recorded'],
    ['review-reused', { role: 'reviewer', tree: 'abc', verdict: 'pass' }, 'reviewer · tree: abc · pass', 'reused review details not recorded'],
    ['lead-rulings', { rulings: [{ id: 'lead-bounce', summary: 'Keep the test' }] }, 'lead-bounce · Keep the test', 'lead rulings not recorded'],
    ['worktree-setup', { command: 'npm ci', status: 'red', reason: 'exit-nonzero' }, 'npm ci · red · exit-nonzero', 'worktree setup details not recorded'],
    ['loop-result', { status: 'stopped', reason: 'round-bound' }, 'stopped · round-bound', 'loop result not recorded'],
    ['run-end-command', { ending: 'stopped', status: 'unmeasured', reason: 'timeout', timedOut: true }, 'stopped · unmeasured · timeout · timed out', 'run-end command outcome not recorded'],
    ['finish-uncommit', { head: 'abc', onto: 'def', committed: '123' }, 'head: abc · onto def · committed: 123', 'uncommit details not recorded'],
  ]
  const extra = [
    [{ event: 'lane-overlap-decision', choice: 'chain' }, 'chain'],
    [{ event: 'lane-overlap-decision', choice: 'accept' }, 'accept · merge order not recorded'],
    [{ event: 'recheck-scope', scope: 'measured', review: 'scoped', suite: 'skipped', reason: 'lockfile-only' }, 'scope: measured · review: scoped · suite: skipped · lockfile-only'],
    [{ event: 'lead-rulings', rulings: [] }, 'rulings cleared'],
    [{ event: 'run-end-command', ending: 'pr', status: 'green', code: 0, timedOut: false }, 'pr · green · exit 0 · did not time out'],
    [{ event: 'finish-uncommit', head: 'abc', onto: 'abc^' }, 'head: abc · onto abc^'],
  ]
  const cases = [...decisions.flatMap(([event, evidence, expected, missing]) => [[{ event, ...evidence }, expected], [{ event }, missing]]), ...extra]
  const lines = leanView({}, { rows: [...rows, ...cases.map(([row]) => row)] }).lines
  assert.ok(lines.slice(0, 14).every((line) => line.detail))
  for (const detail of [/model/, /2s/, /3 tool calls/, /end_turn/, /done/, /42 tokens/]) assert.match(lines[2].detail, detail)
  assert.match(lines[3].detail, /not-reported/)
  assert.match(lines[0].detail, /missing gap/); assert.match(lines[1].detail, /seat failed/); assert.match(lines[12].detail, /Ship it\?/)
  assert.equal(lines[13].event, 'advisor_consult'); assert.match(lines[13].detail, /builder/)
  assert.equal(lines[14].detail, ''); assert.equal(lines[15].detail, '')
  assert.deepEqual(lines.slice(rows.length).map(({ event, detail }) => [event, detail]), cases.map(([row, detail]) => [row.event, detail]))
})

test('lean view lists journal rows in recorded order without timestamps', () => {
  const lines = leanView({}, { rows: [{ index: 0, event: 'stage-start', stage: 'a' }, { index: 1, event: 'verdict', stage: 'b', status: 'stopped', reason: 'r' }, { index: 2, event: 'pr', stage: 'start', pr: { number: 4 } }] }).lines
  assert.deepEqual(lines.map((line) => line.detail), ['', 'stopped · r', '#4'])
  assert.deepEqual(leanView({ goal: 'x' }, null).pending, []); assert.equal(leanView({ goal: 'x' }).stageReason, 'no stage recorded')
})

test('an operator-written pr row reads as done, hand-finished; a loop-written one stays plain done', () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7' }
  const operator = { status: 'done', pr, hand_finished: true, pr_actor: 'operator' }
  const loop = { status: 'done', pr, hand_finished: false, pr_actor: 'loop' }
  assert.equal(leanStatus(operator).word, 'done · hand-finished')
  assert.equal(leanStatus(operator).key, 'success')
  assert.equal(leanStatus(loop).word, 'done')
  assert.equal(leanStatus({ status: 'stopped', hand_finished: true }).word, 'stopped')
  const [op] = leanView({}, { rows: [{ event: 'pr', actor: 'operator', pr, index: 0 }] }).lines
  const [lp] = leanView({}, { rows: [{ event: 'pr', pr, index: 0 }] }).lines
  assert.equal(lp.detail, pr.url)
  assert.notEqual(op.detail, lp.detail)
  assert.ok(op.detail.includes(pr.url) && /operator/.test(op.detail))
})

test('lean presentation distinguishes accepted failing baselines, stage outcomes and pull request links', async () => {
  const {leanStageStatus,leanCheckStatus,leanPullRequestUrl}=await import('../visualizer/web/src/lib/lean.js')
  const baseline=leanCheckStatus({result:{accepted:true,result:{status:'red'}}})
  assert.equal(baseline.tone,'attention');assert.match(baseline.label,/accepted.*failed/)
  assert.equal(leanStageStatus('green').tone,'ok');assert.equal(leanStageStatus('red').tone,'fail')
  assert.equal(leanStageStatus('running').label,'No stage-end record');assert.equal(leanStageStatus(undefined).label,'Outcome not recorded')
  assert.equal(leanPullRequestUrl({url:'javascript:alert(1)'}),null);assert.equal(leanPullRequestUrl({url:'https://user:secret@github.com/o/r/pull/1'}),null);assert.equal(leanPullRequestUrl({url:'https://github.com/o/r/pull/1'}),'https://github.com/o/r/pull/1')
  assert.equal(leanCheckStatus({result:{code:0}}).label,'Exit code 0 recorded');assert.equal(leanCheckStatus({result:{accepted:false}}).tone,'fail')
})

test('VJ3 sessionsFeedState is the lean source alone: readable is available, anything else is unavailable', () => {
  const src_ = (lean) => ({ degraded: !lean, sources: { lean: { readable: lean, absent: lean ? null : 'x' } } })
  const a = sessionsFeedState(src_(true)); assert.equal(a.degraded, false); assert.equal(a.available, true); assert.equal(a.sources.lean.absent, null)
  const b = sessionsFeedState(src_(false)); assert.equal(b.degraded, true); assert.equal(b.sources.lean.absent, 'x')
  const empty = sessionsFeedState({ degraded: false, sources: { lean: { readable: true, runs: 0, absent: null } } })
  assert.equal(empty.degraded, false); assert.equal(empty.available, true); assert.equal(empty.sources.lean.runs, 0)
  assert.equal(Object.hasOwn(empty.sources, 'ledger'), false)
  // A response that says nothing about the lean source is unreadable, never assumed readable.
  assert.equal(sessionsFeedState({}).degraded, true); assert.equal(sessionsFeedState({}).sources.lean.runs, null)
})

test('an unreadable or pending journal is never counted as zero', () => {
  const unreadable = { phases: [], journal_error: 'task journal unreadable: EACCES' }
  const empty = { phases: [] }
  const one = { phases: [{ name: 'build' }] }
  assert.equal(leanStageCountLabel(unreadable), 'not measured')
  assert.equal(leanStageCountLabel(unreadable, { long: true }), 'not measured')
  assert.equal(leanStageCountLabel(empty), '0 recorded')
  assert.equal(leanStageCountLabel(one, { long: true }), '1 recorded stage')
  // The detail read decides its count: a stale task-list error does not mark a good empty read unmeasured.
  assert.equal(leanJournalEventLabel({ lines: 0, loading: false, error: '' }), '0 events')
  assert.equal(leanJournalEventLabel({ lines: 0, loading: true, error: '' }), 'reading')
  assert.equal(leanJournalEventLabel({ lines: 0, loading: false, error: 'request failed (503)' }), 'not measured')
  assert.equal(leanJournalEventLabel({ lines: 3, loading: true, error: 'x' }), '3 events')
  const detail = readFileSync(new URL('../visualizer/web/src/lib/LeanRunDetail.svelte', import.meta.url), 'utf8')
  assert.equal(detail.match(/leanStageCountLabel\(run/g)?.length, 1)
  assert.match(detail, /leanJournalEventLabel\(\{lines:view\.lines\.length,loading:journalLoading,error:journalError \|\| journal\?\.error\}\)/)
  assert.match(readFileSync(new URL('../visualizer/web/src/lib/LeanWaterfall.svelte', import.meta.url), 'utf8'), /\{run\.journal_error \? 'Not measured' : untimed \? 'Untimed · recorded order' : 'Measured intervals'\}/)
})

test('the journal read hands its timeout signal to fetch', async () => {
  const { getJournal } = await import('../visualizer/web/src/lib/api.js')
  const original = globalThis.fetch, seen = []
  globalThis.fetch = async (path, options) => { seen.push(options?.signal); return { ok: true, json: async () => ({ lines: [] }) } }
  try {
    const signal = AbortSignal.timeout(15000)
    await getJournal('owner/repo', 'goal', 'lean:one', { signal })
    assert.equal(seen[0], signal)
  } finally { globalThis.fetch = original }
})

test('the progress line marks the stage the lane stopped in, and a nested lead takes its enclosing step', async () => {
  const { leanLaneNow, leanTabState } = await import('../visualizer/web/src/lib/lean-now.js')
  const at = (minute) => `2026-12-17T09:${String(minute).padStart(2, '0')}:00Z`
  const phase = (id, name, status, start, end) => ({ id, name, status, started_at: at(start), ended_at: end == null ? null : at(end), recorded_end: end != null })
  const plan = phase(1, 'plan', 'done', 0, 5)
  const now = (run, rows) => leanLaneNow(run, [], { matched: Array.isArray(rows), items: [], passes: [], rows }, Date.parse(at(40))).path
  // A builder stop through the lead: the lead opens inside the build, and the stop row names build.
  const build = phase(2, 'build', 'running', 5), lead = phase(3, 'lead', 'escalate', 20, 25)
  const stopped = { adw_id: 'lean:a', status: 'stopped', running: false, tier: 'build', phases: [plan, build, lead] }
  const escalated = now(stopped, [{ index: 0, event: 'verdict', status: 'stopped', stage: 'build', reason: 'lead-escalated' }])
  assert.deepEqual([escalated.stopped, escalated.name], ['Build', 'Build'])
  assert.equal(escalated.steps.find(({ name }) => name === 'Review').stopped, false)
  // A stop row that names the lead also belongs to the build the lead was consulted from.
  assert.equal(now(stopped, [{ index: 0, event: 'verdict', status: 'stopped', stage: 'lead' }]).stopped, 'Build')
  // A check left unfinished after an unmeasured fast check is never the stopped step.
  const fast = phase(4, 'fast-check', 'unmeasured', 6, 7), done = phase(5, 'build', 'done', 5, 6), review = phase(6, 'review', 'done', 8, 12)
  const later = { ...stopped, phases: [plan, done, fast, review, phase(7, 'commit', 'running', 13)] }
  assert.equal(now(later, [{ index: 0, event: 'verdict', status: 'stopped', stage: 'commit' }]).stopped, 'Pull request')
  assert.equal(now(later, [{ index: 0, event: 'verdict', status: 'stopped', stage: 'rebase' }]).stopped, null)
  assert.equal(now(later, null).stopped, null)
  // While running, a lead open inside a build reads as Build, not Review.
  const openLead = phase(3, 'lead', 'running', 20)
  const running = { adw_id: 'lean:b', status: 'running', running: true, tier: 'build', phases: [plan, build, openLead], open_stages: ['build', 'lead'] }
  assert.equal(leanTabState(running), 'Build')
  assert.deepEqual(now(running, []).steps.filter(({ current }) => current).map(({ name }) => name), ['Build'])
  // A run that died inside the final review stopped there, with no stop row.
  const outward = phase(8, 'outward-check', 'running', 14)
  const died = { ...stopped, reason: 'run-died', open_phase_ids: [8], phases: [plan, done, review, phase(7, 'outward-review', 'done', 12, 14), outward] }
  assert.equal(now(died, []).stopped, 'Final review')
  // A start left open by an older pass is not where a later pass died.
  assert.equal(now({ ...died, open_phase_ids: [] }, []).stopped, null)
  // A CI stop's verdict names no stage; the CI wait is where it stopped.
  const ciPhases = [plan, done, review, phase(9, 'publish', 'done', 13, 14), phase(10, 'ci', 'red', 14, 30)]
  const ciRed = { ...stopped, reason: 'ci-red', suite_gate: 'ci', ci: { state: 'ci-red' }, pr: { number: 7 }, phases: ciPhases }
  const ciNow = leanLaneNow(ciRed, [], { matched: true, items: [], passes: [], rows: [{ index: 0, event: 'verdict', status: 'stopped', reason: 'ci-red' }] }, Date.parse(at(40)))
  assert.equal(ciNow.path.stopped, 'CI')
  assert.equal(ciNow.command, null)
  // A local suite can stop with a CI-named reason; without that CI state it is not a CI stop.
  const localRed = leanLaneNow({ ...stopped, goal: 'a', reason: 'red-after-environment-rerun', phases: [plan, done, phase(11, 'suite', 'red', 7, 9)] }, [],
    { matched: true, items: [], passes: [], rows: [{ index: 0, event: 'verdict', status: 'stopped', stage: null, reason: 'red-after-environment-rerun', observation: { stage: 'suite' } }] }, Date.parse(at(40)))
  assert.deepEqual([localRed.command, localRed.path.stopped], ['crew finish a', 'Checks'])
  // Once a PR is recorded, crew finish refuses (finish-published): no command is offered.
  const published = leanLaneNow({ ...stopped, reason: 'dirty-worktree', phases: ciPhases }, [], { matched: true, items: [], passes: [],
    rows: [{ index: 0, event: 'pr', pr: { number: 7 }, awaitingCi: true }, { index: 1, event: 'verdict', status: 'stopped', stage: 'ci-repair', reason: 'dirty-worktree' }] }, Date.parse(at(40)))
  assert.equal(published.command, null)
  assert.match(published.next, /by hand/)
  assert.deepEqual(published.pr, { number: 7 })
  // Any pr row makes crew finish refuse, even one whose payload gives no link.
  const marker = leanLaneNow({ ...stopped, goal: 'a', reason: 'dirty-worktree', phases: ciPhases }, [], { matched: true, items: [], passes: [],
    rows: [{ index: 0, event: 'pr', pr: [] }, { index: 1, event: 'verdict', status: 'stopped', stage: 'build', reason: 'dirty-worktree' }] }, Date.parse(at(40)))
  assert.deepEqual([marker.command, marker.pr], [null, null])
  assert.match(marker.next, /Check whether the lane was published/)
  // Before the journal is read, a stop cannot be told apart from a published one: finish waits for the journal.
  for (const pr of [null, { number: 7 }]) {
    const unread = leanLaneNow({ ...stopped, goal: 'a', reason: 'dirty-worktree', pr, phases: ciPhases }, [], { matched: false, items: [], passes: [] }, Date.parse(at(40)))
    assert.equal(unread.command, null)
  }
  const unread = leanLaneNow({ ...stopped, goal: 'a', reason: 'dirty-worktree', phases: ciPhases }, [], { matched: false, items: [], passes: [] }, Date.parse(at(40)))
  assert.match(unread.next, /journal is not read yet/)
  const failedRead = leanLaneNow({ ...stopped, goal: 'a', reason: 'dirty-worktree', phases: ciPhases }, [], { matched: false, items: [], passes: [], readError: true }, Date.parse(at(40)))
  assert.deepEqual([failedRead.command, /not verified.*Refresh journal/.test(failedRead.next)], [null, true])
  // crew finish refuses a journal with a malformed row (finish-unreadable).
  const malformed = leanLaneNow({ ...stopped, goal: 'a', reason: 'dirty-worktree', journal_skipped_malformed: 1, phases: ciPhases }, [], { matched: true, items: [], passes: [], rows: [] }, Date.parse(at(40)))
  assert.deepEqual([malformed.command, /malformed row/.test(malformed.next)], [null, true])
  // A CI stop with no pr row keeps the CI recovery guidance; it never claims a marker the journal lacks.
  const ciNoMarker = leanLaneNow({ ...ciRed, pr: null }, [], { matched: true, items: [], passes: [], rows: [{ index: 0, event: 'verdict', status: 'stopped', reason: 'ci-red' }] }, Date.parse(at(40)))
  assert.deepEqual([ciNoMarker.command, /by hand/.test(ciNoMarker.next), /without its number/.test(ciNoMarker.next)], [null, true, false])
  // A PR recorded by hand on a CI-gated lane is recorded, not ready to merge.
  const recorded = leanLaneNow({ ...ciRed, status: 'done', reason: null, pr_actor: 'operator', ci: null }, [], { matched: true, items: [], passes: [], rows: [] }, Date.parse(at(40)))
  assert.equal(recorded.headline, 'Finished: pull request recorded')
})

test('interim final review reports count as reported, not tested, until the batch ends', async () => {
  const { leanLaneNow } = await import('../visualizer/web/src/lib/lean-now.js')
  const check = { id: 5, name: 'outward-check', status: 'running', started_at: '2026-12-17T09:00:00Z', recorded_end: false }
  const run = { adw_id: 'lean:o', goal: 'o', status: 'running', running: true, tier: 'build', max_outward_checks: 5, phases: [check], open_stages: ['outward-check'] }
  const interim = (id) => ({ event: 'envelope', stage: 'outward-check', outwardCheck: true, id, parsed: { details: { verdict: 'reproduced' } } })
  const items = [{ summary: 'A retry uploads twice.' }, { summary: 'Cancel leaves a part.' }, { summary: 'A resume skips a part.' }]
  const rows = [{ event: 'envelope', outwardReview: true, id: 'r1', report: { items } }, interim('c1'), interim('c2')]
    .map((row, index) => ({ index, ...row }))
  const at = Date.parse('2026-12-17T09:10:00Z')
  const outwardOf = (journal) => leanLaneNow(run, [], { matched: true, items: [], passes: [], rows: journal }, at).outward
  const partial = outwardOf(rows.slice(0, 2))
  assert.deepEqual([partial.tested, partial.reported], [null, 1])
  assert.deepEqual(partial.meter, ['Reported', 'Next', 'Pending'])
  const outward = outwardOf(rows)
  assert.deepEqual([outward.tested, outward.reported, outward.confirmed], [null, 2, 0])
  assert.deepEqual(outward.meter, ['Reported', 'Reported', 'Next'])
  assert.deepEqual(outward.attempts.map(({ label }) => label), ['Reported, awaiting verification', 'Reported, awaiting verification'])
  // When the batch ends, its stage-end checks are the tested results and the reports are no longer counted.
  const checks = [{ turnId: 'c1', verdict: 'reproduced' }, { turnId: 'c2', verdict: 'refuted' }, { turnId: 'c3', verdict: 'reproduced' }]
  const ended = outwardOf([...rows, { index: rows.length, event: 'stage-end', stage: 'outward-check', outcome: { outwardId: 'r1', checks } }])
  assert.deepEqual([ended.tested, ended.reported, ended.confirmed, ended.attempts.length], [3, 0, 2, 0])
  assert.deepEqual(ended.meter, ['Tested', 'Tested', 'Tested'])
  // A builder-first lane answers every item on its build stage, with no limit of five.
  const six = [...items, { summary: 'An upload leaks a handle.' }, { summary: 'A retry drops the header.' }, { summary: 'A stale lock survives.' }]
  const answers = six.map((_, n) => ({ answer: 'left', turnId: 'o.builder.2', reason: 'item-wrong', citation: `src/upload.mjs:${n + 1}` }))
  const answeredRows = [{ event: 'envelope', outwardReview: true, id: 'r1', report: { items: six } },
    { event: 'stage-end', stage: 'build', outcome: { openFindingsFix: true, outward: { outwardId: 'r1', checks: answers } } }].map((row, index) => ({ index, ...row }))
  const finished = leanLaneNow({ ...run, status: 'done', running: false, phases: [], open_stages: [] }, [], { matched: true, items: [], passes: [], rows: answeredRows }, at)
  const left = finished.notes?.filter(({ label }) => label === 'Final review · Left') ?? []
  assert.deepEqual([left.length, left.at(-1)?.summary], [6, 'A stale lock survives. (left: item-wrong; src/upload.mjs:6)'])
})

// Rows carry the fields the loop writes; the board and the archive replay must read them alike.
test('the board and the archive replay count a saved test only for the published tree', async () => {
  const { leanLaneNow, leanItemPassed } = await import('../visualizer/web/src/lib/lean-now.js')
  const head = 'a'.repeat(40), pushed = 'b'.repeat(40), checked = 'c'.repeat(40), other = 'd'.repeat(40)
  const pr = { number: 7, url: 'https://example.test/7' }
  const items = ['first', 'second'].map((id) => ({ id, kind: 'reader', location: 'src/a.mjs:1', other: 'src/a.mjs:2', summary: `outward item ${id}`, fix: 'read fixed data' }))
  // The second item's test was already green before the fix.
  const journalOf = (rerunTree) => {
    const checks = (measured) => ['red', 'green'].map((initial, at) => ({ answer: 'fixed', turnId: 'lane.builder.5',
      repro: { file: `repro-${at + 1}.test.mjs`, title: `reads the value ${at + 1}`, input: 'staged contents', writer: 'src/a.mjs:1',
        artifact: `outward-repro-5-${at + 1}.bin`, sha256: 'e'.repeat(64), tree: other, base: head,
        ...(measured ? { initial: { state: initial, reason: null }, rerun: { state: at ? 'red' : 'green', reason: null, ...(rerunTree ? { tree: rerunTree } : {}) } } : {}) } }))
    return [
      { event: 'envelope', stage: 'outward-review', role: 'reviewer', id: 'lane.reviewer.4', outwardReview: true, counted: false, defects: [], error: null, turnError: null,
        parsed: { role: 'reviewer', id: 'lane.reviewer.4', status: 'done', summary: 'outward report', details: { items } }, report: { items, reason: null, docsIds: [] } },
      { event: 'stage-end', stage: 'build', outcome: { envelope: { role: 'builder', id: 'lane.builder.5', status: 'done', details: {} },
        openFindingsFix: true, outward: { outwardId: 'lane.reviewer.4', checks: checks(false) }, reproIds: ['outward-item-1', 'outward-item-2'] } },
      { event: 'stage-end', stage: 'outward-rerun', outcome: { status: 'done', reason: null, outwardId: 'lane.reviewer.4', checks: checks(true) } },
      { event: 'stage-end', stage: 'rebase', outcome: { status: 'green', reason: null, head } },
      { event: 'stage-end', stage: 'publish', outcome: { status: 'green', reason: null, pr } },
      { event: 'pr', stage: null, pr },
    ]
  }
  const reading = (commit, tree) => ({ event: 'check', check: 'outward-published-tree', head: commit,
    result: tree ? { status: 'green', reason: null, stdout: `${tree}\n` } : { status: 'red', reason: 'nonzero-exit' } })
  const firstPr = (rerunTree, ...trees) => { const rows = journalOf(rerunTree); return [...rows.slice(0, -1), ...trees.map((tree) => reading(head, tree)), rows.at(-1)] }
  // A CI repair pushes another head: only a reading of that head can resolve the pass.
  const repaired = (result) => [...journalOf(checked).slice(0, -1), reading(head, checked), { event: 'pr', stage: null, pr, awaitingCi: true },
    { event: 'check', check: 'push', result: { status: 'green', reason: null, head: pushed } },
    ...(result === undefined ? [] : [reading(pushed, result)]), { event: 'verdict', status: 'stopped', stage: 'ci-repair', reason: 'push-unmeasured' }]
  for (const [name, rows, label] of [
    ['first PR, matching tree', firstPr(checked, checked), null],
    ['first PR, different tree', firstPr(checked, other), 'Passed on an earlier tree'],
    ['first PR, failed reading', firstPr(checked, null), 'Published tree not measured'],
    ['different tree, rerun names no tree', firstPr(undefined, other), null],
    // One head read twice: the latest reading stands, whether or not it was measured.
    ['matching tree, then a failed reading', firstPr(checked, checked, null), 'Published tree not measured'],
    ['failed reading, then matching tree', firstPr(checked, null, checked), null],
    ['failed reading, then different tree', firstPr(checked, null, other), 'Passed on an earlier tree'],
    ['repair, current reading', repaired(checked), null],
    ['repair, earlier tree', repaired(other), 'Passed on an earlier tree'],
    ['repair, failed reading', repaired(null), 'Published tree not measured'],
    ['repair, no reading', repaired(undefined), 'Published tree not measured'],
  ]) {
    const board = leanLaneNow({ adw_id: 'lean:s', goal: 's', status: 'done', running: false, tier: 'build', max_outward_checks: 5, phases: [], open_stages: [] },
      [], { matched: true, items: [], passes: [], rows: rows.map((row, index) => ({ ...row, index })) }, Date.parse('2026-12-17T09:10:00Z'))
      .notes.filter((note) => note.label.startsWith('Final review · ')).map((note) => `${note.label.split(' · ')[1]}: ${note.summary}`)
    assert.deepEqual(board, [...(label ? [`${label}: outward item first`] : []), 'Not reproduced: outward item second'], name)
    assert.deepEqual(publishedOpenPoints(rows, 'build').outward.map(({ item }) => item.id), label ? ['first', 'second'] : ['second'], name)
  }

  // The rerun stage reports the run before the fix first; only a test red there passes or is still failing.
  const repro = journalOf(checked)[2].outcome.checks[0].repro
  const answered = (state, after) => ({ answer: 'fixed', turnId: 'lane.builder.5',
    repro: { ...repro, initial: { state, reason: state ? null : 'setup-failed' }, rerun: { state: after, reason: null } } })
  const old = (after) => ({ verdict: 'reproduced', turnId: 'lane.reviewer.5', repro: { ...repro, initial: { state: 'red', reason: null }, rerun: { state: after, reason: null } } })
  const unmeasured = ['Not measured before the fix', 'quiet', 'setup-failed']
  for (const [name, check, shown, note] of [
    ['green before, green after', answered('green', 'green'), ['Not reproduced', 'quiet', null], 'Not reproduced'],
    ['green before, red after', answered('green', 'red'), ['Not reproduced', 'quiet', null], 'Not reproduced'],
    ['unmeasured before, green after', answered(null, 'green'), unmeasured, 'Not measured before the fix'],
    ['unmeasured before, red after', answered(null, 'red'), unmeasured, 'Not measured before the fix'],
    ['red before, green after', answered('red', 'green'), null, null],
    ['red before, red after', answered('red', 'red'), ['Still failing', 'fail', null], 'Still failing'],
    ['old flow, green after', old('green'), null, null],
    ['old flow, red after', old('red'), ['Still failing', 'fail', null], 'Confirmed'],
  ]) {
    const rows = journalOf(undefined).slice(0, 3).map((row, index) => ({ ...row, index }))
    rows[0] = { ...rows[0], report: { items: [items[0]], reason: null, docsIds: [] } }
    rows[2] = { ...rows[2], outcome: { ...rows[2].outcome, checks: [check] } }
    const item = { name: 'outward-rerun', endIndex: 2, phase: { id: 1 }, state: { label: 'Done', tone: 'ok' }, summaries: [], recordedChecks: [], outcome: rows[2].outcome }
    const lane = leanLaneNow({ adw_id: 'lean:s', goal: 's', status: 'done', running: false, tier: 'build', max_outward_checks: 5, phases: [], open_stages: [] },
      [], { matched: true, items: [], rows, passRows: rows, passes: [{ index: -1, label: 'Initial pass', groups: [{ number: 0, items: [item] }] }] }, Date.parse('2026-12-17T09:10:00Z'))
    const [stage] = lane.history[0].items
    assert.deepEqual([leanItemPassed(stage), stage.reruns.map(({ label, tone, detail }) => [label, tone, detail])], [!shown, shown ? [shown] : []], name)
    assert.deepEqual(lane.notes.filter((entry) => entry.label.startsWith('Final review · ')).map((entry) => entry.label.split(' · ')[1]), note ? [note] : [], name)
  }

  // A lane stopped after its check seats: the batch that owes answers lists every item, a historical one only the confirmed.
  const judged = [{ verdict: 'reproduced', turnId: 'lane.reviewer.5', repro: { writer: 'src/a.mjs:1' } }, { verdict: 'refuted', turnId: 'lane.reviewer.6' }]
  // A repeat turn after a batch that recorded no check was sent the review findings only.
  for (const [start, expected, checks = judged] of [[{ owesAnswers: true }, ['outward item first', 'outward item second']], [{}, ['outward item first']], [{}, [], []]]) {
    const rows = [journalOf(undefined)[0], { event: 'stage-end', stage: 'outward-check', outcome: { outwardId: 'lane.reviewer.4', checks } },
      { event: 'stage-start', stage: 'build', openFindingsTurn: 1, ...start }].map((row, index) => ({ ...row, index }))
    const building = { id: 1, name: 'build', status: 'running', started_at: '2026-12-17T09:00:00Z', recorded_end: false }
    const lane = leanLaneNow({ adw_id: 'lean:s', goal: 's', status: 'running', running: true, tier: 'build', max_outward_checks: 5, phases: [building], open_stages: ['build'] },
      [], { matched: true, items: [], passes: [], rows }, Date.parse('2026-12-17T09:10:00Z'))
    assert.deepEqual(lane.fixes, expected)
  }
})
