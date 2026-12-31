import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { spawn, spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { main } from './closeout.mjs'
import { captureCheckpoint, checkpointRef } from './checkpoint.mjs'
import { decideFinish } from './finish.mjs'
import { laneRows } from './lanes.mjs'
import { probeAlive, selfStartedAt } from './run-pid.mjs'
import { PHASES, reclaimStore } from './reclaim.mjs'
import { showLane } from './show.mjs'
import { git, gitResult, scratchDir, trackProcessGroupFile } from '../test/helpers.mjs'

const LANE = 'demo'
const PR_ROW = { event: 'pr', lane: LANE, pr: { number: 7, url: 'https://github.com/o/r/pull/7' } }
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
const STOPPED = [
  { event: 'run-start', lane: LANE },
  { event: 'stage-start', stage: 'plan' },
  { event: 'envelope', role: 'planner', status: 'error' },
  { event: 'verdict', status: 'stopped', reason: 'seat-unmeasured' },
  { event: 'stage-end', stage: 'plan' },
]

function world({ rows = [{ event: 'run-start', lane: LANE }, PR_ROW], cwd, origin = 'git@github.com:o/r.git' } = {}) {
  const home = realpathSync(scratchDir('closeout-'))
  const checkout = join(home, 'repos', 'checkout')
  const worktree = join(home, 'repos', `dt-${LANE}`)
  const root = join(home, '.crew')
  const archiveRoot = join(home, '.crew-journal-archive')
  const laneDir = join(root, `dt-${LANE}`)
  const leaf = join(laneDir, LANE)
  mkdirSync(checkout, { recursive: true })
  mkdirSync(join(leaf, 'task'), { recursive: true })
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'tracked.txt'), 'one\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-qm', 'one')
  git(checkout, 'remote', 'add', 'origin', origin)
  git(checkout, 'worktree', 'add', '-q', '-b', LANE, worktree, 'main')
  writeFileSync(join(leaf, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
  git(checkout, 'worktree', 'add', '-q', '-b', 'other', join(home, 'repos', 'dt-other'), 'main')
  writeFileSync(join(leaf, 'task', 'lean.json'), JSON.stringify({ id: LANE, cwd: cwd?.(home) ?? worktree, branch: LANE, base: 'main' }))
  const journalText = jsonl(rows)
  writeFileSync(join(leaf, 'task', 'journal.jsonl'), journalText)
  return { home, checkout, worktree, root, archiveRoot, laneDir, leaf, journalText, done: () => rmSync(home, { recursive: true, force: true }) }
}

// Records every call in order; git runs for real, gh answers `state` and `headRefOid` (default: the lane tip).
function runner(state, head, calls) {
  return (cmd, args, options) => {
    calls.push([cmd, ...args])
    if (cmd === 'gh') return { status: 0, stdout: JSON.stringify({ state, headRefOid: head }), stderr: '' }
    return spawnSync(cmd, args, { encoding: 'utf8', ...options })
  }
}

const tipOf = (w) => String(git(w.checkout, 'rev-parse', `refs/heads/${LANE}`)).trim()

function close(w, { state = 'MERGED', head = tipOf(w), argv = [LANE], psCommand, psStart = 0, ...extra } = {}) {
  const calls = [], err = [], out = [], run = runner(state, head, calls)
  const status = main(argv, { root: w.root, archiveRoot: w.archiveRoot, run: (cmd, args, options) => {
    if (cmd !== 'ps') return run(cmd, args, options)
    const file = join(w.leaf, 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid')
    const marker = JSON.parse(readFileSync(join(file, '..', '..', '.planner.active.json'), 'utf8'))
    const date = new Date(marker.startedAt + psStart).toString().split(' ')
    return { status: 0, stdout: `${args.at(-1)} ${args.at(-1)} ${date[0]} ${date[1]} ${date[2]} ${date[4]} ${date[3]} ${psCommand ?? `sh -c pgid=${file}`}\n` }
  }, stdout: (t) => out.push(t), stderr: (t) => err.push(t), ...extra })
  return { status, calls, err: err.join(''), out: out.join('') }
}

const branchExists = (w) => gitResult(w.checkout, 'rev-parse', '--verify', '--quiet', `refs/heads/${LANE}`).status === 0

function assertUnchanged(w, journalText = w.journalText) {
  assert.ok(existsSync(w.worktree), 'worktree kept')
  assert.ok(branchExists(w), 'branch kept')
  assert.equal(readFileSync(join(w.leaf, 'task', 'journal.jsonl'), 'utf8'), journalText)
  assert.ok(!existsSync(join(w.archiveRoot, `dt-${LANE}`)), 'no archive destination')
}

test('closeout preserves journal refusal messages for malformed and non-object rows (#2324)', () => {
  const w = world()
  try {
    const journal = join(w.leaf, 'task', 'journal.jsonl')
    for (const [text, kind] of [['{torn\n', 'malformed'], ['3\n', 'non-object']]) {
      writeFileSync(journal, w.journalText + text)
      const result = close(w)
      assert.equal(result.status, 1)
      assert.equal(result.err, `crew closeout: task journal has a ${kind} row\n`)
    }
  } finally { w.done() }
})

test('discard is not blocked by a claim whose pid now names a later process (S3-4)', () => {
  const w = world({ rows: [...STOPPED, PR_ROW] })
  try {
    // On Linux only another identity proves reuse; macOS still reads the old start time.
    writeFileSync(join(w.leaf, 'task', 'finish-1.claim'), `${process.pid} ${Date.now() - 86_400_000} linux=00000000-0000-0000-0000-000000000000:0\n`)
    const readProc = (path) => path.endsWith('status') ? 'NSpid:\t1\n' : path.endsWith('boot_id') ? '1b4e28ba-2fa1-11d2-883f-0016d3cca427\n' : `1 (node) S${' 0'.repeat(18)} 987654 0\n`
    const result = close(w, { state: 'CLOSED', argv: [LANE, '--discard'], alive: (pid, at, ps, options) => probeAlive(pid, at, ps, { ...options, readProc }) })
    assert.equal(result.status, 0, result.err)
  } finally { w.done() }
})

test('discard ends a lane whose review stop is followed by the in-flight suite\'s rows (#2304)', () => {
  const rows = [
    { event: 'run-start', lane: LANE }, { event: 'stage-start', stage: 'suite' }, { event: 'stage-start', stage: 'review' },
    { event: 'verdict', stage: 'review', status: 'stopped', reason: 'seat-unmeasured' },
    { event: 'stage-end', stage: 'review' }, { event: 'check', stage: 'suite', check: 'suite', result: { status: 'green', code: 0 } },
    { event: 'stage-end', stage: 'suite' },
  ]
  for (const tail of [rows, [rows[0], rows[3], { at: 1, role: 'builder', advisor_usage: { provider: 'openai', billed_input_tokens: 1 } }]]) {
    const w = world({ rows: tail })
    try {
      const result = close(w, { argv: [LANE, '--discard'] })
      assert.equal(result.status, 0, result.err)
      assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
    } finally { w.done() }
  }
})

test('discard ends an accepted lane whose published PR GitHub reports CLOSED', () => {
  for (const state of ['CLOSED', 'OPEN', 'MERGED', 'missing']) {
    const w = world({ rows: [...STOPPED, { event: 'finish-ready' }, ...(state === 'missing' ? [] : [PR_ROW]), { event: 'finish-decision', choice: 'accept' }] })
    try {
      const r = close(w, { state, argv: [LANE, '--discard'], alive: () => false })
      assert.equal(r.status, state === 'CLOSED' ? 0 : 1, r.err)
      if (state === 'CLOSED') assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
      else {
        if (state === 'missing') assert.match(r.err, /crew finish demo/)
        else assert.ok(r.err.includes(`lane recorded a pull request (${state})`), r.err)
        assertUnchanged(w)
      }
    } finally { w.done() }
  }
})

test('closeout with the worktree directory gone refuses a branch whose tip is not the merged PR head, with nothing archived', () => {
  const w = world()
  try {
    const tip = tipOf(w), head = 'f'.repeat(40)
    rmSync(w.worktree, { recursive: true, force: true })
    const r = close(w, { head })
    assert.equal(r.status, 1)
    assert.match(r.err, /not the merged head/)
    assert.ok(r.err.includes(tip) && r.err.includes(head))
    assert.match(r.err, /preserve the local tip, restore the worktree/)
    assert.equal(readFileSync(join(w.leaf, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    assert.equal(tipOf(w), tip)
    assert.ok(!r.calls.some((c) => c.includes('remove') || c.includes('-D') || c.includes('merge') || c.includes('fetch')))
    assert.ok(!existsSync(join(w.archiveRoot, `dt-${LANE}`)))
  } finally { w.done() }
})

test('closeout with the worktree directory gone checks the branch tip against the merged head and deletes the branch', () => {
  const w = world()
  try {
    rmSync(w.worktree, { recursive: true, force: true })
    const r = close(w)
    assert.equal(r.status, 0, r.err)
    assert.ok(!branchExists(w))
    assert.match(r.out, /already absent; deleted branch demo \(was [0-9a-f]{40}\)/)
    assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
  } finally { w.done() }
})

test('closeout with the worktree directory gone refuses when no checkout of the PR repository sits beside it', () => {
  const w = world({ origin: 'git@github.com:x/y.git' })
  try {
    rmSync(w.worktree, { recursive: true, force: true })
    const r = close(w)
    assert.equal(r.status, 1)
    assert.match(r.err, /no checkout of o\/r/)
    assert.ok(existsSync(w.laneDir))
  } finally { w.done() }
})

test('closeout skips an origin-less sibling and checks and deletes the branch', () => {
  const w = world()
  try {
    const path = join(w.leaf, 'task', 'lean.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), onboarded: 'old-hash' }))
    const other = join(w.home, 'repos', 'local-only')
    mkdirSync(other)
    git(other, 'init', '-q', '-b', 'main')
    rmSync(w.worktree, { recursive: true, force: true })
    const r = close(w)
    assert.equal(r.status, 0, r.err)
    assert.ok(r.calls.some((c) => c[0] === 'git' && c[2] === w.checkout && c[3] === 'rev-parse' && c.includes(`refs/heads/${LANE}^{commit}`)))
    assert.ok(!branchExists(w))
    assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
  } finally { w.done() }
})

test('closeout refuses a failed origin probe even when another checkout matches', () => {
  const w = world()
  try {
    const other = join(w.home, 'repos', 'aaa')
    mkdirSync(other)
    git(other, 'init', '-q', '-b', 'main')
    git(other, 'remote', 'add', 'origin', 'git@github.com:o/r.git')
    rmSync(w.worktree, { recursive: true, force: true })
    const calls = [], run = runner('MERGED', 'f'.repeat(40), calls)
    const r = close(w, { run: (cmd, args) => {
      if (cmd === 'git' && args[1] === w.checkout && args[2] === 'remote') return { status: 128, stdout: '', stderr: 'bad config' }
      return run(cmd, args)
    } })
    assert.equal(r.status, 1)
    assert.match(r.err, /could not check origin.*branch demo not checked/)
    assert.ok(existsSync(w.laneDir))
    assert.ok(branchExists(w))
    assert.ok(!existsSync(join(w.archiveRoot, `dt-${LANE}`)))
  } finally { w.done() }
})

test('closeout retried after a failed move archives the lane, treating the absent worktree and branch as done', () => {
  for (const outcome of ['deleted', 'none', 'not checked', 'lookup failed']) {
    const w = world()
    try {
      const head = tipOf(w), ref = checkpointRef(LANE)
      const taskDir = join(w.leaf, 'task')
      const { checkpoint, checkpointReason } = captureCheckpoint({ lane: LANE, cwd: w.worktree, taskDir })
      assert.ok(checkpoint, checkpointReason)
      if (outcome === 'not checked') rmSync(join(taskDir, 'checkpoint-repo.json'))
      let beforeArchive
      const first = close(w, { renameSync: () => {
        beforeArchive = gitResult(w.checkout, 'rev-parse', '--verify', '--quiet', ref).status
        throw Object.assign(new Error('move'), { code: 'EXDEV' })
      } })
      assert.equal(first.status, 1)
      assert.equal(beforeArchive, 1)
      if (outcome === 'lookup failed') {
        const run = runner('MERGED', head, [])
        const failed = close(w, { head, run: (cmd, args, options) =>
          cmd === 'git' && args.slice(1).join(' ') === `rev-parse --verify --quiet ${ref}`
            ? { status: 1, stdout: '', stderr: 'warning: ignoring broken ref' }
            : run(cmd, args, options) })
        assert.equal(failed.status, 1, failed.err)
        assert.match(failed.err, /could not check checkpoint ref/)
        assert.ok(existsSync(w.laneDir))
        assert.ok(!failed.out.includes('checkpoint ref none'))
        continue
      }
      if (outcome === 'deleted') git(w.checkout, 'update-ref', ref, checkpoint)
      const retry = close(w, { head })
      assert.equal(retry.status, 0, retry.err)
      assert.ok(retry.out.includes(`worktree ${w.worktree} and branch ${LANE} already absent`), retry.out)
      assert.ok(retry.out.includes(`checkpoint ref ${outcome === 'deleted' ? `deleted ${checkpoint}` : outcome}\n`), retry.out)
      assert.equal(retry.calls.some((args) => args.includes('update-ref') && args.at(-1) === checkpoint), outcome === 'deleted')
      assert.equal(retry.calls.some((args) => args.slice(2).join(' ') === `rev-parse --verify --quiet ${ref}`), outcome !== 'not checked')
      assert.equal(gitResult(w.checkout, 'rev-parse', '--verify', '--quiet', ref).status, 1)
      assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
    } finally { w.done() }
  }
  const other = world()
  try {
    git(other.checkout, 'worktree', 'remove', other.worktree)
    const r = close(other, { state: 'OPEN' })
    assert.equal(r.status, 1)
    assert.match(r.err, /not merged/)
    assert.ok(existsSync(other.laneDir))
    assert.ok(!r.calls.some((c) => c[0] === 'git'))
  } finally { other.done() }
})

test('discard ends a lane with no journal whose run pid is absent or dead', () => {
  for (const [pid, live] of [[false, false], [true, false], [true, true], [true, null]]) {
    const w = world()
    try {
      rmSync(join(w.leaf, 'task', 'journal.jsonl'))
      if (pid) writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
      const r = close(w, { argv: [LANE, '--discard'], alive: () => live })
      assert.equal(r.status, live === false ? 0 : 1, r.err)
      if (live === false) assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`)))
      else { assert.match(r.err, /not stopped/); assert.ok(existsSync(w.laneDir)) }
      assert.ok(!r.calls.some((c) => c[0] === 'gh'))
    } finally { w.done() }
  }
})

test('discard ends a lane with only a base-ci row when its run pid is absent or dead', () => {
  const row = { event: 'check', check: 'base-ci', lane: LANE, at: 1, base: 'main', baseCommit: 'a'.repeat(40), repository: 'github.com/o/r', state: 'unmeasured', reason: 'no-runs', runs: [] }
  for (const [pid, live] of [[false, false], [true, false], [true, true]]) {
    const w = world({ rows: [row] })
    try {
      if (pid) writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
      const r = close(w, { argv: [LANE, '--discard'], alive: () => live })
      assert.equal(r.status, live ? 1 : 0, r.err)
      if (live) {
        assert.match(r.err, /not stopped/)
        assertUnchanged(w)
      } else {
        assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
      }
    } finally { w.done() }
  }
})

test('discard archives a prelaunch orphan only after proving the starter, registration and branch are gone', () => {
  const pid = 123, startedAt = 456
  for (const [state, live, extraRows = []] of [
    ['orphan', false],
    ['orphan', false, [
      { event: 'worktree-setup', lane: LANE, stage: null, status: 'green', reason: null, command: 'true', at: 2 },
      { event: 'check', check: 'base-ci', lane: LANE, at: 3, base: 'main', baseCommit: 'a'.repeat(40), repository: 'github.com/o/r', state: 'unmeasured', reason: 'no-runs', runs: [] },
    ]],
    ['live', true], ['unknown', null], ['pending', false], ['registered', false], ['invalid registration', false], ['branch', false], ['post-add', false], ['retry', false],
  ]) {
    const w = world()
    try {
      const task = join(w.leaf, 'task'), commonDir = join(w.checkout, '.git'), tip = tipOf(w), ref = checkpointRef(LANE)
      rmSync(join(task, 'lean.json'))
      rmSync(join(w.leaf, 'crew.json'))
      const journal = Buffer.from(jsonl([{ event: 'start-locator', lane: LANE, at: 1, worktree: w.worktree, commonDir, base: 'main', pid, startedAt }, ...extraRows]))
      writeFileSync(join(task, 'journal.jsonl'), journal)
      if (state === 'retry') writeFileSync(join(task, 'closeout-start.json'), JSON.stringify({ worktree: w.worktree, commonDir, tip }))
      const pending = join(task, 'launch.pending')
      if (state === 'pending') writeFileSync(pending, '')
      if (state === 'registered' || state === 'invalid registration') {
        git(w.worktree, 'checkout', '--detach')
        rmSync(w.worktree, { recursive: true })
      } else if (state !== 'post-add') git(w.checkout, 'worktree', 'remove', w.worktree)
      if (!['branch', 'post-add', 'retry'].includes(state)) git(w.checkout, 'branch', '-D', LANE)
      const registrationList = git(w.checkout, 'worktree', 'list', '--porcelain')
      const inventory = readdirSync(w.laneDir, { recursive: true }).sort()
      const orphan = state === 'orphan', control = state === 'post-add' || state === 'retry'
      if (orphan) git(w.checkout, 'update-ref', ref, tip)

      const archived = join(w.archiveRoot, `dt-${LANE}`)
      const run = runner('MERGED', null, [])
      const r = close(w, { argv: [LANE, '--discard'], head: null, alive: (p, at) => p === pid && at === startedAt ? live : null,
        ...(state === 'invalid registration' && { run: (cmd, args, options) => cmd === 'git' && args.slice(1).join(' ') === 'worktree list --porcelain'
          ? { status: 0, stdout: `worktree ${w.worktree}\nHEAD invalid\ndetached\n\n`, stderr: '' } : run(cmd, args, options) }),
        renameSync: (from, to) => {
          if (orphan) assert.deepEqual(readdirSync(from, { recursive: true }).sort(), inventory, 'no claim or receipt at move')
          renameSync(from, to)
        },
      })
      assert.equal(r.status, orphan || control ? 0 : 1, `${state}: ${r.err}`)
      if (state === 'pending') assert.ok(r.err.includes(`confirm no run is live before removing ${pending}`), r.err)
      if (state === 'invalid registration') assert.ok(r.err.includes(`returned an invalid registration for ${JSON.stringify(w.worktree)}`), r.err)
      if (orphan) {
        assert.match(r.out, /worktree .* and branch demo already absent, archived to /)
        assert.deepEqual(readdirSync(archived, { recursive: true }).sort(), inventory)
        assert.ok(r.calls.every(([cmd, , verb, sub]) => cmd === 'git' && (verb === 'rev-parse' || (verb === 'worktree' && sub === 'list'))))
        assert.equal(git(w.checkout, 'rev-parse', ref).trim(), tip)
      }
      if (orphan || control) {
        assert.ok(!existsSync(w.laneDir) && existsSync(archived))
        assert.ok(!existsSync(w.worktree) && !branchExists(w))
        assert.deepEqual(readFileSync(join(archived, LANE, 'task', 'journal.jsonl')), journal)
        if (control) assert.deepEqual(r.calls.filter((c) => c[0] === 'git' && (c.includes('remove') || c.includes('-D'))).map((c) => c.slice(2, 4).join(' ')),
          state === 'post-add' ? ['worktree remove', 'branch -D'] : ['branch -D'])
      } else {
        assert.ok(existsSync(w.laneDir) && !existsSync(archived))
        assert.deepEqual(readFileSync(join(task, 'journal.jsonl')), journal)
        assert.equal(git(w.checkout, 'worktree', 'list', '--porcelain'), registrationList)
        if (state === 'branch') assert.equal(tipOf(w), tip)
        else assert.ok(!branchExists(w))
      }
    } finally { w.done() }
  }
})

test('discard refuses a branch tip on neither a remote ref nor the base and prints the sha it deletes', () => {
  const w = world({ rows: STOPPED })
  try {
    writeFileSync(join(w.worktree, 'new.txt'), 'build\n')
    git(w.worktree, 'add', 'new.txt')
    git(w.worktree, 'commit', '-qm', 'build')
    const tip = tipOf(w)
    const refused = close(w, { argv: [LANE, '--discard'] })
    assert.equal(refused.status, 1)
    assert.ok(refused.err.includes(tip))
    assertUnchanged(w)
    git(w.checkout, 'update-ref', 'refs/remotes/origin/demo', tip)
    const result = close(w, { argv: [LANE, '--discard'] })
    assert.equal(result.status, 0, result.err)
    assert.ok(result.out.includes(`(was ${tip})`))
  } finally { w.done() }
})

test('a lane stopped in plan with no pull request is discarded: worktree and branch removed, lane archived, no gh call', () => {
  const outputFile = 'check-suite-1.json', output = { stdout: 'first failed line\n', stderr: 'diagnostic\n' }
  const w = world({ rows: [...STOPPED, { event: 'check', check: 'suite', outputFile }] })
  writeFileSync(join(w.leaf, 'task', outputFile), JSON.stringify(output))
  try {
    const r = close(w, { argv: [LANE, '--discard'], renameSync: (from, to) => {
      assert.ok(!existsSync(w.worktree))
      assert.ok(!branchExists(w))
      renameSync(from, to)
    } })
    assert.equal(r.status, 0, r.err)
    assert.match(r.out, /^(?:working directories not checked\n)?discarded demo:/)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.ok(!existsSync(w.laneDir))
    const archivedTask = join(w.archiveRoot, `dt-${LANE}`, LANE, 'task')
    const journal = readFileSync(join(archivedTask, 'journal.jsonl'), 'utf8')
    assert.equal(journal, w.journalText)
    const row = journal.trim().split('\n').map(JSON.parse).find((r) => r.event === 'check')
    assert.deepEqual(JSON.parse(readFileSync(join(archivedTask, row.outputFile), 'utf8')), output)
    assert.deepEqual(r.calls.filter((c) => c[0] === 'git' && (c.includes('remove') || c.includes('-D'))).map((c) => c.slice(2, 4).join(' ')), ['worktree remove', 'branch -D'])
    assert.ok(!r.calls.some((c) => c[0] === 'gh'))
  } finally { w.done() }
})

test('a lane whose returned finish pass stopped is abandoned with crew finish and then discarded', async () => {
  const w = world({ rows: [
    { event: 'run-start', lane: LANE },
    { event: 'stage-start', stage: 'build' },
    { event: 'verdict', status: 'stopped', reason: 'round-bound' },
    { event: 'finish-decision', lane: LANE, choice: 'return', launchedAt: 3, notesSha256: 'x' },
    { event: 'stage-start', stage: 'triage' },
    { event: 'verdict', status: 'stopped', reason: 'lead-escalated' },
    { event: 'stage-end', stage: 'triage' },
  ] })
  try {
    const refused = close(w, { argv: [LANE, '--discard'] })
    assert.equal(refused.status, 1)
    assert.match(refused.err, /crew finish demo/)
    await assert.doesNotReject(decideFinish({ lane: LANE, root: w.root, choice: 'abandon', deps: { log: () => {} } }))
    const result = close(w, { argv: [LANE, '--discard'], alive: () => false })
    assert.equal(result.status, 0, result.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    const rows = readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.ok(Number.isFinite(rows.at(-1).at))
    assert.deepEqual({ ...rows.at(-1), at: 0 }, { event: 'finish-decision', lane: LANE, choice: 'abandon', at: 0, notesSha256: null })
    assert.equal(rows.filter((row) => row.event === 'finish-decision' && row.choice === 'abandon').length, 1)
  } finally { w.done() }
})

test('a lane whose returned finish pass died is abandoned with crew finish and then discarded', async () => {
  const w = world({ rows: [
    { event: 'run-start', lane: LANE },
    { event: 'stage-start', stage: 'build' },
    { event: 'verdict', status: 'stopped', reason: 'round-bound' },
    { event: 'finish-decision', lane: LANE, choice: 'return', launchedAt: 3, notesSha256: 'x' },
    { event: 'stage-start', stage: 'triage' },
  ] })
  try {
    const journal = join(w.leaf, 'task', 'journal.jsonl')
    const pidFile = join(w.leaf, 'task', 'run.pid')
    const decide = (alive) => decideFinish({ lane: LANE, root: w.root, choice: 'abandon', deps: { log: () => {}, alive, now: () => 10 } })
    for (const [hasPid, alive] of [[false, () => false], [true, () => true], [true, () => null]]) {
      if (hasPid) writeFileSync(pidFile, '123\n')
      await assert.rejects(decide(alive), { reason: 'finish-running' })
      assert.equal(readFileSync(journal, 'utf8'), w.journalText)
    }
    let result
    await assert.doesNotReject(async () => { result = await decide((pid) => pid !== 123) })
    assert.deepEqual(result, { lane: LANE, choice: 'abandon' })
    const recorded = readFileSync(journal, 'utf8')
    const rows = recorded.trim().split('\n').map(JSON.parse)
    assert.equal(rows.length, 7)
    assert.ok(recorded.startsWith(withDeathStop(w, 'triage', 4)))
    assert.ok(Number.isFinite(rows.at(-1).at))
    assert.deepEqual({ ...rows.at(-1), at: 0 }, { event: 'finish-decision', lane: LANE, choice: 'abandon', at: 0, notesSha256: null })
    await assert.rejects(decide((pid) => pid !== 123), { reason: 'finish-decided' })
    assert.equal(readFileSync(journal, 'utf8'), recorded)
    const closed = close(w, { argv: [LANE, '--discard'], alive: () => false })
    assert.equal(closed.status, 0, closed.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), recorded)
  } finally { w.done() }
})

test('closeout and discard hold the stop claim and refuse live owners', () => {
  const ci = [{ ...PR_ROW, awaitingCi: true }, { event: 'stage-start', stage: 'ci' }]
  const terminal = [PR_ROW]
  for (const [file, live, rows] of [
    ['run.pid', true, terminal], ['run.pid', null, terminal], ['run.pid', undefined, terminal],
    ['run.pid', () => { throw Error('probe failed') }, terminal],
    ['finish-3.claim', true, [...STOPPED, PR_ROW]], ['finish-3.reclaim', true, [...STOPPED, PR_ROW]],
  ]) {
    const w = world({ rows })
    try {
      writeFileSync(join(w.leaf, 'task', file), live === undefined ? 'invalid' : '123 1000\n')
      const r = close(w, { alive: typeof live === 'function' ? live : () => live, now: () => assert.fail('must not reap'), renameSync: assert.fail })
      assert.equal(r.status, 1, r.err)
      assert.match(r.err, /not stopped/)
      assert.ok(r.calls.every(([cmd]) => cmd === 'gh'))
      assertUnchanged(w)
    } finally { w.done() }
  }
  for (const [rows, pending, diagnostic] of [[ci, true, /launch\.pending/], [ci, false, /journal\.jsonl.*run\.pid/], [terminal, true, /launch\.pending/]]) {
    const w = world({ rows })
    try {
      const marker = join(w.leaf, 'task', 'launch.pending')
      if (pending) writeFileSync(marker, '')
      const r = close(w)
      assert.equal(r.status, 1, r.err)
      assert.match(r.err, /not stopped/)
      assert.match(r.err, diagnostic)
      if (pending) {
        assert.ok(r.err.includes(`${marker} remains; confirm no run is live before removing ${marker} by hand`), r.err)
        assert.equal(readFileSync(marker, 'utf8'), '')
      }
      assert.ok(r.calls.every(([cmd]) => cmd === 'gh'))
      assertUnchanged(w)
    } finally { w.done() }
  }
  const changed = world({ rows: [...STOPPED, PR_ROW] })
  try {
    const head = tipOf(changed), newer = changed.journalText + jsonl([{ event: 'run-start', lane: LANE }])
    const r = close(changed, { run: (cmd) => {
      assert.equal(cmd, 'gh')
      writeFileSync(join(changed.leaf, 'task', 'journal.jsonl'), newer)
      return { status: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: head }) }
    } })
    assert.equal(r.status, 1)
    assert.match(r.err, /not stopped/)
    assertUnchanged(changed, newer)
    assert.ok(!existsSync(join(changed.leaf, 'task', 'finish-3.claim')))
  } finally { changed.done() }

  for (const discard of [false, true]) {
    const w = world({ rows: discard ? STOPPED : [...STOPPED, PR_ROW] })
    try {
      const calls = [], run = runner(discard ? 'CLOSED' : 'MERGED', tipOf(w), calls)
      const r = close(w, { argv: discard ? [LANE, '--discard'] : [LANE], run: (cmd, args, options) => {
        if (cmd === 'git') assert.throws(() => writeFileSync(join(w.leaf, 'task', 'finish-3.claim'), '999\n', { flag: 'wx' }), { code: 'EEXIST' })
        return run(cmd, args, options)
      } })
      assert.equal(r.status, 0, r.err)
      assert.ok(calls.some(([cmd]) => cmd === 'git'))
      assert.ok(!existsSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'finish-3.claim')))
    } finally { w.done() }
  }
})

test('discard tears down a stopped or done lane whose recorded PR is closed unmerged', () => {
  const returned = { event: 'finish-decision', choice: 'return', launchedAt: STOPPED.length }
  const publish = { event: 'stage-start', stage: 'publish' }
  for (const rows of [
    [PR_ROW, ...STOPPED], [...STOPPED, PR_ROW], [{ event: 'run-start', lane: LANE }, PR_ROW],
    [...STOPPED, returned, publish, PR_ROW], [...STOPPED, publish, PR_ROW, returned],
    [{ event: 'run-start', lane: LANE }, { ...PR_ROW, awaitingCi: true }, { event: 'check', check: 'ci', result: { status: 'green' } }, { event: 'verdict', status: 'done' }],
  ]) {
    const w = world({ rows })
    try {
      if (rows.length === 2 || rows.includes(returned)) writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
      const r = close(w, { state: 'CLOSED', argv: [LANE, '--discard'], alive: () => false, renameSync: (from, to) => {
        assert.ok(!existsSync(w.worktree))
        assert.ok(!branchExists(w))
        renameSync(from, to)
      } })
      assert.equal(r.status, 0, r.err)
      assert.match(r.out, /^(?:working directories not checked\n)?discarded demo:/)
      assert.ok(!existsSync(w.laneDir))
      assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
      assert.deepEqual(r.calls.filter((c) => c[0] === 'gh'), [['gh', 'pr', 'view', PR_ROW.pr.url, '--json', 'state']])
      assert.deepEqual(r.calls.filter((c) => c[0] === 'git' && (c.includes('remove') || c.includes('-D'))).map((c) => c.slice(2, 4).join(' ')), ['worktree remove', 'branch -D'])
      assert.ok(!r.calls.some((c) => c.includes('push') || c.includes('--force')))
    } finally { w.done() }
  }
})

test('discard refuses a stopped lane whose recorded PR is not closed, with nothing changed', () => {
  for (const state of ['OPEN', 'MERGED', 'UNKNOWN', null]) {
    const w = world({ rows: [PR_ROW, ...STOPPED] })
    try {
      const r = close(w, { state, argv: [LANE, '--discard'] })
      assert.equal(r.status, 1)
      const advice = state === 'OPEN' ? '; close it, then use crew closeout demo --discard, or merge it, then use crew closeout demo'
        : state === 'MERGED' ? '; use crew closeout demo' : ''
      assert.equal(r.err, `crew closeout: lane recorded a pull request (${state})${advice}\n`)
      assert.deepEqual(r.calls, [['gh', 'pr', 'view', PR_ROW.pr.url, '--json', 'state']])
      assertUnchanged(w)
    } finally { w.done() }
  }
})

test('discard refuses a closed-PR lane when gh cannot prove the PR is closed, with nothing changed', () => {
  for (const [result, error] of [[{ status: 1, stderr: 'offline' }, /gh pr view failed: offline/], [{ status: 0, stdout: '{' }, /gh pr view returned unparseable output/]]) {
    const w = world({ rows: [PR_ROW, ...STOPPED] })
    try {
      const calls = []
      const r = close(w, { argv: [LANE, '--discard'], run: (cmd, args) => { calls.push([cmd, ...args]); return result } })
      assert.equal(r.status, 1)
      assert.match(r.err, error)
      assert.deepEqual(calls, [['gh', 'pr', 'view', PR_ROW.pr.url, '--json', 'state']])
      assertUnchanged(w)
    } finally { w.done() }
  }
})

test('discard of a closed-PR lane still refuses a finish record and a lane not proven stopped, with nothing changed', () => {
  for (const [rows, error, ghCalls] of [
    [[PR_ROW, ...STOPPED, { event: 'finish-ready' }], /crew finish demo/, 0],
    [[PR_ROW, ...STOPPED, { event: 'finish-decision' }], /crew finish demo/, 0],
    [[PR_ROW, { event: 'stage-start', stage: 'plan' }], /not stopped/, 1],
    [[{ event: 'run-start', lane: LANE }, PR_ROW], /not stopped/, 1],
  ]) {
    const w = world({ rows })
    try {
      const r = close(w, { state: 'CLOSED', argv: [LANE, '--discard'] })
      assert.equal(r.status, 1)
      assert.match(r.err, error)
      assert.equal(r.calls.length, ghCalls)
      if (ghCalls) assert.deepEqual(r.calls[0], ['gh', 'pr', 'view', PR_ROW.pr.url, '--json', 'state'])
      assertUnchanged(w)
    } finally { w.done() }
  }
  for (const [file, alive] of [['run.pid', true], ['run.pid', null], ['finish-3.claim', true], ['finish-3.reclaim', true]]) {
    const w = world({ rows: [...STOPPED, PR_ROW] })
    try {
      writeFileSync(join(w.leaf, 'task', file), '123\n')
      const r = close(w, { state: 'CLOSED', argv: [LANE, '--discard'], alive: () => alive })
      assert.equal(r.status, 1)
      assert.match(r.err, /not stopped/)
      assertUnchanged(w)
    } finally { w.done() }
  }
})

const withDeathStop = (w, stage, index = 0) => w.journalText + jsonl([{ event: 'verdict', lane: LANE, stage: null, status: 'stopped', reason: 'run-died', at: 10, observation: {
  pid: 123, lastRow: { index, event: 'stage-start', stage, role: null, at: null }, unattributedMs: null, unmeasured: { unattributedMs: 'missing-last-row-time' },
} }])

test('a dead run with no pull request and no stop verdict is discarded', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'plan' }] })
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    const r = close(w, { argv: [LANE, '--discard'], alive: () => false, now: () => 10 })
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), withDeathStop(w, 'plan'))
    assert.ok(!r.calls.some((c) => c[0] === 'gh'))
  } finally { w.done() }
})

function seat(w, unbound = false) {
  const file = join(w.leaf, 'seat-runtime', 'acp-seat-test', 'acp', 'planner', 'pgid')
  mkdirSync(join(file, '..'), { recursive: true })
  const tracked = trackProcessGroupFile(join(w.home, 'seat-pgid'))
  const startedAt = Date.now()
  const spawned = spawnSync(process.execPath, ['-e', `const {spawn} = require('node:child_process'); const {writeFileSync} = require('node:fs'); const child = spawn('sleep', ['300'], {detached:true, stdio:'ignore'}); writeFileSync(process.argv[1], String(child.pid)); child.unref()`, tracked], { encoding: 'utf8' })
  assert.equal(spawned.status, 0, spawned.stderr)
  const pgid = Number(readFileSync(tracked, 'utf8'))
  writeFileSync(file, String(pgid))
  writeFileSync(join(file, '..', '..', '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(file, '..'), startedAt, owner: { pid: 123, startedAt }, at: Date.now(), pid: pgid, evidence: { kind: 'pgid', file: unbound ? file + '-other' : file } }))
  return pgid
}

test('discard of a dead run stops a proven live seat process group recorded under seat-runtime and names it', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'plan' }] })
  let pgid
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    pgid = seat(w)
    const tracked = join(w.worktree, 'tracked.txt')
    writeFileSync(tracked, 'before shutdown\n')
    const r = close(w, { argv: [LANE, '--discard'], alive: () => false, kill: (pid, signal) => {
      if (pid === -pgid && signal === 'SIGTERM' && existsSync(w.worktree)) writeFileSync(tracked, 'during shutdown\n')
      return process.kill(pid, signal)
    } })
    assert.equal(r.status, 0, r.err)
    assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' })
    assert.match(r.out, new RegExp(`stopped.*planner.*${pgid}`))
    const archived = join(w.archiveRoot, `dt-${LANE}`, LANE)
    assert.ok(existsSync(archived))
    const row = readFileSync(join(archived, 'task', 'journal.jsonl'), 'utf8').trimEnd().split('\n').map(JSON.parse).at(-1)
    assert.equal(row.event, 'closeout-checkpoint')
    assert.equal(git(w.checkout, 'show', `${row.checkpoint}:tracked.txt`), 'during shutdown\n')
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('closeout leaves a reused pgid whose live leader is not the recorded seat alone and reports it unproven', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'plan' }] })
  let pgid
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    pgid = seat(w)
    const r = close(w, { argv: [LANE, '--discard'], alive: () => false, psCommand: 'sleep 300' })
    assert.equal(r.status, 0, r.err)
    assert.doesNotThrow(() => process.kill(-pgid, 0))
    assert.match(r.out, new RegExp(`planner.*${pgid}.*not proven`))
    assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`, LANE)))
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('closeout reports an unreadable seat-runtime entry as not proven instead of skipping it', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'plan' }] })
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    const acp = join(w.leaf, 'seat-runtime', 'acp-seat-test', 'acp')
    mkdirSync(join(acp, '..'), { recursive: true })
    writeFileSync(acp, 'not a directory')
    const r = close(w, { argv: [LANE, '--discard'], alive: () => false })
    assert.equal(r.status, 0, r.err)
    assert.ok(r.out.includes(acp) && r.out.includes('not proven'))
    assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`, LANE)))
  } finally { w.done() }
})

test('closeout leaves a recorded pgid it cannot prove is the seat alone and reports it unproven', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'plan' }] })
  let pgid
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    pgid = seat(w, true)
    const r = close(w, { argv: [LANE, '--discard'], alive: () => false })
    assert.equal(r.status, 0, r.err)
    assert.doesNotThrow(() => process.kill(-pgid, 0))
    assert.match(r.out, new RegExp(`planner.*${pgid}.*not proven`))
    assert.ok(existsSync(join(w.archiveRoot, `dt-${LANE}`, LANE)))
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('merged closeout stops a proven live seat process group recorded under seat-runtime and names it', () => {
  const w = world()
  let pgid
  try {
    pgid = seat(w)
    const r = close(w, { alive: () => false })
    assert.equal(r.status, 0, r.err)
    assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' })
    assert.match(r.out, new RegExp(`stopped.*planner.*${pgid}`))
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }

  for (const [match, forced] of [[true], [false], [true, true]]) {
    const w = world()
    try {
      const dir = join(w.leaf, 'seat-runtime', 'acp-seat-test', 'acp'), group = 12345
      const seatDir = join(dir, 'planner'), file = join(seatDir, 'pgid')
      mkdirSync(seatDir, { recursive: true })
      writeFileSync(file, String(group))
      const start = selfStartedAt(), now = () => start + 5000
      // The death here is a wall-time mismatch, which only the non-Linux probe accepts as proof.
      const deadOwner = (pid, stamp) => probeAlive(pid, stamp, () => ({ status: 0, stdout: new Date(start + 120_000).toUTCString().replace(/ GMT$/, '') }), { platform: 'darwin' })
      const store = reclaimStore({ dir, actor: 'test', deps: { alive: deadOwner, now, kill: () => {} } })
      const reservation = store.reserve('planner', { phase: PHASES.RESERVED, dir: seatDir, startedAt: now(), evidence: { kind: 'pgid', file }, ...(forced && { reapDescendants: true }) })
      assert.equal(reservation.ok, true)
      assert.equal(reservation.marker.owner.processStartedAt, start)
      store.advance(reservation.handle, PHASES.RUNNING, { pid: group })
      assert.deepEqual(store.reserve('planner', { phase: PHASES.RESERVED }), { ok: false, reason: 'unresolvable' })
      const signals = []
      const r = close(w, { alive: deadOwner, now, psStart: match ? 0 : -60_000, sleep: () => {}, processIdentityIO: { platform: 'none' }, kill: (pid, signal) => {
        assert.equal(pid, -group)
        if (signal !== 0) signals.push(signal)
        else if (signals.includes(forced ? 'SIGKILL' : 'SIGTERM')) throw Object.assign(new Error('dead'), { code: 'ESRCH' })
      } })
      assert.equal(r.status, 0, r.err)
      assert.deepEqual(signals, !match ? [] : forced ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM'])
      assert.match(r.out, !match ? /seat planner pgid 12345: not proven stopped/
        : forced ? /^stopped seat planner pgid 12345; shell commands outside the seat's group were not checked and may still be running \(unreadable-table\)$/m
          : /^stopped seat planner pgid 12345$/m)
    } finally { w.done() }
  }
})

test('merged closeout leaves a seat group whose marker owner is alive and reports it unproven', () => {
  const w = world()
  let pgid
  try {
    pgid = seat(w)
    const r = close(w, { alive: () => true })
    assert.equal(r.status, 0, r.err)
    assert.doesNotThrow(() => process.kill(-pgid, 0))
    assert.match(r.out, new RegExp(`planner.*${pgid}.*not proven`))
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('merged closeout leaves a seat group whose ps start time is outside the marker window and reports it unproven', () => {
  const w = world()
  let pgid
  try {
    pgid = seat(w)
    const r = close(w, { alive: () => false, psStart: -3_600_000 })
    assert.equal(r.status, 0, r.err)
    assert.doesNotThrow(() => process.kill(-pgid, 0))
    assert.match(r.out, new RegExp(`planner.*${pgid}.*not proven`))
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

test('discard refuses a lane whose recorded pid is still alive, with nothing changed', () => {
  for (const { rows, file, pid, alive } of [
    ...[true, null].map((result) => ({ rows: [{ event: 'stage-start', stage: 'plan' }], file: 'run.pid', pid: '123\n', alive: () => result })),
    ...[true, null].map((result) => ({ rows: STOPPED, file: 'run.pid', pid: '123\n', alive: () => result })),
    ...['123\n', ''].map((pid) => ({ rows: STOPPED, file: 'finish-3.claim', pid, alive: () => true })),
    { rows: STOPPED, file: 'finish-3.reclaim', pid: '123\n', alive: () => true },
  ]) {
    const w = world({ rows })
    try {
      writeFileSync(join(w.leaf, 'task', file), pid)
      const r = close(w, { argv: [LANE, '--discard'], alive })
      assert.equal(r.status, 1)
      assert.match(r.err, /not stopped/)
      assert.equal(r.calls.length, 0)
      assertUnchanged(w)
    } finally { w.done() }
  }
})

test('dirty discard prints a recoverable checkpoint before removing the worktree', () => {
  for (const version of ['no ref', 'same', 'changed', 'late edit', 'late failure', 'journal failure', 'add timeout', 'journal changed']) {
    const w = world({ rows: STOPPED }), original = childProcess.spawnSync
    try {
      writeFileSync(join(w.worktree, 'tracked.txt'), 'on disk\n')
      writeFileSync(join(w.worktree, 'dirty.txt'), 'first\n')
      let prior
      if (version === 'same' || version === 'changed') {
        const capture = captureCheckpoint({ lane: LANE, cwd: w.worktree, taskDir: join(w.leaf, 'task') })
        assert.ok(capture.checkpoint, capture.checkpointReason)
        prior = capture.checkpoint
      }
      const head = tipOf(w), sub = join(w.worktree, 'sub')
      if (version === 'no ref' || version === 'late failure') {
        git(w.worktree, 'update-index', '--add', '--cacheinfo', `160000,${head},sub`)
        mkdirSync(sub)
      }
      const content = version === 'changed' ? 'later\n' : 'first\n'
      writeFileSync(join(w.worktree, 'dirty.txt'), content)
      const ref = checkpointRef(LANE), calls = [], run = runner('MERGED', head, calls)
      const journal = join(w.leaf, 'task', 'journal.jsonl')
      const newer = w.journalText + jsonl([{ event: 'run-start', lane: LANE }])
      if (version === 'no ref') writeFileSync(journal, w.journalText.trimEnd())
      let output = '', printed, wrote = false
      childProcess.spawnSync = (file, args, options) => {
        if (file === 'git') {
          if (args.includes('show-ref') && args.includes('--exists') || args.slice(-4).join(' ') === 'worktree list --porcelain -z') {
            return { status: 129, stdout: '', stderr: 'unknown option' }
          }
          if (version === 'add timeout' && args.includes('add') && options?.env?.GIT_INDEX_FILE) return { error: { code: 'ETIMEDOUT' } }
        }
        return original(file, args, options)
      }
      syncBuiltinESMExports()
      const r = close(w, { argv: [LANE, '--discard'], stdout: (text) => { output += text }, now: () => {
        if (output.startsWith('checkpoint ') && !wrote) {
          wrote = true
          if (version === 'late edit') writeFileSync(join(w.worktree, 'dirty.txt'), 'during reap\n')
          if (version === 'late failure') writeFileSync(join(sub, 'unsaved'), 'gitlink contents\n')
          if (version === 'journal changed') writeFileSync(journal, newer)
        }
        return 1000
      }, ...(version === 'journal failure' ? { appendFileSync: () => { throw new Error('disk') } } : {}), run: (cmd, args, options) => {
        if (version !== 'journal changed' && cmd === 'git' && args.includes('remove') && args.includes('--force')) {
          const shas = [...output.matchAll(/^checkpoint ([a-f0-9]+):/gm)].map((match) => match[1])
          assert.equal(shas.length, version === 'late edit' ? 2 : 1)
          printed = shas.at(-1)
          assert.equal(printed, git(w.checkout, 'rev-parse', ref).trim())
          assert.ok(output.includes(`git branch <name> ${printed}`))
          assert.equal(readFileSync(journal, 'utf8'), w.journalText + jsonl([{ event: 'closeout-checkpoint', lane: LANE, at: 1000, checkpoint: printed }]))
        }
        return run(cmd, args, options)
      } })
      if (version === 'add timeout') {
        assert.equal(r.status, 1)
        assert.match(r.err, /cannot checkpoint dirty worktree: git add failed \(ETIMEDOUT\)/)
        assert.equal(readFileSync(join(w.worktree, 'dirty.txt'), 'utf8'), content)
        assertUnchanged(w)
        continue
      }
      if (version === 'journal changed') {
        assert.equal(r.status, 1, r.err)
        assert.match(r.err, /task journal changed/)
        assert.ok(!calls.some((args) => args.includes('remove') && args.includes('--force')))
        assertUnchanged(w, newer)
        continue
      }
      if (version.endsWith('failure')) {
        assert.equal(r.status, 1)
        assert.match(r.err, version === 'late failure' ? /cannot checkpoint dirty worktree: checkpoint cannot save files/ : /cannot record closeout checkpoint: disk/)
        assert.match(output, /^checkpoint [a-f0-9]+:/)
        assert.equal(printed, undefined)
        assertUnchanged(w)
        continue
      }
      assert.equal(r.status, 0, r.err)
      assert.ok(printed, 'forced removal saw the printed checkpoint')
      if (version === 'same') assert.equal(printed, prior)
      if (version === 'changed') assert.notEqual(printed, prior)
      if (version === 'no ref') assert.match(git(w.checkout, 'ls-tree', printed, 'sub'), new RegExp(`^160000 commit ${head}\\tsub`))
      assert.equal(git(w.checkout, 'show', `${printed}:tracked.txt`), 'on disk\n')
      assert.equal(git(w.checkout, 'show', `${printed}:dirty.txt`), version === 'late edit' ? 'during reap\n' : content)
      assert.equal(gitResult(w.checkout, 'rev-parse', '--verify', '--quiet', ref).status, 1)
      assert.ok(!existsSync(w.worktree) && !branchExists(w))
      assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText + jsonl([{ event: 'closeout-checkpoint', lane: LANE, at: 1000, checkpoint: printed }]))
      assert.ok(showLane({ lane: LANE, deps: { crewRoot: w.root, archiveRoot: w.archiveRoot } }).includes(`historical checkpoint ${ref} (last recorded: ${printed})`))
      assert.ok(!calls.some(([cmd]) => cmd === 'gh'))
    } finally {
      childProcess.spawnSync = original
      syncBuiltinESMExports()
      w.done()
    }
  }
  for (const malformed of [false, true]) {
    const w = world({ rows: STOPPED })
    try {
      const taskDir = join(w.leaf, 'task'), head = tipOf(w)
      const capture = captureCheckpoint({ lane: LANE, cwd: w.worktree, taskDir })
      assert.ok(capture.checkpoint, capture.checkpointReason)
      rmSync(w.worktree, { recursive: true })
      rmSync(w.checkout, { recursive: true })
      if (malformed) writeFileSync(join(taskDir, 'checkpoint-repo.json'), '{')
      const result = close(w, { argv: [LANE, '--discard'], head })
      const archived = join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl')
      assert.ok(!result.calls.some((args) => args.includes('update-ref')))
      if (malformed) {
        assert.equal(result.status, 1)
        assert.match(result.err, /cannot read checkpoint repository/)
        assert.ok(!existsSync(archived))
      } else {
        assert.equal(result.status, 0, result.err)
        assert.match(result.out, /checkpoint repository is gone; its checkpoint ref is already gone/)
        assert.equal(readFileSync(archived, 'utf8'), w.journalText)
      }
    } finally { w.done() }
  }
})

test('discard refuses a lean.json naming another lane worktree, with nothing changed', () => {
  for (const wrongBranch of [false, true]) {
    const w = world({ rows: STOPPED, ...(wrongBranch ? {} : { cwd: (home) => join(home, 'repos', 'dt-other') }) })
    try {
      if (wrongBranch) git(w.worktree, 'switch', '-q', '-c', 'side')
      const r = close(w, { argv: [LANE, '--discard'] })
      assert.equal(r.status, 1)
      assert.match(r.err, wrongBranch ? /refs\/heads\/side, not demo/ : /is not dt-demo/)
      assert.ok(!r.calls.some((c) => c.includes('remove') || c.includes('-D') || c[0] === 'gh'))
      assertUnchanged(w)
    } finally { w.done() }
  }
})

test('closeout usage names --discard and bad discard usage exits 2', () => {
  const w = world({ rows: STOPPED })
  try {
    for (const argv of [[], [''], ['', '--discard'], ['--discard'], [LANE, '--discard', '--discard'], [LANE, 'bad'], ['--discard', LANE]]) {
      const r = close(w, { argv })
      assert.equal(r.status, 2)
      assert.equal(r.err, 'usage: crew closeout <lane> [--discard]\n')
      assert.equal(r.calls.length, 0)
    }
    assertUnchanged(w)
  } finally { w.done() }
})

test('a dead run with no pull request is refused as run-died naming crew record-pr, with only its stop recorded', () => {
  const w = world({ rows: [{ event: 'stage-start', stage: 'build' }] })
  try {
    writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
    const r = close(w, { alive: (pid) => pid === 123 ? false : null, now: () => 10 })
    assert.equal(r.status, 1)
    assert.match(r.err, /run-died.*pid 123.*crew record-pr demo --pr <url>/)
    assert.equal(r.calls.length, 0)
    assertUnchanged(w, withDeathStop(w, 'build'))
  } finally { w.done() }
})

test('merged closeout lists open findings through CI settlement without duplicates', () => {
  const prior = { id: 'RV1-1', severity: 'should-fix', location: 'src/old.mjs:1', summary: 'Old finding' }
  const repair = { id: 'RV2-1', severity: 'should-fix', location: 'src/repair.mjs:1', summary: 'Repair finding' }
  const start = { event: 'run-start', lane: LANE }
  const reviewed = { event: 'verdict', status: 'reviewed', verdict: 'pass' }
  const priorReview = { ...reviewed, findings: [prior] }
  const repairReview = { verdict: 'pass', findings: [repair] }
  const unpushedReview = { verdict: 'pass', findings: [{ ...repair, id: 'RV3-1', summary: 'Unpushed finding' }] }
  const secondRepairReview = { verdict: 'pass', findings: [{ ...repair, id: 'RV3-1', summary: 'Second repair finding' }] }
  // A lane in the repository's PR form (#3044) records the form beside the report; the reader is unaffected.
  const pushed = [start, priorReview, { ...PR_ROW, awaitingCi: true, body: '## Summary', prForm: { title: 'Form title', text: 'Form body' } }, { event: 'stage-start', stage: 'ci-repair' },
    { event: 'stage-end', stage: 'review', outcome: { envelope: { status: 'done',
      details: { ...repairReview, closed: [{ id: prior.id, evidence: 'Fixed during CI repair' }] },
    } } },
    { ...reviewed, ...repairReview }, { event: 'check', check: 'push', result: { status: 'green', reason: null } },
  ]
  const wait = { event: 'check', check: 'ci', action: 'wait' }
  const stopped = { event: 'verdict', status: 'stopped' }
  for (const [scenario, rows, expected = 'should-fix: src/repair.mjs:1 — Repair finding'] of [
    ['green', [...pushed, { ...wait, result: { status: 'green', reason: null } }, { event: 'verdict', status: 'done' }]],
    ['stopped', [...pushed, { ...wait, result: { status: 'unmeasured', reason: 'ci-unmeasured' } }, { ...stopped, reason: 'ci-unmeasured' }]],
    ['later push failed', [...pushed, { ...wait, result: { status: 'red', reason: 'ci-red' } }, { event: 'stage-start', stage: 'ci-repair' },
      { event: 'stage-end', stage: 'review', outcome: { envelope: { status: 'done',
        details: { ...unpushedReview, closed: [{ id: repair.id, evidence: 'Fixed in the next repair' }] },
      } } },
      { ...reviewed, ...unpushedReview }, { event: 'check', check: 'push', result: { status: 'unmeasured', reason: 'push-unmeasured' } },
      { ...stopped, reason: 'push-unmeasured' },
    ]],
    ['two pushes then ci-red', [...pushed, { ...wait, result: { status: 'red', reason: 'ci-red' } }, { event: 'stage-start', stage: 'ci-repair' },
      { event: 'stage-end', stage: 'review', outcome: { envelope: { status: 'done',
        details: { ...secondRepairReview, closed: [{ id: repair.id, evidence: 'Fixed in the second repair' }] },
      } } },
      { ...reviewed, ...secondRepairReview }, { event: 'check', check: 'push', result: { status: 'green', reason: null } },
      { ...wait, result: { status: 'red', reason: 'ci-red' } }, { ...stopped, reason: 'ci-red' },
    ], 'should-fix: src/repair.mjs:1 — Second repair finding'],
    ['died', [...pushed, { event: 'stage-start', stage: 'ci' }]],
    ['republished', [start, priorReview, PR_ROW, start, { event: 'stage-start', stage: 'republish-checkout' },
      priorReview, { ...PR_ROW, rebased: true },
    ], 'should-fix: src/old.mjs:1 — Old finding'],
  ]) {
    const w = world({ rows })
    try {
      if (scenario === 'died') writeFileSync(join(w.leaf, 'task', 'run.pid'), '123\n')
      const result = close(w, scenario === 'died' ? { alive: () => false, now: () => 10 } : {})
      assert.equal(result.status, 0, result.err)
      assert.deepEqual(result.out.split('\n').filter((line) => line.startsWith('should-fix:')), [expected], scenario)
    } finally { w.done() }
  }
})

test('CL1-CL3 a merged clean lane loses worktree and branch and moves to the archive, in order', async () => {
  const w = world()
  let supervisor, exited
  try {
    const executable = join(w.worktree, 'target', 'debug', 'test binary')
    mkdirSync(join(executable, '..'), { recursive: true })
    copyFileSync('/bin/bash', executable)
    chmodSync(executable, 0o755)
    if (process.platform === 'darwin') {
      // macOS rejects a copy with the system binary's original signature.
      const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', executable], { encoding: 'utf8' })
      assert.equal(signed.status, 0, signed.stderr)
    }
    git(w.worktree, 'add', '-f', executable)
    git(w.worktree, 'commit', '-qm', 'add executable')

    const ready = [join(w.home, 'executable-pid'), join(w.home, 'cwd-pid')]
    // A separate parent reaps both children while main is running synchronously.
    supervisor = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const [executable, home, worktree, execReady, cwdReady] = process.argv.slice(1)
      const children = [
        [executable, home, execReady, "trap '' TERM; "],
        ['/bin/bash', worktree, cwdReady, ''],
      ].map(([exe, cwd, file, trap]) => spawn(exe,
        ['-c', trap + 'printf "%s" "$$" > "$1"; read -r done', 'fixture', file],
        { cwd, detached: true, stdio: ['pipe', 'ignore', 'inherit'] }))
      const release = () => {
        clearTimeout(timer)
        process.stdin.pause()
        for (const child of children) child.stdin.end()
      }
      const timer = setTimeout(release, 30_000)
      process.stdin.resume().once('end', release)
    `, executable, w.home, w.worktree, ...ready], { stdio: ['pipe', 'ignore', 'inherit'] })
    exited = once(supervisor, 'close')
    const deadline = Date.now() + 5000
    let pids
    while (Date.now() < deadline) {
      if (ready.every(existsSync)) {
        pids = ready.map((path) => Number(readFileSync(path, 'utf8').trim()))
        if (pids.every((pid) => Number.isSafeInteger(pid) && pid > 1)) break
      }
      await delay(25)
    }
    assert.ok(pids?.every((pid) => pid > 1), 'both children are ready')
    const [execPid, cwdPid] = pids
    assert.equal(probeAlive(execPid), true)
    assert.equal(probeAlive(cwdPid), true)

    const calls = [], run = runner('MERGED', tipOf(w), calls)
    const r = close(w, { run: (cmd, args, options) => {
      const timeout = options?.timeout ?? 60_000
      if (cmd === 'git' && args[1] === 'worktree' && args[2] === 'remove' && timeout !== 0 && timeout < 61_000) {
        return { error: new Error('spawnSync git ETIMEDOUT') }
      }
      return run(cmd, args, options)
    } })
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.ok(!existsSync(w.laneDir))
    assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    const effects = calls.filter((c) => c[0] === 'git' && (c.includes('remove') || c.includes('-D'))).map((c) => c.slice(2, 4).join(' '))
    assert.deepEqual(effects, ['worktree remove', 'branch -D'])
    assert.deepEqual(calls.find((c) => c[0] === 'gh'), ['gh', 'pr', 'view', PR_ROW.pr.url, '--json', 'state,headRefOid'])
    assert.equal(probeAlive(execPid), false, 'the detached executable is gone')
    assert.equal(probeAlive(cwdPid), true, 'the cwd-only process is still alive')
    assert.ok(r.out.includes(`stopped process PID ${execPid}: ${executable}\n`), r.out)
    assert.ok(r.out.includes(`process PID ${cwdPid}: cwd only, left running: ${w.worktree}\n`), r.out)
  } finally {
    supervisor?.stdin.end()
    if (exited) await exited
    w.done()
  }
})

