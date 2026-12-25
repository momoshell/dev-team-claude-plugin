import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scratchDir } from '../test/helpers.mjs'
import { stateless } from './lean-journal-order.mjs'
import { deadRun, parsePidRecord, pidRecord, probeAlive } from './run-pid.mjs'
import { admitLane } from './active-lanes.mjs'
import { PHASES, reclaimStore } from './reclaim.mjs'
import { reapLaneSeats } from './seat-reap.mjs'
import { createLeanSource } from './lean-source.mjs'
import { main as finish } from './finish.mjs'
import { main as closeout } from './closeout.mjs'
import { recordPr } from './record-pr.mjs'
import { main as steps } from './steps.mjs'
import { showLane } from './show.mjs'

const lane = 'endings', at = Date.UTC(2026, 10, 28), dead = 4242, live = 4243
const foundAt = at + 60_000, now = () => foundAt, foundIso = new Date(foundAt).toISOString()
const pr = { number: 73, url: 'https://github.com/o/r/pull/73' }
const head = 'b'.repeat(40)
const closeoutCapture = { event: 'closeout-checkpoint', checkpoint: 'c'.repeat(40) }
const start = (stage) => ({ event: 'stage-start', stage })
const end = (stage, outcome = { status: 'green' }) => ({ event: 'stage-end', stage, outcome })
const stop = (stage, reason) => ({ event: 'verdict', stage, status: 'stopped', reason })
const runStart = { event: 'run-start', stage: null, run_id: lane }
const openBuild = [runStart, start('build')]
const stopped = [...openBuild, stop('build', 'seat-escalated'), end('build', { status: 'stopped', reason: 'seat-escalated' })]
const planStop = [runStart, start('plan'), stop('plan', 'seat-escalated'), end('plan', { status: 'stopped', reason: 'seat-escalated' })]
const inFlight = [runStart, start('suite'), start('review'), stop('review', 'seat-escalated'),
  end('review', { status: 'stopped', reason: 'seat-escalated' }),
  { event: 'check', stage: 'suite', check: 'suite', result: { status: 'green', code: 0 } }, end('suite')]
const publish = { event: 'pr', stage: null, pr }
const published = [...openBuild, end('build'), start('publish'), end('publish'), publish]
const awaiting = [...published.slice(0, -1), { ...publish, awaitingCi: true }, start('ci'), { event: 'ci-progress', stage: 'ci', head, checks: [], at: undefined }]
const ciCheck = (status) => ({ event: 'check', stage: 'ci', check: 'ci', action: 'wait', result: { status, head } })
const ciDone = [...awaiting, ciCheck('green'), end('ci'), { event: 'verdict', stage: null, status: 'done', reason: null }]
const ciStop = [...awaiting, ciCheck('red'), end('ci', { status: 'red' }), stop(null, 'ci-red')]
const readyRow = { event: 'finish-ready', stage: null, status: 'ready-for-operator', head, subject: 'fix: example', body: 'Measured', reviewRounds: 1 }
const ready = [...stopped, runStart, start('rebase'), end('rebase', { status: 'green', head }), readyRow]
const decision = (choice) => ({ event: 'finish-decision', choice, notesSha256: null })
const returned = (before, after = [], late = false) => {
  const row = { ...decision('return'), launchedAt: before.length, notesSha256: 'a'.repeat(64) }
  return late ? [...before, ...after, row] : [...before, row, ...after]
}
const republish = [runStart, start('publish'), end('publish'), publish]
const reready = [runStart, start('review'), end('review'), readyRow]
const restop = [runStart, start('review'), stop('review', 'lead-escalated'), end('review', { status: 'stopped', reason: 'lead-escalated' })]
const operatorPr = { ...publish, actor: 'operator', stage: 'operator' }
const notified = (rows, ending, payload) => [...rows, { event: 'run-end-command', ending, payload, status: 'green', command: 'notify', code: 0 }]

const DONE = ['done', null], STOP = ['stopped', 'seat-escalated'], DIED = ['stopped', 'run-died']
const READY = ['ready-for-operator', null], RETURNED = ['returned', null], ABANDONED = ['abandoned', null]
const NO_PR = /task journal records no pull request/, DEAD_NO_PR = /run-died: .* died with no pull request recorded/
const USE_FINISH = /lane has a finish record; use crew finish endings/, NOT_STOPPED = /lane endings is not stopped/
const USE_ABANDON = /lane has a finish record; use crew finish endings --abandon\n$/
const HAS_PR = /already records a pull request/, NO_STOP = /finish-premise: lane endings has not stopped/
const FINISH_RUNNING = /finish-running: lane endings has run again since it stopped/
const PUBLISHED = `published ${pr.url}`

