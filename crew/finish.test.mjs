import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { git, scratchDir, trackProcessGroupFile, treeDigest } from '../test/helpers.mjs'
import { createHash } from 'node:crypto'
import * as finishModule from './finish.mjs'
import { FinishRefusal, decideFinish, finishLane, main } from './finish.mjs'
import { openPullRequest } from './checks.mjs'
import { recordPr } from './record-pr.mjs'
import { projectHash, SUITE_TIMEOUT_DEFAULT_MS } from './onboard.mjs'
import { PROOF_TIMEOUT_DEFAULT_MS } from './proof.mjs'
import { laneRows, main as lanes } from './lanes.mjs'
import { showLane } from './show.mjs'
import { admitLane } from './active-lanes.mjs'
import { readLaneOverlap } from './lane-overlap.mjs'
import { probeAlive } from './run-pid.mjs'
import { checkoutDrift, checkoutState, writeContinuation } from './loop-continuation.mjs'

const FINDING = { id: 'R1', severity: 'must-fix', location: 'lib.mjs:1', summary: 'Fix the defect' }
const STOP = { reason: 'round-bound', observation: { stage: 'review', detail: 'three review rounds spent' } }
const PLANNER = {
  role: 'planner', id: 'lane9.planner.1', status: 'done', summary: 'planned',
  details: { subject: 'fix(crew): planned lane', plan_path: '/t/plan.md', tests: [{ file: 'src/widget.test.mjs', title: 'widget renders' }], files_in_scope: ['src/widget.svelte'], validation_lane: 'node --test src/widget.test.mjs' },
}
const BUILDER = { role: 'builder', id: 'lane9.builder.2', status: 'done', summary: 'built', details: { summary: 'built the change' } }
const builderRow = { event: 'envelope', role: 'builder', id: BUILDER.id, parsed: BUILDER, defects: [], error: null }

// A temp crew root holding one stopped lane; nothing is spawned and the worktree is a temp directory.
function fixture({ stage = 'review', builder = true, worktree = true, review = 'changes-needed', rows = null, planRecorded = true } = {}) {
  const base = scratchDir('crew-finish-')
  const root = join(base, 'crew')
  const taskDir = join(root, 'dt-lane9', 'lane9', 'task')
  const cwd = join(base, 'worktree')
  mkdirSync(taskDir, { recursive: true })
  if (worktree) mkdirSync(cwd)
  const spec = { id: 'lane9', cwd, taskDir, tier: 'build', shape: 'standard', brief: 'x', source: 's', branch: 'lane9', base: 'main', closes: [], suite: { command: 'npm', args: ['test'] } }
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(spec))
  writeFileSync(join(taskDir, 'planner-1.json'), JSON.stringify(PLANNER))
  const journal = rows ? [...rows] : [
    { event: 'run-start', stage: null },
    { event: 'envelope', role: 'planner', id: 'lane9.planner.1', parsed: PLANNER, defects: [], error: null },
    ...(builder ? [builderRow, { event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.3', parsed: { status: 'done' }, defects: [], error: null }] : []),
    { event: 'verdict', stage: 'review', status: 'reviewed', verdict: review, findings: [FINDING] },
    { event: 'verdict', stage, status: 'stopped', reason: STOP.reason, observation: STOP.observation },
  ]
  if (rows && planRecorded && !journal.some((row) => row.event === 'envelope' && row.role === 'planner')) journal.unshift({ event: 'envelope', role: 'planner', id: PLANNER.id, parsed: PLANNER, defects: [], error: null })
  writeFileSync(join(taskDir, 'journal.jsonl'), `${journal.map((r) => JSON.stringify(r)).join('\n')}\n`)
  return { base, root, taskDir, cwd }
}
const run = (f, extra = {}) => {
  const spawned = []
  const deps = { platform: 'linux', alive: () => true, spawnDetached: (file, args, opts) => { spawned.push({ file, args, opts }); return 4242 }, log: () => {}, ...extra }
  return { spawned, go: () => finishLane({ lane: 'lane9', root: f.root, deps }) }
}
const refusal = (f) => { try { run(f).go() } catch (e) { return e } return null }
const cleanup = (f) => rmSync(f.base, { recursive: true, force: true })
const rowsOf = (journalPath) => readFileSync(journalPath, 'utf8').trim().split('\n').map(JSON.parse)
const deathStop = (f) => {
  const row = rowsOf(join(f.taskDir, 'journal.jsonl')).find((row) => row.event === 'verdict' && row.status === 'stopped' && row.reason === 'run-died')
  assert.equal(row.observation.pid, 123)
  return { reason: row.reason, observation: row.observation }
}

test('finish skips scalar journal rows and refuses malformed rows (#2324)', () => {
  for (const [text, malformed] of [['3\n', false], ['{torn\n', true]]) {
    const f = fixture()
    try {
      appendFileSync(join(f.taskDir, 'journal.jsonl'), text)
      if (malformed) assert.throws(run(f).go, { reason: 'finish-unreadable', message: 'the lane journal has a malformed row' })
      else assert.doesNotThrow(run(f).go)
    } finally { cleanup(f) }
  }
  const dropped = { ...FINDING, severity: 'should-fix', id: '../bad' }
  const imported = { ...FINDING, id: '../bad' }
  const pass = { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: [dropped] }
  const changes = { ...pass, verdict: 'changes-needed', findings: [imported] }
  for (const [reviews, findings, warnings] of [
    [[pass], [], ['crew finish: 1 finding with a malformed ID ignored']],
    [[changes], [imported], []],
    [[pass, changes], [imported], ['crew finish: 1 finding with a malformed ID ignored']],
  ]) {
    const f = fixture({ rows: [builderRow, ...reviews, { event: 'verdict', status: 'stopped', ...STOP }] })
    try {
      const logs = [], attempt = run(f, { log: (line) => logs.push(line) })
      const { specPath } = attempt.go()
      assert.equal(attempt.spawned.length, 1)
      assert.deepEqual(JSON.parse(readFileSync(specPath, 'utf8')).finish.findings, findings)
      assert.deepEqual(logs.filter((line) => line.includes('malformed ID')), warnings)
    } finally { cleanup(f) }
  }
})

test('crew finish preserves journal row boundaries and reads the lane again', async (t) => {
  for (const kind of ['published', 'abandoned stop', 'abandoned ready']) {
    const r = kind === 'abandoned stop' ? null : ready(kind === 'published' ? [{ event: 'finish-decision', choice: 'accept' }, { event: 'pr', pr: PR }] : [{ event: 'finish-decision', choice: 'abandon' }])
    const f = r?.f ?? fixture({ rows: [{ event: 'verdict', status: 'stopped', reason: 'x' }, { event: 'finish-decision', choice: 'abandon' }] })
    try {
      const logs = [], errors = [], stderr = process.stderr.write
      process.stderr.write = (chunk) => { errors.push(String(chunk)); return true }
      try { assert.equal(await main(['lane9'], { crewRoot: f.root, log: (line) => logs.push(line) }), 0, kind) } finally { process.stderr.write = stderr }
      assert.ok(logs.includes(kind === 'published' ? `crew finish: lane=lane9 published ${PR.url}` : 'crew finish: lane=lane9 abandoned'))
      assert.doesNotMatch(errors.join(''), /finish-running/)
    } finally { cleanup(f) }
  }

  // Each command runs on a terminated journal, on the same one without its last LF, and on that one with a full disk.
  const stop = { event: 'verdict', stage: 'build', status: 'stopped', reason: 'lead-escalated' }
  const escalated = [{ event: 'stage-start', stage: 'build' }, { event: 'verdict', status: 'stopped', stage: 'review', reason: 'seat-escalated' }]
  const stopped = () => ({ f: fixture({ rows: [{ event: 'run-start' }, builderRow, stop] }) })
  const committed = 'a'.repeat(40), gitCalls = []
  const green = (stdout) => ({ status: 'green', code: 0, reason: null, stdout, stderr: '' })
  const cases = [
    ['abandon stop', 'abandon', stopped, 'abandoned'],
    ['abandon ready', 'abandon', ready, 'abandoned'],
    ['accept', 'accept', () => {
      const r = ready([], { spec: { wave: 'w1' } })
      return { ...r, deps: { ...r.deps, run: async (spec) => (spec.args[0] === 'api' ? { ...green(''), status: 'red', code: 1, reason: 'exit' } : r.deps.run(spec)) } }
    }, `published ${PR.url}`],
    ['return stop', 'return', stopped, 'stop=seat-escalated'],
    ['return ready', 'return', ready, 'stop=seat-escalated'],
    ['return planning stop', 'return', () => ({ f: fixture({ builder: false, rows: [{ event: 'stage-start', stage: 'plan' },
      { event: 'envelope', role: 'planner', id: PLANNER.id, parsed: PLANNER, defects: [], error: null }, { ...stop, stage: null }] }) }), 'stop=seat-escalated'],
    ['return paused', 'return', () => {
      const f = fixture({ rows: [{ ...stop, reason: 'paused', observation: { continuation: 'continuation-t.bin' } }] })
      git(f.cwd, 'init', '-qb', 'lane9'); git(f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty')
      writeContinuation(f.taskDir, 't', { log: [], stages: [], jumps: [], guidance: [], pausedStage: 'build', spec: { id: 'lane9', cwd: f.cwd }, checkout: checkoutState(f.cwd) })
      return { f }
    }, 'stop=seat-escalated'],
    ['return uncommit', 'return', () => ({
      f: fixture({ rows: [{ event: 'run-start' }, builderRow, { event: 'commit', head: committed }, { ...stop, stage: 'rebase' }] }),
      deps: { git: (_cwd, args) => { gitCalls.push(args[0]); return green(args[0] === 'rev-parse' ? committed : args[0] === 'symbolic-ref' ? 'lane9' : '') } },
    }), 'stop=seat-escalated'],
    ['rebase', 'rebase', () => {
      const pr = { ...PR, headRefName: 'lane9', baseRefName: 'main' }
      const f = fixture({ rows: [{ event: 'run-start' }, { event: 'verdict', status: 'done' }, { event: 'pr', lane: 'lane9', stage: 'operator', actor: 'operator', at: 1, pr }] })
      git(f.cwd, 'init', '-qb', 'lane9'); git(f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty')
      git(f.cwd, 'remote', 'add', 'origin', 'https://github.com/o/r.git')
      const live = { ...pr, state: 'OPEN', mergeable: 'CONFLICTING', headRefOid: git(f.cwd, 'rev-parse', 'HEAD').trim(), isCrossRepository: false }
      return { f, deps: { run: async ({ cwd, command, args }) => {
        if (command === 'gh') return green(JSON.stringify(live))
        const ran = spawnSync(command, args, { cwd, encoding: 'utf8' })
        return ran.status === 0 ? green(ran.stdout) : { ...green(ran.stdout), status: 'red', code: ran.status, reason: 'exit' }
      } } }
    }, `published ${PR.url}`, [{ event: 'run-start' }, { event: 'verdict', status: 'done' }]],
  ]
  for (const [name, choice, make, report, child = escalated] of cases) {
    const results = {}
    for (const mode of ['ended', 'unended', 'full']) {
      const made = make(), { f } = made
      t.after(() => cleanup(f))
      const journal = join(f.taskDir, 'journal.jsonl'), guidance = join(f.base, 'guidance'), specPath = join(f.taskDir, 'lean.json')
      writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), taskDir: f.taskDir }))
      writeFileSync(guidance, 'answer')
      if (mode !== 'ended') writeFileSync(journal, readFileSync(journal, 'utf8').slice(0, -1))
      const before = readFileSync(journal, 'utf8'), boundaries = []
      gitCalls.length = 0
      const deps = { ...made.deps, crewRoot: f.root, platform: 'linux', alive: () => false, now: () => 1000, log: () => {},
        openPullRequest: async () => { boundaries.push(readFileSync(journal, 'utf8')); return { status: 'green', reason: null, pr: PR } },
        spawnDetached: () => {
          boundaries.push(readFileSync(journal, 'utf8'))
          appendFileSync(journal, child.map((row) => `${JSON.stringify(row)}\n`).join(''))
          return 4242
        },
      }
      if (mode === 'full') deps.appendFileSync = (path, data, ...rest) => {
        if (data === '\n') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return appendFileSync(path, data, ...rest)
      }
      let failure = null
      const stderr = process.stderr.write, errors = []
      process.stderr.write = (chunk) => { errors.push(String(chunk)); return true }
      try {
        if (choice === 'rebase') assert.equal(await main(['lane9', '--rebase'], deps), mode === 'full' ? 1 : 0, errors.join(''))
        else failure = await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice, file: choice === 'return' ? guidance : undefined, deps }))
      } finally { process.stderr.write = stderr }
      if (mode === 'full') {
        if (choice === 'rebase') assert.match(errors.join(''), /finish-unreadable/)
        else assert.equal(failure, 'finish-unreadable', name)
        assert.equal(readFileSync(journal, 'utf8'), before, name)
        assert.deepEqual([boundaries, gitCalls.includes('reset'), readdirSync(f.taskDir).filter((file) => file.endsWith('.claim'))], [[], false, []], name)
        continue
      }
      assert.equal(failure, null, name)
      results[mode] = { boundaries, journal: readFileSync(journal, 'utf8') }
      if (mode === 'ended') continue
      assert.deepEqual(results.unended, results.ended, name)
      // Equal results alone would also pass if neither run launched.
      if (choice === 'rebase') assert.deepEqual(results.unended.boundaries, [`${before}\n`], name)
      const lines = results.unended.journal.split('\n')
      assert.equal(lines.pop(), '', name)
      for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), name)
      if (name === 'return uncommit') assert.deepEqual([gitCalls.includes('reset'), lines.filter((line) => JSON.parse(line).event === 'finish-uncommit').length], [true, 1])
      if (name === 'accept') assert.equal(JSON.parse(lines.at(-1)).event, 'wave-label-failed')
      if (name === 'return planning stop') assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.planning.entry, 'lead')
      if (name === 'return paused') assert.equal(existsSync(join(f.taskDir, 'resume.json')), true)
      const logs = []
      assert.equal(await main(['lane9'], { ...deps, log: (line) => logs.push(line) }), 0, name)
      assert.ok(logs.includes(`crew finish: lane=lane9 ${report}`), `${name}: ${logs.join('\n')}`)
    }
  }

  // A refusal before the line is ended leaves the journal's bytes alone.
  for (const [kind, reason] of [['torn', 'finish-unreadable'], ['moved head', 'finish-head-moved'], ['changed under claim', 'finish-running'], ['changed during head probe', 'finish-running']]) {
    const r = ready()
    t.after(() => cleanup(r.f))
    const journal = join(r.f.taskDir, 'journal.jsonl'), notes = join(r.f.base, 'notes')
    let expected = `${readFileSync(journal, 'utf8')}${kind === 'torn' ? '{torn' : '{"event":"note"}'}`
    writeFileSync(journal, expected)
    writeFileSync(notes, 'ok')
    const deps = { ...r.deps }
    if (kind === 'moved head') deps.run = async () => ({ status: 'green', stdout: 'c'.repeat(40) })
    if (kind === 'changed during head probe') deps.run = async (spec) => {
      expected += '\n{"event":"note"}'
      writeFileSync(journal, expected)
      return r.deps.run(spec)
    }
    if (kind === 'changed under claim') deps.readFileSync = (path, ...args) => {
      if (path === notes) { expected += '\n{"event":"note"}'; writeFileSync(journal, expected) }
      return readFileSync(path, ...args)
    }
    assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: r.f.root, choice: 'accept', file: notes, deps })), reason, kind)
    assert.equal(readFileSync(journal, 'utf8'), expected, kind)
    assert.equal(r.published.length, 0, kind)
  }
})

test('idle assertion failures never refuse a crew finish', () => {
  for (const kind of ['linux', 'missing', 'helper']) {
    const f = fixture()
    try {
      const deps = { platform: kind === 'linux' ? 'linux' : 'darwin', spawn: () => { if (kind === 'linux') assert.fail('Linux must not spawn'); throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } }
      if (kind === 'helper') deps.holdIdleSleep = () => { throw new Error('helper failed') }
      assert.doesNotThrow(run(f, deps).go)
      for (const name of ['run.pid', 'finish-5.claim']) assert.match(readFileSync(join(f.taskDir, name), 'utf8'), /^4242 /)
    } finally { cleanup(f) }
  }
})

