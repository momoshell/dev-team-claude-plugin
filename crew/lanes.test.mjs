import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { laneRows, main } from './lanes.mjs'
import { main as leftovers } from './leftovers.mjs'
import { main as steps } from './steps.mjs'
import { scratchDir, trackProcessGroupFile } from '../test/helpers.mjs'

const PR = 'https://github.com/o/r/pull/7'
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

function world() {
  const home = realpathSync(scratchDir('lanes-'))
  const root = join(home, '.crew')
  const archiveRoot = join(home, '.crew-journal-archive')
  const lane = (base, name, rows) => {
    const dir = join(base, `dt-${name}`, name)
    put(join(dir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
    put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: name }))
    put(join(dir, 'task', 'journal.jsonl'), jsonl(rows))
  }
  lane(root, 'alpha', [{ event: 'stage-start', stage: 'build' }, { event: 'verdict', stage: 'build', status: 'reviewed' }])
  lane(root, 'beta', [{ event: 'verdict', stage: 'build', status: 'stopped', reason: 'seat-unmeasured' }, { event: 'stage-end', stage: 'build' }])
  lane(root, 'gamma', [{ event: 'verdict', stage: 'review', status: 'reviewed' }, { event: 'pr', stage: 'publish', pr: { number: 7, url: PR } }])
  lane(archiveRoot, 'delta', [{ event: 'stage-start', stage: 'gate' }])
  const run = (argv, alive) => {
    const out = [], err = []
    const status = main(argv, { root, archiveRoot, alive, stdout: (t) => out.push(t), stderr: (t) => err.push(t) })
    return { status, out: out.join(''), err: err.join('') }
  }
  return { root, archiveRoot, run, lane: (name, rows, base = root) => lane(base, name, rows), done: () => rmSync(home, { recursive: true, force: true }) }
}
const lines = (text) => text.trim().split('\n')

test('leftovers reports missing non-mechanical outward reviews without counting them as empty', () => {
  const w = world(), at = '2026-11-20T00:00:00.000Z', head = 'a'.repeat(40)
  const scan = { role: 'reviewer', id: 'measured.reviewer.1', status: 'done', summary: 'Scanned', details: { items: [] } }
  const review = { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: [
    { id: 'follow-up', severity: 'should-fix', location: 'crew/example.mjs:1', summary: 'Keep the follow-up.' },
  ] }
  const raise = { event: 'tier-raised', from: 'mechanical', to: 'build' }
  const cases = [
    ['missing', 'build', []],
    ['listed', 'judge', [review]],
    ['mechanical', 'mechanical', [], undefined, [raise]],
    ['operator', 'build', [], 'operator'],
    ['measured', 'build', [{ event: 'envelope', outwardReview: true, counted: false, role: 'reviewer', id: scan.id,
      parsed: scan, defects: [], error: null, report: { items: [], reason: null, docsIds: [] } }]],
    ['roster', undefined, [{ event: 'roster', tier: 'build' }]],
    ['raised', 'mechanical', [raise]],
    ['unknown', undefined, []],
  ]
  try {
    const prefixes = new Map()
    for (const [i, [lane, tier, before, actor, after = []]] of cases.entries()) {
      const number = i + 1, url = `https://github.com/o/r/pull/${number}`
      w.lane(lane, [...before, { event: 'pr', stage: 'publish', at, actor, pr: { number, url } }, ...after], w.archiveRoot)
      put(join(w.archiveRoot, `dt-${lane}`, lane, 'task', 'lean.json'), JSON.stringify({ id: lane, tier }))
      prefixes.set(lane, `${lane} | ${url} | `)
    }
    let out = '', err = ''
    const deps = {
      root: w.root, archiveRoot: w.archiveRoot, now: () => Date.parse('2026-11-23'),
      run: (cmd, args) => cmd === 'git' && args[0] === 'remote' ? { status: 0, stdout: 'https://github.com/o/r.git' }
        : cmd === 'gh' && args[0] === 'pr' && args[1] === 'view' ? { status: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: head }) }
        : { status: 1 },
      stdout: (text) => { out += text }, stderr: (text) => { err += text },
    }
    assert.equal(leftovers([], deps), 0, err)
    const output = lines(out)
    const note = 'Outward review: Not measured: no outward review was recorded.'
    const expected = ['missing', 'listed', 'roster', 'raised'].map((lane) => prefixes.get(lane) + note)
    expected.push(`${prefixes.get('unknown')}Outward review: tier unknown`)
    assert.deepEqual(output.filter((line) => line.includes('Outward review:')).sort(), expected.sort())
    assert.ok(output.includes(`${prefixes.get('listed')}should-fix: crew/example.mjs:1 — Keep the follow-up. | reviewer | unknown`))
    assert.equal(output.at(-1), 'Lanes in window: 8 | listed with items: 1 | with none: 3 | incomplete outward review with no items listed: 4 | unreplayable in window: 0 | unreadable, repo or date unknown: 0 | no lane journal: 0')
    out = ''; err = ''
    assert.equal(leftovers(['--since', '2026-11-19'], deps), 0, err)
    assert.deepEqual(lines(out), output)
  } finally { w.done() }
})