// Each row supplies the history and eight independent reader expectations.
// true means archive for closeout/discard, append for recordPr, include for steps.
const endings = [
  // ending, rows, run.pid, ignored indices, dead pid, lane [status, reason], finish report/refusal, closeout, discard, recordPr, steps
  ['lane-mode publication', published, null, [2, 4], null, DONE, PUBLISHED, true, NOT_STOPPED, HAS_PR, true],
  ['CI-mode done', ciDone, null, [2, 4, 7, 9], null, DONE, PUBLISHED, true, true, HAS_PR, true],
  ['stopped before publication with in-flight check', inFlight, null, [4, 5, 6], null, STOP, 'stop=seat-escalated', NO_PR, true, true, true],
  ['CI-mode stopped after publication', ciStop, null, [2, 4, 7, 9], null, ['stopped', 'ci-red'], `stop=ci-red ${pr.url}`, true, true, HAS_PR, true],
  ['dead after a build turn', [...openBuild, { event: 'seat-turn', stage: 'build', role: 'builder', at: new Date(at + 2000).toISOString() }], dead, [], dead, DIED, 'stop=run-died', DEAD_NO_PR, true, true, true],
  ['dead awaiting CI', awaiting, dead, [2, 4, 7], dead, DIED, `stop=run-died ${pr.url}`, true, true, HAS_PR, true],
  ['finish ready', ready, null, [3, 6], null, READY, 'stop=finish-ready', NO_PR, USE_ABANDON, true, true],
  ['returned planning stop', returned(planStop), live, [3], null, RETURNED, FINISH_RUNNING, NO_PR, USE_FINISH, NOT_STOPPED, true],
  ['returned post-build stop', returned(stopped), live, [3], null, RETURNED, FINISH_RUNNING, NO_PR, USE_FINISH, NOT_STOPPED, true],
  ['returned from death', returned(openBuild), live, [], null, RETURNED, NO_STOP, NO_PR, USE_FINISH, NOT_STOPPED, true],
  ['returned ready', returned(ready), live, [3, 6], null, RETURNED, FINISH_RUNNING, NO_PR, USE_FINISH, NOT_STOPPED, true],
  ['planning return then publication', returned(planStop, republish), null, [3, 7], null, DONE, PUBLISHED, true, NOT_STOPPED, HAS_PR, true],
  ['publication before parent return', returned(planStop, republish, true), null, [3, 6], null, DONE, PUBLISHED, true, NOT_STOPPED, HAS_PR, true],
  ['return then ready again', returned(ready, reready), null, [3, 6, 11], null, READY, 'stop=finish-ready', NO_PR, USE_FINISH, true, true],
  ['ready again before parent return', returned(ready, reready, true), null, [3, 6, 10], null, READY, 'stop=finish-ready', NO_PR, USE_FINISH, true, true],
  ['return then stopped again', returned(ready, restop), null, [3, 6, 12], null, ['stopped', 'lead-escalated'], 'stop=lead-escalated', NO_PR, USE_FINISH, true, true],
  ['stopped again before parent return', returned(ready, restop, true), null, [3, 6, 11], null, ['stopped', 'lead-escalated'], 'stop=lead-escalated', NO_PR, USE_FINISH, true, true],
  ['accepted ready', [...ready, { ...publish, stage: 'publish' }, decision('accept')], null, [3, 6], null, DONE, PUBLISHED, true, true, HAS_PR, true],
  ['abandoned stop', [...stopped, decision('abandon')], null, [3], null, ABANDONED, 'abandoned', NO_PR, true, /was abandoned/, true],
  ['abandoned death', [...openBuild, decision('abandon')], dead, [], null, ABANDONED, 'abandoned', NO_PR, true, /was abandoned/, true],
  ['abandoned ready', [...ready, decision('abandon')], null, [3, 6], null, ABANDONED, 'abandoned', NO_PR, true, /was abandoned/, true],
  ['operator PR on stop', [...stopped, operatorPr], null, [3], null, DONE, PUBLISHED, true, true, HAS_PR, true],
  ['operator PR on death', [...openBuild, operatorPr], dead, [], null, DONE, PUBLISHED, true, true, HAS_PR, true],
  ['operator PR on quiet ready', [...ready, operatorPr], null, [3, 6], null, DONE, PUBLISHED, true, USE_FINISH, HAS_PR, true],
  ['base-CI check without a run', [{ event: 'check', check: 'base-ci', state: 'green', baseCommit: head, base: 'main', repository: 'github.com/o/r' }], null, [0], null, ['unknown', 'task journal has no state rows'], NO_STOP, NO_PR, true, NOT_STOPPED, true],
  ['checkpoint after stop', [...stopped.slice(0, 2), { ...stopped[2], checkpoint: head }, stopped[3], closeoutCapture], null, [3, 4], null, STOP, `stop=seat-escalated checkpoint=${head}`, NO_PR, true, true, true],
  ['notification after stop', notified(stopped, 'stopped', 'seat-escalated'), null, [3, 4], null, STOP, 'stop=seat-escalated', NO_PR, true, true, true],
  ['notification after publication', notified(published, 'pr', pr.url), null, [2, 4, 6], null, DONE, PUBLISHED, true, NOT_STOPPED, HAS_PR, true],
  ['notification after ready', notified(ready, 'finish-ready', 'finish-ready'), null, [3, 6, 8], null, READY, 'stop=finish-ready', NO_PR, USE_FINISH, true, true],
]

