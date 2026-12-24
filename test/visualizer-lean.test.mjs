import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { startServer } from '../visualizer/server/server.mjs'
import { createLeanSource } from '../crew/lean-source.mjs'
import { taskBoard, leanStatus, tokenCell, durationCell } from '../visualizer/web/src/lib/fleet.js'
import { leanCheckStatus, leanCiPresentation, leanPullRequestUrl, leanStageStatus, leanStageSummary, leanView } from '../visualizer/web/src/lib/lean.js'
import { leanLaneNow } from '../visualizer/web/src/lib/lean-now.js'
import { createJournalSource } from '../visualizer/server/journal-source.mjs'
import { scratchDir } from './helpers.mjs'

const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const members = { planner: { agent: 'pi' }, builder: { agent: 'pi' } }

function lane(root, name, rows, suffix = '') {
  const dir = join(root, `dt-${name}`, `${name}${suffix}`)
  put(join(dir, 'crew.json'), JSON.stringify({ members }))
  put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: name, tier: 'build' }))
  put(join(dir, 'task', 'journal.jsonl'), jsonl(rows))
  put(join(dir, 'journal.jsonl'), jsonl([{ event: 'decoy' }]))
  return dir
}

async function withServer(work, overrides = {}) {
  const sandbox = scratchDir('lean-viz-')
  const crewRoot = join(sandbox, '.crew'), archiveRoot = join(sandbox, '.crew-journal-archive')
  mkdirSync(crewRoot); mkdirSync(archiveRoot)
  const handles = startServer({ port: 0, host: '127.0.0.1', crewRoot, home: sandbox, checkout: sandbox, leanArchiveRoot: archiveRoot, ...overrides })
  await new Promise((ok) => handles.server.once('listening', ok))
  const base = `http://127.0.0.1:${handles.server.address().port}`
  const get = async (path, options) => { const r = await fetch(base + path, options); return { status: r.status, body: await r.json() } }
  try { await work({ crewRoot, archiveRoot, get, base }) } finally {
    handles.server.closeAllConnections?.()
    await new Promise((ok) => handles.server.close(ok))
    rmSync(sandbox, { recursive: true, force: true })
  }
}
test('the latest stage names the open review, not the ended suite, in the summary and on both pages', () => {
  const root = scratchDir('lean-stages-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    for (const [name, starts] of [['first', ['review', 'suite']], ['second', ['suite', 'review']], ['nested', ['build', 'lead']]]) {
      const rows = starts.map(stage => ({ event: 'stage-start', stage, at: 1700000000000 }))
      if (name !== 'nested') rows.push({ event: 'check', stage: 'suite', at: 1700000001000 }, { event: 'stage-end', stage: 'suite', at: 1700000002000 })
      lane(crewRoot, name, rows)
    }
    lane(crewRoot, 'legacy', [{ event: 'check', stage: 'suite', check: 'proof' }, { event: 'stage-end', stage: 'suite', outcome: { status: 'done' } }])
    const runs = createLeanSource({ crewRoot, archiveRoot }).listRuns()
    const legacy = runs.find(r => r.goal === 'legacy')
    assert.deepEqual(legacy.open_stages, [])
    assert.equal(legacy.phases.length, 1); assert.equal(legacy.phases[0].status, 'done'); assert.equal(legacy.phases[0].checks.length, 1)
    for (const name of ['first', 'second']) {
      const run = runs.find(r => r.goal === name)
      assert.equal(run.latest_stage, 'review'); assert.deepEqual(run.open_stages, ['review']); assert.equal(leanView(run).stage, 'review')
    }
    const nested = runs.find(r => r.goal === 'nested')
    assert.deepEqual(nested.open_stages, ['build', 'lead']); assert.equal(leanView(nested).stage, 'build · lead')
    const task = readFileSync(new URL('../visualizer/web/src/lib/TaskList.svelte', import.meta.url), 'utf8')
    const detail = readFileSync(new URL('../visualizer/web/src/lib/LeanRunDetail.svelte', import.meta.url), 'utf8')
    assert.match(task, /leanLatestStage\(run\)/); assert.doesNotMatch(task, /phases\.at\(-1\)/); assert.match(detail, /\{#each lane\.work as line \(line\.id\)\}/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('waiting CI status keeps its words intact and its count below the label', () => {
  const checks = ['pass', 'pass', 'pass', 'pass', 'pending'].map(bucket => ({ bucket }))
  const { headline, detail } = leanCiPresentation({ running: true, ci: { state: 'waiting', checks } })
  assert.equal(headline, 'waiting on CI')
  assert.equal(detail, '4 of 5 passed')
  const task = readFileSync(new URL('../visualizer/web/src/lib/TaskList.svelte', import.meta.url), 'utf8')
  assert.match(task, /\{ci\?\.headline[^}]*\}[^\n]*\n\s*<\/span>\s*\{#if ci\?\.detail\}<small\b[^>]*>\{ci\.detail\}<\/small>/)
  assert.match(task, /\.ci-status\s*\{[^}]*white-space:\s*normal\b/)
  assert.doesNotMatch(task, /\.ci-status\s*\{[^}]*(?:overflow-wrap|word-break):\s*(?:anywhere|break-word|break-all)\b/)
})

test('lean lane tokens are the seat-turn usage sum, null with the unmeasured reason, with the turn count', () => {
  const root = scratchDir('lean-tokens-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  const builder = { event: 'seat-turn', role: 'builder', usage: { inputTokens: 32823, outputTokens: 3792, cachedReadTokens: 374528, cachedWriteTokens: 0, totalTokens: 411143 } }
  const lead = { event: 'seat-turn', role: 'lead', usage: { inputTokens: 6, outputTokens: 1674, cachedReadTokens: 25986, cachedWriteTokens: 10022, totalTokens: 37688 } }
  try {
    for (const [name, rows, value, text, turns] of [
      ['measured', [builder, lead], 448831, null, '2 of 2 turns carried usage'],
      ['missing', [{ event: 'seat-turn', usage: null, unmeasured: { usage: 'not-reported' } }, lead], null, 'not-reported', '1 of 2 turns carried usage'],
      ['empty', [], null, 'no seat-turn rows recorded', null],
      ['malformed', [{ event: 'seat-turn', usage: { ...builder.usage, inputTokens: -1 } }], null, 'usage-malformed', '0 of 1 turns carried usage'],
    ]) {
      lane(crewRoot, name, rows)
      const run = createLeanSource({ crewRoot, archiveRoot }).listRuns().find((r) => r.goal === name)
      const cell = tokenCell(run)
      assert.equal(cell.value, value); if (text) assert.equal(cell.text, text); assert.equal(cell.turns, turns)
      if (value !== null) { assert.deepEqual(run.metrics, { billed_input_tokens: 32829, billed_output_tokens: 5466, billed_cache_read_tokens: 400514, billed_cache_write_tokens: 10022 }); assert.equal('tokens' in run.pending, false) }
      else assert.ok(Object.values(run.metrics).every((v) => v === null))
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a red suite stage keeps its recorded reason and reads as a code check with no seat', () => {
  const root = scratchDir('lean-suite-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    lane(crewRoot, 'suite', [{ event: 'stage-start', stage: 'suite' }, { event: 'stage-end', stage: 'suite', outcome: { status: 'red', reason: 'exit-nonzero', code: 1, signal: null, timedOut: false } }])
    const [phase] = createLeanSource({ crewRoot, archiveRoot }).listRuns()[0].phases
    assert.deepEqual([phase.status, phase.reason, phase.kind, phase.role], ['red', 'exit-nonzero', 'check', null])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('proof check evidence keeps the recorded reason and each test row', () => {
  const root = scratchDir('lean-proof-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    const rows = [{ file: 'test/a.test.mjs', title: 'example', base: { state: 'green' }, build: { state: 'green' }, proven: false, reason: 'proof-not-red-on-base' }]
    const timedOut = [{ ...rows[0], reason: 'timeout', base: { state: null, reason: 'timeout' } }]
    const stage = { event: 'stage-start', stage: 'proof' }, check = { event: 'check', stage: 'proof', check: 'proof' }
    const initial = { ...check, timeoutMs: 120_000, result: { status: 'unmeasured', reason: 'proof-timeout', proofTimeoutMs: 120_000, rows: timedOut } }
    const retry = { ...check, retryOfTimeoutMs: 120_000, timeoutMs: 240_000, result: { status: 'red', reason: 'proof-unproven', rows } }
    const end = { event: 'stage-end', stage: 'proof' }
    lane(crewRoot, 'proof', [stage, initial, { ...end, outcome: initial.result }, stage, retry, { ...end, outcome: retry.result }])
    const checks = createLeanSource({ crewRoot, archiveRoot }).listRuns()[0].phases.map(phase => phase.checks[0])
    assert.deepEqual(checks.map(({ timeoutMs, retryOfTimeoutMs }) => [timeoutMs, retryOfTimeoutMs]), [[120_000, undefined], [240_000, 120_000]])
    const labels = ['Unmeasured · timed out (120000 ms budget)', 'Checks failed · retry after 120000 ms budget · new budget 240000 ms']
    assert.deepEqual(checks.map(check => leanCheckStatus(check).label), labels)
    assert.deepEqual(leanView({}, { rows: [initial, retry] }).lines.map(line => line.detail), labels.map(label => `proof: ${label}`))
    for (const [i, { result }] of checks.entries()) {
      const recorded = [initial, retry][i].result
      assert.equal(result.reason, recorded.reason)
      assert.deepEqual(result.rows, recorded.rows.map(({ file, title, proven, reason }) => ({ file, title, proven, reason })))
    }
    assert.match(readFileSync(new URL('../visualizer/web/src/lib/LeanRunDetail.svelte', import.meta.url), 'utf8'), /check\.result\.rows/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('review, second-review and lead stages carry their verdict or decision and never read as a plain pass', () => {
  const root = scratchDir('lean-verdict-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    const cases = [['review', 'verdict', 'changes-needed'], ['second-review', 'verdict', 'changes-needed'], ['lead', 'decision', 'bounce'], ['lead', 'decision', 'escalate'], ['review', 'verdict', 'pass'], ['lead', 'decision', 'accept']]
    lane(crewRoot, 'verdict', cases.flatMap(([stage, key, value]) => [{ event: 'stage-start', stage }, { event: 'stage-end', stage, outcome: { envelope: { status: 'done', details: { [key]: value } } } }]))
    const phases = createLeanSource({ crewRoot, archiveRoot }).listRuns()[0].phases
    assert.deepEqual(phases.map((phase) => phase.status), cases.map(([, , value]) => value))
    for (const phase of phases.slice(0, 4)) { const state = leanStageStatus(phase.status); assert.notEqual(state.tone, 'ok'); assert.notEqual(state.label, 'Stage ended') }
    for (const phase of phases.slice(4)) assert.equal(leanStageStatus(phase.status).tone, 'ok')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('subagent and advisor usage are summed apart from the seat total with measured of total rows', () => {
  const root = scratchDir('lean-side-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    const usage = { billed_input_tokens: 1000, billed_output_tokens: 200, billed_cache_write_tokens: 30, billed_cache_read_tokens: 4 }
    lane(crewRoot, 'side', [{ event: 'seat-turn', usage: { inputTokens: 1, outputTokens: 2, cachedWriteTokens: 3, cachedReadTokens: 4 } }, { subagent_usage: {}, usage }, { subagent_usage: {}, usage: null }, { advisor_usage: { usage } }])
    lane(crewRoot, 'old', [{ event: 'stage-start', stage: 'suite' }])
    lane(crewRoot, 'malformed-side', [{ subagent_usage: {}, usage: { ...usage, billed_input_tokens: -1 } }, { advisor_usage: { usage: null } }, { subagent_usage: null, usage }, { advisor_usage: null }])
    const runs = createLeanSource({ crewRoot, archiveRoot }).listRuns(), run = runs.find((r) => r.goal === 'side'), old = runs.find((r) => r.goal === 'old')
    assert.deepEqual(run.usage_subagents, { measured: 1, total: 2, billed_tokens: 1234 })
    assert.deepEqual(run.usage_advisor, { measured: 1, total: 1, billed_tokens: 1234 })
    assert.deepEqual(run.metrics, { billed_input_tokens: 1, billed_output_tokens: 2, billed_cache_read_tokens: 4, billed_cache_write_tokens: 3 })
    assert.equal(tokenCell(run).value, 10)
    assert.equal(tokenCell(run).subagents, 'Subagents: 1,234 tokens · 1 of 2 rows carried usage')
    assert.equal(tokenCell(run).advisor, 'Advisor: 1,234 tokens · 1 of 1 rows carried usage')
    assert.equal(old.usage_subagents, null); assert.equal(old.usage_advisor, null)
    assert.equal(tokenCell(old).subagents, null); assert.equal(tokenCell(old).advisor, null)
    assert.equal(old.pending.tokens, 'no seat-turn rows recorded')
    const malformed = runs.find((r) => r.goal === 'malformed-side')
    for (const summary of [malformed.usage_subagents, malformed.usage_advisor]) assert.deepEqual(summary, { measured: 0, total: 2, billed_tokens: null })
    assert.equal(tokenCell(malformed).subagents, 'Subagents: not measured · 0 of 2 rows carried usage')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const q = (name, extra = {}) => `repo_slug=dt-${name}&task_slug=${name}&adw_id=lean%3A${name}` + Object.entries(extra).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('')

test('stage-end outcomes set phase status from halt, held, envelope and threw, else unknown with a reason', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const cases = [
      [{ halt: { status: 'stopped', reason: 'round-bound', pr: null } }, 'stopped', 'round-bound'],
      [{ held: { reason: 'insufficient', envelope: { status: 'insufficient' } } }, 'held', 'insufficient'],
      [{ envelope: { role: 'builder', status: 'insufficient' } }, 'insufficient', null],
      [{ envelope: { status: 'done' } }, 'done', null],
      [{ envelope: {} }, 'unknown', 'envelope records no status'],
      [{ threw: { message: 'x' } }, 'failed', 'stage threw'],
      [null, 'unknown', 'stage-end records no outcome'],
      [{}, 'unknown', 'stage-end outcome records no status'],
    ]
    lane(crewRoot, 'outcomes', cases.flatMap(([outcome], i) => [{ event: 'stage-start', stage: `s${i}` }, { event: 'stage-end', stage: `s${i}`, outcome }]))
    const [run] = (await get('/api/sessions')).body.runs
    assert.deepEqual(run.phases.map(({ status, reason }) => [status, reason]), cases.map(([, status, reason]) => [status, reason]))
  })
})

test('seat sessions of one turn list base, rerun, repair, repair.rerun as crew show orders them', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const dir = lane(crewRoot, 'order', [])
    for (const suffix of ['', '.repair', '.repair.rerun', '.rerun']) put(join(dir, 'task', 'lean', 'planner', `p.planner.1${suffix}.jsonl`), suffix || 'base')
    const body = (await get(`/api/seat-sessions?${q('order', { role: 'planner' })}`)).body
    assert.deepEqual(body.sessions.map((session) => session.raw), ['base', '.rerun', '.repair', '.repair.rerun'])
  })
})

test('an archived lane with no terminal row reads stopped, never running, in listRuns and the board', () => {
  const sandbox = scratchDir('lean-viz-')
  try {
    const crewRoot = join(sandbox, '.crew'), archiveRoot = join(sandbox, '.crew-journal-archive')
    const at = 1_700_000_000_000, start = { event: 'run-start', at }
    const activity = { event: 'stage-start', stage: 'gate', at: at + 60_000 }
    lane(archiveRoot, 'x-open', [start, activity])
    lane(crewRoot, 'y-rev', [start, { event: 'verdict', stage: 'review', status: 'reviewed', at: activity.at }], '.archive-2026-11-01')
    lane(archiveRoot, 'z-stop', [{ event: 'verdict', status: 'stopped', reason: 'seat-unmeasured' }, { event: 'stage-end' }])
    lane(crewRoot, 'w-live', [{ event: 'stage-start', stage: 'build' }])
    const dead = lane(crewRoot, 'dead', [start, activity])
    put(join(dead, 'task', 'run.pid'), '42\n')
    const runs = createLeanSource({ crewRoot, archiveRoot, alive: () => false }).listRuns()
    for (const name of ['x-open', 'y-rev', 'dead']) {
      const run = runs.find((r) => r.task_slug === name)
      const reason = name === 'dead' ? 'run-died' : 'archived-without-terminal-row'
      const pending = name === 'dead' ? /discovery does not establish when the run ended/ : /archived without a terminal row/
      assert.deepEqual([run.status, run.reason, run.running], ['stopped', reason, false], name)
      assert.deepEqual([leanStatus(run).key, leanStatus(run).word, leanStatus(run).why], ['aborted', 'stopped', reason], name)
      assert.deepEqual([run.ended_at, run.duration_ms], [null, null], name)
      assert.match(run.pending.ended_at, pending)
      assert.match(run.pending.duration_ms, pending)
      assert.deepEqual(durationCell(run), { value: null, dashed: true, text: run.pending.duration_ms, title: run.pending.duration_ms })
    }
    const live = runs.find((r) => r.task_slug === 'w-live'), stopped = runs.find((r) => r.task_slug === 'z-stop')
    assert.deepEqual([live.status, live.reason, live.running], ['running', null, true])
    assert.deepEqual([stopped.status, stopped.reason, stopped.running], ['stopped', 'seat-unmeasured', false])
    assert.equal(taskBoard(runs, { showArchived: true }).counts.open, 1)
    const tagged = runs.map((run) => ['x-open', 'w-live'].includes(run.task_slug) ? { ...run, machine: 'peer' } : run)
    const peers = [{ name: 'peer', readable: true }, { name: 'gone', readable: false }, { name: 'idle', readable: true }]
    const counts = (options) => taskBoard(tagged, { peers, ...options }).machines?.map(({ key, count }) => [key, count])
    assert.deepEqual(counts({}), [['all', 2], ['local', 1], ['remote:peer', 1], ['remote:gone', null], ['remote:idle', 0]])
    assert.deepEqual(counts({ showArchived: true }), [['all', 5], ['local', 3], ['remote:peer', 2], ['remote:gone', null], ['remote:idle', 0]])
  } finally { rmSync(sandbox, { recursive: true, force: true }) }
})

test('a run that died keeps the stage it died in open, whether the death is inferred or journaled', async () => {
  const sandbox = scratchDir('lean-viz-')
  try {
    const crewRoot = join(sandbox, '.crew'), at = 1_700_000_000_000
    const row = (minute, extra) => ({ at: at + minute * 60_000, ...extra })
    const rows = [row(0, { event: 'run-start' }),
      // An earlier pass stopped with a review start left open behind it.
      row(1, { event: 'stage-start', stage: 'review' }), row(2, { event: 'verdict', stage: 'review', status: 'stopped', reason: 'seat-unmeasured' }),
      row(3, { event: 'stage-start', stage: 'build' }), row(4, { event: 'stage-end', stage: 'build', outcome: { envelope: { status: 'done' } } }),
      row(5, { event: 'stage-start', stage: 'outward-review' }), row(6, { event: 'stage-end', stage: 'outward-review', outcome: { envelope: { status: 'done' } } }),
      row(7, { event: 'stage-start', stage: 'outward-check' })]
    const death = row(9, { event: 'verdict', stage: null, status: 'stopped', reason: 'run-died', observation: { pid: 42 } })
    for (const [name, journal] of [['inferred', rows], ['journaled', [...rows, death]]]) put(join(lane(crewRoot, name, journal), 'task', 'run.pid'), '42\n')
    // A finish run can write its first stage before the return decision row: the death ends that pass again.
    lane(crewRoot, 'returned', [...rows, death, row(10, { event: 'stage-start', stage: 'base-paths' }), row(11, { event: 'finish-decision', choice: 'return', launchedAt: 9, notesSha256: null })])
    lane(crewRoot, 'resumed', [...rows, death, row(10, { event: 'stage-start', stage: 'base-paths' }), row(11, { event: 'stage-end', stage: 'base-paths', outcome: { status: 'green' } })])
    // An operator records the PR long after a done verdict that carries no time.
    lane(crewRoot, 'recorded', [row(0, { event: 'run-start' }), row(1, { event: 'stage-start', stage: 'build' }), row(2, { event: 'stage-end', stage: 'build', outcome: { envelope: { status: 'done' } } }),
      { event: 'verdict', stage: null, status: 'done' }, row(500, { event: 'pr', actor: 'operator', pr: { number: 7 } })])
    const runs = createLeanSource({ crewRoot, alive: () => false, visualizerDetail: true }).listRuns()
    const returned = runs.find((r) => r.task_slug === 'returned')
    assert.deepEqual(returned.phases.filter(({ id }) => returned.open_phase_ids.includes(id)).map(({ name }) => name), ['base-paths'])
    for (const name of ['inferred', 'journaled']) {
      const run = runs.find((r) => r.task_slug === name)
      assert.deepEqual([run.status, run.reason], ['stopped', 'run-died'], name)
      assert.deepEqual(run.phases.filter(({ id }) => run.open_phase_ids.includes(id)).map(({ name }) => name), ['outward-check'], name)
      assert.equal(leanLaneNow(run, [], { matched: true, items: [], passes: [], rows: [] }, at + 600_000).path.stopped, 'Final review', name)
    }
    // The verdict's time is when the death was found, so it never ends the round, before or after a return.
    const journals = createJournalSource({ crewRoot, lean: createLeanSource({ crewRoot }) })
    for (const name of ['journaled', 'returned', 'resumed']) {
      const run = runs.find((r) => r.task_slug === name)
      const dead = leanLaneNow(run, [], leanStageSummary(run, journals.readJournal(run)), at + 600_000).history.find((r) => r.state?.label === 'Stopped · run-died')
      assert.deepEqual([dead.end, dead.unended, dead.partial, dead.span], [null, true, true, 180_000], name)
    }
    const recorded = runs.find((r) => r.task_slug === 'recorded')
    const [round] = leanLaneNow(recorded, [], leanStageSummary(recorded, journals.readJournal(recorded)), at + 600_000).history
    assert.deepEqual([round.state.label, round.end, round.unended, round.partial, round.span], ['PR #7', null, true, true, 60_000])
  } finally { rmSync(sandbox, { recursive: true, force: true }) }
})

test('VS2 listed check statuses match full journal rows', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const cases = [
      [{ accepted: true, result: { status: 'red' } }, 'Baseline accepted · checks failed', 'attention'],
      [{ accepted: true, result: { status: 'green' } }, 'Baseline accepted · checks passed', 'ok'],
      [{ accepted: true }, 'Baseline accepted · outcome not recorded', 'quiet'],
      [{ accepted: false, status: 'green', code: 0 }, 'Baseline rejected', 'fail'],
      ...[['green', 'Checks passed', 'ok'], ['red', 'Checks failed', 'fail'], ['done', 'Stage ended', 'ok'],
        ...['ok', 'pass', 'passed', 'completed', 'success', 'reviewed'].map((s) => [s, s, 'ok']),
        ...['failed', 'fail', 'error'].map((s) => [s, s, 'fail']),
        ...['stopped', 'blocked', 'escalated', 'changes-needed'].map((s) => [s, s.replaceAll('-', ' '), 'attention']),
        ['running', 'No stage-end record', 'quiet'], ['skipped', 'Skipped', 'quiet'], ['mystery', 'mystery', 'quiet']
      ].map(([status, label, tone]) => [{ status, code: 9 }, label, tone]),
      [{ code: 0 }, 'Exit code 0 recorded', 'quiet'],
      [{ code: 3 }, 'Exit code 3 recorded', 'fail'],
      [{ code: -1 }, 'Exit code -1 recorded', 'fail'],
      ...[{ code: '0' }, null, 'text', 4, [], {}].map((result) => [result, 'Outcome not recorded', 'quiet']),
      [undefined, 'Outcome not recorded', 'quiet'],
    ]
    const rows = cases.map(([result], i) => ({ event: 'check', stage: 'build', ...(i ? { check: `check-${i}` } : {}), result }))
    lane(crewRoot, 'statuses', [{ event: 'stage-start', stage: 'build' }, ...rows])
    const fast = { event: 'check', check: 'fast-check', stage: 'fast-check', command: 'verify quick' }
    lane(crewRoot, 'recovered', [
      { event: 'stage-start', stage: 'fast-check' },
      { ...fast, result: { status: 'unmeasured', reason: 'timeout' } },
      { ...fast, retry: true, result: { status: 'green', reason: null } },
      { event: 'stage-end', stage: 'fast-check', outcome: { status: 'green' } },
      { event: 'verdict', status: 'done' },
    ])
    lane(crewRoot, 'asked', [{ event: 'stage-start', stage: 'build' }, { event: 'verdict', stage: 'build', status: 'stopped', reason: 'lead-escalated',
      observation: { role: 'builder', question: 'Which rule wins?', lead: { role: 'lead', summary: 'Two rules in the task contradict each other.', details: { decision: 'escalate' } } } }])
    const runs = (await get('/api/sessions')).body.runs
    const asked = runs.find((r) => r.goal === 'asked')
    assert.deepEqual([asked.status, asked.stop_summary, asked.stop_question], ['stopped', 'Two rules in the task contradict each other.', 'Which rule wins?'])
    const ordinary = runs.find((r) => r.goal === 'statuses'), recovered = runs.find((r) => r.goal === 'recovered')
    const checks = ordinary.phases[0].checks
    assert.equal(checks[0].check, null)
    assert.equal(checks.length, rows.length)
    cases.forEach(([, label, tone], i) => {
      assert.deepEqual(leanCheckStatus(rows[i]), { label, tone })
      assert.deepEqual(leanCheckStatus(checks[i]), { label, tone })
    })
    const raw = (await get(`/api/journal?${q('recovered')}`)).body.rows.filter(row => row.event === 'check')
    const listed = recovered.phases[0].checks
    assert.deepEqual(listed.map(check => check.retry), [undefined, true])
    const outcomes = [{ label: 'Unmeasured · timed out', tone: 'quiet' }, { label: 'Checks passed · retry', tone: 'ok' }]
    assert.deepEqual(raw.map(leanCheckStatus), outcomes)
    assert.deepEqual(listed.map(leanCheckStatus), outcomes)
    assert.deepEqual([recovered.status, recovered.warning, ordinary.warning], ['done', 'fast-check timeout', undefined])
    assert.deepEqual([recovered.stop_summary, recovered.stop_question], [null, null])
    assert.equal(Object.hasOwn(recovered, 'merge_orders'), false)
    const task = readFileSync(new URL('../visualizer/web/src/lib/TaskList.svelte', import.meta.url), 'utf8')
    assert.match(task, /\{#if run\.warning\}<small>\{run\.warning\}<\/small>\{\/if\}/)
  })
})

test('LV2 terminal verdicts and pr rows settle a lane; empty journals are unknown', async () => {
  await withServer(async ({ crewRoot, get }) => {
    lane(crewRoot, 'stopped', [{ event: 'stage-start', stage: 'build' }, { event: 'verdict', stage: 'build', status: 'stopped', reason: 'runner-threw' }])
    lane(crewRoot, 'pub', [{ event: 'verdict', stage: 'review', status: 'reviewed' }, { event: 'stage-start', stage: 'publish' }, { event: 'pr', stage: 'start', pr: { number: 3, url: 'u' } }])
    lane(crewRoot, 'empty', [])
    const pr = { number: 4, url: 'https://github.com/o/r/pull/4' }
    const head = 'a'.repeat(40), at = 1_700_000_000_000
    const pending = { name: 'test', workflow: 'suite', bucket: 'pending', link: 'https://github.com/o/r/actions/runs/1/job/2', run: '1', job: '2' }
    const pass = { ...pending, bucket: 'pass' }, fail = { ...pending, bucket: 'fail' }
    const startCi = { event: 'stage-start', stage: 'ci', at }
    const progress = { event: 'ci-progress', stage: 'ci', head, checks: [pending], at: at + 1 }
    const wait = { event: 'check', stage: 'ci', check: 'ci', action: 'wait', at: at + 2 }
    const red = { status: 'red', reason: 'ci-red', head, checks: [fail] }
    const green = { status: 'green', reason: null, head, checks: [pass] }
    const endCi = { event: 'stage-end', stage: 'ci', at: at + 3 }
    const verdict = { event: 'verdict', stage: null, at: at + 4 }
    const repair = { event: 'stage-start', stage: 'ci-repair', at: at + 4 }
    const baseComparison = { ...wait, action: 'base-comparison', result: { status: 'green', reason: null, comparison: 'different' } }
    const cases = [
      ['waiting', [progress], 'running', null, 'waiting', pending, 0, progress.at],
      ['repairing', [{ ...wait, result: red }, baseComparison, { ...endCi, outcome: { repair: [] } }, repair], 'running', null, 'repair', fail, 1, repair.at],
      ['green', [{ ...wait, result: green }, { ...endCi, outcome: green }, { ...verdict, status: 'done', reason: null }], 'done', null, 'green', pass, 0, wait.at],
      ['ci-stopped', [{ ...wait, result: red }, { ...endCi, outcome: red }, { ...verdict, status: 'stopped', reason: 'ci-base-red', observation: red }, { ...progress, at: at + 5 }], 'stopped', 'ci-base-red', 'ci-base-red', fail, 0, verdict.at],
    ]
    for (const [name, tail] of cases) lane(crewRoot, name, [{ event: 'pr', stage: null, pr, awaitingCi: true, at: at - 1 }, startCi, ...tail])
    const byId = Object.fromEntries((await get('/api/sessions')).body.runs.map((run) => [run.adw_id, run]))
    assert.deepEqual([byId['lean:stopped'].status, byId['lean:stopped'].reason, byId['lean:stopped'].running], ['stopped', 'runner-threw', false])
    assert.deepEqual([byId['lean:pub'].status, byId['lean:pub'].reason], ['done', null]); assert.notEqual(byId['lean:pub'].ship.state, 'merged')
    assert.equal(byId['lean:empty'].status, 'unknown'); assert.ok(byId['lean:empty'].reason)
    assert.equal((await get('/api/sessions?status=stopped')).body.runs.length, 2)
    assert.equal('ci' in byId['lean:pub'], false)
    for (const [name, , status, reason, state, check, repair_round, updated] of cases) {
      const run = byId[`lean:${name}`]
      assert.deepEqual([run.status, run.reason, run.pr], [status, reason, pr], name)
      assert.deepEqual(run.ci, { state, checks: [check], head, repair_round, max_repairs: 2, updated_at: new Date(updated).toISOString(), timeout_ms: 3_600_000 }, name)
      assert.deepEqual(run.phases.at(-1).ci_checks, [check], name)
    }
  })
})

test('the stream reports a lane after its task journal changes', async () => {
  const calls = []
  await withServer(async ({ crewRoot, archiveRoot, base }) => {
    const dir = lane(crewRoot, 'live', [{ event: 'stage-start', stage: 'ci' }])
    for (let i = 0; i < 50; i++) lane(archiveRoot, `archived-${i}`, [])
    const controller = new AbortController()
    try {
      const response = await fetch(`${base}/api/stream`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /^text\/event-stream\b/)
      let connected = false, buffer = ''
      for await (const chunk of response.body) {
        buffer += Buffer.from(chunk).toString('utf8')
        let end
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, end + 2)
          buffer = buffer.slice(end + 2)
          if (!connected && frame === ': connected\n\n') {
            connected = true
            assert.deepEqual(calls, [crewRoot, archiveRoot].map((root) => [realpathSync(root), { recursive: true }]))
            appendFileSync(join(dir, 'task', 'journal.jsonl'), jsonl([{ event: 'ci-progress', stage: 'ci', checks: [] }]))
          }
          if (frame.startsWith(':')) continue
          assert.ok(connected, 'stream must acknowledge the subscription before sending data')
          const notice = /^data: \{"type":"journal","lane":"([a-z0-9][a-z0-9-]{0,62})"\}\n\n$/.exec(frame)
          if (notice && notice[1] !== 'live') continue
          return assert.equal(frame, 'data: {"type":"journal","lane":"live"}\n\n')
        }
      }
      assert.fail('stream closed before delivering a journal event')
    } finally { controller.abort() }
  }, { watch(path, options, notify) {
    calls.push([path, options])
    return watch(path, options, notify)
  } })
})

test('LV3 journal route reads task/journal.jsonl and refuses identity mismatches', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const dir = lane(crewRoot, 'j', [{ event: 'stage-start', stage: 'plan' }])
    appendFileSync(join(dir, 'task', 'journal.jsonl'), '{torn\n' + jsonl([{ event: 'stage-end', stage: 'plan' }]))
    const { body } = await get(`/api/journal?${q('j')}`)
    assert.equal(body.verified, true); assert.deepEqual(body.rows.map((row) => row.event), ['stage-start', 'stage-end'])
    assert.deepEqual(body.skipped_line_numbers, [2]); assert.equal(body.rows[1].line_number, 3); assert.ok(!('at' in body.rows[0]))
    const wrong = await get(`/api/journal?${q('j').replace('lean%3Aj', 'lean%3Aother')}`)
    assert.equal(wrong.body.rows.length, 0)
    assert.equal((await get(`/api/journal?${q('j')}`, { method: 'POST' })).status, 405)
  })
})

test('S6-2 a lane raised to judge serves its tech-lead sessions and reads at the raised tier with the added seat', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const cell = { agent: 'claude', model: 'anthropic/claude-opus-5', effort: 'high' }
    for (const [name, seats] of [['raised1', { ...members, lead: { agent: null, model: null }, 'tech-lead': cell }], ['raised2', undefined], ['plain', undefined]]) {
      const rows = name === 'plain' ? [] : [{ event: 'tier-raised', lane: name, stage: 'plan', from: 'build', to: 'judge', reason: 'protected-path', paths: ['crew/loop.mjs'], seats, at: 1 }]
      const dir = lane(crewRoot, name, rows)
      put(join(dir, 'task', 'lean', 'tech-lead', `${name}.tech-lead.1.jsonl`), 'recorded\n')
    }
    for (const name of ['raised1', 'raised2']) {
      const result = await get(`/api/seat-sessions?${q(name, { role: 'tech-lead' })}`)
      assert.equal(result.status, 200)
      assert.equal(result.body.sessions[0].raw, 'recorded\n')
    }
    assert.equal((await get(`/api/seat-sessions?${q('plain', { role: 'tech-lead' })}`)).status, 400)
    const runs = (await get('/api/sessions')).body.runs
    for (const [name, agent, model] of [['raised1', cell.agent, cell.model], ['raised2', null, null]]) {
      const run = runs.find((r) => r.task_slug === name)
      assert.equal(run.tier, 'judge')
      assert.deepEqual(run.seats.find((s) => s.role === 'tech-lead'), { role: 'tech-lead', agent, model, transport: 'lean-acp' })
      assert.ok(!run.seats.some((s) => s.role === 'lead'))
    }
    const plain = runs.find((r) => r.task_slug === 'plain')
    assert.equal(plain.tier, 'build')
    assert.ok(!plain.seats.some((s) => s.role === 'tech-lead'))
  })
})

test('LV4 seat sessions are served by role in numeric turn order, confined to the lane', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const dir = lane(crewRoot, 's', [{ event: 'stage-start', stage: 'plan' }])
    for (const stem of ['10', '2', '1', '1.repair']) put(join(dir, 'task', 'lean', 'planner', `s.planner.${stem}.jsonl`), `raw ${stem}\n`)
    put(join(dir, 'task', 'lean', 'builder', 's.builder.1.jsonl'), 'BUILDER\n')
    put(join(crewRoot, 'secret.jsonl'), 'SECRET\n')
    symlinkSync(join(crewRoot, 'secret.jsonl'), join(dir, 'task', 'lean', 'planner', 's.planner.3.jsonl'))
    const { body } = await get(`/api/seat-sessions?${q('s', { role: 'planner' })}`)
    assert.deepEqual(body.sessions.map((session) => session.raw), ['raw 1\n', 'raw 1.repair\n', 'raw 2\n', 'raw 10\n'])
    assert.ok(!JSON.stringify(body).includes('SECRET') && !JSON.stringify(body).includes('BUILDER'))
    assert.match(body.sessions[0].file, /^task\/lean\/planner\//)
    for (const role of ['../planner', 'outsider']) assert.equal((await get(`/api/seat-sessions?${q('s', { role })}`)).status, 400)
    assert.equal((await get(`/api/seat-sessions?${q('s', { role: 'planner' }).replace('lean%3As', 'lean%3Ax')}`)).body.sessions.length, 0)
    const none = await get(`/api/seat-sessions?${q('s', { role: 'builder' })}`)
    assert.equal(none.body.sessions.length, 1)
    rmSync(join(dir, 'task', 'lean', 'builder'), { recursive: true })
    assert.ok((await get(`/api/seat-sessions?${q('s', { role: 'builder' })}`)).body.absent)
  })
})

test('a lane journal that symlinks out of the lane is never read', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const dir = lane(crewRoot, 'leak', [])
    put(join(crewRoot, 'outside.jsonl'), jsonl([{ event: 'stage-start', stage: 'OUTSIDE' }]))
    rmSync(join(dir, 'task', 'journal.jsonl'))
    symlinkSync(join(crewRoot, 'outside.jsonl'), join(dir, 'task', 'journal.jsonl'))
    const { body } = await get(`/api/journal?${q('leak')}`)
    assert.deepEqual(body.rows, [])
    assert.ok(!JSON.stringify((await get('/api/sessions')).body).includes('OUTSIDE'))
  })
})