test('a claim whose pid now names a later process is taken over (S3-4)', () => {
  for (const [startedAt, dead] of [[Date.now() - 86_400_000, true], [Math.round(performance.timeOrigin), false]]) {
    const f = fixture()
    try {
      // On Linux only another identity proves reuse; macOS still reads the old start time.
      writeFileSync(join(f.taskDir, 'finish-5.claim'), `${process.pid} ${startedAt}${dead ? ' linux=00000000-0000-0000-0000-000000000000:0' : ''}\n`)
      const readProc = (path) => path.endsWith('status') ? 'NSpid:\t1\n' : path.endsWith('boot_id') ? '1b4e28ba-2fa1-11d2-883f-0016d3cca427\n' : `1 (node) S${' 0'.repeat(18)} 987654 0\n`
      const attempt = run(f, { alive: (pid, at, ps, options) => probeAlive(pid, at, ps, { ...options, readProc }) })
      if (dead) { assert.doesNotThrow(attempt.go); assert.equal(attempt.spawned.length, 1) }
      else { assert.throws(attempt.go, { reason: 'finish-running' }); assert.equal(attempt.spawned.length, 0) }
    } finally { cleanup(f) }
  }
})

test('--abandon of a dead run stops its proven seat process groups and logs unproven ones; an abandon of a live-run stop signals nothing', async () => {
  const stopped = fixture()
  try {
    const file = join(stopped.taskDir, '..', 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid')
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '999999')
    const startedAt = Date.now()
    writeFileSync(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(file, '..'), startedAt, owner: { pid: 123, startedAt }, at: startedAt, pid: 999999, evidence: { kind: 'pgid', file } }))
    const signals = [], logs = []
    assert.deepEqual(await decideFinish({ lane: 'lane9', root: stopped.root, choice: 'abandon', deps: { alive: () => true, kill: (...args) => signals.push(args), log: (line) => logs.push(line) } }), { lane: 'lane9', choice: 'abandon' })
    assert.deepEqual(signals, [])
    assert.ok(!logs.some((line) => line.includes('seat ')))
  } finally { cleanup(stopped) }

  const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
  let pgid
  try {
    writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
    const file = join(f.taskDir, '..', 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid')
    mkdirSync(join(file, '..'), { recursive: true })
    const tracked = trackProcessGroupFile(join(f.base, 'seat-pgid')), startedAt = Date.now()
    const spawned = spawnSync(process.execPath, ['-e', `const {spawn} = require('node:child_process'); const {writeFileSync} = require('node:fs'); const child = spawn('sleep', ['300'], {detached:true, stdio:'ignore'}); writeFileSync(process.argv[1], String(child.pid)); child.unref()`, tracked], { encoding: 'utf8' })
    assert.equal(spawned.status, 0, spawned.stderr)
    pgid = Number(readFileSync(tracked, 'utf8'))
    writeFileSync(file, String(pgid))
    writeFileSync(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(file, '..'), startedAt, owner: { pid: 123, startedAt }, at: Date.now(), pid: pgid, evidence: { kind: 'pgid', file } }))
    const reviewer = join(file, '..', '..', 'reviewer', 'pgid')
    mkdirSync(join(reviewer, '..'), { recursive: true })
    writeFileSync(reviewer, '999999')
    const date = new Date(startedAt).toString().split(' '), logs = []
    const result = await decideFinish({ lane: 'lane9', root: f.root, choice: 'abandon', deps: { alive: (pid) => pid !== 123, log: (line) => logs.push(line), spawnSync: () => ({ status: 0, stdout: `${pgid} ${pgid} ${date[0]} ${date[1]} ${date[2]} ${date[4]} ${date[3]} sh -c pgid=${file}\n` }) } })
    assert.deepEqual(result, { lane: 'lane9', choice: 'abandon' })
    assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' })
    assert.ok(logs.includes(`stopped seat planner pgid ${pgid}`))
    assert.ok(logs.includes('seat reviewer pgid 999999: not proven stopped'))
    const last = JSON.parse(readFileSync(join(f.taskDir, 'journal.jsonl'), 'utf8').trim().split('\n').at(-1))
    assert.ok(Number.isFinite(last.at))
    assert.deepEqual({ ...last, at: 0 }, { event: 'finish-decision', lane: 'lane9', choice: 'abandon', at: 0, notesSha256: null })
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; cleanup(f) }

  const unswept = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
  try {
    writeFileSync(join(unswept.taskDir, 'run.pid'), '123\n')
    const file = join(unswept.taskDir, '..', 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid')
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '999999')
    const startedAt = Date.now()
    writeFileSync(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(file, '..'), startedAt, owner: { pid: 123, startedAt }, at: startedAt, pid: 999999, evidence: { kind: 'pgid', file }, reapDescendants: true }))
    const date = new Date(startedAt).toString().split(' '), logs = []
    let killed = false
    await decideFinish({ lane: 'lane9', root: unswept.root, choice: 'abandon', deps: { alive: (pid) => pid !== 123, log: (line) => logs.push(line), sleep: () => {}, processIdentityIO: { platform: 'none' }, kill: (pid, signal) => {
      killed ||= signal === 'SIGKILL'
      if (signal === 0 && killed) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    }, spawnSync: () => ({ status: 0, stdout: `999999 999999 ${date[0]} ${date[1]} ${date[2]} ${date[4]} ${date[3]} sh -c pgid=${file}\n` }) } })
    assert.ok(logs.includes("stopped seat planner pgid 999999; shell commands outside the seat's group were not checked and may still be running (unreadable-table)"))
  } finally { cleanup(unswept) }
})

// MUTATION: replace the dead-run re-check under the claim with false and the abandon is recorded for a run that is alive again.
test('--abandon refuses finish-running, appends nothing and releases the claim when the dead run is no longer proven dead under the claim', async () => {
  for (const recorded of [false, true]) for (const change of ['alive', 'journal']) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
    try {
      writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
      if (recorded) assert.equal(await main(['lane9'], { crewRoot: f.root, alive: (pid) => pid !== 123, log: () => {} }), 0)
      // A recorded seat whose owner (123) stays dead in the journal case, so a reap before the re-check would probe it.
      const file = join(f.taskDir, '..', 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid'), startedAt = Date.now()
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, '999999')
      writeFileSync(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(file, '..'), startedAt, owner: { pid: 123, startedAt }, at: startedAt, pid: 999999, evidence: { kind: 'pgid', file } }))
      const journal = join(f.taskDir, 'journal.jsonl'), before = readFileSync(journal, 'utf8')
      const added = `${JSON.stringify({ event: 'verdict', status: 'reviewed' })}\n`
      let revived = false
      const signals = []
      const deps = {
        alive: (pid) => pid !== 123 || revived,
        kill: (...args) => signals.push(args), log: () => {},
        writeFileSync: (path, ...args) => {
          writeFileSync(path, ...args)
          if (/^finish-\d+\.claim$/.test(basename(path))) {
            if (change === 'alive') revived = true
            else appendFileSync(journal, added)
          }
        },
      }
      await assert.rejects(decideFinish({ lane: 'lane9', root: f.root, choice: 'abandon', deps }), { reason: 'finish-running' }, change)
      assert.equal(readFileSync(journal, 'utf8'), before + (change === 'journal' ? added : ''), change)
      assert.ok(!readdirSync(f.taskDir).some((name) => /^finish-.*\.claim$/.test(name)), change)
      assert.deepEqual(signals, [], change)
    } finally { cleanup(f) }
  }
})

test('a dead open tail remains recoverable after finish spawning fails', () => {
  for (const recovery of ['finish', 'record-pr']) for (const failure of ['throw', 'no-pid']) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
    try {
      const path = join(f.taskDir, 'run.pid')
      const alive = (pid) => pid !== 123
      writeFileSync(path, '123\n')
      assert.throws(run(f, { alive, spawnDetached: () => { if (failure === 'throw') throw new Error('EAGAIN'); return undefined } }).go, failure === 'throw' ? /EAGAIN/ : /no valid pid/)
      assert.equal(existsSync(path), true)
      assert.equal(readFileSync(path, 'utf8'), '123\n')
      if (recovery === 'finish') {
        run(f, { alive }).go()
        assert.deepEqual(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.stop, deathStop(f))
      } else {
        writeFileSync(join(f.root, 'dt-lane9', 'lane9', 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
        recordPr({ lane: 'lane9', root: f.root, url: 'https://github.com/owner/repo/pull/1', alive })
        assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'journal.jsonl'), 'utf8').trim().split('\n').at(-1)).event, 'pr')
      }
    } finally { cleanup(f) }
  }
  for (const failingSpawn of [false, true]) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow] })
    try {
      const path = join(f.taskDir, 'run.pid'), logs = [], failure = new Error('original spawn failure')
      writeFileSync(path, '123\n')
      const attempt = run(f, {
        alive: (pid) => pid !== 123,
        pidIdentityIO: { platform: 'linux', readProc: (path) => path.endsWith('status') ? 'NSpid:\t1\n' : path.endsWith('boot_id') ? '1b4e28ba-2fa1-11d2-883f-0016d3cca427\n' : `4242 (node) S${' 0'.repeat(18)} 987654 0\n` },
        log: (line) => logs.push(line),
        writeFileSync: (file, ...args) => {
          if (file === path) throw new Error('PID write failed')
          writeFileSync(file, ...args)
        },
        spawnDetached: () => { if (failingSpawn) throw failure; return 4242 },
      })
      if (failingSpawn) assert.throws(attempt.go, (error) => error === failure)
      else {
        assert.equal(attempt.go().pid, 4242)
        assert.match(readFileSync(join(f.taskDir, 'finish-3.claim'), 'utf8'), /^4242 \d+ linux=1b4e28ba-2fa1-11d2-883f-0016d3cca427:987654\n$/)
      }
      assert.equal(existsSync(path), false)
      assert.equal(logs.filter((line) => line.includes('run pid not recorded') && line.includes('cannot prove this run dead')).length, 1)
    } finally { cleanup(f) }
  }
})

test('a recovered dead run can return from finish-ready without resetting review rounds', async () => {
  for (const reviews of [1, 3]) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
    try {
      writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
      assert.doesNotThrow(run(f, { alive: (pid) => pid !== 123 }).go)
      const journal = join(f.taskDir, 'journal.jsonl')
      const after = [...Array.from({ length: reviews }, () => ({ event: 'verdict', status: 'reviewed' })), { event: 'finish-ready', reviewRounds: 0 }]
      writeFileSync(journal, readFileSync(journal, 'utf8') + after.map((row) => `${JSON.stringify(row)}\n`).join(''))
      const file = join(f.base, 'guidance')
      writeFileSync(file, 'fix it')
      const decide = () => decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', spawnDetached: () => 4242, log: () => {} } })
      if (reviews === 3) await assert.rejects(decide(), { reason: 'finish-rounds-spent' })
      else {
        await assert.doesNotReject(decide())
        const finish = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish
        assert.deepEqual(finish.stop, deathStop(f))
        assert.equal(finish.priorReviewRounds, 1)
        assert.equal(finish.guidance, 'fix it')
      }
    } finally { cleanup(f) }
  }
})

test('an open tail with a live, unknown or unrecorded run pid is still refused', () => {
  for (const prior of [false, true]) for (const alive of [true, null, 'missing', false]) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, ...(prior ? [{ event: 'verdict', status: 'stopped', stage: 'build' }] : []), { event: 'stage-start', stage: 'review' }] })
    try {
      if (alive !== 'missing') writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
      const go = run(f, { alive: () => alive }).go
      if (alive === false) { assert.doesNotThrow(go); assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.stop.reason, 'run-died') }
      else assert.throws(go, (e) => e.reason === (prior ? 'finish-running' : 'finish-premise'))
    } finally { cleanup(f) }
  }
  const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, { event: 'verdict', status: 'reviewed' }] })
  try {
    writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
    writeFileSync(join(f.root, 'dt-lane9', 'lane9', 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
    const alive = (pid) => pid !== 123
    assert.throws(run(f, { alive, spawnDetached: () => {
      assert.throws(run(f, { alive }).go, { reason: 'finish-running' })
      assert.throws(() => recordPr({ lane: 'lane9', root: f.root, url: 'https://github.com/owner/repo/pull/1', alive }), /not stopped/)
      throw new Error('EAGAIN')
    } }).go, /EAGAIN/)
  } finally { cleanup(f) }
})

// MUTATION: drop the mechanical fallback or apply it to build lanes.
test('a mechanical lane with no planner return is finished on its brief under its builder subject; a build lane without one is still refused', async () => {
  for (const tier of ['mechanical', 'build']) {
    const row = { ...builderRow, parsed: { ...BUILDER, details: { ...BUILDER.details, subject: 'fix: mechanical' } } }
    const f = fixture({ planRecorded: false, rows: [{ event: 'run-start' }, row, { event: 'tier-raised', to: 'judge' }, { event: 'verdict', stage: 'build', status: 'stopped', reason: 'round-bound' }] })
    try {
      const path = join(f.taskDir, 'lean.json')
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), tier }))
      rmSync(join(f.taskDir, 'planner-1.json'))
      if (tier === 'build') { assert.equal(refusal(f)?.reason, 'finish-premise'); continue }
      assert.doesNotThrow(() => run(f).go())
      const finish = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish
      assert.deepEqual([finish.planPath, finish.subject, finish.filesInScope, finish.testsRequired], [null, 'fix: mechanical', null, false])
      const journal = join(f.taskDir, 'journal.jsonl')
      writeFileSync(journal, `${readFileSync(journal, 'utf8')}${JSON.stringify({ event: 'finish-ready', reviewRounds: 1 })}\n`)
      const guidance = join(f.taskDir, 'guidance.txt')
      writeFileSync(guidance, 'fix it')
      await decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file: guidance, deps: { platform: 'linux', spawnDetached: () => 4242, log: () => {} } })
      assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.subject, 'fix: mechanical')
    } finally { cleanup(f) }
  }
})

// MUTATION: skip the worktree check and a lane whose checkout is gone is spawned.
test('a lane whose worktree is missing is refused as finish-worktree before any other check', () => {
  const f = fixture({ worktree: false, stage: 'plan', builder: false })
  try {
    const r = run(f)
    assert.throws(r.go, (e) => e instanceof FinishRefusal && e.reason === 'finish-worktree')
    assert.deepEqual(r.spawned, [])
  } finally { cleanup(f) }
})

test('a finish spec carries the lead rulings journaled before the stop (#2341)', () => {
  const rulings = [{ id: 'lead-bounce', summary: 'ruling 1' }]
  const f = fixture({ rows: [
    { event: 'run-start' }, builderRow,
    { event: 'lead-rulings', rulings },
    { event: 'verdict', stage: 'review', status: 'stopped', ...STOP },
    { event: 'lead-rulings', rulings: [{ id: 'lead-bounce', summary: 'later' }] },
  ] })
  try {
    run(f).go()
    assert.deepEqual(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.rulings, rulings)
  } finally { cleanup(f) }
})

// MUTATION: pass any env in the spawn options.
test('a finish run inherits the caller environment and passes no env of its own', () => {
  const f = fixture({ rows: [
    { event: 'run-start', stage: null },
    { event: 'envelope', role: 'planner', parsed: PLANNER, defects: [] },
    ...['build', 'proof', 'review'].map((stage) => ({ event: 'stage-start', stage })),
    builderRow,
    { event: 'envelope', role: 'reviewer', parsed: { status: 'done' }, defects: [] },
    { event: 'verdict', stage: 'review', status: 'reviewed', verdict: 'changes-needed', findings: [FINDING] },
    { event: 'verdict', stage: 'review', status: 'stopped', ...STOP },
  ] })
  try {
    const r = run(f)
    r.go()
    assert.equal(r.spawned.length, 1)
    assert.equal(r.spawned[0].opts.env, undefined)
  } finally { cleanup(f) }
})

// A replan the journal records as accepted (planner 3) or refused (planner 5).
const replanRows = (accepted3) => {
  const p3 = { ...PLANNER, id: 'lane9.planner.3', details: { ...PLANNER.details, plan_path: '/t/plan-3.md', tests: [] } }
  const p5 = { ...PLANNER, id: 'lane9.planner.5', status: 'insufficient' }
  return { p3, p5, rows: [
    { event: 'run-start', stage: null },
    { event: 'envelope', role: 'planner', id: 'lane9.planner.1', parsed: PLANNER, defects: [], error: null },
    builderRow,
    { event: 'envelope', role: 'planner', id: p3.id, parsed: p3, defects: accepted3 ? [] : ['details.tests is required'], error: null },
    { event: 'envelope', role: 'planner', id: p5.id, parsed: p5, defects: [], error: null },
    { event: 'verdict', stage: 'review', status: 'reviewed', verdict: 'changes-needed', findings: [FINDING] },
    { event: 'verdict', stage: 'review', status: 'stopped', reason: STOP.reason, observation: STOP.observation },
  ] }
}