test('a lane archived before is closed out to the next free archive destination, keeping the previous archive', () => {
  const w = world()
  try {
    const previous = join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl')
    cpSync(w.laneDir, join(w.archiveRoot, `dt-${LANE}`), { recursive: true })
    const previousText = jsonl([{ event: 'pr', pr: { number: 6, url: 'https://github.com/o/r/pull/6' } }])
    writeFileSync(previous, previousText)
    const destination = join(w.archiveRoot, `dt-${LANE}.archive-2`)
    const r = close(w)
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.ok(!existsSync(w.laneDir))
    assert.equal(readFileSync(previous, 'utf8'), previousText)
    assert.equal(readFileSync(join(destination, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    assert.ok(r.out.includes(destination))
    assert.equal(laneRows({ root: w.root, archiveRoot: w.archiveRoot, all: true })[0].pr, PR_ROW.pr.url)
    rmSync(join(w.archiveRoot, `dt-${LANE}`), { recursive: true })
    assert.equal(laneRows({ root: w.root, archiveRoot: w.archiveRoot, all: true })[0].pr, PR_ROW.pr.url)
  } finally { w.done() }
})

test('archive selection ignores older directory metadata changes', () => {
  const w = world({ rows: [{ event: 'run-start', lane: LANE, at: 200 }, PR_ROW] })
  try {
    const previous = join(w.archiveRoot, `dt-${LANE}`)
    cpSync(w.laneDir, previous, { recursive: true })
    writeFileSync(join(previous, LANE, 'task', 'journal.jsonl'), jsonl([
      { event: 'run-start', lane: LANE, at: 100 },
      { event: 'pr', pr: { number: 6, url: 'https://github.com/o/r/pull/6' }, at: 300 },
    ]))
    const r = close(w)
    assert.equal(r.status, 0, r.err)
    chmodSync(previous, 0o700)
    assert.equal(laneRows({ root: w.root, archiveRoot: w.archiveRoot, all: true })[0].pr, PR_ROW.pr.url)
  } finally { w.done() }
})

test('a discarded lane archived before is archived to a suffixed destination, keeping the previous archive', () => {
  const w = world({ rows: STOPPED })
  try {
    const previous = join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl')
    mkdirSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task'), { recursive: true })
    writeFileSync(previous, 'previous journal\n')
    const destination = join(w.archiveRoot, `dt-${LANE}.archive-2`)
    const r = close(w, { argv: [LANE, '--discard'] })
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.ok(!existsSync(w.laneDir))
    assert.ok(!r.calls.some((c) => c[0] === 'gh'))
    assert.equal(readFileSync(previous, 'utf8'), 'previous journal\n')
    assert.equal(readFileSync(join(destination, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    assert.ok(r.out.includes(destination))
  } finally { w.done() }
})

test('a third archive of one lane name takes the next free suffix and keeps both earlier archives', () => {
  const w = world()
  try {
    const previous = [`dt-${LANE}`, `dt-${LANE}.archive-2`].map((name, i) => {
      const task = join(w.archiveRoot, name, LANE, 'task')
      mkdirSync(task, { recursive: true })
      const journal = join(task, 'journal.jsonl')
      writeFileSync(journal, `previous journal ${i}\n`)
      return journal
    })
    const destination = join(w.archiveRoot, `dt-${LANE}.archive-3`)
    const r = close(w)
    assert.equal(r.status, 0, r.err)
    assert.ok(!existsSync(w.worktree))
    assert.ok(!branchExists(w))
    assert.ok(!existsSync(w.laneDir))
    for (const [i, journal] of previous.entries()) assert.equal(readFileSync(journal, 'utf8'), `previous journal ${i}\n`)
    assert.equal(readFileSync(join(destination, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    assert.ok(r.out.includes(destination))
  } finally { w.done() }

  const gap = world({ rows: [{ event: 'run-start', lane: LANE, at: 200 }, PR_ROW] })
  try {
    for (const name of [`dt-${LANE}`, `dt-${LANE}.archive-3`]) {
      const dir = join(gap.archiveRoot, name)
      cpSync(gap.laneDir, dir, { recursive: true })
      writeFileSync(join(dir, LANE, 'task', 'journal.jsonl'), jsonl([{ event: 'run-start', lane: LANE, at: 100 }, { event: 'pr', pr: { url: 'https://github.com/o/r/pull/6' } }]))
    }
    const r = close(gap)
    assert.equal(r.status, 0, r.err)
    assert.ok(r.out.includes(join(gap.archiveRoot, `dt-${LANE}.archive-2`)))
    assert.equal(laneRows({ root: gap.root, archiveRoot: gap.archiveRoot, all: true })[0].pr, PR_ROW.pr.url)
  } finally { gap.done() }
})

test('the move is the last effect: a failing rename happens after worktree and branch, and nothing is deleted', () => {
  const w = world()
  try {
    const order = []
    const r = close(w, { renameSync: () => { order.push('rename'); throw Object.assign(new Error('x'), { code: 'EXDEV' }) } })
    assert.equal(r.status, 1)
    assert.ok(!existsSync(w.worktree) && !branchExists(w))
    assert.equal(readFileSync(join(w.leaf, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    assert.deepEqual(order, ['rename'])
  } finally { w.done() }
})

test('CL4 an unmerged PR is refused with nothing changed', () => {
  const w = world()
  try {
    const r = close(w, { state: 'OPEN' })
    assert.equal(r.status, 1)
    assert.match(r.err, /not merged/)
    assertUnchanged(w)
    assert.ok(!r.calls.some((c) => c.includes('remove') || c.includes('-D')))
  } finally { w.done() }
})

test('an unmerged closeout does not signal a proven seat', () => {
  const w = world()
  let pgid
  try {
    pgid = seat(w)
    const r = close(w, { state: 'OPEN', alive: () => false })
    assert.equal(r.status, 1)
    assert.doesNotThrow(() => process.kill(-pgid, 0))
    assertUnchanged(w)
  } finally { if (pgid) try { process.kill(-pgid, 'SIGKILL') } catch {} ; w.done() }
})

// MUTATION CL5: pass --force to git worktree remove and the dirty worktree is deleted.
test('CL5 a worktree with uncommitted changes is refused with nothing changed', () => {
  const w = world()
  try {
    const tip = tipOf(w)
    git(w.checkout, 'commit', '--allow-empty', '-qm', 'merged update')
    const merged = git(w.checkout, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(w.worktree, 'dirty.txt'), 'x\n')
    for (const [head, refusal] of [
      [tip, /worktree .* has uncommitted changes/],
      [merged, /not the merged head.*worktree .* has uncommitted changes.*save any changes and retry/],
    ]) {
      const r = close(w, { head })
      assert.equal(r.status, 1)
      assert.match(r.err, refusal)
      assertUnchanged(w)
      assert.equal(tipOf(w), tip)
      assert.equal(readFileSync(join(w.worktree, 'dirty.txt'), 'utf8'), 'x\n')
      assert.ok(!r.calls.some((c) => c.includes('remove') || c.includes('-D') || c.includes('merge') || c.includes('fetch')))
    }
  } finally { w.done() }
})

test('bad usage exits 2; a missing lane or a journal with no pr row is refused with nothing changed', () => {
  const w = world({ rows: [{ event: 'run-start', lane: LANE }] })
  try {
    assert.equal(close(w, { argv: [] }).status, 2)
    assert.equal(close(w, { argv: [LANE, 'x'] }).status, 2)
    assert.equal(close(w, { argv: ['nope'] }).status, 1)
    const r = close(w)
    assert.equal(r.status, 1)
    assert.match(r.err, /no pull request/)
    assertUnchanged(w)
    assert.equal(r.calls.length, 0)
  } finally { w.done() }
})

// MUTATION: drop the dt-<lane> check and closeout removes the worktree lean.json names, whoever's it is.
test('a lean.json naming another lane worktree is refused with nothing changed', () => {
  const w = world({ cwd: (home) => join(home, 'repos', 'dt-other') })
  try {
    const r = close(w)
    assert.equal(r.status, 1)
    assert.match(r.err, /is not dt-demo/)
    assertUnchanged(w)
    assert.ok(existsSync(join(w.home, 'repos', 'dt-other')))
    assert.equal(gitResult(w.checkout, 'rev-parse', '--verify', '--quiet', 'refs/heads/other').status, 0)
  } finally { w.done() }
})

// MUTATION: drop the head comparison and a branch carrying commits GitHub never merged is deleted.
test('a branch whose tip is not the merged PR head is refused with nothing changed', () => {
  for (const fetch of [false, true]) {
    const w = world()
    try {
      const source = fetch ? join(w.home, 'origin') : w.checkout
      if (fetch) git(w.checkout, 'clone', '-q', w.checkout, source)
      writeFileSync(join(source, 'tracked.txt'), 'merged update\n')
      git(source, 'commit', '-qam', 'merged update')
      const merged = git(source, 'rev-parse', 'HEAD').trim()
      if (fetch) assert.notEqual(gitResult(w.checkout, 'cat-file', '-t', merged).status, 0)
      const calls = [], run = runner('MERGED', merged, calls)
      let removedAt
      const r = close(w, { run: (cmd, args, options) => {
        if (cmd === 'git' && args.includes('fetch')) {
          assert.deepEqual(args.slice(-2), ['origin', merged])
          args = [...args.slice(0, -2), source, merged]
        }
        if (cmd === 'git' && args.slice(1, 3).join(' ') === 'worktree remove') removedAt = tipOf(w)
        return run(cmd, args, options)
      } })
      assert.equal(r.status, 0, r.err)
      assert.equal(removedAt, merged)
      assert.ok(r.out.includes(`(was ${merged})`))
      assert.equal(calls.some((c) => c.includes('fetch')), fetch)
      assert.ok(!existsSync(w.worktree) && !branchExists(w) && !existsSync(w.laneDir))
      assert.equal(readFileSync(join(w.archiveRoot, `dt-${LANE}`, LANE, 'task', 'journal.jsonl'), 'utf8'), w.journalText)
    } finally { w.done() }
  }

  const w = world()
  try {
    const merged = tipOf(w)
    writeFileSync(join(w.worktree, 'later.txt'), 'x\n')
    git(w.worktree, 'add', '.')
    git(w.worktree, 'commit', '-qm', 'after the merge')
    const tip = tipOf(w), r = close(w, { head: merged })
    assert.equal(r.status, 1)
    assert.match(r.err, /not the merged head/)
    assert.match(r.err, /preserve the local tip on another branch/)
    assertUnchanged(w)
    assert.equal(tipOf(w), tip)
    assert.equal(readFileSync(join(w.worktree, 'later.txt'), 'utf8'), 'x\n')
    assert.ok(!r.calls.some((c) => c.includes('remove') || c.includes('-D') || c.includes('merge')))
  } finally { w.done() }
})

// MUTATION: drop the origin comparison and a merged PR in another repository authorizes deleting this branch.
test('a merged PR from another repository is refused with nothing changed', () => {
  const w = world({ origin: 'https://github.com/o/elsewhere.git' })
  try {
    const r = close(w)
    assert.equal(r.status, 1)
    assert.match(r.err, /not in this worktree's origin \(o\/elsewhere\)/)
    assertUnchanged(w)
  } finally { w.done() }
})

// MUTATION: unanchor the host in repoOf and a lookalike host ending in github.com passes as this repository.
test('an origin on a lookalike host is refused with nothing changed', () => {
  for (const origin of ['https://evilgithub.com/o/r.git', 'git@evilgithub.com:o/r.git', 'https://github.com.evil.io/o/r.git']) {
    const w = world({ origin })
    try {
      const r = close(w)
      assert.equal(r.status, 1, origin)
      assert.match(r.err, /not a GitHub remote/)
      assertUnchanged(w)
    } finally { w.done() }
  }
})

test('https and ssh GitHub origins both match the PR repository', () => {
  for (const origin of ['https://github.com/O/R.git', 'ssh://git@github.com/o/r', 'git@github.com:o/r.git']) {
    const w = world({ origin })
    try { assert.equal(close(w).status, 0, origin) } finally { w.done() }
  }
})