test('a lane is dated by its run-start and placed in the time window by it', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const at = Date.now() - 10_000
    lane(crewRoot, 'dated', [{ event: 'run-start', at, run_id: 'dated' }, { event: 'stage-start', stage: 'plan' }])
    lane(crewRoot, 'undated', [{ event: 'stage-start', stage: 'plan' }])
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
    const { runs } = (await get(`/api/sessions?since=${encodeURIComponent(since)}`)).body
    assert.deepEqual(runs.map((run) => [run.adw_id, run.started_at]), [['lean:dated', new Date(at).toISOString()]])
    const undated = (await get('/api/sessions')).body.runs.find((run) => run.adw_id === 'lean:undated')
    assert.equal(undated.started_at, null); assert.ok(undated.pending.started_at)
  })
})

test('a lane whose spec or crew file symlinks out of the lane is not listed', async () => {
  await withServer(async ({ crewRoot, get }) => {
    for (const [name, file] of [['spec-out', join('task', 'lean.json')], ['crew-out', 'crew.json']]) {
      const dir = lane(crewRoot, name, [{ event: 'stage-start', stage: 'plan' }])
      const outside = join(crewRoot, `${name}.json`)
      put(outside, readFileSync(join(dir, file), 'utf8'))
      rmSync(join(dir, file)); symlinkSync(outside, join(dir, file))
    }
    assert.deepEqual((await get('/api/sessions')).body.runs.map((run) => run.adw_id), [])
  })
})