test('a re-planned lane finishes on its latest accepted plan', () => {
  for (const revised of [false, true]) {
    const replan = replanRows(true)
    const f = revised ? fixture({ rows: replan.rows }) : fixture()
    try {
      if (revised) {
        writeFileSync(join(f.taskDir, 'planner-3.json'), JSON.stringify(replan.p3))
        writeFileSync(join(f.taskDir, 'planner-5.json'), JSON.stringify(replan.p5))
      }
      assert.doesNotThrow(() => run(f).go())
      assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.planPath, revised ? '/t/plan-3.md' : '/t/plan.md')
    } finally { cleanup(f) }
  }
})

// MUTATION: pass over an unrecorded newer plan for an older accepted one.
test('a valid newer plan the journal does not mention refuses finish rather than resuming an older plan', () => {
  for (const recorded of [true, false]) {
    const f = recorded ? fixture() : fixture({ planRecorded: false, rows: [builderRow, { event: 'verdict', stage: 'review', status: 'stopped', ...STOP }] })
    try {
      if (recorded) writeFileSync(join(f.taskDir, 'planner-3.json'), JSON.stringify({ ...PLANNER, id: 'lane9.planner.3', details: { ...PLANNER.details, plan_path: '/t/plan-3.md', tests: [] } }))
      assert.throws(() => run(f).go(), { reason: 'finish-premise', message: /has no journal row/ })
    } finally { cleanup(f) }
  }
})

// MUTATION: drop the published and committed checks and a lane with nothing uncommitted is re-entered.
test('a lane with a recorded PR or a committed build is refused', () => {
  const stop = { event: 'verdict', stage: null, status: 'stopped', reason: 'rebase-conflict' }
  for (const [row, reason] of [[{ event: 'pr', stage: 'operator', pr: { number: 1 } }, 'finish-published'], [{ event: 'commit', stage: 'commit', head: 'a'.repeat(40) }, 'finish-committed']]) {
    const f = fixture({ rows: [{ event: 'run-start', stage: null }, { event: 'stage-start', stage: 'build' }, builderRow, row, stop] })
    try { assert.throws(run(f, { git: () => ({ status: 'green', stdout: 'different' }) }).go, { reason }) } finally { cleanup(f) }
  }
})

// MUTATION: drop the outcome status check and a red undo finishes.
test('a commit the loop undid before its recheck stopped does not block a finish; a standing or failed undo is still refused', () => {
  const head = 'a'.repeat(40)
  const commit = { event: 'commit', stage: 'commit', head }
  const greenUndo = { event: 'stage-end', stage: 'uncommit', outcome: { status: 'green', code: 0, reason: null } }
  const review = { event: 'stage-start', stage: 'review' }
  const stop = { event: 'verdict', stage: null, status: 'stopped', reason: 'round-bound' }
  const base = [
    { event: 'run-start', stage: null }, { event: 'stage-start', stage: 'build' }, builderRow,
    { event: 'stage-end', stage: 'build' }, { event: 'stage-start', stage: 'commit' },
    { event: 'stage-end', stage: 'commit', outcome: { status: 'green', head } }, commit,
    { event: 'stage-start', stage: 'fetch' }, { event: 'stage-end', stage: 'fetch' },
    { event: 'stage-start', stage: 'rebase' }, { event: 'stage-end', stage: 'rebase' },
    { event: 'stage-start', stage: 'uncommit' },
  ]
  for (const [name, tail, allowed] of [
    ['undone', [greenUndo, review], true],
    ['failed undo', [{ ...greenUndo, outcome: { status: 'red', reason: 'command-failed' } }], false],
    ['thrown undo', [{ ...greenUndo, outcome: { threw: 'error' } }], false],
    ['never ended', [], false],
    ['re-committed', [greenUndo, review, commit], false],
  ]) {
    const f = fixture({ rows: [...base, ...tail, stop] })
    try {
      const attempt = run(f, { git: () => ({ status: 'green', stdout: 'different' }) })
      if (allowed) { assert.doesNotThrow(() => attempt.go(), name); assert.equal(attempt.spawned.length, 1, name) }
      else { assert.throws(() => attempt.go(), (e) => e instanceof FinishRefusal && e.reason === 'finish-committed', name); assert.equal(attempt.spawned.length, 0, name) }
    } finally { cleanup(f) }
  }
})

test('bare crew finish reports resumable pre-build plan stops without side effects (#2395)', async () => {
  for (const kind of ['explicit', 'closed', 'missing', 'refused', 'planner-escalation', 'lead-escalation', 'checkpoint', 'checkpoint-failed']) {
    const checkpoint = kind === 'checkpoint' ? { checkpoint: 'a'.repeat(40) }
      : kind === 'checkpoint-failed' ? { checkpoint: null, checkpointReason: 'index unreadable' } : {}
    const parsed = kind.endsWith('escalation')
      ? { role: 'planner', id: PLANNER.id, status: 'escalate', summary: 'Need an answer', details: { question: 'Keep the baseline?' } } : null
    const reason = kind === 'lead-escalation' ? 'lead-escalated' : kind === 'planner-escalation' ? 'seat-escalated' : 'envelope-refused'
    const rows = [
      { event: 'run-start' }, { event: 'stage-start', stage: 'plan' },
      ...(kind === 'missing' ? [{ event: 'seat-turn', role: 'planner', id: PLANNER.id }]
        : [{ event: 'envelope', role: 'planner', id: PLANNER.id, parsed, defects: parsed ? [] : ['invalid return'], error: null }]),
      ...(kind === 'lead-escalation' ? [{ event: 'stage-start', stage: 'lead' }, { event: 'stage-end', stage: 'lead' }] : []),
      { event: 'stage-end', stage: 'plan' },
      ...(kind === 'checkpoint' ? [{ event: 'pr', pr: PR }] : []),
      { event: 'verdict', stage: kind === 'explicit' ? 'plan' : null, status: 'stopped', reason, ...checkpoint },
    ]
    const f = fixture({ rows, builder: false, planRecorded: false })
    try {
      const specPath = join(f.taskDir, 'lean.json')
      writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), onboarded: 'old-hash' }))
      const plannerPath = join(f.taskDir, 'planner-1.json')
      if (kind === 'missing') rmSync(plannerPath)
      else writeFileSync(plannerPath, parsed ? JSON.stringify(parsed) : '{refused')
      writeFileSync(join(f.cwd, 'change'), 'keep')
      const before = Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')]))
      const logs = [], errors = []
      const unexpected = () => { assert.fail('report must not write, spawn or call git') }
      const stderr = process.stderr.write
      process.stderr.write = (chunk) => { errors.push(String(chunk)); return true }
      let code
      try {
        code = await main(['lane9'], {
          platform: 'linux', crewRoot: f.root, alive: () => true, log: (line) => logs.push(line),
          spawnDetached: unexpected, spawnSync: unexpected, git: unexpected,
          writeFileSync: unexpected, appendFileSync: unexpected, mkdirSync: unexpected, rmSync: unexpected,
        })
      } finally { process.stderr.write = stderr }
      assert.equal(code, 0, kind)
      const suffix = kind === 'checkpoint' ? ` ${PR.url} checkpoint=${checkpoint.checkpoint}`
        : kind === 'checkpoint-failed' ? ' checkpoint=failed (index unreadable)' : ''
      assert.deepEqual(logs, [`crew finish: lane=lane9 stop=${reason}${suffix}`], kind)
      assert.deepEqual(errors, [], kind)
      assert.deepEqual(Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')])), before, kind)
      assert.deepEqual(readdirSync(f.cwd), ['change'], kind)
      assert.equal(readFileSync(join(f.cwd, 'change'), 'utf8'), 'keep', kind)
    } finally { cleanup(f) }
  }
})

test('bare finish reports pre-build stops that return still refuses (#2395)', async () => {
  for (const kind of ['baseline-explicit', 'baseline-closed', 'builder-row', 'builder-file', 'builder-session']) {
    const stage = kind.startsWith('baseline') ? 'baseline' : 'plan'
    const rows = [
      { event: 'run-start' }, { event: 'stage-start', stage },
      ...(kind === 'builder-row' ? [builderRow] : []),
      { event: 'stage-end', stage },
      { event: 'verdict', stage: kind === 'baseline-explicit' ? stage : null, status: 'stopped', reason: 'envelope-refused' },
    ]
    const f = fixture({ rows, builder: false, planRecorded: false })
    try {
      if (kind === 'builder-file') writeFileSync(join(f.taskDir, 'builder-2.json'), JSON.stringify(BUILDER))
      if (kind === 'builder-session') {
        const dir = join(f.taskDir, 'lean', 'builder')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'lane9.builder.2.jsonl'), 'previous session')
      }
      const file = join(f.base, 'notes')
      writeFileSync(file, 'Continue.')
      const before = Object.fromEntries(readdirSync(f.taskDir, { recursive: true }).filter((name) => statSync(join(f.taskDir, name)).isFile()).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')]))
      const errors = [], logs = []
      const unexpected = () => { assert.fail('refusal must not launch or call git') }
      const deps = { platform: 'linux', crewRoot: f.root, alive: () => true, log: (line) => logs.push(line), spawnDetached: unexpected, git: unexpected }
      const stderr = process.stderr.write
      process.stderr.write = (chunk) => { errors.push(String(chunk)); return true }
      try {
        for (const [argv, code] of [[['lane9'], 0], [['lane9', '--return', file], 1]]) {
          assert.equal(await main(argv, deps), code, `${kind}: ${argv.join(' ')}`)
          assert.deepEqual(Object.fromEntries(readdirSync(f.taskDir, { recursive: true }).filter((name) => statSync(join(f.taskDir, name)).isFile()).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')])), before, kind)
        }
      } finally { process.stderr.write = stderr }
      assert.equal(errors.length, 1, kind)
      assert.match(errors[0], /finish-premise/, kind)
      assert.deepEqual(logs, ['crew finish: lane=lane9 stop=envelope-refused'], kind)
    } finally { cleanup(f) }
  }
})

test('--return on an escalated lane with no schema-valid builder envelope is refused as finish-no-build and writes nothing', async () => {
  for (const row of [null, { ...builderRow, defects: ['bad'] }, { ...builderRow, parsed: { ...BUILDER, id: 'other' } }, { ...builderRow, parsed: { ...BUILDER, details: {} } }, { ...builderRow, error: 'bad' }]) {
    const f = fixture({ rows: [{ event: 'run-start' }, ...(row ? [row] : []), { event: 'verdict', stage: 'build', status: 'stopped', reason: 'lead-escalated' }] })
    try {
      const file = join(f.base, 'guidance')
      writeFileSync(file, 'answer')
      const before = Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')]))
      const spawned = []
      assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 } } })), 'finish-no-build')
      assert.deepEqual(Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')])), before)
      assert.deepEqual(spawned, [])
    } finally { cleanup(f) }
  }
})

test('a returned finish pass that escalates carries its spent reviews into the next --return', async () => {
  const review = [{ event: 'envelope', role: 'reviewer' }, { event: 'verdict', status: 'reviewed' }]
  const stop = { event: 'verdict', stage: 'review', status: 'stopped', reason: 'seat-escalated' }
  const techVerdict = { ...review[1], role: 'tech-lead', counted: false }
  const imported = { ...FINDING, id: 'T1' }, fresh = { ...FINDING, id: 'T2' }
  for (const [history, recovered, blockers] of [
    [[{ event: 'finish-ready', reviewRounds: 1 }, { event: 'finish-decision', choice: 'return' }, ...review], false],
    [[...review, stop, { event: 'finish-decision', choice: 'return' }, ...review], false],
    [[{ event: 'envelope', role: 'reviewer' }, stop, { event: 'finish-decision', choice: 'return' }, ...review], false],
    [[...review, ...review], true],
    [[review[0], { ...techVerdict, verdict: 'changes-needed', findings: [fresh] }, stop, { event: 'finish-decision', choice: 'return' },
      review[0], { ...techVerdict, verdict: 'pass', findings: [] }], false, [imported, fresh]],
  ]) {
    const original = [{ event: 'run-start' }, builderRow, ...review, ...review, ...review,
      ...(blockers ? [{ event: 'tier-raised', to: 'judge' }, { ...techVerdict, verdict: 'changes-needed', findings: [imported] }] : [])]
    const f = fixture({ rows: [...original, ...(recovered ? [] : [stop]), { event: 'finish-decision', choice: 'return' }, ...history, stop] })
    try {
      if (recovered) writeFileSync(join(f.taskDir, 'finish.json'), JSON.stringify({ finish: { stop: { reason: 'run-died' }, recoveredStopAt: original.length + 1 } }))
      const file = join(f.base, 'guidance')
      writeFileSync(file, 'answer')
      const spawned = []
      assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 } } })), null)
      const finish = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish
      assert.equal(finish.priorReviewRounds, 2)
      if (blockers) {
        assert.deepEqual(finish.findings, blockers)
        assert.equal(finish.findingsRole, 'tech-lead')
      }
      if (recovered) assert.equal(finish.recoveredStopAt, original.length + 1)
      assert.equal(spawned.length, 1)
    } finally { cleanup(f) }
  }
})

test('an escalated lane with three spent finish reviews is refused finish-rounds-spent', async () => {
  const review = [{ event: 'envelope', role: 'reviewer' }, { event: 'verdict', status: 'reviewed' }]
  const stop = { event: 'verdict', stage: 'review', status: 'stopped', reason: 'seat-escalated' }
  for (const history of [
    [{ event: 'finish-ready', reviewRounds: 2 }, { event: 'finish-decision', choice: 'return' }, ...review],
    [...review, stop, { event: 'finish-decision', choice: 'return' }, ...review, ...review],
  ]) {
    const f = fixture({ rows: [{ event: 'run-start' }, builderRow, stop, { event: 'finish-decision', choice: 'return' }, ...history, stop] })
    try {
      const file = join(f.base, 'guidance')
      writeFileSync(file, 'answer')
      const before = Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')]))
      const spawned = []
      assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 } } })), 'finish-rounds-spent')
      assert.deepEqual(Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')])), before)
      assert.deepEqual(spawned, [])
    } finally { cleanup(f) }
  }
  for (const mode of ['corrupt', 'invalid', 'denied']) {
    const f = fixture({ rows: [{ event: 'run-start' }, builderRow, ...review, ...review, ...review, stop] })
    try {
      const file = join(f.base, 'guidance'), spec = join(f.taskDir, 'finish.json'), spawned = []
      writeFileSync(file, 'answer')
      writeFileSync(spec, mode === 'corrupt' ? '{' : mode === 'invalid' ? '{"finish":{"recoveredStopAt":-1}}' : '{"finish":{"recoveredStopAt":2}}')
      const before = Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')]))
      const deps = { platform: 'linux', log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 }, readFileSync: (path, ...args) => { if (mode === 'denied' && path === spec) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return readFileSync(path, ...args) } }
      assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps })), 'finish-unreadable', mode)
      assert.deepEqual(Object.fromEntries(readdirSync(f.taskDir).map((name) => [name, readFileSync(join(f.taskDir, name), 'utf8')])), before)
      assert.deepEqual(spawned, [])
    } finally { cleanup(f) }
  }
})

test('a provably dead returned finish pass is relaunched by --return as run-died, keeping its spent reviews', async () => {
  const review = { event: 'verdict', status: 'reviewed' }
  const stop = { event: 'verdict', stage: 'build', status: 'stopped', reason: 'lead-escalated' }
  for (const [originalStop, reviews, recovered] of [[true, 1, false], [true, 3, false], [false, 0, false], [false, 2, true]]) {
    const original = [{ event: 'stage-start', stage: 'build' }, builderRow, review, review, review]
    const rows = [...original, ...(originalStop || recovered ? [ ...(originalStop ? [stop] : []), { event: 'finish-decision', choice: 'return' }] : []), ...Array(reviews).fill(review), { event: 'stage-start', stage: 'review' }]
    const f = fixture({ rows })
    try {
      const file = join(f.base, 'guidance'), spawned = []
      if (recovered) writeFileSync(join(f.taskDir, 'finish.json'), JSON.stringify({ finish: { stop: { reason: 'run-died' }, recoveredStopAt: original.length + 1 } }))
      writeFileSync(file, 'answer')
      writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
      const deps = { platform: 'linux', alive: (pid) => pid !== 123, log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 } }
      const reason = await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps }))
      assert.equal(reason, reviews === 3 ? 'finish-rounds-spent' : null)
      assert.equal(spawned.length, reviews === 3 ? 0 : 1)
      if (reviews !== 3) {
        const finish = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish
        assert.deepEqual(finish.stop, deathStop(f))
        assert.equal(finish.priorReviewRounds, reviews)
        assert.equal(finish.recoveredStopAt, (recovered ? original.length : rows.length) + 1)
        assert.equal(finish.guidance, 'answer')
      }
    } finally { cleanup(f) }
  }
  for (const mode of ['liveness-changed', 'spawn-failed']) {
    const f = fixture({ rows: [{ event: 'stage-start', stage: 'build' }, builderRow, stop, { event: 'finish-decision', choice: 'return' }, { event: 'stage-start', stage: 'review' }] })
    try {
      const file = join(f.base, 'guidance'), pid = join(f.taskDir, 'run.pid')
      writeFileSync(file, 'answer')
      writeFileSync(pid, '123\n')
      let probes = 0, spawned = 0
      const deps = { platform: 'linux', alive: () => mode === 'liveness-changed' && ++probes > 1 ? null : false, log: () => {}, spawnDetached: () => { spawned++; throw new Error('spawn failed') } }
      const decide = () => decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps })
      if (mode === 'liveness-changed') assert.equal(await reasonOf(decide()), 'finish-running')
      else await assert.rejects(decide(), /spawn failed/)
      assert.equal(spawned, mode === 'spawn-failed' ? 1 : 0)
      assert.equal(readFileSync(pid, 'utf8'), '123\n')
    } finally { cleanup(f) }
  }
})