test('steps counts a red fast check as a builder repeat but not an unmeasured one', () => {
  const w = world(), at = '2026-11-20T00:00:00.000Z'
  const builder = { event: 'seat-turn', stage: 'build', role: 'builder', at }
  try {
    const bounce = { event: 'lead-rulings', rulings: [{ id: 'lead-bounce', summary: 'Continue as directed' }] }
    const stopped = { event: 'verdict', status: 'stopped', reason: 'round-bound', at }
    const fetch = { event: 'stage-start', stage: 'fetch' }
    const basePaths = { event: 'stage-start', stage: 'base-paths' }
    const finishReturn = (launchedAt) => ({ event: 'finish-decision', choice: 'return', launchedAt, at })
    const rows = [
      builder, { event: 'check', check: 'fast-check', result: { status: 'red', reason: 'exit-nonzero' } },
      builder, { event: 'check', check: 'fast-check', result: { status: 'unmeasured', reason: 'timeout' } }, builder,
      { event: 'builder-continue', id: 'fast-checks.builder.3', progressTurns: 1 }, builder,
      { event: 'lead-bound-refund', id: 'fast-checks.builder.4', progressTurns: 2 }, bounce, builder,
      bounce, builder, { event: 'lead-rulings', rulings: [] }, builder,
      stopped,
    ]
    // A planning return has no base-paths triage; its decision can arrive late.
    rows.push({ event: 'stage-start', stage: 'plan' }, { event: 'seat-turn', stage: 'plan', role: 'planner', at },
      fetch, builder, finishReturn(rows.length), builder, stopped)
    // Fixed-plan finish passes retain triage, with or without a return row.
    rows.push(finishReturn(rows.length), basePaths, fetch, builder, stopped, basePaths, fetch, builder)
    const openFix = { ...builder, openFindingsFix: true }
    rows.push(openFix, { event: 'stage-start', stage: 'replan' }, { event: 'seat-turn', stage: 'replan', role: 'planner', at }, openFix)
    const sibling = '2026-11-19T00:00:00.000Z', plain = '2026-11-18T00:00:00.000Z', numbered = '2026-11-17T00:00:00.000Z'
    w.lane('fast-checks', [{ ...stopped, at: sibling }])
    renameSync(join(w.root, 'dt-fast-checks', 'fast-checks'), join(w.root, 'dt-fast-checks', 'fast-checks.archive-2'))
    w.lane('fast-checks', [{ ...stopped, at: Date.parse(numbered) }], w.archiveRoot)
    renameSync(join(w.archiveRoot, 'dt-fast-checks'), join(w.archiveRoot, 'dt-fast-checks.archive-2'))
    w.lane('fast-checks', [{ ...stopped, at: Date.parse(plain) }], w.archiveRoot)
    w.lane('fast-checks', rows)
    const run = (flags) => {
      let out = '', err = ''
      const status = steps(['--since', numbered, ...flags], { root: w.root, archiveRoot: w.archiveRoot, now: () => Date.parse('2026-11-24'), stdout: (t) => { out += t }, stderr: (t) => { err += t } })
      assert.equal(status, 0, err)
      return out
    }
    const { lanes, stops, stops_by_kind: groups, totals } = JSON.parse(run(['--json']))
    const copies = lanes.filter((lane) => lane.lane === 'fast-checks')
    assert.deepEqual(copies.map((lane) => [lane.started_at, lane.archived]), [[at, false], [sibling, true], [plain, true], [numbered, true]])
    assert.deepEqual(stops.filter(({ stage }) => stage === null).map(({ lane, at, reason }) => [lane, at, reason]),
      [at, sibling, plain, numbered].map((time) => ['fast-checks', time, 'round-bound']))
    const kind = groups.kinds.find(({ stage }) => stage === null)
    assert.deepEqual([groups.lanes_listed, groups.lanes_with_stops, kind.lanes, kind.stops, totals.excluded], [8, 4, 4, 4, 4])
    const triggers = ['fast-check-red', 'unclassified', 'builder-continue', 'lead-bound-refund', 'lead-bounce', 'unclassified',
      'finish-return', 'unclassified', 'finish-triage', 'finish-triage', 'open-findings', 'replan']
    const builderTurns = triggers.length + 1
    assert.deepEqual(lanes.find((lane) => lane.lane === 'fast-checks').repeat_builders, triggers.map((trigger, i) => ({ turn: i + 2, trigger })))
    assert.equal(totals.repeat_builders.builder_turns, builderTurns)
    const text = run([])
    assert.ok(text.includes(`builder repeats: ${triggers.map((trigger, i) => `#${i + 2} ${trigger}`).join(', ')}`))
    for (const trigger of new Set(triggers)) {
      const count = triggers.filter((value) => value === trigger).length
      assert.equal(totals.repeat_builders.by_trigger[trigger], count, trigger)
      assert.ok(text.includes(`${trigger}: ${count} of ${builderTurns}`), trigger)
    }
  } finally { w.done() }
})

test('steps keeps the trigger of a builder turn across a pause', () => {
  const w = world(), at = '2026-11-20T00:00:00.000Z'
  const builder = { event: 'seat-turn', stage: 'build', role: 'builder', at }
  const paused = { event: 'verdict', status: 'stopped', reason: 'paused', at }
  const rows = [builder]
  const returned = () => ({ event: 'finish-decision', choice: 'return', launchedAt: rows.length, at })
  // A fast child writes its turn before the decision row lands; `launchedAt` still places the launch after the pause.
  const resumed = (before, turn = builder) => {
    rows.push(...before, paused)
    const decision = returned()
    rows.push(turn, decision)
  }
  try {
    resumed([{ event: 'builder-continue' }])
    resumed([{ event: 'verdict', status: 'reviewed', verdict: 'changes-needed' }])
    resumed([{ event: 'stage-start', stage: 'suite-repair' }], { ...builder, stage: 'suite-repair' })
    resumed([{ event: 'lead-rulings', rulings: [{ id: 'lead-bounce' }] }])
    resumed([])
    rows.push({ event: 'check', check: 'fast-check', result: { status: 'red' } }, paused)
    rows.push(returned(), paused)
    rows.push(returned(), builder)
    // A finish pass paused before its first builder turn is still that pass.
    rows.push({ ...paused, reason: 'round-bound' })
    rows.push(returned(), paused)
    rows.push(returned(), builder)
    w.lane('paused', rows)
    let out = ''
    assert.equal(steps(['--json'], { root: w.root, archiveRoot: w.archiveRoot, now: () => Date.parse('2026-11-23'), stdout: (t) => { out += t }, stderr: () => {} }), 0)
    assert.deepEqual(JSON.parse(out).lanes.find((lane) => lane.lane === 'paused').repeat_builders.map(({ trigger }) => trigger),
      ['builder-continue', 'review-changes', 'suite-red', 'lead-bounce', 'unclassified', 'fast-check-red', 'finish-return'])
  } finally { w.done() }
})

function seat(w, n) {
  const file = join(w.root, 'dt-deadplan', 'deadplan', 'seat-runtime', `acp-seat-${n}`, 'acp', 'planner', 'pgid')
  mkdirSync(dirname(file), { recursive: true })
  const tracked = trackProcessGroupFile(join(w.root, `seat-pgid-${n}`)), startedAt = Date.now()
  const spawned = spawnSync(process.execPath, ['-e', `const {spawn} = require('node:child_process'); const {writeFileSync} = require('node:fs'); const child = spawn('sleep', ['300'], {detached:true, stdio:'ignore'}); writeFileSync(process.argv[1], String(child.pid)); child.unref()`, tracked], { encoding: 'utf8' })
  assert.equal(spawned.status, 0, spawned.stderr)
  const pgid = Number(readFileSync(tracked, 'utf8'))
  put(file, String(pgid))
  put(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: dirname(file), startedAt, owner: { pid: 123, startedAt }, at: Date.now(), pid: pgid, evidence: { kind: 'pgid', file } }))
  const date = new Date(startedAt).toString().split(' ')
  return { pgid, ps: `${pgid} ${pgid} ${date[0]} ${date[1]} ${date[2]} ${date[4]} ${date[3]} sh -c pgid=${file}\n` }
}