test('LV-HF a lane whose last row is an operator pr row is done and hand-finished; the final pr row decides', async () => {
  await withServer(async ({ crewRoot, archiveRoot, get }) => {
    const stop = [{ event: 'verdict', stage: 'build', status: 'stopped', reason: 'seat-unmeasured' }, { event: 'stage-end', stage: 'build' }]
    const pr = { number: 5, url: 'https://github.com/o/r/pull/5' }
    const dir = lane(crewRoot, 'hf-live', stop)
    lane(archiveRoot, 'hf-arch', [...stop, { event: 'pr', actor: 'operator', pr }])
    lane(crewRoot, 'hf-loop', [...stop, { event: 'pr', actor: 'operator', pr }, { event: 'pr', stage: 'start', pr }])
    const at = 1_700_000_000_000, start = { event: 'run-start', at }
    const laterStop = { event: 'verdict', stage: 'build', status: 'stopped', reason: 'dirty-worktree', at: at + 10 }
    const operatorPr = { number: 6, url: 'https://github.com/o/r/pull/6' }
    const invalid = { event: 'pr', pr: [] }
    const stoppedWithPr = [
      ['loop-then-stop', [{ event: 'pr', pr }], pr, 'loop'],
      ['operator-then-stop', [{ event: 'pr', pr, awaitingCi: true }, { event: 'pr', actor: 'operator', pr: operatorPr }, invalid], operatorPr, 'operator'],
    ]
    for (const [name, rows] of stoppedWithPr) lane(crewRoot, name, [start, ...rows, laterStop])
    lane(crewRoot, 'invalid-then-stop', [start, invalid, laterStop])
    const byGoal = async () => Object.fromEntries((await get('/api/sessions')).body.runs.map((run) => [run.goal, run]))
    assert.equal((await byGoal())['hf-live'].status, 'stopped')
    assert.equal((await byGoal())['hf-live'].hand_finished, false)
    appendFileSync(join(dir, 'task', 'journal.jsonl'), jsonl([{ event: 'pr', actor: 'operator', pr }]))
    const runs = await byGoal()
    for (const name of ['hf-live', 'hf-arch']) {
      assert.equal(runs[name].status, 'done')
      assert.equal(runs[name].running, false)
      assert.equal(runs[name].hand_finished, true)
      assert.equal(runs[name].pr_actor, 'operator')
      assert.deepEqual(runs[name].pr, pr)
      assert.notEqual(runs[name].ship.state, 'merged')
    }
    assert.equal(runs['hf-loop'].status, 'done')
    assert.equal(runs['hf-loop'].hand_finished, false)
    assert.equal(runs['hf-loop'].pr_actor, 'loop')

    for (const [name, , expectedPr, actor] of stoppedWithPr) {
      const run = runs[name]
      assert.deepEqual(run.pr, expectedPr, name)
      assert.deepEqual([run.hand_finished, run.pr_actor], [actor === 'operator', actor], name)
      assert.deepEqual([run.ship.state, run.ship.reason], ['unmeasured', 'pull request recorded; merge state is not recorded in the lane'], name)
      assert.deepEqual([run.status, run.reason, run.running], ['stopped', laterStop.reason, false], name)
      assert.deepEqual([run.started_at, run.ended_at, run.duration_ms], [new Date(at).toISOString(), new Date(laterStop.at).toISOString(), 10], name)
      const status = leanStatus(run)
      assert.deepEqual([status.word, status.why], ['stopped', laterStop.reason], name)
      const now = leanLaneNow(run, [], { matched: false, items: [], passes: [] }, laterStop.at)
      assert.deepEqual([now.state, now.reason, now.finished, now.pr], ['Stopped', laterStop.reason, false, expectedPr], name)
      assert.equal(leanPullRequestUrl(now.pr), expectedPr.url, name)
    }
    const invalidOnly = runs['invalid-then-stop']
    assert.deepEqual([invalidOnly.pr, invalidOnly.hand_finished, invalidOnly.pr_actor], [null, false, null])
    assert.deepEqual([invalidOnly.ship.state, invalidOnly.ship.reason], ['unmeasured', 'lean lanes record no ship state'])
  })
})