test('a return decision recorded after its child ends belongs to the original stop', async () => {
  for (const initial of ['stop', 'ready']) for (const terminal of ['ready', 'stopped']) {
    const r = initial === 'ready' ? ready() : null
    const f = r?.f ?? fixture({ rows: [{ event: 'run-start' }, builderRow, { event: 'verdict', stage: 'build', status: 'stopped', reason: 'lead-escalated' }] })
    try {
      writeFileSync(join(f.root, 'dt-lane9', 'lane9', 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
      const file = join(f.base, 'guidance'), journal = join(f.taskDir, 'journal.jsonl')
      const notes = ['réponse\r\nfirst']
      writeFileSync(file, notes[0])
      const child = terminal === 'ready'
        ? { event: 'finish-ready', head: 'b'.repeat(40), subject: 'fix: child', body: 'measured', reviewRounds: 1 }
        : { event: 'verdict', status: 'stopped', stage: 'review', reason: 'seat-escalated' }
      const denied = initial === 'ready' && terminal === 'stopped'
      const deps = { ...r?.deps, platform: 'linux', alive: () => false, log: () => {}, spawnDetached: () => {
        appendFileSync(journal, `${JSON.stringify({ event: 'stage-start', stage: 'build' })}\n${JSON.stringify(child)}\n`)
        return 4242
      }, writeFileSync: (path, ...args) => {
        if (denied && basename(path).startsWith('return-notes-')) throw Object.assign(new Error('notes write denied'), { code: 'EACCES' })
        return writeFileSync(path, ...args)
      } }
      assert.equal((await decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps })).pid, 4242, initial)
      const listed = laneRows({ root: f.root, archiveRoot: join(f.base, 'archive'), alive: () => false })[0]
      const logs = []
      const code = await main(['lane9'], { ...deps, crewRoot: f.root, log: (line) => logs.push(line) })
      if (terminal === 'ready') {
        const published = []
        assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'accept', deps: { ...deps, run: async () => ({ status: 'green', stdout: 'b'.repeat(40) }), openPullRequest: async () => { published.push(true); return { status: 'green', pr: PR } } } })), null)
        assert.equal(published.length, 1)
      } else if (initial === 'stop') {
        notes.push('second answer\n')
        writeFileSync(file, notes[1])
        let spawned = 0
        assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { ...deps, spawnDetached: () => { spawned++; return 4243 } } })), null)
        assert.equal(spawned, 1)
        assert.equal(JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8')).finish.stop.reason, 'seat-escalated')
      }
      const decisions = rowsOf(journal)
        .filter((row) => row.event === 'finish-decision' && row.choice === 'return')
      assert.equal(decisions.length, notes.length)
      assert.equal(new Set(decisions.map((row) => row.notesFile)).size, decisions.length)
      for (const [i, row] of decisions.entries()) {
        const expected = Buffer.from(notes[i])
        if (denied) {
          assert.equal(row.notesFile, null)
          assert.deepEqual(row.notesError, { code: 'EACCES', message: 'notes write denied' })
          assert.equal(row.notesSha256, createHash('sha256').update(expected).digest('hex'))
        } else {
          assert.equal(typeof row.notesFile, 'string')
          assert.equal(row.notesFile, basename(row.notesFile))
          const contents = readFileSync(join(f.taskDir, row.notesFile))
          assert.deepEqual(contents, expected)
          assert.equal(row.notesSha256, createHash('sha256').update(contents).digest('hex'))
        }
      }
      assert.deepEqual([listed.status, listed.reason], terminal === 'ready' ? ['ready-for-operator', null] : ['stopped', 'seat-escalated'])
      assert.equal(code, 0)
      assert.match(logs.join('\n'), terminal === 'ready' ? /stop=finish-ready/ : /stop=seat-escalated/)
    } finally { cleanup(f) }
  }
})

// ---- decisions on a ready lane ----
const PR = { number: 73, url: 'https://github.com/o/r/pull/73' }
function snapshot(project = { suite: 'npm test', proof: [] }, projectDir = '/crew/projects/github.com/o/r') {
  const hash = projectHash(project)
  return { project: { ...project, onboarded: { hash } }, projectDir, onboarded: hash,
    suite: { command: 'npm', args: ['test'], timeoutMs: project.suiteTimeoutMs ?? SUITE_TIMEOUT_DEFAULT_MS },
    proofTimeoutMs: project.proofTimeoutMs ?? PROOF_TIMEOUT_DEFAULT_MS }
}
function ready(extra = [], { before = [], legacy = false, spec = {} } = {}) {
  const f = fixture({ rows: [
    { event: 'run-start', stage: null },
    { event: 'envelope', role: 'planner', id: 'lane9.planner.1', parsed: PLANNER, defects: [], error: null },
    builderRow,
    { event: 'verdict', stage: 'review', status: 'stopped', reason: STOP.reason, observation: STOP.observation },
    { event: 'commit', stage: 'commit', head: 'a'.repeat(40) },
    ...(spec.project && !before.length ? [{ event: 'check', lane: 'lane9', check: 'suite', timeoutMs: spec.suite.timeoutMs, result: { status: 'green' } }] : before),
    ...(Object.hasOwn(spec, 'onboarded') ? [{ event: 'stage-end', stage: 'rebase', outcome: { status: 'green', head: 'b'.repeat(40), onto: 'c'.repeat(40) } }] : []),
    legacy
      ? { event: 'finish-ready', stage: null, status: 'ready-for-operator', head: 'b'.repeat(40) }
      : { event: 'finish-ready', stage: null, status: 'ready-for-operator', head: 'b'.repeat(40), subject: 'fix(crew): planned lane', body: 'MEASURED BODY', reviewRounds: 2, ...(spec.project ? { proofChecked: false } : {}) },
    ...extra,
  ] })
  const specPath = join(f.taskDir, 'lean.json')
  writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), ...spec }))
  const published = [], spawned = []
  const deps = {
    openPullRequest: async (input) => { published.push(input); return { status: 'green', reason: null, pr: PR } },
    alive: () => true,
    platform: 'linux', spawnDetached: (file, args, opts) => { spawned.push({ file, args, opts }); return 4242 }, log: () => {},
    run: async () => ({ status: 'green', code: 0, reason: null, signal: null, timedOut: false, stdout: `${'b'.repeat(40)}\n`, stderr: '' }),
  }
  const decide = (choice, file) => decideFinish({ lane: 'lane9', root: f.root, choice, file, deps })
  return { f, published, spawned, rowsOf: () => rowsOf(join(f.taskDir, 'journal.jsonl')), decide, deps }
}
const reasonOf = async (promise) => { try { await promise } catch (e) { return e.reason } return null }

function cappedReturn(f) {
  const checkout = realpathSync(f.cwd), commonDir = join(checkout, '.git')
  const specPath = join(f.taskDir, 'lean.json')
  const policy = snapshot({ suite: 'npm test', proof: [], maxActiveLanes: 1 }, join(f.root, 'projects/github.com/o/r'))
  writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), ...policy }))
  mkdirSync(policy.projectDir, { recursive: true })
  writeFileSync(join(policy.projectDir, 'project.json'), JSON.stringify({ ...policy.project, maxActiveLanes: 9 }))
  mkdirSync(commonDir)
  const peer = join(f.root, 'dt-peer', 'peer', 'task')
  mkdirSync(peer, { recursive: true })
  const probes = [], spawned = []
  const deps = {
    alive: (pid) => pid !== 321, log: () => {},
    spawnDetached: () => { spawned.push(4242); return 4242 },
    spawnSync: (_file, args) => {
      probes.push(args)
      return { status: 0, stdout: args[2] === 'rev-parse' ? `${commonDir}\n` : `worktree ${checkout}\0\0` }
    },
  }
  const decide = () => decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file: join(f.base, 'missing'), deps })
  return { deps, decide, commonDir, peer, probes, spawned }
}

test('return checks lane state before project capacity', async () => {
  const running = { event: 'stage-start', stage: 'build' }
  const done = { event: 'verdict', status: 'done' }
  const stopped = { event: 'verdict', status: 'stopped', reason: 'round-bound' }
  const published = { event: 'pr', pr: PR }
  for (const [label, lane, reason, pid] of [
    ['live', () => fixture({ rows: [running], planRecorded: false }), 'finish-running', 123],
    ['returned', () => ready([{ event: 'finish-decision', choice: 'return' }]).f, 'finish-running', 123],
    ['ready with new stage', () => ready([running]).f, 'finish-running', 123],
    ['published done', () => fixture({ rows: [published, done], planRecorded: false }), 'finish-published'],
    ['abandoned', () => fixture({ rows: [stopped, { event: 'finish-decision', choice: 'abandon' }] }), 'finish-decided'],
    ['done with historical stop', () => fixture({ rows: [stopped, done] }), 'finish-not-ready'],
    ['never stopped', () => fixture({ rows: [], planRecorded: false }), 'finish-not-ready'],
    ['eligible ready', () => ready().f, 'max-active-lanes'],
    ['eligible planning stop', () => fixture({ rows: [{ event: 'stage-start', stage: 'plan' }, stopped], planRecorded: false }), 'max-active-lanes'],
    ['dead tail', () => fixture({ rows: [running], planRecorded: false }), 'max-active-lanes', 321],
  ]) {
    const f = lane()
    try {
      const { decide, commonDir, peer, probes, spawned } = cappedReturn(f)
      writeFileSync(join(peer, 'journal.jsonl'), `${JSON.stringify({ event: 'start-locator', lane: 'peer', commonDir, pid: 123, startedAt: 1 })}\n`)
      if (pid) writeFileSync(join(f.taskDir, 'run.pid'), `${pid}\n`)
      const before = treeDigest(f.root)
      await assert.rejects(decide(), { reason }, label)
      assert.equal(probes.length, reason === 'max-active-lanes' ? 1 : 0, label)
      assert.deepEqual(spawned, [], label)
      assert.equal(treeDigest(f.root), before, label)
    } finally { cleanup(f) }
  }
})

test('finish distinguishes admission contention from a running lane', async () => {
  const { f } = ready()
  try {
    const { decide, deps, commonDir, spawned } = cappedReturn(f)
    const release = await admitLane({ crewRoot: f.root, commonDir, limit: 1 }, deps, (reason, message) => Object.assign(new Error(message), { reason }))
    try {
      const before = treeDigest(f.root)
      let elapsed = 0
      deps.admissionNow = () => elapsed
      deps.admissionDelay = async (ms) => { elapsed += ms }
      await assert.rejects(decide(), { reason: 'lane-admission-busy', message: 'another lane admission is in progress; retry after it finishes' })
      assert.equal(elapsed, 30_000)
      assert.deepEqual(spawned, [])
      assert.equal(treeDigest(f.root), before)
    } finally { release() }
  } finally { cleanup(f) }
})

test('hash-only lanes cannot accept or return, pre-gate lanes can accept, and abandon is never gated (ADR-057)', async () => {
  for (const [spec, choice, reason] of [[{ onboarded: 'hash' }, 'accept', 'not-onboarded'], [{ onboarded: 'hash' }, 'return', 'not-onboarded'], [{}, 'accept', null], [{ onboarded: 'hash' }, 'abandon', null]]) {
    const r = ready([], { spec })
    try {
      const before = r.rowsOf()
      if (reason) await assert.rejects(r.decide(choice), { reason, message: /restart the lane from its brief/ })
      else await r.decide(choice)
      assert.equal(r.spawned.length, 0)
      assert.equal(r.published.length, choice === 'accept' && reason === null ? 1 : 0)
      if (reason) assert.deepEqual(r.rowsOf(), before)
    } finally { cleanup(r.f) }
  }
})

test('--accept refuses a mismatched snapshot hash and publishes when hashes match (ADR-057)', async () => {
  const project = { suite: 'npm test', proof: [] }
  const hash = projectHash(project)
  for (const [started, reason] of [['a'.repeat(64), 'onboarding-stale'], [hash, null]]) {
    const r = ready([], { spec: { ...snapshot(project), onboarded: started } })
    try {
      const before = r.rowsOf()
      assert.equal(await reasonOf(r.decide('accept')), reason)
      assert.equal(r.published.length, reason === null ? 1 : 0)
      if (reason) assert.deepEqual(r.rowsOf(), before)
    } finally { cleanup(r.f) }
  }
})

test('--accept publishes under the saved onboarding after external recalibration and records both hashes', async () => {
  const root = scratchDir('finish-project-record-'), spec = snapshot(undefined, root)
  const r = ready([], { spec })
  try {
    const revised = snapshot({ suite: 'npm run ci', proof: [{ match: '*.xml', run: 'node run.mjs' }] })
    writeFileSync(join(root, 'project.json'), JSON.stringify(revised.project))
    r.deps.git = () => assert.fail('accept must not read project policy from Git')
    assert.equal(await reasonOf(r.decide('accept')), null)
    assert.equal(r.published.length, 1)
    assert.deepEqual(r.rowsOf().at(-1).onboarding, { start: spec.onboarded, finish: spec.onboarded })
  } finally { cleanup(r.f) }
})

test('--accept refuses a suite or timeout that differs from the saved record', async () => {
  for (const [field, change] of [['suite', { suite: 'npm run ci' }], ['suiteTimeoutMs', { suiteTimeoutMs: 1 }], ['proofTimeoutMs', { proofTimeoutMs: 1 }]]) {
    const spec = snapshot({ suite: 'npm test', proof: [], ...change })
    const r = ready([], { spec: { ...spec, suite: snapshot().suite, proofTimeoutMs: PROOF_TIMEOUT_DEFAULT_MS } })
    try {
      const before = r.rowsOf()
      await assert.rejects(r.decide('accept'), { reason: 'onboarding-stale', message: new RegExp(field) })
      assert.equal(r.published.length, 0)
      assert.deepEqual(r.rowsOf(), before)
    } finally { cleanup(r.f) }
  }
})

test('--accept rejects a modified snapshot runner even when its recorded hash matches', async () => {
  const spec = snapshot()
  spec.project.proof = [{ match: '*.xml', run: 'node run.mjs' }]
  const r = ready([], { spec })
  try {
    const before = r.rowsOf()
    assert.equal(await reasonOf(r.decide('accept')), 'onboarding-stale')
    assert.equal(r.published.length, 0)
    assert.deepEqual(r.rowsOf(), before)
  } finally { cleanup(r.f) }
})

test('--abandon ends a lane whose finish pass stopped after a --return, once per stop', async () => {
  const r = ready([
    { event: 'finish-decision', lane: 'lane9', choice: 'return', launchedAt: 6, notesSha256: 'x' },
    { event: 'stage-start', stage: 'triage' },
    { event: 'verdict', stage: null, status: 'stopped', reason: 'lead-escalated' },
  ])
  try {
    const before = r.rowsOf()
    assert.deepEqual(await r.decide('abandon').catch((error) => error.reason), { lane: 'lane9', choice: 'abandon' })
    const at = r.rowsOf().at(-1).at
    assert.ok(Number.isFinite(at))
    const after = [...before, { event: 'finish-decision', lane: 'lane9', choice: 'abandon', at, notesSha256: null }]
    assert.deepEqual(r.rowsOf(), after)
    for (const [choice, reason] of [['abandon', 'finish-decided'], ['return', 'finish-decided'], ['accept', 'finish-not-ready']]) {
      assert.equal(await reasonOf(r.decide(choice)), reason)
      assert.deepEqual(r.rowsOf(), after)
    }
    assert.deepEqual([r.published.length, r.spawned.length], [0, 0])
  } finally { cleanup(r.f) }

  const f = fixture({ rows: [{ event: 'verdict', status: 'stopped' }, { event: 'stage-start', stage: 'triage' }] })
  try {
    const journal = join(f.taskDir, 'journal.jsonl'), before = readFileSync(journal, 'utf8')
    assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'abandon', deps: { log: () => {} } })), 'finish-running')
    assert.equal(readFileSync(journal, 'utf8'), before)
  } finally { cleanup(f) }
})

