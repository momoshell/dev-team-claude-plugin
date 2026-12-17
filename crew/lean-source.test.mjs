import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { createLeanSource, journalState } from './lean-source.mjs'
import { scratchDir } from '../test/helpers.mjs'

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

test('an empty crew root is rejected instead of resolving to the current directory', () => {
  for (const crewRoot of ['', '   ']) assert.throws(() => createLeanSource({ crewRoot }), /crewRoot must be a non-empty path/)
})

test('a repeat listing probes an open lane\'s run pid once', () => {
  const root = scratchDir('lean-probe-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    const dir = lane(crewRoot, 'live', [{ event: 'run-start', at: 1 }, { event: 'stage-start', stage: 'build' }])
    put(join(dir, 'task', 'run.pid'), '123 1700000000000\n')
    const calls = [], source = createLeanSource({ crewRoot, archiveRoot, alive: (...args) => { calls.push(args); return true } })
    source.listRuns(); source.listRuns()
    assert.deepEqual(calls, [[123, 1700000000000]])
    for (const result of [true, null, false]) {
      let time = 0, probes = 0
      const memo = createLeanSource({ crewRoot, archiveRoot, now: () => time, alive: () => { probes++; return result } })
      memo.listRuns(); time = 59999; memo.listRuns(); assert.equal(probes, 1)
      time = 60000; memo.listRuns(); assert.equal(probes, result === false ? 1 : 2)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a lane listing reads each journal once and a warm listing rereads no unchanged archived journal, even one with a blank first line', () => {
  const root = scratchDir('lean-reads-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  const original = fs.readFileSync
  try {
    const live = lane(crewRoot, 'live', [{ event: 'run-start', at: 1 }])
    const raised = lane(archiveRoot, 'raised', [{ event: 'run-start', at: 1 }, { event: 'tier-raised', to: 'judge', seats: { 'tech-lead': { agent: 'pi' } } }])
    const blank = lane(archiveRoot, 'blank', [{ event: 'run-start', at: 1 }])
    const malformed = lane(archiveRoot, 'malformed', [{ event: 'run-start', at: 1 }])
    put(join(blank, 'task', 'journal.jsonl'), '\n' + jsonl([{ event: 'run-start', at: 1 }]))
    put(join(malformed, 'task', 'journal.jsonl'), '{bad\n' + jsonl([{ event: 'run-start', at: 1 }]))
    const paths = [live, raised, blank, malformed].map((dir) => join(dir, 'task', 'journal.jsonl'))
    const counts = new Map(paths.map((path) => [path, 0]))
    fs.readFileSync = function (path, ...args) { if (counts.has(path)) counts.set(path, counts.get(path) + 1); return original.call(this, path, ...args) }
    syncBuiltinESMExports()
    const source = createLeanSource({ crewRoot, archiveRoot })
    source.listRuns()
    assert.deepEqual(paths.map((path) => counts.get(path)), [1, 1, 1, 1])
    for (const path of paths) counts.set(path, 0)
    const runs = source.listRuns()
    assert.deepEqual(paths.map((path) => counts.get(path)), [1, 0, 0, 0])
    const run = runs.find((item) => item.goal === 'raised')
    assert.equal(run.tier, 'judge')
    assert.ok(run.seats.some((seat) => seat.role === 'tech-lead' && seat.agent === 'pi'))
  } finally { fs.readFileSync = original; syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }) }
})


test('a journal whose only row is a base-proof cleanup marker reads unknown, not running, with no end time', () => {
  const marker = { event: 'base-proof-discard', lane: 'marker', stage: null, stoppedFor: 'seat-escalated', at: '2026-12-17T08:00:00.000Z' }
  const state = journalState([marker])
  assert.deepEqual([state.status, state.running], ['unknown', false])
  const root = scratchDir('lean-marker-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  try {
    lane(crewRoot, 'marker', [marker])
    const run = createLeanSource({ crewRoot, archiveRoot, alive: () => false }).listRuns().find((r) => r.task_slug === 'marker')
    assert.ok(run, 'the lane is listed')
    assert.deepEqual([run.status, run.running, run.ended_at], ['unknown', false, null])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a warm listing rereads an archived journal whose last read failed', () => {
  const root = scratchDir('lean-unreadable-'), crewRoot = join(root, 'crew'), archiveRoot = join(root, 'archive')
  const original = fs.readFileSync, originalOpen = fs.openSync
  try {
    const dir = lane(archiveRoot, 'locked', [{ event: 'run-start', at: 1 }])
    const path = join(dir, 'task', 'journal.jsonl')
    const newerOuter = join(archiveRoot, 'dt-pair.archive-2')
    const originalNewer = lane(archiveRoot, 'pair', [{ event: 'run-start', at: 2 }])
    renameSync(dirname(originalNewer), newerOuter)
    const newer = join(newerOuter, 'pair')
    const older = lane(archiveRoot, 'pair', [{ event: 'run-start', at: 0 }])
    const newerJournal = join(newer, 'task', 'journal.jsonl')
    let locked = true
    fs.openSync = function (file, ...args) {
      if (locked && file === newerJournal) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return originalOpen.call(this, file, ...args)
    }
    fs.readFileSync = function (file, ...args) {
      if (locked && file === path) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return original.call(this, file, ...args)
    }
    syncBuiltinESMExports()
    const source = createLeanSource({ crewRoot, archiveRoot })
    assert.ok(source.listRuns().find((run) => run.goal === 'locked').journal_error)
    assert.equal(source.lanes().find(({ lane }) => lane === 'pair').dir, older)
    // A permission fix changes neither size nor mtime, so a cached failure would stay forever.
    locked = false
    assert.equal(source.lanes().find(({ lane }) => lane === 'pair').dir, newer)
    assert.equal(source.listRuns().find((run) => run.goal === 'locked').journal_error, null)
    // A failed read clears the good summary, so restoring the old fingerprint still rereads and reports the failure.
    locked = true
    mkdirSync(join(dir, 'task', 'lean', 'builder'), { recursive: true })
    assert.ok(source.listRuns().find((run) => run.goal === 'locked').journal_error)
    rmSync(join(dir, 'task', 'lean'), { recursive: true, force: true })
    assert.ok(source.listRuns().find((run) => run.goal === 'locked').journal_error)
  } finally {
    fs.readFileSync = original
    fs.openSync = originalOpen
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})