test('VJ2 sessions: a crew root that is a file is unreadable with a null count and a reason, not an empty list', async () => {
  await withServer(async ({ crewRoot, get }) => {
    rmSync(crewRoot, { recursive: true, force: true }); writeFileSync(crewRoot, 'not a directory')
    const { body } = await get('/api/sessions')
    assert.deepEqual(body.runs, [])
    assert.equal(body.sources.lean.readable, false); assert.match(body.sources.lean.absent, /unreadable: ENOTDIR/)
    assert.equal(body.sources.lean.runs, null)
    assert.equal(body.degraded, true)
  })
})

test('LS1 a lane\'s last finish-ready or finish-decision row decides ready-for-operator, abandoned, returned or done', async () => {
  await withServer(async ({ crewRoot, get }) => {
    const ready = { event: 'finish-ready' }, stop = { event: 'verdict', stage: 'build', status: 'stopped' }, pr = { number: 7 }
    const decision = (lane, choice) => ({ event: 'finish-decision', lane, choice, notesSha256: null })
    const cases = [
      // MUTATION: read ready as running.
      ['ready', [stop, ready], 'ready-for-operator', false, null],
      // MUTATION: read abandon as running.
      ['abandoned', [stop, ready, decision('abandoned', 'abandon')], 'abandoned', false, null],
      // MUTATION: drop the recorded PR on abandon.
      ['stale', [{ event: 'pr', pr }, stop, ready, decision('stale', 'abandon')], 'abandoned', false, pr],
      // MUTATION: read return as running.
      ['returned', [ready, decision('returned', 'return'), { event: 'run-start' }], 'returned', false, null],
      // MUTATION: drop the later stage-start check.
      ['ran', [ready, decision('ran', 'return'), { event: 'stage-start', stage: 'build' }], 'running', true, null],
      // MUTATION: stop resolving accepted PRs.
      ['accepted', [ready, { event: 'pr', pr }, decision('accepted', 'accept')], 'done', false, pr],
    ]
    for (const [name, rows] of cases) lane(crewRoot, name, rows)
    const runs = Object.fromEntries((await get('/api/sessions')).body.runs.map((run) => [run.goal, run]))
    for (const [name, , status, running, expectedPr] of cases) assert.deepEqual([runs[name].status, runs[name].running, runs[name].pr], [status, running, expectedPr], name)
  })
})