// MUTATION: omit the guidance or the spent rounds from the spec and the pass reads no guidance and grants three new reviews.
test('--return spawns a finish run whose spec carries the guidance and the spent review rounds (FD7)', async () => {
  for (const owner of ['123\n', '123 42\n', 'live', 'unknown', 'invalid', 'locked', 'child', 'pending', 'changed', 'revived']) {
    const lane = ready()
    try {
      const at = lane.rowsOf().findIndex((row) => row.event === 'finish-ready')
      const claim = join(lane.f.taskDir, `finish-decision-${at}.claim`)
      const pid = owner === 'invalid' ? 'not a pid\n' : owner.endsWith('\n') ? owner : '123 42\n'
      writeFileSync(claim, pid)
      if (owner === 'locked') writeFileSync(join(lane.f.taskDir, `finish-decision-${at}.reclaim`), 'locked')
      if (owner === 'child' || owner === 'pending') writeFileSync(join(lane.f.taskDir, `finish-${at}.claim`), owner === 'child' ? '4242 42\n' : 'launch pending\n')
      let reads = 0, probes = 0
      lane.deps.pidIdentityIO = { platform: 'none' }
      lane.deps.alive = (id) => id === 4242 || owner === 'live' || (owner === 'revived' && ++probes > 1) ? true : owner === 'unknown' ? null : false
      lane.deps.readFileSync = (path, ...args) => {
        if (owner === 'changed' && path === claim && existsSync(join(lane.f.taskDir, `finish-decision-${at}.reclaim`))) return '124 42\n'
        if (path !== 0) return readFileSync(path, ...args)
        reads++
        assert.match(readFileSync(claim, 'utf8'), new RegExp(`^${process.pid} \\d+\\n$`))
        return 'Fix the widget first'
      }
      if (owner.endsWith('\n')) {
        let launched
        await assert.doesNotReject(async () => { launched = await lane.decide('return', '-') }, owner)
        assert.equal(launched.pid, 4242)
        assert.equal(reads, 1)
        assert.match(readFileSync(claim, 'utf8'), /^4242 \d+\n$/)
        assert.equal(lane.rowsOf().at(-1).choice, 'return')
        await assert.rejects(lane.decide('return', '-'), { reason: 'finish-running' })
        assert.equal(lane.spawned.length, 1)
      } else {
        await assert.rejects(lane.decide('return', '-'), (error) => error.reason === 'finish-decided' && error.message.includes(claim), owner)
        assert.equal(reads, 0, owner)
        assert.equal(lane.spawned.length, 0, owner)
        assert.equal(readFileSync(claim, 'utf8'), pid, owner)
      }
    } finally { cleanup(lane.f) }
  }
  const saved = snapshot(), r = ready([], { spec: saved })
  try {
    const file = join(r.f.base, 'return.md')
    writeFileSync(file, 'Fix the widget first')
    const report = join(r.f.taskDir, 'finish-report.json')
    writeFileSync(report, '{}')
    // MUTATION: retire the report after the launch, or not at all, and the new pass's report can be the one removed.
    const spawn = r.deps.spawnDetached
    let reportAtSpawn = null, claimAtSpawn
    const at = r.rowsOf().findIndex((row) => row.event === 'finish-ready')
    r.deps.spawnDetached = (...args) => {
      reportAtSpawn = existsSync(report)
      claimAtSpawn = readFileSync(join(r.f.taskDir, `finish-${at}.claim`), 'utf8')
      return spawn(...args)
    }
    await r.decide('return', file)
    assert.equal(r.spawned.length, 1)
    assert.equal(claimAtSpawn, 'launch pending\n')
    assert.equal(reportAtSpawn, false, 'the ready pass report was still there when the new pass started')
    assert.equal(existsSync(report), false, 'the ready pass report outlived the return')
    const spec = JSON.parse(readFileSync(join(r.f.taskDir, 'finish.json'), 'utf8'))
    assert.deepEqual([spec.shape, spec.finish.guidance, spec.finish.priorReviewRounds, spec.finish.stop.reason, spec.finish.turnOffset], ['finish', 'Fix the widget first', 2, STOP.reason, 2])
    assert.deepEqual(spec.finish.filesInScope, ['src/widget.svelte'])
    for (const [key, value] of Object.entries(saved)) assert.deepEqual(spec[key], value)
    assert.equal(r.rowsOf().at(-1).choice, 'return')
  } finally { cleanup(r.f) }
  const empty = ready()
  try {
    const before = empty.rowsOf()
    empty.deps.readFileSync = (path, ...args) => path === 0 ? '' : readFileSync(path, ...args)
    await assert.rejects(empty.decide('return', '-'), { reason: 'finish-unreadable' })
    assert.deepEqual(empty.rowsOf(), before)
    assert.equal(empty.spawned.length, 0)
    const file = join(empty.f.base, 'return.md')
    writeFileSync(file, '')
    await empty.decide('return', file)
    assert.equal(empty.spawned.length, 1)
    const { finish } = JSON.parse(readFileSync(join(empty.f.taskDir, 'finish.json'), 'utf8'))
    assert.deepEqual([finish.guidance, finish.priorReviewRounds], ['', 2])
  } finally { cleanup(empty.f) }
  const bare = ready()
  try { assert.equal(await reasonOf(bare.decide('return')), 'finish-unreadable') } finally { cleanup(bare.f) }
  // MUTATION: drop the restore and a failed launch leaves a ready lane with no report.
  const failed = ready()
  try {
    const file = join(failed.f.base, 'return.md')
    writeFileSync(file, 'again')
    writeFileSync(join(failed.f.taskDir, 'finish-report.json'), '{"kept":1}')
    failed.deps.spawnDetached = () => { throw Object.assign(new Error('spawn failed'), { code: 'EAGAIN' }) }
    await assert.rejects(failed.decide('return', file))
    assert.equal(readFileSync(join(failed.f.taskDir, 'finish-report.json'), 'utf8'), '{"kept":1}')
    const journalFailure = new Error('decision append failed')
    failed.deps.spawnDetached = () => 4242
    failed.deps.appendFileSync = () => { throw journalFailure }
    failed.deps.alive = (pid) => pid === 4242
    await assert.rejects(failed.decide('return', file), (error) => error === journalFailure)
    await assert.rejects(failed.decide('abandon'), { reason: 'finish-decided' })
  } finally { cleanup(failed.f) }
})

