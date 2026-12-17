import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { git, scratchDir } from '../test/helpers.mjs'
import { runLoop } from './loop.mjs'

function laneRepo(cwd) {
  git(cwd, 'init', '-q', '-b', 'main')
  writeFileSync(join(cwd, 'lib.mjs'), 'export const v = 1\n')
  git(cwd, 'add', '.'); git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base')
  const origin = scratchDir('stop-wait-origin-')
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(cwd, 'remote', 'add', 'origin', origin); git(cwd, 'push', '-q', 'origin', 'main'); git(cwd, 'checkout', '-q', '-b', 'lane')
}

const builder = () => ({ seats: { builder: { agent: 'pi', provider: 'test', id: 'b', effort: 'high' } }, advisor: null })
const authFailure = () => Object.assign(new Error('not signed in'), { providerKind: 'authentication_failed', method: 'session/new' })
const lane = (cwd, taskDir, proof) => ({
  id: 'lane', cwd, taskDir, tier: 'mechanical', shape: 'standard', brief: '## The ask\nBuild the lane.',
  source: 'issue 12', branch: 'lane', base: 'main', suite: { command: 'node', args: ['-e', '0'] },
  project: { proof }, projectDir: scratchDir('stop-wait-project-'),
})
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test('a stop during a slow base-proof worktree add journals the wait and its reason before waiting for the add', async () => {
  const cwd = scratchDir('stop-wait-repo-'), taskDir = scratchDir('stop-wait-task-'), marks = scratchDir('stop-wait-marks-')
  const started = join(marks, 'started'), release = join(marks, 'release'), finished = join(marks, 'finished')
  laneRepo(cwd)
  // A slow checkout hook: it ends when released, or after about 10 seconds.
  const hooks = join(cwd, '.git', 'hooks'); mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n: > '${finished}'\n`, { mode: 0o755 })

  const rows = []
  let seatEnded
  const seatDone = new Promise((resolve) => { seatEnded = resolve })
  const going = runLoop({
    id: 'lane', cwd, taskDir, tier: 'mechanical', shape: 'standard', brief: '## The ask\nBuild the lane.',
    source: 'issue 12', branch: 'lane', base: 'main', suite: { command: 'node', args: ['-e', '0'] },
    project: { proof: [{ match: '*.test.mjs', build: 'node -e 0', run: 'node {file} {report}' }] }, projectDir: scratchDir('stop-wait-project-'),
  }, {
    resolveAgents: () => ({ seats: { builder: { agent: 'pi', provider: 'test', id: 'b', effort: 'high' } }, advisor: null }),
    captureCheckpoint: () => ({ checkpoint: null, checkpointReason: 'fixture' }),
    journal: async (row) => { rows.push(structuredClone(row)) },
    // The builder fails authentication while the speculative add is still running.
    runSeat: async () => {
      for (let i = 0; i < 100 && !existsSync(started); i++) await delay(50)
      seatEnded()
      throw Object.assign(new Error('not signed in'), { providerKind: 'authentication_failed', method: 'session/new' })
    },
  })
  let seen, addRunning, outcome
  try {
    await Promise.race([seatDone, going])
    assert.ok(existsSync(started), `setup: the hook did not start: ${JSON.stringify(rows)}`)
    await delay(2500)
    addRunning = !existsSync(finished)
    seen = structuredClone(rows)
  } finally {
    writeFileSync(release, '')
    outcome = await going
  }
  assert.equal(outcome.reason, 'authentication_failed')
  assert.ok(rows.some((r) => r.event === 'verdict'))
  // The add is not cancelled, so the stop waits for it; the journal must say so before the wait.
  assert.ok(addRunning, 'setup: the add finished before the check')
  assert.ok(existsSync(finished), 'the stop killed the add instead of letting it finish')
  assert.ok(!seen.some((r) => r.event === 'verdict'), 'the stop did not wait for the add')
  const waiting = seen.filter((row) => row.event === 'base-proof-discard')
  assert.deepEqual(waiting.map(({ stoppedFor }) => stoppedFor), ['authentication_failed'], `rows 2.5 s after the builder failed: ${seen.map((r) => r.event)}`)
  assert.ok(rows.findIndex((r) => r.event === 'base-proof-discard') < rows.findIndex((r) => r.event === 'verdict'))
})

test('a slow cleanup marker append does not delay cancelling a running prebuild', async () => {
  const cwd = scratchDir('stop-cancel-repo-'), taskDir = scratchDir('stop-cancel-task-'), marks = scratchDir('stop-cancel-marks-')
  const pidFile = join(marks, 'pid')
  laneRepo(cwd)
  writeFileSync(join(marks, 'build.mjs'), `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid))\nsetTimeout(() => {}, 20000)\n`)
  const rows = []
  let markerSeen, releaseMarker
  const markerWritten = new Promise((resolve) => { markerSeen = resolve })
  const markerHeld = new Promise((resolve) => { releaseMarker = resolve })
  const going = runLoop(lane(cwd, taskDir, [{ match: '*.test.mjs', build: `node ${join(marks, 'build.mjs')}`, run: 'node {file} {report}' }]), {
    resolveAgents: builder,
    captureCheckpoint: () => ({ checkpoint: null, checkpointReason: 'fixture' }),
    journal: async (row) => {
      rows.push(structuredClone(row))
      if (row.event === 'base-proof-discard') { markerSeen(); await markerHeld }
    },
    runSeat: async () => {
      for (let i = 0; i < 200 && !existsSync(pidFile); i++) await delay(50)
      throw authFailure()
    },
  })
  let cancelled = false, pid
  try {
    await Promise.race([markerWritten, going])
    assert.ok(rows.some((r) => r.event === 'base-proof-discard'), `the stop wrote no cleanup marker: ${rows.map((r) => r.event)}`)
    assert.ok(existsSync(pidFile), `setup: the prebuild did not start: ${rows.map((r) => r.event)}`)
    pid = Number(readFileSync(pidFile, 'utf8'))
    for (let i = 0; i < 100 && !cancelled; i++) { cancelled = !alive(pid); if (!cancelled) await delay(50) }
  } finally {
    releaseMarker()
    await going
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
  }
  assert.ok(cancelled, 'the prebuild was still running while the marker append was held')
})

test('a lane whose proof has no prebuild writes no cleanup marker on a stop', async () => {
  const cwd = scratchDir('stop-nobuild-repo-'), taskDir = scratchDir('stop-nobuild-task-')
  laneRepo(cwd)
  const rows = []
  const outcome = await runLoop(lane(cwd, taskDir, [{ match: '*.test.mjs', run: 'node {file} {report}' }]), {
    resolveAgents: builder,
    captureCheckpoint: () => ({ checkpoint: null, checkpointReason: 'fixture' }),
    journal: async (row) => { rows.push(structuredClone(row)) },
    runSeat: async () => { throw authFailure() },
  })
  assert.equal(outcome.reason, 'authentication_failed')
  assert.ok(!rows.some((r) => r.event === 'base-proof-discard'))
})