test('lean phases and the run take their times from timestamped journal rows; undated journals stay unknown', async () => {
  const B = 1_700_000_000_000, iso = (at) => new Date(at).toISOString()
  const begin = (stage, at) => ({ event: 'stage-start', stage, at })
  const end = (stage, at) => ({ event: 'stage-end', stage, outcome: { status: 'done' }, at })
  await withServer(async ({ crewRoot, get }) => {
    lane(crewRoot, 'timed', [{ event: 'run-start', at: B }, begin('build', B + 10), { event: 'verdict', stage: 'build', status: 'stopped', reason: 'gate-failed', at: B + 20 }, end('build', B + 35), { event: 'stage-end', stage: 'plan', at: 'bad' }])
    lane(crewRoot, 'legacy', [{ event: 'run-start', at: B }, { event: 'stage-start', stage: 'build' }, { event: 'verdict', stage: 'build', status: 'stopped', reason: 'gate-failed' }, { event: 'stage-end', stage: 'build', outcome: { status: 'done' } }])
    lane(crewRoot, 'open', [{ event: 'run-start', at: B }, begin('build', B + 5)])
    const runs = (await get('/api/sessions')).body.runs
    const by = (name) => runs.find((r) => r.task_slug === name)
    const timed = by('timed')
    assert.deepEqual([timed.phases[0].started_at, timed.phases[0].ended_at], [iso(B + 10), iso(B + 35)])
    assert.equal(timed.ended_at, iso(B + 35))
    assert.equal(timed.duration_ms, 35)
    assert.ok(!('ended_at' in timed.pending) && !('duration_ms' in timed.pending))
    const legacy = by('legacy')
    assert.deepEqual([legacy.phases[0].started_at, legacy.phases[0].ended_at, legacy.ended_at, legacy.duration_ms], [null, null, null, null])
    assert.match(legacy.pending.ended_at, /carry no timestamps/)
    assert.match(legacy.pending.duration_ms, /carry no timestamps/)
    const open = by('open')
    assert.equal(open.running, true)
    assert.deepEqual([open.ended_at, open.duration_ms], [null, null])
  })
})