test('--accept requires green evidence at the saved timeouts and ignores repository policy files', async () => {
  const spec = snapshot()
  for (const [check, timeoutMs, status] of [['suite', SUITE_TIMEOUT_DEFAULT_MS, 'green'], ['suite', SUITE_TIMEOUT_DEFAULT_MS - 1, 'green'],
    ['suite', SUITE_TIMEOUT_DEFAULT_MS + 1, 'green'], ['suite', SUITE_TIMEOUT_DEFAULT_MS, 'red'], ['proof', PROOF_TIMEOUT_DEFAULT_MS - 1, 'green']]) {
    const before = [{ event: 'check', lane: 'lane9', check: 'suite', timeoutMs: SUITE_TIMEOUT_DEFAULT_MS, result: { status: 'green' } },
      { event: 'check', lane: 'lane9', check, timeoutMs, result: { status } }]
    const r = ready([], { spec, before })
    try {
      const accepted = check === 'suite' && timeoutMs === SUITE_TIMEOUT_DEFAULT_MS && status === 'green'
      assert.equal(await reasonOf(r.decide('accept')), accepted ? null : 'onboarding-stale')
      assert.equal(r.published.length, accepted ? 1 : 0)
    } finally { cleanup(r.f) }
  }

  const r = ready([], { spec })
  try {
    const fifo = join(r.f.base, 'onboarding-fifo')
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0)
    mkdirSync(join(r.f.cwd, '.crew'))
    symlinkSync(fifo, join(r.f.cwd, '.crew', 'project.json'))
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { decideFinish } from ${JSON.stringify(new URL('./finish.mjs', import.meta.url).href)}
      let published = 0
      const reason = await decideFinish({ lane: 'lane9', root: process.argv[1], choice: 'accept', deps: {
        openPullRequest: async () => { published++; return { status: 'green', pr: ${JSON.stringify(PR)} } },
        run: async () => ({ status: 'green', stdout: 'b'.repeat(40) }), log: () => {},
      } }).then(() => null, (error) => error.reason)
      console.log(JSON.stringify({ reason, published }))
    `, r.f.root], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
    assert.equal(child.status, 0, child.error?.message ?? child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), { reason: null, published: 1 })
  } finally { cleanup(r.f) }
})

// MUTATION: skip the ready test and a decision publishes a lane that never finished.
test('a decision distinguishes a non-ready stop from a running lane (FD8)', async () => {
  const stoppedAfter = { event: 'verdict', stage: null, status: 'stopped', reason: 'round-bound' }
  const none = fixture()
  try {
    const published = []
    assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: none.root, choice: 'accept', deps: { openPullRequest: async (i) => { published.push(i) }, log: () => {} } })), 'finish-not-ready')
    assert.equal(published.length, 0)
  } finally { cleanup(none) }
  const building = { event: 'stage-start', stage: 'build' }
  for (const [choice, row, expected, dead] of [
    ['accept', stoppedAfter, 'finish-not-ready'],
    ['accept', building, 'finish-running'],
    ['abandon', building, 'finish-running'],
    ['accept', { event: 'run-start' }, 'finish-not-ready', true],
  ]) {
    const r = ready([row])
    try {
      if (dead) {
        writeFileSync(join(r.f.taskDir, 'run.pid'), '123\n')
        r.deps.alive = () => false
      }
      assert.equal(await reasonOf(r.decide(choice)), expected)
      assert.deepEqual([r.published.length, r.spawned.length], [0, 0])
    } finally { cleanup(r.f) }
  }
})

// MUTATION: claim only --return and an accept in flight is raced by an abandon (or the reverse) that also records a decision.
test('overlapping decisions on one ready lane: the first claims it, the others are refused as finish-decided, and a failure releases the claim', async () => {
  for (const [first, second] of [['accept', 'abandon'], ['accept', 'return'], ['accept', 'accept'], ['abandon', 'accept']]) {
    const r = ready()
    try {
      let release
      const gate = new Promise((resolve) => { release = resolve })
      const deps = {
        openPullRequest: async (input) => { r.published.push(input); await gate; return { status: 'green', reason: null, pr: PR } },
        platform: 'linux', spawnDetached: () => 1, log: () => {}, run: r.deps.run,
      }
      const go = (choice) => decideFinish({ lane: 'lane9', root: r.f.root, choice, file: choice === 'return' ? '/none' : undefined, deps })
      const pending = go(first)
      assert.equal(await reasonOf(go(second)), 'finish-decided', `${first} then ${second}`)
      release()
      await pending
      assert.equal(r.rowsOf().filter((row) => row.event === 'finish-decision').length, 1)
      assert.equal(r.published.length, first === 'accept' ? 1 : 0)
      assert.equal(r.rowsOf().filter((row) => row.event === 'pr').length, first === 'accept' ? 1 : 0)
    } finally { cleanup(r.f) }
  }
  const failed = ready()
  try {
    let fail = true
    const deps = { log: () => {}, run: failed.deps.run, openPullRequest: async () => (fail ? { status: 'unmeasured', reason: 'runner-threw' } : { status: 'green', reason: null, pr: PR }) }
    const go = () => decideFinish({ lane: 'lane9', root: failed.f.root, choice: 'accept', deps })
    assert.equal(await reasonOf(go()), 'finish-publish')
    fail = false
    assert.equal((await go()).pr, PR)
  } finally { cleanup(failed.f) }
})

// A scripted git remote and gh for the real openPullRequest: what gh create and gh pr edit are sent is what the PR carries.
function ghLane({ open = null, raced = false } = {}) {
  const calls = []
  const sha = 'b'.repeat(40)
  const record = { number: 18, url: 'https://github.com/o/r/pull/18', state: 'OPEN', headRefName: 'lane9', baseRefName: 'main', isCrossRepository: false }
  // An open PR has a body, as any PR on the host does.
  if (open) record.body = typeof open === 'string' ? open : 'by hand'
  // `raced`: the open PR is listed only after a create, which fails.
  const prs = open && !raced ? [record] : []
  const ok = (stdout = '') => ({ status: 'green', code: 0, reason: null, signal: null, timedOut: false, stdout, stderr: '' })
  const run = async (spec) => {
    calls.push(spec)
    const { command, args } = spec
    if (command === 'git') {
      if (args[0] === 'rev-parse') return ok(`${sha}\n`)
      if (args[0] === 'symbolic-ref') return ok('lane9\n')
      if (args[0] === 'ls-remote') return ok(`${sha}\trefs/heads/lane9\n`)
      return ok()
    }
    if (args[0] === 'api') return ok('[[]]')
    if (args[1] === 'list') return ok(JSON.stringify(prs))
    if (args[1] === 'create') {
      if (!raced) record.body = args[args.indexOf('--body') + 1]
      prs.push(record)
      return raced ? { ...ok(), status: 'red', code: 1, reason: 'exit' } : ok()
    }
    if (args[1] === 'edit') { record.body = args[args.indexOf('--body') + 1]; return ok() }
    if (args[1] === 'view') return ok(JSON.stringify({ body: record.body }))
    throw new Error(`unexpected ${JSON.stringify(spec)}`)
  }
  return { calls, run, gh: (word) => calls.findLast((c) => c.command === 'gh' && c.args[1] === word)?.args }
}
const argOf = (args, flag) => args[args.indexOf(flag) + 1]

// MUTATION: pass the raw body to gh pr edit and "Fixes #42" is restored.
test('--accept leaves the PR with the measured text, issue tokens stripped and issue numbers only on the trailer lines, also when it was already open (FD3, FD4)', async () => {
  const subject = 'fix: repair #42'
  const rows = (r) => r.rowsOf()
  const lane = (open, raced) => {
    const r = ready()
    const specPath = join(r.f.taskDir, 'lean.json')
    writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), closes: [91], refs: [92] }))
    writeFileSync(join(r.f.taskDir, 'journal.jsonl'), `${rows(r).map((row) => JSON.stringify(row.event === 'finish-ready' ? { ...row, subject, body: 'Fixes #42.' } : row)).join('\n')}\n`)
    const g = ghLane({ open, raced })
    return { r, g, deps: { run: g.run, log: () => {}, openPullRequest: (input) => {
      assert.equal(Object.hasOwn(input, 'refs'), false)
      assert.equal(input.head, input.prForm ? 'b'.repeat(40) : undefined)
      return openPullRequest(input, { run: g.run })
    } } }
  }
  const created = lane(false)
  try {
    const notes = join(created.r.f.base, 'notes.md')
    writeFileSync(notes, 'see #42')
    await decideFinish({ lane: 'lane9', root: created.r.f.root, choice: 'accept', file: notes, deps: created.deps })
    const edit = created.g.gh('edit')
    assert.deepEqual(edit.slice(0, 3), ['pr', 'edit', '18'])
    assert.equal(argOf(edit, '--title'), 'fix: repair issue 42')
    assert.equal(argOf(edit, '--body'), 'Fixes issue 42.\n\n## Operator notes\n\nsee issue 42\n\nCloses: #91')
    assert.equal(rows(created.r).at(-2).event, 'pr')
  } finally { cleanup(created.r.f) }

  // An earlier accept opened the PR but was not recorded; the retry's changed notes must reach it.
  const reused = lane(true)
  try {
    const notes = join(reused.r.f.base, 'notes.md')
    writeFileSync(notes, 'new notes #42')
    await decideFinish({ lane: 'lane9', root: reused.r.f.root, choice: 'accept', file: notes, deps: reused.deps })
    assert.equal(reused.g.gh('create'), undefined)
    const edit = reused.g.gh('edit')
    assert.deepEqual(edit.slice(0, 3), ['pr', 'edit', '18'])
    assert.equal(argOf(edit, '--title'), 'fix: repair issue 42')
    assert.equal(argOf(edit, '--body'), 'Fixes issue 42.\n\n## Operator notes\n\nnew notes issue 42\n\nCloses: #91')
    assert.equal(rows(reused.r).at(-1).notesSha256, createHash('sha256').update('new notes #42').digest('hex'))
  } finally { cleanup(reused.r.f) }

  // A PR it did not create (opened by someone else between its lookup and its create) reads as fresh: it is edited too.
  const plain = lane(false)
  try {
    writeFileSync(join(plain.r.f.taskDir, 'journal.jsonl'), `${rows(plain.r).map((row) => JSON.stringify(row.event === 'finish-ready' ? { ...row, subject: 'fix: plain', body: 'plain body' } : row)).join('\n')}\n`)
    await decideFinish({ lane: 'lane9', root: plain.r.f.root, choice: 'accept', deps: plain.deps })
    assert.equal(argOf(plain.g.gh('edit'), '--body'), 'plain body\n\nCloses: #91')
  } finally { cleanup(plain.r.f) }

  // A PR opened by hand gets today's write: no form, no problem line, and no record of either.
  for (const prForm of [{ lane: 'lane9', title: 'Form title', text: 'Form body' }, { lane: 'lane9', problem: 'Crew did not use it.' }]) {
    const hand = lane(true)
    try {
      writeFileSync(join(hand.r.f.taskDir, 'journal.jsonl'), `${rows(hand.r).map((row) => JSON.stringify(row.event === 'finish-ready' ? { ...row, subject: 'fix: plain', body: 'plain body', prForm } : row)).join('\n')}\n`)
      await decideFinish({ lane: 'lane9', root: hand.r.f.root, choice: 'accept', deps: hand.deps })
      const writes = hand.g.calls.filter((call) => call.command === 'gh' && !['list', 'view'].includes(call.args[1]))
      assert.ok(writes.length === 2 && writes.every((call) => argOf(call.args, '--body') === 'plain body\n\nCloses: #91'), JSON.stringify(writes.map((call) => call.args)))
      const recorded = rows(hand.r).at(-2)
      assert.deepEqual([recorded.event, recorded.prForm, recorded.owned, recorded.formShown], ['pr', undefined, undefined, undefined])
    } finally { cleanup(hand.r.f) }
  }

  // A form too long for GitHub on a PR crew opened: one write, today's title, and the line stays in the body.
  const long = lane('<!-- crew:pr-form lane9 -->')
  try {
    const prForm = { lane: 'lane9', title: 'Form title', text: 'f'.repeat(65_600) }
    writeFileSync(join(long.r.f.taskDir, 'journal.jsonl'), `${rows(long.r).map((row) => JSON.stringify(row.event === 'finish-ready' ? { ...row, subject: 'fix: plain', body: 'plain body', prForm } : row)).join('\n')}\n`)
    await decideFinish({ lane: 'lane9', root: long.r.f.root, choice: 'accept', deps: long.deps })
    const writes = long.g.calls.filter((call) => call.command === 'gh' && call.args[1] === 'edit')
    assert.equal(writes.length, 1)
    assert.equal(argOf(writes[0].args, '--title'), 'fix: plain')
    assert.match(argOf(writes[0].args, '--body'), /^plain body\n\nCloses: #91\n\n.*too long for GitHub\. <!-- crew:pr-form lane9 -->$/)
    assert.deepEqual([rows(long.r).at(-2).legacyTitle, rows(long.r).at(-2).formShown], ['fix: plain', true])
  } finally { cleanup(long.r.f) }

  // The create fails on an earlier PR of this lane: the new text and notes are written to it once and recorded.
  const raced = lane('<!-- crew:pr-form lane9 -->', true)
  try {
    const notes = join(raced.r.f.base, 'notes.md')
    writeFileSync(notes, 'see #42')
    const prForm = { lane: 'lane9', problem: 'Crew did not use it.' }
    writeFileSync(join(raced.r.f.taskDir, 'journal.jsonl'), `${rows(raced.r).map((row) => JSON.stringify(row.event === 'finish-ready' ? { ...row, subject: 'fix: plain', body: 'plain body', prForm } : row)).join('\n')}\n`)
    await decideFinish({ lane: 'lane9', root: raced.r.f.root, choice: 'accept', file: notes, deps: raced.deps })
    const writes = raced.g.calls.filter((call) => call.command === 'gh' && call.args[1] === 'edit')
    assert.equal(writes.length, 1)
    assert.equal(argOf(writes[0].args, '--title'), 'fix: plain')
    assert.equal(argOf(writes[0].args, '--body'), 'plain body\n\n## Operator notes\n\nsee issue 42\n\nCloses: #91\n\nCrew did not use it. <!-- crew:pr-form lane9 -->')
    const recorded = rows(raced.r).at(-2)
    assert.deepEqual([recorded.event, recorded.body, recorded.prForm, recorded.owned, recorded.formShown], ['pr', 'plain body\n\n## Operator notes\n\nsee #42', prForm, true, true])
  } finally { cleanup(raced.r.f) }

  // A reused PR that cannot be updated records nothing and leaves the lane retryable.
  const stuck = lane(true)
  try {
    const before = rows(stuck.r).length
    const run = async (spec) => (spec.args?.[1] === 'edit' ? { status: 'red', code: 1, reason: 'exit', signal: null, timedOut: false, stdout: '', stderr: 'no' } : stuck.g.run(spec))
    assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: stuck.r.f.root, choice: 'accept', deps: { ...stuck.deps, run } })), 'finish-publish')
    assert.equal(rows(stuck.r).length, before)
  } finally { cleanup(stuck.r.f) }
})

// MUTATION: skip the head check and a commit added after finish-ready is pushed under the earlier run's measurements.
test('--accept refuses a checkout that moved off the finish run head, publishing and recording nothing', async () => {
  const r = ready()
  try {
    const before = r.rowsOf().length
    const run = async (spec) => ({ status: 'green', code: 0, reason: null, signal: null, timedOut: false, stdout: `${'c'.repeat(40)}\n`, stderr: '' })
    assert.equal(await reasonOf(decideFinish({ lane: 'lane9', root: r.f.root, choice: 'accept', deps: { ...r.deps, run } })), 'finish-head-moved')
    assert.deepEqual([r.published.length, r.rowsOf().length], [0, before])
  } finally { cleanup(r.f) }
})

// MUTATION: default a missing reviewRounds to zero and a legacy ready row regains three review rounds.
test('--return on a legacy ready row counts the finish reviews already in the journal', async () => {
  const review = (n) => [{ event: 'envelope', role: 'reviewer', id: `lane9.reviewer.${n}`, parsed: {}, defects: [], error: null }, { event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings: [] }]
  const r = ready([], { legacy: true, before: [1, 2].flatMap(review) })
  try {
    const file = join(r.f.base, 'return.md')
    writeFileSync(file, 'More')
    await r.decide('return', file)
    const spec = JSON.parse(readFileSync(join(r.f.taskDir, 'finish.json'), 'utf8'))
    assert.equal(spec.finish.priorReviewRounds, 2)
  } finally { cleanup(r.f) }
})

// MUTATION: drop the constructor's FINISH_REASONS check and an unlisted reason constructs.
test('FinishRefusal accepts only a reason in the frozen FINISH_REASONS list', () => {
  const reasons = finishModule.FINISH_REASONS
  assert.ok(Array.isArray(reasons))
  assert.deepEqual(reasons, ['finish-unreadable', 'finish-worktree', 'finish-premise', 'finish-running', 'finish-published', 'finish-committed', 'finish-no-build', 'finish-not-ready', 'finish-decided', 'finish-head-moved', 'finish-publish', 'finish-rounds-spent', 'not-onboarded', 'onboarding-stale', 'finish-not-done', 'finish-rebase-evidence', 'finish-rebase-pr', 'max-active-lanes', 'lane-admission-busy'])
  assert.ok(Object.isFrozen(reasons))
  assert.equal(new Set(reasons).size, reasons.length)
  for (const reason of reasons) assert.equal(new FinishRefusal(reason, 'x').reason, reason)
  assert.throws(() => new FinishRefusal('finish-bogus', 'x'), TypeError)
  const source = readFileSync(new URL('./finish.mjs', import.meta.url), 'utf8')
  for (const [, reason] of source.matchAll(/new FinishRefusal\('([^']+)'/g)) assert.ok(reasons.includes(reason), reason)
})

// MUTATION: treat an unknown liveness (null) as gone and an EPERM claim is taken over.
test('a claim whose run is provably gone does not block a retry; a live, unknown or locked claim is still finish-running', () => {
  for (const mode of ['dead', 'live', 'unknown', 'invalid', 'locked']) {
    const f = fixture()
    try {
      run(f, { pidIdentityIO: { platform: 'none' } }).go()
      const claim = join(f.taskDir, 'finish-5.claim')
      assert.match(readFileSync(claim, 'utf8'), /^4242 \d+\n$/)
      if (mode === 'invalid') writeFileSync(claim, 'not a pid\n')
      if (mode === 'locked') writeFileSync(join(f.taskDir, 'finish-5.reclaim'), 'locked')
      const seen = []
      const attempt = run(f, { alive: (pid) => { seen.push(pid); return mode === 'live' ? true : mode === 'unknown' ? null : false } })
      if (mode === 'dead') {
        attempt.go()
        assert.equal(attempt.spawned.length, 1)
        assert.ok(seen.includes(4242))
      } else {
        assert.throws(attempt.go, { reason: 'finish-running' }, mode)
        assert.equal(attempt.spawned.length, 0, mode)
      }
    } finally { cleanup(f) }
  }
})

// MUTATION: skip the HEAD equality check and a moved checkout is reset off its own build.
test('a committed, unpublished build at HEAD on the lane branch is uncommitted and finished; a moved, pushed, unprobed or other-branch checkout is still finish-committed', async () => {
  const f = fixture()
  try {
    const origin = join(f.base, 'origin.git'), other = join(f.base, 'other')
    git(f.base, 'init', '-q', '--bare', origin)
    git(f.cwd, 'init', '-q', '-b', 'lane9')
    writeFileSync(join(f.cwd, 'change'), 'base')
    git(f.cwd, 'add', '.'); git(f.cwd, 'commit', '-qm', 'base')
    const parent = git(f.cwd, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(f.cwd, 'change'), 'build')
    git(f.cwd, 'commit', '-qam', 'build')
    const head = git(f.cwd, 'rev-parse', 'HEAD').trim()
    git(f.base, 'clone', '-q', f.cwd, other)
    git(f.cwd, 'remote', 'add', 'origin', origin)
    git(other, 'remote', 'set-url', 'origin', origin)
    const otherIndex = readFileSync(join(other, '.git', 'index'))
    const journal = join(f.taskDir, 'journal.jsonl'), rows = rowsOf(journal)
    rows.splice(-1, 0, { event: 'commit', head })
    writeFileSync(journal, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const overrides = { GIT_DIR: join(other, '.git'), GIT_INDEX_FILE: join(other, '.git', 'index'), GIT_WORK_TREE: other }
    const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
    try { Object.assign(process.env, overrides); run(f).go() } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    assert.equal(git(f.cwd, 'rev-parse', 'HEAD').trim(), parent)
    assert.equal(git(other, 'rev-parse', 'HEAD').trim(), head)
    assert.deepEqual(readFileSync(join(other, '.git', 'index')), otherIndex)
    assert.deepEqual([rowsOf(journal).at(-1).event, rowsOf(journal).at(-1).head], ['finish-uncommit', head])
  } finally { cleanup(f) }
  const head = 'a'.repeat(40)
  for (const mode of ['success', 'retry', 'moved', 'pushed', 'head-red', 'remote-red', 'reset-red', 'other-branch', 'detached']) {
    const f = fixture({ rows: [{ event: 'run-start' }, builderRow, { event: 'commit', head }, { event: 'verdict', stage: 'rebase', status: 'stopped', reason: 'rebase-conflict' }] })
    try {
      const calls = []
      const gitProbe = (cwd, args) => {
        calls.push(args)
        if (args[0] === 'rev-parse') return { status: mode === 'head-red' ? 'red' : 'green', stdout: mode === 'moved' ? 'b'.repeat(40) : head }
        if (args[0] === 'symbolic-ref') return mode === 'detached' ? { status: 'red', stdout: '' } : { status: 'green', stdout: mode === 'other-branch' ? 'other\n' : 'lane9\n' }
        if (args[0] === 'ls-remote') return { status: mode === 'remote-red' ? 'red' : 'green', stdout: mode === 'pushed' ? `${head}\trefs/heads/lane9\n` : '' }
        return { status: mode === 'reset-red' ? 'red' : 'green', stdout: '' }
      }
      const journal = join(f.taskDir, 'journal.jsonl')
      const original = readFileSync(journal, 'utf8')
      const attempt = run(f, { git: gitProbe })
      const file = join(f.base, 'guidance')
      const decide = (spawnDetached) => decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { git: gitProbe, spawnDetached, log: () => {}, platform: 'linux' } })
      if (mode === 'success' || mode === 'retry') {
        if (mode === 'retry') {
          writeFileSync(file, 'answer')
          await assert.rejects(decide(() => { throw new Error('spawn failed') }), /spawn failed/)
        } else { assert.doesNotThrow(attempt.go); assert.equal(attempt.spawned.length, 1) }
        assert.deepEqual(calls.filter((args) => args[0] === 'reset'), [['reset', '--soft', `${head}^`]])
        const last = JSON.parse(readFileSync(journal, 'utf8').trim().split('\n').at(-1))
        assert.ok(Number.isFinite(last.at))
        assert.deepEqual({ ...last, at: 0 }, { event: 'finish-uncommit', lane: 'lane9', at: 0, head, onto: `${head}^` })
        if (mode === 'retry') {
          const logs = [], alive = (pid) => pid !== 123
          writeFileSync(join(f.taskDir, 'run.pid'), '123\n')
          assert.equal(await main(['lane9'], { crewRoot: f.root, alive, log: (line) => logs.push(line) }), 0)
          assert.deepEqual(logs, ['crew finish: lane=lane9 stop=rebase-conflict'])
          writeFileSync(join(f.taskDir, '..', 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
          let spawned = 0
          await decide(() => {
            assert.throws(() => recordPr({ lane: 'lane9', root: f.root, url: PR.url, alive }), /not stopped/)
            spawned++
            return 4242
          })
          assert.equal(spawned, 1)
          assert.equal(calls.filter((args) => args[0] === 'reset').length, 1)
        }
      } else {
        assert.throws(attempt.go, { reason: 'finish-committed' }, mode)
        assert.equal(attempt.spawned.length, 0, mode)
        assert.equal(readFileSync(journal, 'utf8'), original, mode)
        assert.equal(readdirSync(f.taskDir).some((name) => name.endsWith('.claim')), false, mode)
      }
    } finally { cleanup(f) }
  }
  for (const mode of ['success', 'moved']) {
    const f = fixture({ rows: [{ event: 'run-start' }, builderRow, { event: 'commit', head }, { event: 'verdict', stage: 'rebase', status: 'stopped', reason: 'lead-escalated' }] })
    try {
      const file = join(f.base, 'guidance'), calls = [], spawned = []
      writeFileSync(file, 'answer')
      const deps = { platform: 'linux', log: () => {}, spawnDetached: () => { spawned.push(true); return 4242 }, git: (_cwd, args) => {
        calls.push(args)
        return { status: 'green', stdout: args[0] === 'rev-parse' ? (mode === 'moved' ? 'b'.repeat(40) : head) : args[0] === 'symbolic-ref' ? 'lane9' : '' }
      } }
      const reason = await reasonOf(decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps }))
      assert.equal(reason, mode === 'success' ? null : 'finish-committed')
      assert.equal(spawned.length, mode === 'success' ? 1 : 0)
      assert.equal(calls.filter((args) => args[0] === 'reset').length, mode === 'success' ? 1 : 0)
      const rows = rowsOf(join(f.taskDir, 'journal.jsonl'))
      assert.equal(rows.filter((row) => row.event === 'finish-uncommit').length, mode === 'success' ? 1 : 0)
    } finally { cleanup(f) }
  }
  // A prior finish can complete while this caller is probing the remote, before it reclaims the old stop.
  for (const mode of ['journal', 'head', 'head-red', 'branch']) {
    const f = fixture({ rows: [{ event: 'run-start' }, builderRow, { event: 'commit', head }, { event: 'verdict', stage: 'rebase', status: 'stopped', reason: 'rebase-conflict' }] })
    try {
      const journal = join(f.taskDir, 'journal.jsonl'), calls = []
      let probed = false, expected = readFileSync(journal, 'utf8')
      const attempt = run(f, {
        alive: () => false,
        git: (_cwd, args) => {
          calls.push(args)
          if (args[0] === 'ls-remote') {
            writeFileSync(join(f.taskDir, 'finish-4.claim'), '4242\n')
            if (mode === 'journal') {
              expected += `${JSON.stringify({ event: 'finish-ready', head: 'b'.repeat(40) })}\n`
              writeFileSync(journal, expected)
            }
            probed = true
            return { status: 'green', stdout: '' }
          }
          // 'branch': the operator switches to another branch at the same commit while the remote is probed.
          if (args[0] === 'symbolic-ref') return { status: 'green', stdout: probed && mode === 'branch' ? 'other\n' : 'lane9\n' }
          return { status: probed && mode === 'head-red' ? 'red' : 'green', stdout: probed && mode === 'head' ? 'b'.repeat(40) : head }
        },
      })
      assert.throws(attempt.go, { reason: mode === 'journal' ? 'finish-running' : 'finish-committed' }, mode)
      assert.deepEqual(calls.filter((args) => args[0] === 'reset'), [], mode)
      assert.equal(attempt.spawned.length, 0, mode)
      assert.equal(readFileSync(journal, 'utf8'), expected, mode)
      assert.equal(readdirSync(f.taskDir).some((name) => name.endsWith('.claim')), false, mode)
    } finally { cleanup(f) }
  }
})

test('planning return resumes the lead only with an accepted current plan (#2392)', async () => {
  for (const kind of ['accepted', 'refused', 'unrecorded', 'missing', 'invalid', 'escalated', 'older-attempt', 'newer-session', 'hash-only']) {
    const current = { ...PLANNER, id: 'lane9.planner.2' }
    if (kind === 'escalated') { current.status = 'escalate'; current.details = { question: 'Keep the baseline?' } }
    const row = { event: 'envelope', role: 'planner', id: current.id, parsed: current, defects: kind === 'refused' ? ['refused'] : [], error: null }
    const rows = [
      { event: 'run-start', at: 123 },
      { event: 'envelope', role: 'planner', id: PLANNER.id, parsed: PLANNER, defects: [], error: null },
      ...(kind === 'older-attempt' ? [row] : []),
      { event: 'stage-start', stage: 'plan' },
      ...(['unrecorded', 'older-attempt'].includes(kind) ? [] : [row]),
      { event: 'stage-start', stage: 'lead' }, { event: 'stage-end', stage: 'lead' }, { event: 'stage-end', stage: 'plan' },
      { event: 'verdict', stage: null, status: 'stopped', reason: 'lead-escalated', observation: { question: 'Approve the plan?' } },
    ]
    const f = fixture({ rows, planRecorded: false, builder: false })
    try {
      if (kind !== 'missing') writeFileSync(join(f.taskDir, 'planner-2.json'), kind === 'invalid' ? '{invalid' : JSON.stringify(current))
      if (kind === 'newer-session') {
        const dir = join(f.taskDir, 'lean', 'planner')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'lane9.planner.80.jsonl'), 'unrecorded attempt')
      }
      const file = join(f.base, 'notes')
      writeFileSync(file, 'Approved.')
      const specPath = join(f.taskDir, 'lean.json'), saved = snapshot()
      writeFileSync(specPath, JSON.stringify({ ...JSON.parse(readFileSync(specPath, 'utf8')), ...(kind === 'hash-only' ? { onboarded: saved.onboarded } : saved) }))
      const journal = join(f.taskDir, 'journal.jsonl'), before = readFileSync(journal, 'utf8')
      const returning = decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', log: () => {}, spawnDetached: () => {
        assert.notEqual(kind, 'hash-only'); return 4242
      } } })
      if (kind === 'hash-only') {
        await assert.rejects(returning, { reason: 'not-onboarded', message: /restart the lane from its brief/ })
        assert.equal(readFileSync(journal, 'utf8'), before)
        assert.equal(existsSync(join(f.taskDir, 'finish.json')), false)
        continue
      }
      await assert.doesNotReject(returning, kind)
      const finishSpec = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8'))
      for (const [key, value] of Object.entries(saved)) assert.deepEqual(finishSpec[key], value, kind)
      const fin = finishSpec.finish
      assert.equal(fin.planning.entry, kind === 'accepted' ? 'lead' : 'planner', kind)
      assert.deepEqual(fin.planning.plan, kind === 'accepted' ? current : null, kind)
      assert.equal(fin.subject, kind === 'accepted' ? current.details.subject : null, kind)
    } finally { cleanup(f) }
  }
})

test('an overlap under a directory can be chained at capacity and accepted on the same stop', async (t) => {
  const planRows = [
    { event: 'stage-start', stage: 'plan' },
    { event: 'envelope', role: 'planner', id: PLANNER.id, parsed: PLANNER, defects: [], error: null },
    { event: 'stage-end', stage: 'plan' },
  ]
  const f = fixture({ rows: planRows })
  t.after(() => cleanup(f))
  const optIn = ({ taskDir }) => {
    const path = join(taskDir, 'lean.json')
    const spec = { ...JSON.parse(readFileSync(path, 'utf8')), ...snapshot({ suite: 'npm test', proof: [], maxActiveLanes: 1, laneOverlapStop: true }), laneOverlapStop: true }
    writeFileSync(path, JSON.stringify(spec))
    return spec
  }
  const spec = optIn(f)
  const journal = ({ taskDir }) => join(taskDir, 'journal.jsonl')
  const peerTask = join(f.root, 'dt-peer', 'peer', 'task')
  mkdirSync(peerTask, { recursive: true })
  const families = ['plan', 'diff', 'pr']
  const scope = families.flatMap((p) => [`${p}/own`, `${p}/own/sub/`, `${p}/peer/a`, `${p}/peer/b/`, `${p}/equal/`, `${p}/sibling`])
  const paths = (p) => [`${p}/own/sub/file`, `${p}/peer//`, `${p}/equal`, `${p}/siblings/file`, `${p}//invalid/`]
  const peerPlan = { ...PLANNER, id: 'peer.planner.1', details: { ...PLANNER.details, files_in_scope: paths('plan') } }
  writeFileSync(join(peerTask, 'lean.json'), JSON.stringify({ id: 'peer', cwd: f.cwd, base: 'main', branch: 'peer' }))
  writeFileSync(join(peerTask, 'planner-1.json'), JSON.stringify(peerPlan))
  writeFileSync(join(peerTask, 'journal.jsonl'), `${JSON.stringify({ ...planRows[1], id: peerPlan.id, parsed: peerPlan })}\n`)
  const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } })
  const prPaths = paths('pr')
  const { matches, unreadable } = await readLaneOverlap(spec, [...scope, '/', '../', 'plan//own/'], {
    run: async ({ command, args }) => {
      let stdout
      if (command === 'gh') {
        const repository = args.includes('number=42')
          ? { pullRequest: { state: 'OPEN', changedFiles: prPaths.length, files: page(prPaths.map((path) => ({ path }))) } }
          : { pullRequests: { totalCount: 1, ...page([{ number: 42, headRefName: 'pull', headRepository: { nameWithOwner: 'owner/repo' } }]) } }
        stdout = JSON.stringify({ data: { repository } })
      } else switch (args[1]) {
        case 'remote': stdout = 'https://github.com/owner/repo.git\n'; break
        case 'check-ref-format': stdout = ''; break
        case 'rev-parse': stdout = `${(args.at(-1).startsWith('refs/heads/') ? 'b' : 'a').repeat(40)}\n`; break
        case 'diff': stdout = [...paths('diff'), 'plan/equal/', ''].join('\0'); break
        default: assert.fail(`unexpected inventory command: ${command} ${args.join(' ')}`)
      }
      return { status: 'green', stdout }
    },
  })
  assert.deepEqual(matches, ['diff', 'plan', 'pr'].flatMap((p) => ['equal', 'own/sub/file', 'peer/a', 'peer/b'].map((suffix) => ({
    path: `${p}/${suffix}`, ...(p === 'pr' ? { holder: 'pr:42', pr: 42 } : { holder: 'lane:peer' }),
  }))))
  assert.deepEqual(unreadable, [
    { source: 'accepted plan scope', reason: 'contains a path that is not repo-relative or is not readable as UTF-8' },
    ...['recorded plan', 'branch diff'].map((source) => ({ source: `lane:peer ${source}`, reason: 'contains an invalid repository path' })),
    { source: 'PR #42 files', reason: 'incomplete results: invalid or repeated entries' },
  ])

  const stopAt = planRows.length, question = 'Choose Chain or Accept for these paths.'
  const stop = { event: 'verdict', status: 'stopped', reason: 'lane-overlap', observation: { pairs: matches, question } }
  appendFileSync(journal(f), `${JSON.stringify(stop)}\n`)
  writeFileSync(join(f.taskDir, '..', 'crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } }))
  const assertViews = async (chained, order) => {
    const guidance = 'Chain recorded at 1970-01-01T00:00:00.042Z; after the holders merge, return with ordinary guidance.'
    const report = [], listing = [], json = []
    assert.equal(await main(['lane9'], { crewRoot: f.root, log: (line) => report.push(line) }), 0)
    const shown = showLane({ lane: 'lane9', deps: { crewRoot: f.root } })
    lanes([], { root: f.root, stdout: (line) => listing.push(line) })
    lanes(['--json'], { root: f.root, stdout: (line) => json.push(line) })
    const row = JSON.parse(json.join('')).find(({ lane }) => lane === 'lane9')
    for (const view of [report.join('\n'), shown]) {
      assert.equal(view.includes(guidance), chained)
      assert.equal(view.includes(question), !chained)
    }
    assert.equal(listing.join('').includes(guidance), chained)
    assert.deepEqual([row.stop_summary, row.stop_question, row.merge_orders], [chained ? guidance : null, chained ? null : question, order ? [order] : undefined])
    assert.equal(Object.hasOwn(row, 'overlap_chained'), false)
  }
  await assertViews(false)
  const checkout = realpathSync(f.cwd), commonDir = join(checkout, '.git'), notesFile = join(f.base, 'notes')
  mkdirSync(commonDir)
  writeFileSync(join(peerTask, 'journal.jsonl'), `${JSON.stringify({ event: 'start-locator', lane: 'peer', commonDir, pid: 123, startedAt: 1 })}\n`)
  const logs = [], spawned = []
  let admissions = 0
  const deps = {
    alive: () => true, platform: 'linux', now: () => 42, log: (line) => logs.push(line),
    admissionNow: () => { admissions++; return performance.now() },
    spawnDetached: (_file, args) => { spawned.push(args); return 4242 },
    spawnSync: (_file, args) => args[2] === 'rev-parse'
      ? { status: 0, stdout: `${commonDir}\n` }
      : { status: 0, stdout: `worktree ${checkout}\0\0` },
  }
  const send = async (lane, notes, file = notesFile) => {
    if (file === notesFile) writeFileSync(file, notes)
    let reads = 0
    const read = (path, ...args) => {
      if (path !== 0) return readFileSync(path, ...args)
      assert.equal(++reads, 1, 'stdin is read only once')
      return notes
    }
    const result = await decideFinish({ lane: 'lane9', root: lane.root, choice: 'return', file, deps: { ...deps, readFileSync: read } })
    if (file === '-') assert.equal(reads, 1)
    return result
  }
  const record = { event: 'lane-overlap-decision', lane: 'lane9', at: 42, stopAt, pairs: matches }
  const chain = { ...record, choice: 'chain' }
  const mergeOrder = ['lane:peer', 'pr:42', 'lane:lane9']
  const order = `merge-order: ${mergeOrder.join(' ')}`
  const accept = { ...record, choice: 'accept', mergeOrder }
  const ordinary = 'Continue with the accepted plan.'
  assert.deepEqual(await send(f, '  chain \r\nLeave stopped.', '-'), { lane: 'lane9', choice: 'chain' })
  assert.deepEqual(await send(f, 'chain'), { lane: 'lane9', choice: 'chain' })
  assert.equal(admissions, 0)
  assert.equal(logs.filter((line) => line.includes('stays stopped')).length, 2)
  assert.deepEqual(rowsOf(journal(f)), [...planRows, stop, chain])
  assert.equal(existsSync(join(f.taskDir, 'finish.json')), false)

  const chained = readFileSync(journal(f), 'utf8')
  await assertViews(true)
  appendFileSync(journal(f), `${JSON.stringify(accept)}\n`)
  await assertViews(false, mergeOrder)
  writeFileSync(journal(f), `${chained}\n${JSON.stringify(stop)}\n`)
  await assertViews(false)
  writeFileSync(journal(f), chained)
  for (const [notes, file] of [[ordinary], [order], [undefined, join(f.base, 'missing')], ['chain']]) {
    if (notes === 'chain') appendFileSync(journal(f), `${JSON.stringify({ ...stop, reason: 'lead-escalated' })}\n`)
    const before = readFileSync(journal(f), 'utf8'), files = readdirSync(f.taskDir)
    await assert.rejects(send(f, notes, file), { reason: 'max-active-lanes' })
    assert.equal(readFileSync(journal(f), 'utf8'), before)
    assert.deepEqual(readdirSync(f.taskDir), files)
  }
  writeFileSync(journal(f), chained)
  assert.equal(admissions, 4)
  assert.deepEqual(spawned, [])
  rmSync(peerTask, { recursive: true })

  for (const ids of ['lane:! pr:42 lane:lane9', 'lane:peer lane:lane9', 'lane:peer lane:peer lane:lane9', 'lane:peer pr:99 lane:lane9']) {
    await assert.rejects(send(f, `merge-order: ${ids}`), { reason: 'finish-unreadable' })
    assert.deepEqual(rowsOf(journal(f)), [...planRows, stop, chain])
  }
  assert.deepEqual(spawned, [])
  for (const [seed, notes, decisionRows, guidance] of [
    [null, `${order}\nUse this order.`, [chain, accept], `${order}\nUse this order.`],
    [[chain], ordinary, [chain], ordinary],
    [[chain, accept], order, [chain, accept], order],
    [[chain, accept], ordinary, [chain, accept], `${order}\n${ordinary}`],
  ]) {
    const lane = seed ? fixture({ rows: [...planRows, stop, ...seed] }) : f
    if (seed) { t.after(() => cleanup(lane)); optIn(lane) }
    if (seed?.includes(accept) && notes === order) {
      const before = rowsOf(journal(lane)), launchCount = spawned.length
      for (const conflict of ['chain', `merge-order: ${[...mergeOrder].reverse().join(' ')}`]) {
        await assert.rejects(send(lane, conflict), { reason: 'finish-decided' })
        assert.deepEqual(rowsOf(journal(lane)), before)
        assert.equal(spawned.length, launchCount)
      }
    }
    const launchCount = spawned.length
    const result = await send(lane, notes, seed ? notesFile : '-')
    const rows = rowsOf(journal(lane)), { finish } = JSON.parse(readFileSync(result.specPath, 'utf8'))
    assert.equal(spawned.length, launchCount + 1)
    assert.deepEqual(rows.slice(0, -1), [...planRows, stop, ...decisionRows])
    assert.deepEqual([rows.at(-1).event, rows.at(-1).choice, rows.at(-1).launchedAt], ['finish-decision', 'return', rows.length - 1])
    assert.deepEqual(finish.overlapAccepted, decisionRows.includes(accept) ? matches : undefined)
    assert.equal(finish.guidance, guidance)
    await assert.rejects(send(lane, notes), { reason: 'finish-running' })
    assert.equal(spawned.length, launchCount + 1)
    assert.deepEqual(rowsOf(journal(lane)), rows)
  }
})