test('lanes signals no seat process group of a dead run, in text or --json', () => {
  const w = world(), groups = [], calls = []
  try {
    w.lane('deadplan', [{ event: 'stage-start', stage: 'plan' }])
    put(join(w.root, 'dt-deadplan', 'deadplan', 'task', 'run.pid'), '123\n')
    const run = (argv, group) => {
      const out = [], err = []
      const status = main(argv, { root: w.root, archiveRoot: w.archiveRoot, alive: () => false, spawnSync: () => ({ status: 0, stdout: group.ps }), kill: (pid, sig) => { calls.push([pid, sig]); return process.kill(pid, sig) }, stdout: (t) => out.push(t), stderr: (t) => err.push(t) })
      assert.equal(status, 0, err.join(''))
      return out.join('')
    }
    const first = seat(w, 1); groups.push(first.pgid)
    const text = run([], first)
    assert.deepEqual(calls, [])
    assert.doesNotThrow(() => process.kill(-first.pgid, 0))
    assert.ok(!lines(text).some((line) => line.startsWith('stopped seat') || line.includes('not proven stopped')))
    assert.ok(lines(text).includes('deadplan | stopped | plan | run-died | not recorded | not archived'))
    const second = seat(w, 2); groups.push(second.pgid)
    const rows = JSON.parse(run(['--json'], second))
    assert.deepEqual(calls, [])
    assert.doesNotThrow(() => process.kill(-second.pgid, 0))
    const row = rows.find((row) => row.lane === 'deadplan')
    assert.deepEqual([row.status, row.reason], ['stopped', 'run-died'])
    assert.ok(!Object.hasOwn(row, 'seats'))
  } finally { for (const pgid of groups) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('a lane whose run died with no terminal row lists as stopped run-died; terminal tails and unproven pids are unchanged', () => {
  const home = realpathSync(scratchDir('lanes-'))
  try {
    const root = join(home, '.crew'), archiveRoot = join(home, 'archive')
    const tails = [
      ['stopped', { event: 'verdict', status: 'stopped', reason: 'x' }, false],
      ['notified', { event: 'verdict', status: 'stopped', reason: 'review-cap' }, false, { event: 'run-end-command', ending: 'stopped', payload: 'review-cap', status: 'green' }],
      ['pr', { event: 'pr', pr: { url: PR } }, false],
      ['ready', { event: 'finish-ready' }, false],
      ['abandon', { event: 'finish-decision', choice: 'abandon' }, false],
      ['return', { event: 'finish-decision', choice: 'return' }, true],
      ['live', { event: 'stage-start', stage: 'build' }, false],
      ['unknown', { event: 'stage-start', stage: 'build' }, false],
      ['missing', { event: 'stage-start', stage: 'build' }, false],
    ]
    for (const [name, tail, , notification] of tails) {
      const dir = join(root, `dt-${name}`, name)
      put(join(dir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
      put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: name }))
      put(join(dir, 'task', 'journal.jsonl'), jsonl([tail, { event: 'stage-end' }, ...(notification ? [notification] : [])]))
      if (name !== 'missing') put(join(dir, 'task', 'run.pid'), name === 'live' ? '124\n' : name === 'unknown' ? '125\n' : '123\n')
    }
    const opts = { root, archiveRoot }
    const baseline = laneRows({ ...opts, alive: () => true })
    const actual = laneRows({ ...opts, alive: (pid) => pid === 123 ? false : pid === 124 ? true : null })
    for (const [name, , dead] of tails) {
      const row = actual.find((r) => r.lane === name)
      if (name === 'notified') assert.deepEqual([row.status, row.reason], ['stopped', 'review-cap'])
      if (dead) assert.deepEqual([row.status, row.reason], ['stopped', 'run-died'])
      else assert.deepEqual(row, baseline.find((r) => r.lane === name))
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('an archived lane with no terminal row lists as stopped archived-without-terminal-row, even with a dead pid', () => {
  const w = world()
  try {
    const task = join(w.archiveRoot, 'dt-delta', 'delta', 'task')
    const at = '2026-11-24T12:00:00.000Z', sha = 'a'.repeat(40)
    put(join(task, 'journal.jsonl'), jsonl([
      { event: 'check', check: 'base-ci', state: 'green', baseCommit: sha, repository: 'github.com/o/r', base: 'main', at },
      { event: 'stage-start', stage: 'gate' },
    ]))
    put(join(task, 'run.pid'), '123\n')
    const alive = () => false
    const rows = laneRows({ root: w.root, archiveRoot: w.archiveRoot, all: true, alive })
    const delta = rows.find((row) => row.lane === 'delta')
    assert.deepEqual([delta.status, delta.reason, delta.archived], ['stopped', 'archived-without-terminal-row', true])
    assert.equal(rows.find((row) => row.lane === 'alpha').status, 'reviewed')
    const json = JSON.parse(w.run(['--all', '--json'], alive).out)
    assert.deepEqual(json, rows)
    assert.deepEqual(json.find((row) => row.lane === 'delta').base_ci,
      { state: 'green', reason: null, sha, recorded_at: at, override: false })
    assert.equal(json.find((row) => row.lane === 'alpha').base_ci, null)
    assert.ok(lines(w.run(['--all'], alive).out).includes('delta | stopped | gate | archived-without-terminal-row | not recorded | archived'))

    const sibling = join(w.root, 'dt-alpha', 'alpha.archive-2')
    renameSync(join(w.root, 'dt-alpha', 'alpha'), sibling)
    for (const name of ['beta', 'gamma']) rmSync(join(w.root, `dt-${name}`), { recursive: true })
    for (let i = 0; i < 128; i++) w.lane(`archived-${i}`, [{ event: 'stage-start', stage: 'build' }], w.archiveRoot)

    const attempts = []
    const original = { readdirSync: fs.readdirSync, openSync: fs.openSync, readFileSync: fs.readFileSync }
    const siblingJournal = join(sibling, 'task', 'journal.jsonl')
    let result
    try {
      fs.readdirSync = (path, ...args) => {
        if (path === w.archiveRoot) attempts.push(`readdirSync ${path}`)
        return original.readdirSync(path, ...args)
      }
      for (const method of ['openSync', 'readFileSync']) {
        fs[method] = (path, ...args) => {
          if (typeof path === 'string' && (path === siblingJournal || (path.startsWith(w.archiveRoot + sep) && path.endsWith(`${sep}journal.jsonl`)))) {
            attempts.push(`${method} ${path}`)
            throw new Error('archived journal is unreadable')
          }
          return original[method](path, ...args)
        }
      }
      syncBuiltinESMExports()
      result = w.run([])
    } finally {
      Object.assign(fs, original)
      syncBuiltinESMExports()
    }
    assert.equal(result.status, 0, result.err)
    assert.equal(result.out, '')
    assert.equal(attempts.length, 0, `unexpected archive I/O: ${attempts.slice(0, 4).join(', ')}`)
  } finally { w.done() }
})

test('a bogus flag or positional prints usage and exits 2', () => {
  const w = world()
  try {
    for (const argv of [['--bogus'], ['alpha']]) {
      const r = w.run(argv)
      assert.equal(r.status, 2)
      assert.equal(r.err, 'usage: crew lanes [--all] [--json]\n')
    }
  } finally { w.done() }
})

// MUTATION: drop unreadable_rows from the row and a status read past a truncated row prints as definite.
test('a journal with an unreadable row flags its status and reports the count', () => {
  const home = realpathSync(scratchDir('lanes-'))
  try {
    const root = join(home, '.crew')
    const dir = join(root, 'dt-eps', 'eps')
    put(join(dir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
    put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: 'eps' }))
    put(join(dir, 'task', 'journal.jsonl'), `${JSON.stringify({ event: 'stage-start', stage: 'review' })}\n{"event":"verdict","sta\n`)
    const run = (argv) => { const out = []; main(argv, { root, archiveRoot: join(home, 'archive'), stdout: (t) => out.push(t), stderr: () => {} }); return out.join('') }
    assert.match(run([]), /^eps \| running \(journal has 1 unreadable rows\) \| /)
    assert.equal(JSON.parse(run(['--json']))[0].unreadable_rows, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

// MUTATION: count an unread journal's rows as 0 and an unmeasured journal reads as a clean one.
test('a journal that cannot be read reports its unreadable-row count as null with the read error', () => {
  const home = realpathSync(scratchDir('lanes-'))
  try {
    const root = join(home, '.crew')
    const dir = join(root, 'dt-zeta', 'zeta')
    put(join(dir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
    put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: 'zeta' }))
    const out = []
    main(['--json'], { root, archiveRoot: join(home, 'archive'), stdout: (t) => out.push(t), stderr: () => {} })
    const [row] = JSON.parse(out.join(''))
    assert.equal(row.unreadable_rows, null)
    assert.equal(typeof row.unreadable_rows_reason, 'string')
    assert.notEqual(row.unreadable_rows_reason, '')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

// MUTATION: let the finish decision hide a concurrent early stop and lanes loses the reason.
test('a finish return preserves a concurrent stop in either order without reviving older stops', () => {
  const w = world()
  try {
    const ready = { event: 'finish-ready' }, decision = { event: 'finish-decision', choice: 'return' }
    const stop = { event: 'verdict', stage: null, status: 'stopped', reason: 'seat-unmeasured' }
    const question = 'Which contract applies?\nShould we keep the old one?'
    const seat = { role: 'builder', envelope: { status: 'escalate', summary: 'Builder blocked' }, question }
    const seatStop = { ...stop, reason: 'seat-escalated', observation: { ...seat, lead: 'Lead accepted' } }
    const leadStop = { ...stop, reason: 'lead-escalated', observation: { ...seat, lead: { summary: 'Operator input needed', details: { decision: 'escalate' } } } }
    const start = { event: 'stage-start', stage: 'build' }
    for (const [name, rows, status, reason, summary = null, stopQuestion = null] of [
      ['lead-stop', [ready, decision, leadStop, { event: 'stage-end' }], 'stopped', 'lead-escalated', 'Operator input needed', question],
      ['seat-stop', [ready, seatStop, decision], 'stopped', 'seat-escalated', 'Builder blocked', question],
      ['stop-first', [ready, stop, decision], 'stopped', 'seat-unmeasured'],
      ['decision-first', [ready, decision, stop], 'stopped', 'seat-unmeasured'],
      ['stop-after-ready', [leadStop, ready, { ...stop, reason: 'invalid-input' }], 'stopped', 'invalid-input'],
      ['question-only', [{ ...leadStop, observation: { question } }], 'stopped', 'lead-escalated', null, question],
      ['returned', [leadStop, ready, decision], 'returned', null],
      ['run-before-decision', [ready, leadStop, start, decision], 'running', null],
      ['run-after-decision', [ready, decision, seatStop, start], 'running', null],
      ['done', [leadStop, { event: 'pr', pr: { url: PR } }], 'done', null],
    ]) {
      w.lane(name, rows)
      put(join(w.root, `dt-${name}`, name, 'task', 'lean.json'), JSON.stringify({ id: name, onboarded: 'old-hash' }))
      const row = JSON.parse(w.run(['--json']).out).find((r) => r.lane === name)
      assert.equal(row.status, status, name)
      assert.equal(row.reason, reason, name)
      assert.equal(row.stop_summary, summary, name)
      assert.equal(row.stop_question, stopQuestion, name)
    }
  } finally { w.done() }
})

test('a child started before its anchored return decision invalidates the previous ready state', () => {
  const w = world()
  try {
    const ready = { event: 'finish-ready' }, start = { event: 'stage-start', stage: 'build' }
    const decision = { event: 'finish-decision', choice: 'return', launchedAt: 1 }
    for (const [name, rows, status] of [
      ['active', [ready, start, decision], 'running'],
      ['child-ready', [ready, start, ready, decision], 'ready-for-operator'],
      ['child-stopped', [ready, start, { event: 'verdict', status: 'stopped', reason: 'x' }, decision], 'stopped'],
    ]) {
      w.lane(name, rows)
      assert.equal(JSON.parse(w.run(['--json'], () => true).out).find((row) => row.lane === name).status, status, name)
    }
  } finally { w.done() }
})