const unexpected = () => assert.fail('a journal reader must not launch a process or signal a PID')
const alive = (pid, startedAt) => {
  if (pid === dead || pid === live) assert.equal(startedAt, at)
  return pid !== dead && pid !== process.pid
}

function fixture(parent, rows, pid, { absent = false } = {}) {
  const home = scratchDir('reader-', { parent }), root = join(home, 'crew'), archiveRoot = join(home, 'archive')
  const dir = join(root, `dt-${lane}`, lane), taskDir = join(dir, 'task'), cwd = join(home, `dt-${lane}`)
  const journal = join(taskDir, 'journal.jsonl')
  const text = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.at(-1)?.event === 'seat-turn' ? '' : '\n')
  mkdirSync(taskDir, { recursive: true })
  // Use closeout's missing-worktree retry path to avoid OS process discovery.
  if (absent) mkdirSync(join(home, 'checkout', '.git'), { recursive: true })
  else mkdirSync(cwd)
  writeFileSync(join(dir, 'crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } }))
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ id: lane, taskDir, cwd, branch: lane, base: 'main', tier: 'build', shape: 'standard' }))
  writeFileSync(journal, text)
  if (pid !== null) writeFileSync(join(taskDir, 'run.pid'), pidRecord(pid, at))
  return { home, root, archiveRoot, taskDir, journal, text, alive }
}

function checkCloseout(f, discard, expected, ending, { lookup } = {}) {
  let output = '', error = '', lookedUp = false
  const status = closeout(discard ? [lane, '--discard'] : [lane], {
    ...f, now, stdout: (text) => { output += text }, stderr: (text) => { error += text }, kill: unexpected,
    run(cmd, args) {
      if (lookup === false) unexpected()
      let stdout
      if (cmd === 'gh') {
        lookedUp = true
        assert.deepEqual(args, ['pr', 'view', pr.url, '--json', discard ? 'state' : 'state,headRefOid'])
        stdout = JSON.stringify(discard ? { state: 'CLOSED' } : { state: 'MERGED', headRefOid: head })
      } else {
        assert.equal(cmd, 'git')
        assert.equal(discard, false)
        assert.deepEqual(args.slice(0, 2), ['-C', join(f.home, 'checkout')])
        const command = args.slice(2).join(' ')
        const replies = {
          'remote get-url origin': 'https://github.com/o/r.git\n',
          [`rev-parse --verify --quiet refs/heads/${lane}^{commit}`]: `${head}\n`,
          'worktree list --porcelain': `worktree ${join(f.home, 'checkout')}\nHEAD ${head}\nbranch refs/heads/main\n\n`,
          [`branch -D ${lane}`]: '',
        }
        assert.ok(Object.hasOwn(replies, command), `unexpected git command: ${command}`)
        stdout = replies[command]
      }
      return { status: 0, stdout }
    },
  })
  if (lookup !== undefined) assert.equal(lookedUp, lookup)
  const archived = join(f.archiveRoot, `dt-${lane}`, lane, 'task', 'journal.jsonl')
  if (expected === true) {
    assert.equal(status, 0, error)
    assert.match(output, discard ? /^discarded endings:/ : /^closed out endings:/)
    assert.equal(existsSync(f.journal), false)
    assert.equal(readFileSync(archived, 'utf8'), f.text + ending)
  } else {
    assert.equal(status, 1, output)
    assert.match(error, expected)
    assert.equal(existsSync(archived), false)
    assert.equal(readFileSync(f.journal, 'utf8'), f.text + ending)
  }
  return output
}