test('main parses the decision flags and returns 2 for any other shape', async () => {
  for (const argv of [['lane9', '--accept', '--notes'], ['lane9', '--return'], ['lane9', '--abandon', 'x'], ['lane9', '--bogus'], ['lane9', '--notes', 'f'], ['--accept']]) {
    assert.equal(await main(argv, {}), 2, argv.join(' '))
  }
})

test('a paused checkout that cannot be compared exactly counts as changed', (t) => {
  const cwd = scratchDir('pause-checkout-'), nested = join(cwd, 'nested'), link = join(cwd, 'link'), secret = join(cwd, 'secret')
  git(cwd, 'init', '-qb', 'main'); git(cwd, 'config', 'user.name', 'Test'); git(cwd, 'config', 'user.email', 'test@example.invalid')
  symlinkSync('a', link); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'link')
  mkdirSync(nested); git(nested, 'init', '-qb', 'main'); writeFileSync(join(nested, 'file'), 'one\n')
  // Targets that differ only in one byte that is not UTF-8. A filesystem may refuse to hold them.
  const retarget = (byte) => { rmSync(link, { force: true }); symlinkSync(Buffer.from([0x61, byte]), link) }
  let bytes = true
  try { retarget(0xff) } catch { bytes = false; rmSync(link, { force: true }); symlinkSync('a', link) }
  const paused = checkoutState(cwd)
  assert.deepEqual([paused.unreadable, checkoutDrift(cwd, paused)], [[], null])
  writeFileSync(join(nested, 'file'), 'two\n')
  assert.deepEqual(checkoutDrift(cwd, paused)?.paths, ['nested/'])
  writeFileSync(join(nested, 'file'), 'one\n')
  if (bytes) {
    retarget(0xfe)
    assert.deepEqual(checkoutDrift(cwd, paused)?.paths, ['link'])
    retarget(0xff)
  }
  if (process.getuid?.() === 0) return // root lists any directory
  mkdirSync(secret); writeFileSync(join(secret, 'file'), 'unseen\n'); chmodSync(secret, 0o000)
  t.after(() => chmodSync(secret, 0o755))
  const drift = checkoutDrift(cwd, paused)
  assert.deepEqual([drift?.head, drift?.paths], [false, []])
  assert.match(drift.unreadable.join(), /secret/)
})

