import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { git, scratchDir } from '../test/helpers.mjs'
import { runLoop } from './loop.mjs'

test('a stop during a slow base-proof worktree add journals the wait and its reason before waiting for the add', async () => {
  const cwd = scratchDir('stop-wait-repo-'), taskDir = scratchDir('stop-wait-task-'), marks = scratchDir('stop-wait-marks-')
  const started = join(marks, 'started'), release = join(marks, 'release'), finished = join(marks, 'finished')
  git(cwd, 'init', '-q', '-b', 'main')
  writeFileSync(join(cwd, 'lib.mjs'), 'export const v = 1\n')
  git(cwd, 'add', '.'); git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'base')
  const origin = scratchDir('stop-wait-origin-')
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(cwd, 'remote', 'add', 'origin', origin); git(cwd, 'push', '-q', 'origin', 'main'); git(cwd, 'checkout', '-q', '-b', 'lane')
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