test('lane endings through journal readers', async (t) => {
  // A host sleep moves Linux's reported boot time, and `lstart` with it, for a process that never changed (#2920).
  const bootId = '1b4e28ba-2fa1-11d2-883f-0016d3cca427', recorded = { bootId, ticks: '123456789012' }
  const stat = (ticks) => `1 (a ) b) S${' 0'.repeat(18)} ${ticks} 0\n`
  const proc = ({ boot = bootId, text = stat(recorded.ticks), nspid = '1' } = {}) => (path) => path.endsWith('status') ? `NSpid:\t${nspid}\n` : path.endsWith('boot_id') ? `${boot}\n` : text
  const unreadable = () => { throw new Error('EACCES') }
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) }
  const lstart = (time) => () => ({ status: 0, stdout: new Date(time).toUTCString().replace(/ GMT$/, '') })
  let psCalls = 0
  const slept = () => { psCalls++; return lstart(at + 24_000_000)() }
  const probe = (linuxIdentity, io = {}, startedAt = at, ps = slept) => probeAlive(process.pid, startedAt, ps, { platform: 'linux', readProc: proc(), linuxIdentity, ...io })
  assert.equal(probe(recorded), true, 'the same process after a sleep')
  assert.equal(psCalls, 0)
  for (const [label, expected, io, identity = recorded] of [
    ['reused pid', false, { readProc: proc({ text: stat('7') }) }],
    ['rebooted', false, { readProc: proc({ boot: bootId.replace('1', '2') }) }],
    ['unreadable boot id', null, { readProc: (path) => path.endsWith('boot_id') ? unreadable() : proc()(path) }],
    ['unreadable stat', null, { readProc: (path) => path.endsWith('stat') ? unreadable() : proc()(path) }],
    ['procfs of an outer namespace', null, { readProc: proc({ text: stat('7'), nspid: '901\t1' }) }],
    ['malformed boot id', null, { readProc: proc({ boot: 'x' }) }],
    ['partial stat', null, { readProc: proc({ text: stat(recorded.ticks).slice(0, -5) }) }],
    ['unknown at capture', null, {}, null],
    ['exited', false, { kill: gone }],
    ['exited, unknown at capture', false, { kill: gone }, null],
  ]) assert.equal(probe(identity, io), expected, label)

  const suffix = ` linux=${bootId}:${recorded.ticks}\n`
  assert.deepEqual(['9\n', `9 ${at}\n`, `9 ${at} rebase\n`, `9 ${at} rebase${suffix}`, '9 linux=unknown\n'].map((text) => parsePidRecord(text)),
    [{ pid: 9 }, { pid: 9, startedAt: at }, { pid: 9, startedAt: at, rebase: true }, { pid: 9, startedAt: at, rebase: true, linuxIdentity: recorded }, { pid: 9, linuxIdentity: null }])
  assert.deepEqual(parsePidRecord(`9 ${at} rebase${suffix.slice(0, -4)}`), { pid: 9, startedAt: at, rebase: true, linuxIdentity: null }, 'short write')
  assert.deepEqual([pidRecord(9, at), pidRecord(9, at, true, recorded), pidRecord(9, at, false, null)], [`9 ${at}\n`, `9 ${at} rebase${suffix}`, `9 ${at} linux=unknown\n`])
  // Older records: a mismatch is unproven on Linux; macOS keeps its tolerance.
  assert.deepEqual([probe(undefined), probe(undefined, {}, at, lstart(at)), probe(undefined, {}, null), probe(undefined, { kill: gone })], [null, true, true, false])
  const mac = (ps, startedAt = at) => probe(recorded, { platform: 'darwin' }, startedAt, ps)
  assert.deepEqual([mac(lstart(at + 60_000)), mac(lstart(at), at + 60_001), mac(() => ({ status: null }))], [true, false, null])

  // The same three answers must reach every lane and owner decision.
  const sleeper = scratchDir('journal-sleep-')
  t.after(() => rmSync(sleeper, { recursive: true, force: true }))
  const states = [['same process', proc(), true], ['unproven', unreadable, true], ['reused pid', proc({ text: stat('7') }), false]]
  const linux = (readProc) => (pid, startedAt, ps, options) => probeAlive(pid, startedAt, slept, { ...options, platform: 'linux', readProc })
  const record = `${process.pid} ${at}${suffix}`
  const owner = { pid: process.pid, startedAt: at, linuxIdentity: recorded }, seatOwner = { ...owner, processStartedAt: at }
  const numbered = (history) => history.map((row, i) => ({ lane, at: at + i, ...row }))
  const finishError = async (f, alive) => {
    let error = ''
    const write = process.stderr.write
    process.stderr.write = (text) => { error += text; return true }
    try {
      await finish([lane], { crewRoot: f.root, alive, now, log: () => {}, spawnDetached: unexpected, run: unexpected, git: unexpected, spawnSync: unexpected, kill: unexpected })
    } finally { process.stderr.write = write }
    return error
  }
  for (const [label, readProc, held] of states) {
    const rows = numbered(openBuild), alive = linux(readProc)
    const [f, absent] = [{}, { absent: true }].map((options) => {
      const copy = fixture(sleeper, rows, null, options)
      writeFileSync(join(copy.taskDir, 'run.pid'), record)
      return { ...copy, alive }
    })
    assert.equal(deadRun({ ...f, rows })?.pid ?? null, held ? null : process.pid, label)
    const [run] = createLeanSource({ crewRoot: f.root, archiveRoot: f.archiveRoot, alive }).listRuns()
    assert.equal(run.reason === 'run-died', !held, label)
    if (held) {
      assert.match(await finishError(f, alive), NO_STOP, label)
      assert.throws(() => recordPr({ lane, url: pr.url, root: f.root, alive, now }), NOT_STOPPED, label)
      assert.equal(readFileSync(f.journal, 'utf8'), f.text, label)
      checkCloseout(absent, true, NOT_STOPPED, '')
    } else {
      // A live claimant keeps the stop claim; a claimant whose pid now names another process loses it.
      const claim = join(f.taskDir, `finish-${rows.length}.claim`)
      writeFileSync(claim, `${process.pid} ${at} linux=${bootId}:7\n`)
      assert.match(await finishError(f, alive), /finish-running: lane endings may still be running/, label)
      assert.equal(readFileSync(f.journal, 'utf8'), f.text, label)
      writeFileSync(claim, record)
      assert.equal(await finishError(f, alive), '', label)
      const died = JSON.parse(readFileSync(f.journal, 'utf8').slice(f.text.length))
      assert.deepEqual([died.reason, died.observation.linuxIdentity], ['run-died', recorded], label)
    }
  }

  const locator = { event: 'start-locator', commonDir: sleeper }
  for (const [history, files] of [
    [[{ ...locator, ...owner }], {}],
    [[locator], { 'run.pid': record }],
    [[locator, ...published], { [`finish-${published.length}.claim`]: `${process.pid} ${at} rebase${suffix}` }],
    [[locator, ...stopped], { 'run.pid': record, 'finish-3.claim': record }],
  ]) for (const [label, readProc, held] of states) {
    const f = fixture(sleeper, numbered(history), null)
    for (const [name, text] of Object.entries(files)) writeFileSync(join(f.taskDir, name), text)
    const admitted = admitLane({ crewRoot: f.root, commonDir: sleeper, limit: 1 }, { alive: linux(readProc) }, (reason) => Object.assign(new Error(reason), { reason }))
    if (held) await assert.rejects(admitted, { reason: 'max-active-lanes' }, `${label}: ${history.length} rows`)
    else (await admitted)()
  }

  for (const [label, readProc, held] of states) {
    const dir = scratchDir('owner-', { parent: sleeper }), acp = join(dir, 'seat-runtime', 'acp-seat-x', 'acp'), file = join(acp, 'builder', 'pgid')
    let clock = 0
    const store = reclaimStore({ dir, actor: 'test', deps: { alive: linux(readProc), now: () => clock, sleep: (ms) => { clock += ms } } })
    writeFileSync(join(dir, '.a.active.json'), JSON.stringify({ reservation_id: 'r1', key: 'a', phase: PHASES.SPAWNING, owner: seatOwner }))
    assert.equal(store.reserve('a', { phase: PHASES.RESERVED }).reason, held ? 'busy' : 'unresolvable', label)
    const lock = createHash('sha256').update(JSON.stringify(['marker', 'b'])).digest('hex').slice(0, 32)
    writeFileSync(join(dir, 'locks', `${lock}.lock.1`), JSON.stringify({ fence: 1, token: 'held', owner, released: false }))
    assert.equal(store.reserve('b', { phase: PHASES.RESERVED }).reason, held ? 'contended' : undefined, label)
    mkdirSync(join(acp, 'builder'), { recursive: true })
    writeFileSync(file, '999')
    writeFileSync(join(acp, '.builder.active.json'), JSON.stringify({ phase: 'running', dir: join(acp, 'builder'), startedAt: at, at, pid: 999, evidence: { kind: 'pgid', file }, owner: seatOwner }))
    assert.deepEqual(reapLaneSeats({ dir, alive: linux(readProc), kill: gone }).unproven, held ? [{ role: 'builder', pgid: 999 }] : [], label)
  }
  const own = reclaimStore({ dir: join(sleeper, 'own'), actor: 'test', deps: { pidIdentityIO: { platform: 'linux', readProc: proc() } } }).reserve('a', { phase: PHASES.RESERVED })
  assert.deepEqual(own.marker.owner.linuxIdentity, recorded)

  const missingPr = scratchDir('journal-missing-pr-')
  t.after(() => rmSync(missingPr, { recursive: true, force: true }))
  const commit = { event: 'commit', stage: 'commit', head, openFixes: { turns: 1, boundEnded: false } }
  const [unrecordedStop, unrecordedDone, unrecordedOpen] = [ciStop, ciDone, awaiting].map((rows) => rows.flatMap((row) => {
    if (row.event === 'pr') return []
    if (row.stage === 'publish') return row.event === 'stage-start' ? [commit, row] : [end('publish', { status: 'green', pr })]
    return [row]
  }))
  const repair = `crew record-pr ${lane} --pr ${pr.url}`
  const guidance = join(missingPr, 'guidance')
  writeFileSync(guidance, 'fix it')
  for (const [rows, pid] of [[unrecordedStop, null], [unrecordedDone, null], [unrecordedOpen, dead], [unrecordedOpen, live]]) {
    for (const args of [['--abandon'], [], ['--return', guidance]]) {
      const f = fixture(missingPr, rows, pid)
      const logs = [], write = process.stderr.write
      let error = '', status
      process.stderr.write = (text) => { error += text; return true }
      try {
        status = await finish([lane, ...args], { crewRoot: f.root, alive, now, log: (text) => logs.push(text), spawnDetached: unexpected,
          run: unexpected, git: unexpected, spawnSync: unexpected, kill: unexpected })
      } finally { process.stderr.write = write }
      assert.equal(status, 1, `finish ${args.join(' ')}: ${error || logs.join('\n')}`)
      if (pid === live) assert.match(error, /finish-running:/)
      else {
        assert.match(error, /finish-published: .*#73/)
        assert.ok(error.includes(repair), error)
      }
      assert.deepEqual(logs, [])
      const text = readFileSync(f.journal, 'utf8')
      assert.ok(text.startsWith(f.text))
      if (pid === dead && text !== f.text) {
        const { event, status, reason } = JSON.parse(text.slice(f.text.length))
        assert.deepEqual([event, status, reason], ['verdict', 'stopped', 'run-died'])
      } else assert.equal(text, f.text)
      assert.equal(existsSync(join(f.taskDir, 'finish.json')), false)
    }
    if (pid !== live) for (const discard of [false, true]) {
      checkCloseout(fixture(missingPr, rows, pid, { absent: true }), discard,
        /#73.*crew record-pr endings --pr https:\/\/github\.com\/o\/r\/pull\/73/, '', { lookup: false })
    }
  }

  for (const liveness of [true, null, false]) {
    const rows = liveness === false ? ciDone.filter((row) => row.event !== 'pr') : unrecordedDone
    const f = fixture(missingPr, rows, live)
    assert.throws(() => recordPr({ lane, url: pr.url, root: f.root, alive: () => liveness, now }), NOT_STOPPED)
    assert.equal(readFileSync(f.journal, 'utf8'), f.text)
  }
  const repaired = `${JSON.stringify({ event: 'pr', lane, stage: 'operator', actor: 'operator', at: foundAt, pr })}\n`
  for (const rows of [unrecordedDone, unrecordedStop]) for (const discard of [false, true]) {
    const f = fixture(missingPr, rows, null, { absent: true })
    if (rows === unrecordedDone && discard) {
      assert.throws(() => recordPr({ lane, url: 'https://github.com/o/r/pull/37', root: f.root, alive, now }), /use --pr https:\/\/github\.com\/o\/r\/pull\/73/)
      assert.equal(readFileSync(f.journal, 'utf8'), f.text)
    }
    assert.deepEqual(recordPr({ lane, url: pr.url, root: f.root, alive, now }).pr, pr)
    assert.equal(readFileSync(f.journal, 'utf8'), f.text + repaired)
    const output = checkCloseout(f, discard, true, repaired, { lookup: true })
    if (!discard) {
      assert.match(output, /^Open-findings turns: 1\.$/m)
      assert.doesNotMatch(output, /^hand-finished/m)
    }
  }

  for (const [name, history, pid, ignored, died, state, report, close, discard, record, included] of endings) {
    const parent = scratchDir('journal-endings-')
    t.after(() => rmSync(parent, { recursive: true, force: true }))
    const rows = history.map((row, i) => ({ lane, at: at + i, ...row }))
    const f = fixture(parent, rows, pid)
    const last = rows.at(-1)
    const unattributedMs = last.at === undefined ? null : foundAt - (typeof last.at === 'string' ? Date.parse(last.at) : last.at)
    const stopRow = { event: 'verdict', lane, stage: null, status: 'stopped', reason: 'run-died', at: foundAt, observation: {
      pid, startedAt: at, lastRow: { index: rows.length - 1, event: last.event, stage: last.stage ?? null, role: last.role ?? null, at: last.at ?? null },
      unattributedMs, ...(unattributedMs === null ? { unmeasured: { unattributedMs: 'missing-last-row-time' } } : {}),
    } }
    const ending = died ? `${f.text.endsWith('\n') ? '' : '\n'}${JSON.stringify(stopRow)}\n` : ''

    if (history.at(-1) === closeoutCapture) {
      const shown = showLane({ lane, deps: { crewRoot: f.root } })
      assert.ok(shown.includes(`last recorded: ${closeoutCapture.checkpoint}`), shown)
      assert.doesNotMatch(shown, new RegExp(head))
    }
    // Assert finish in the parent body so proof sees the failure, not just a failed subtest.
    const logs = [], write = process.stderr.write
    const deps = { crewRoot: f.root, alive, now, log: (text) => logs.push(text), spawnDetached: unexpected, run: unexpected, kill: unexpected }
    let error = ''
    process.stderr.write = (text) => { error += text; return true }
    try {
      for (let i = 0; i < (died ? 2 : 1); i++) {
        logs.length = 0
        error = ''
        const status = await finish([lane], deps)
        if (typeof report === 'string') {
          assert.equal(status, 0, `${name}: ${error}`)
          assert.deepEqual(logs, [`crew finish: lane=${lane} ${report}`], name)
        } else {
          assert.equal(status, 1, `${name}: ${logs.join('\n')}`)
          assert.match(error, report, name)
        }
        const text = readFileSync(f.journal, 'utf8')
        assert.ok(text.startsWith(f.text), name)
        assert.equal(text.slice(f.text.length).split('\n').filter(Boolean).length, died ? 1 : 0, name)
        assert.equal(text, f.text + ending, name)
      }
      if (history === ciStop) {
        assert.equal(await finish([lane, '--abandon'], deps), 1, name)
        assert.match(error, /finish-published: .*close the PR.*fix the branch by hand/, name)
        assert.equal(readFileSync(f.journal, 'utf8'), f.text, name)
      }
    } finally { process.stderr.write = write }
    const pristine = died ? fixture(parent, rows, pid) : f
    if (died) rmSync(join(f.taskDir, 'run.pid'))

    await t.test(name, async (t) => {
      await t.test('stateless', () => assert.deepEqual(rows.flatMap((row, i) => stateless(rows, row, i) ? [i] : []), ignored))
      await t.test('deadRun', () => {
        assert.equal(deadRun({ ...pristine, rows })?.pid ?? null, died)
        if (died) assert.equal(deadRun({ ...pristine, rows: [...rows, stopRow] }), null)
      })
      await t.test('lean source', () => {
        const [before] = createLeanSource({ crewRoot: pristine.root, archiveRoot: pristine.archiveRoot, alive }).listRuns()
        assert.deepEqual([before.status, before.reason], state)
        if (died) {
          const [run] = createLeanSource({ crewRoot: f.root, archiveRoot: f.archiveRoot, alive }).listRuns()
          assert.deepEqual([run.status, run.reason, run.ended_at, run.duration_ms], [...state, null, null])
          assert.match(run.pending.ended_at, /run-died/)
          assert.match(run.pending.duration_ms, /run-died/)
          const shown = showLane({ lane, deps: { crewRoot: f.root } })
          assert.ok(shown.includes(`Stop reason: run-died\nFound at: ${foundIso}\nLast row: ${JSON.stringify(stopRow.observation.lastRow)}\nUnattributed: ${unattributedMs === null ? 'unknown' : `${unattributedMs} ms`}\n`))
        }
      })
      await t.test('closeout', () => checkCloseout(fixture(parent, rows, pid, { absent: true }), false, close, ending))
      await t.test('discard', () => checkCloseout(fixture(parent, rows, pid, { absent: true }), true, discard, ending))
      await t.test('recordPr', () => {
        const copy = fixture(parent, rows, pid)
        const next = { event: 'pr', lane, stage: 'operator', actor: 'operator', at: died ? foundAt + 1 : foundAt, pr }
        let clock = foundAt
        const append = () => recordPr({ lane, url: pr.url, root: copy.root, alive, now: () => clock++ })
        if (record === true) assert.deepEqual(append().pr, pr)
        else assert.throws(append, record)
        assert.equal(readFileSync(copy.journal, 'utf8'), copy.text + ending + (record === true ? `${JSON.stringify(next)}\n` : ''))
        if (died && record === true) {
          rmSync(join(copy.taskDir, 'run.pid'))
          const source = createLeanSource({ crewRoot: copy.root, archiveRoot: copy.archiveRoot })
          const [run] = source.listRuns()
          assert.deepEqual([run.status, run.reason, run.ended_at, run.duration_ms, run.pr], [...DONE, null, null, pr])
          assert.doesNotMatch(showLane({ lane, deps: { crewRoot: copy.root } }), /Stop reason:/)
          writeFileSync(copy.journal, readFileSync(copy.journal, 'utf8') + `${JSON.stringify({ ...runStart, at: foundAt + 2 })}\n${JSON.stringify({ ...publish, at: foundAt + 3 })}\n`)
          assert.equal(source.listRuns()[0].duration_ms, 1)
        }
      })
      await t.test('steps', () => {
        let text = ''
        assert.equal(steps(['--since', '2026-11-28', '--json'], { ...f, now, stdout: (chunk) => { text += chunk }, stderr: assert.fail }), 0)
        const result = JSON.parse(text)
        const entry = result.lanes.find((entry) => entry.lane === lane)
        assert.equal(!!entry?.started_at && !entry.reason, included)
        if (included) assert.equal(result.totals.excluded, 0)
        if (died) {
          assert.deepEqual(result.stops, [{ lane, at: foundIso, found_at: foundIso, reason: 'run-died', stage: last.stage, role: null, unattributed_ms: unattributedMs }])
          assert.deepEqual(result.stops_by_kind.kinds.map(({ reason, stops }) => [reason, stops]), [['run-died', 1]])
          text = ''
          assert.equal(steps(['--since', '2026-11-28'], { ...f, now, stdout: (chunk) => { text += chunk }, stderr: assert.fail }), 0)
          assert.ok(text.includes(`run-died found at: ${foundIso} | unattributed: ${unattributedMs === null ? 'unknown' : `${unattributedMs} ms`}\n`))
        }
      })
    })
    if (died && record === true) {
      // A returned finish pass keeps the original run-start and writes a new ready row.
      const resumed = returned([...rows, stopRow], [start('build'), end('build'), readyRow])
      const suffix = resumed.slice(rows.length + 1).map((row, i) => JSON.stringify({ ...row, lane, at: foundAt + i + 1 }))
      writeFileSync(f.journal, f.text + ending + `${suffix.join('\n')}\n`)
      const [run] = createLeanSource({ crewRoot: f.root, archiveRoot: f.archiveRoot }).listRuns()
      const readyAt = foundAt + suffix.length
      assert.deepEqual([run.status, run.reason, run.ended_at, run.duration_ms], [...READY, new Date(readyAt).toISOString(), readyAt - at])
    }
  }
})