test('a paused return reads and launches its own repository, whatever Git settings the shell holds', async (t) => {
  const f = fixture({ rows: [{ event: 'verdict', status: 'stopped', reason: 'paused', observation: { continuation: 'continuation-t.bin' } }] })
  const { cwd } = f, held = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(held, key)) delete process.env[key]
    Object.assign(process.env, held)
    cleanup(f)
  })
  git(cwd, 'init', '-qb', 'lane9'); git(cwd, 'config', 'user.name', 'Test'); git(cwd, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'dep'), 'one\n'); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'dep'); git(cwd, 'update-index', '--assume-unchanged', 'dep')
  const checkout = checkoutState(cwd)
  writeContinuation(f.taskDir, 't', { log: [], stages: [], jumps: [], guidance: [], pausedStage: 'build', spec: { id: 'lane9', cwd }, checkout })

  process.env.GIT_LITERAL_PATHSPECS = '1'
  writeFileSync(join(cwd, 'dep'), 'two\n')
  assert.deepEqual(checkoutDrift(cwd, checkout)?.paths, ['dep'])
  writeFileSync(join(cwd, 'dep'), 'one\n')
  git(cwd, 'switch', '-qc', 'lane9\u00a0') // trim() would read it as the branch it left
  assert.equal(checkoutDrift(cwd, checkout)?.head, true)
  git(cwd, 'switch', '-q', 'lane9')
  chmodSync(join(cwd, 'dep'), 0o755)
  for (const config of [{ GIT_CONFIG_PARAMETERS: "'core.filemode'='false'" }, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.filemode', GIT_CONFIG_VALUE_0: 'false' }]) {
    delete process.env.GIT_CONFIG_PARAMETERS
    Object.assign(process.env, config)
    assert.deepEqual(checkoutDrift(cwd, checkout)?.paths, ['dep'], Object.keys(config)[0])
  }
  chmodSync(join(cwd, 'dep'), 0o644)

  const file = join(f.base, 'guidance'), elsewhere = join(f.base, 'elsewhere')
  writeFileSync(file, '')
  Object.assign(process.env, { GIT_DIR: elsewhere, GIT_WORK_TREE: elsewhere, GIT_INDEX_FILE: elsewhere,
    GIT_GLOB_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1' })
  let env
  await decideFinish({ lane: 'lane9', root: f.root, choice: 'return', file, deps: { platform: 'linux', log: () => {}, spawnDetached: (_file, _args, options) => { env = options.env; return 4242 } } })
  assert.deepEqual(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT'].map((key) => env[key]), [undefined, undefined, undefined, undefined])
  const added = spawnSync('git', ['--literal-pathspecs', 'add', '--', 'dep'], { cwd, env, encoding: 'utf8' })
  assert.equal(added.status, 0, added.stderr)
})

test('stopped lane reports the open findings a finish return imports', async () => {
  const finding = (id, severity, extra) => ({ id, severity, location: `${id}.mjs:1`, summary: `${id} summary`, ...extra })
  const verdict = (findings, extra) => ({ event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings, ...extra })
  const line = (role, severity, id) => `  ${severity} ${role} ${id} ${id}.mjs:1 — ${id} summary`
  const attempt = (part, defects = []) => ({ event: 'envelope', role: 'reviewer', id: `lane9.reviewer.${part}`, reviewAssignment: { id: part }, parsed: { status: 'done' }, defects, error: null })
  const bound = { event: 'verdict', stage: 'review', status: 'stopped', reason: 'round-bound', observation: { role: 'reviewer', reason: 'round-bound', envelope: null } }
  const seats = [builderRow, { event: 'tier-raised', to: 'judge' },
    verdict([finding('R1', 'must-fix'), finding('R2', 'should-fix'), finding('R3', 'consider')]),
    verdict([finding('T1', 'must-fix'), finding('T2', 'should-fix'), finding('T3', 'consider')], { role: 'tech-lead' }),
    verdict([finding('R4', 'must-fix', { summary: 'R4 summary\nsecond line' }), finding('R5', 'consider')])]
  const listed = [line('reviewer', 'must-fix', 'R4'), line('tech-lead', 'must-fix', 'T1'), line('tech-lead', 'should-fix', 'T2'), line('reviewer', 'should-fix', 'R2')]
  const split = [finding('a-1', 'must-fix'), finding('seam-1', 'should-fix')]
  const bad = [finding('R1', 'must-fix'), null, { id: 'R9', severity: 'should-fix' }]
  const returned = (details, extra) => ({ event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.3', parsed: { id: 'lane9.reviewer.3', status: 'done', details }, defects: [], error: null, ...extra })
  const passed = verdict([], { verdict: 'pass' })
  const omitting = (findings_omitted, extra) => returned({ verdict: 'pass', findings: [], findings_omitted }, extra)
  const part = (id, findings_omitted, parts) => omitting(findings_omitted, { reviewAssignment: { id, parts, roundId: 'lane9.reviewer.1' } })
  const omitted = (count) => ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', `Unread findings: ${count} (${count} omitted by reviewer)`]
  const unknown = (name) => ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', `Unread records: 1 (${name}); their findings are unknown`]
  const turn = { event: 'seat-turn', stage: 'review', role: 'reviewer', id: 'lane9.reviewer.3' }
  const review = (findings, findings_omitted) => [{ event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'changes-needed', findings, findings_omitted } } } }, verdict(findings)]
  const start = { event: 'stage-start', stage: 'review' }
  const second = { event: 'stage-start', stage: 'second-review' }
  // One review whose verdict append failed: M1 and S1 are returned and accepted, but never recorded as reviewed.
  const lost = [start, turn, returned({ verdict: 'changes-needed', findings: [] }), review([finding('M1', 'must-fix'), finding('S1', 'should-fix')], 0)[0]]
  const later = [{ event: 'seat-turn', role: 'builder' }, start, ...review([finding('M1', 'must-fix')], 0)]
  const carried = (heading, ...tail) => [`${heading}: 1 must-fix, 0 should-fix, 0 consider`, line('reviewer', 'must-fix', 'M1'), ...tail]
  const lostRecords = (count, names) => carried('Readable open findings', `Unread records: ${count} (${names}); their findings are unknown`)
  const halted = { event: 'stage-end', stage: 'review', outcome: { halt: { reason: 'envelope-refused' } } }
  const advised = verdict([finding('S1', 'should-fix')], { verdict: 'pass' })
  const building = { event: 'stage-start', stage: 'build' }
  const scanning = { event: 'stage-start', stage: 'outward-review' }
  const scanned = { ...turn, stage: 'outward-review', id: 'lane9.reviewer.4', counted: false }
  const scanEnd = (status, reason) => ({ event: 'stage-end', stage: 'outward-review', outcome: { status, reason } })
  const unscanned = unknown('outward review turn lane9.reviewer.4')
  const built = { event: 'seat-turn', role: 'builder' }
  const reused = (role) => ({ event: 'review-reused', role, tree: 'a'.repeat(40), verdict: 'pass' })
  const reusedEnd = (stage) => ({ event: 'stage-end', stage, outcome: { reused: true } })
  const bothBuilt = [builderRow, { event: 'tier-raised', to: 'judge' }, advised, verdict([finding('T1', 'should-fix')], { verdict: 'pass', role: 'tech-lead' }), built]
  const bothAdvised = ['Open findings: 0 must-fix, 2 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1'), line('tech-lead', 'should-fix', 'T1')]

  for (const [name, rows, expected] of [
    ['both seats', seats, ['Open findings: 2 must-fix, 2 should-fix, 2 consider', ...listed]],
    ['built since', [...seats, { event: 'seat-turn', role: 'builder' }],
      ['Open findings, not reviewed since the last builder turn (they may already be fixed): 2 must-fix, 2 should-fix, 2 consider', ...listed]],
    ['never reviewed', [builderRow], []],
    ['split', [builderRow, attempt('a'), attempt('seam'), ...review(split, 0)],
      ['Open findings: 1 must-fix, 1 should-fix, 0 consider', line('reviewer', 'must-fix', 'a-1'), line('reviewer', 'should-fix', 'seam-1')]],
    ['unreadable', [builderRow, ...review(bad, 2)],
      ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 4 (reviewer finding without an ID; reviewer R9; 2 omitted by reviewer)']],
    ['refused part', [builderRow, attempt('a'), attempt('b', ['bad'])],
      ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 2 (reviewer part a; reviewer part b); their findings are unknown']],
    ['one ID at two severities', [builderRow, verdict([finding('X', 'should-fix')]), verdict([finding('X', 'must-fix', { location: 'b:2' })])],
      ['Open findings: 1 must-fix, 1 should-fix, 0 consider', '  must-fix reviewer X b:2 — X summary', line('reviewer', 'should-fix', 'X')]],
    ['bad slots', [builderRow, verdict([finding('R1', 'must-fix'), { ...finding('R6', 'must-fix'), id: { toString: null } }, null, null])],
      ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 3 (reviewer finding without an ID; reviewer finding without an ID; reviewer finding without an ID)']],
    ['bad tech-lead slot', [builderRow, { event: 'tier-raised', to: 'judge' }, verdict([finding('R1', 'must-fix')]), verdict([null], { role: 'tech-lead' })],
      ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 1 (tech-lead finding without an ID)']],
    ['closed bad advisory', [builderRow, verdict([{ id: 'S1', severity: 'should-fix' }]), ...review([], 0).map((row) => row.event === 'verdict' ? row : { ...row, outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'changes-needed', findings: [], closed: [{ id: 'S1', evidence: 'gone' }] } } } })],
      ['Open findings: 0 must-fix, 0 should-fix, 0 consider']],
    ['no findings list', [builderRow, attempt('a'), verdict(null)],
      ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer verdict); their findings are unknown']],
    ['died before the envelope', [builderRow, { event: 'seat-turn', stage: 'review', role: 'reviewer', id: 'lane9.reviewer.3' }],
      ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer turn lane9.reviewer.3); their findings are unknown']],
    ['old outward check', [builderRow, verdict([]), { event: 'seat-turn', stage: 'outward-check', role: 'reviewer', id: 'lane9.reviewer.4', counted: false },
      { event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.4', counted: false, outwardCheck: true }, { event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.5', counted: false }],
      ['Open findings: 0 must-fix, 0 should-fix, 0 consider']],
    ['lost stage-end', [builderRow, turn, omitting(2), passed], omitted(2)],
    ['refused then accepted', [builderRow, omitting(7, { defects: ['bad'] }), omitting(2, { turnError: 'late' }), passed], omitted(2)],
    ['split, lost stage-end', [builderRow, part('a', 1), part('seam', 2, [{ id: 'a' }]), passed], omitted(3)],
    ['split, lost part', [builderRow, part('seam', 0, [{ id: 'a' }]), passed], unknown('reviewer part a')],
    ['lost stage-end and envelope', [builderRow, turn, passed], unknown('reviewer')],
    ['only the stage-end', [builderRow, review([], 0)[0]], unknown('reviewer')],
    ['damaged turn', [builderRow, { ...turn, stage: { toString: null }, id: { toString: null } }], unknown('reviewer turn')],
    ['lost verdict, then a review', [builderRow, ...lost, ...later], lostRecords(1, 'reviewer')],
    ['lost split verdict', [builderRow, start, attempt('a'), attempt('seam'), review(split, 0)[0], ...later], lostRecords(2, 'reviewer part a; reviewer part seam')],
    ['two lost verdicts', [builderRow, ...lost, ...lost, ...later], lostRecords(2, 'reviewer; reviewer')],
    ['lost verdict and next stage-start', [builderRow, ...lost, turn, returned({ verdict: 'changes-needed', findings: [finding('M1', 'must-fix')] }), verdict([finding('M1', 'must-fix')])], lostRecords(1, 'reviewer')],
    ['halted, then a review', [builderRow, start, attempt('a', ['bad']), halted, ...later], carried('Open findings')],
    ['lost tech-lead verdict', [builderRow, { event: 'tier-raised', to: 'judge' }, start, ...review([finding('M1', 'must-fix')], 0),
      second, { ...turn, stage: 'second-review', role: 'tech-lead', id: 'lane9.tech-lead.1' }, second, verdict([], { verdict: 'pass', role: 'tech-lead' })],
      lostRecords(1, 'tech-lead turn lane9.tech-lead.1')],
    ['unknown stage-end count', [builderRow, start, turn, omitting(2), { event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'pass', findings: [], findings_omitted: '2' } } } }, passed], omitted(2)],
    ['builder envelope after a pass', [builderRow, advised, building, { ...builderRow, parsed: { ...BUILDER, status: 'insufficient' } }],
      ['Open findings, not reviewed since the last builder turn (they may already be fixed): 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
    ['build only started', [builderRow, advised, building],
      ['Open findings: 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
    ['first verdict lost, then built', [builderRow, ...lost, building, builderRow],
      ['Readable open findings, not reviewed since the last builder turn (they may already be fixed): 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer); their findings are unknown']],
    ['outward envelope lost', [builderRow, passed, scanning, scanned, scanEnd('done')], unscanned],
    ['outward run died after the turn', [builderRow, passed, scanning, scanned], unscanned],
    ['only the outward stage-end', [builderRow, passed, scanning, scanEnd('done')], unknown('outward review turn')],
    ['unmeasured outward report lost', [builderRow, passed, scanning, scanned, scanEnd('unmeasured', 'turn-timeout')], unknown('outward review turn lane9.reviewer.4, turn-timeout')],
    ['outward report lost, then reviewed', [builderRow, passed, scanning, scanned, scanEnd('done'), built, passed], unscanned],
    ['outward report lost with open findings', [builderRow, verdict([finding('M1', 'must-fix')]), scanning, scanned, scanEnd('done')],
      carried('Readable open findings', 'Unread records: 1 (outward review turn lane9.reviewer.4); their findings are unknown')],
    ['tech-lead reuse row lost', [...bothBuilt, reused('reviewer'), reusedEnd('review'), reusedEnd('second-review')], bothAdvised],
    ['reviewer reuse row lost', [...bothBuilt, reusedEnd('review'), reused('tech-lead'), reusedEnd('second-review')],
      ['Open findings: 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
  ]) {
    const f = fixture({ rows: [...rows, bound] })
    try {
      writeFileSync(join(f.taskDir, '..', 'crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } }))
      const logs = []
      assert.equal(await main(['lane9'], { crewRoot: f.root, log: (text) => logs.push(text) }), 0, name)
      assert.deepEqual(logs, ['crew finish: lane=lane9 stop=round-bound', ...expected], name)
      const row = rowsOf(join(f.taskDir, 'journal.jsonl')).length
      assert.equal(showLane({ lane: 'lane9', deps: { crewRoot: f.root } }), [
        'Stop reason: round-bound', `see the observation in journal row ${row}`, ...expected, '',
        'builder  pi  unknown  unknown', '  no session file: transport unknown records none this reads', '',
      ].join('\n'), name)
      if (name !== 'both seats') continue
      const file = join(f.base, 'guidance')
      writeFileSync(file, 'answer')
      assert.equal(await main(['lane9', '--return', file], { crewRoot: f.root, platform: 'linux', alive: () => true, spawnDetached: () => 4242, log: () => {} }), 0)
      const { finish } = JSON.parse(readFileSync(join(f.taskDir, 'finish.json'), 'utf8'))
      assert.deepEqual(logs.filter((text) => text.startsWith('  must-fix ')).map((text) => text.split(' ').slice(3, 5).join(' ')),
        finish.findings.filter(({ severity }) => severity === 'must-fix').map(({ id, role }) => `${role ?? finish.findingsRole ?? 'reviewer'} ${id}`))
    } finally { cleanup(f) }
  }
})
