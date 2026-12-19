import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { git, scratchDir } from '../test/helpers.mjs'
import { runSuite } from './checks.mjs'
import { outwardCheckTree } from './outward-check.mjs'

test('outward scratch reuses only stable file digests', async (t) => {
  const cwd = scratchDir('outward-repo-'), taskDir = scratchDir('outward-task-')
  git(cwd, 'init', '-q')
  fs.writeFileSync(join(cwd, '.gitignore'), '/seed\n')
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base')
  const base = git(cwd, 'rev-parse', 'HEAD').trim(), tree = git(cwd, 'rev-parse', 'HEAD^{tree}').trim()
  const mtime = 1_700_000_000
  let seed, reads = 0, race = false
  const scratch = outwardCheckTree({ cwd, taskDir, project: { proof: [], worktreeSetup: 'seed' },
    runCommand(input) {
      if (input.command !== 'seed') return runSuite(input)
      seed = join(input.cwd, 'seed')
      fs.writeFileSync(seed, 'base')
      fs.utimesSync(seed, mtime, mtime)
      return { status: 'green' }
    },
  })

  const read = fs.readFileSync
  const spy = t.mock.method(fs, 'readFileSync', (input, ...args) => {
    const bytes = read(input, ...args)
    if (input !== seed) {
      if (typeof input !== 'number' || !seed) return bytes
      const fd = fs.fstatSync(input, { bigint: true }), path = fs.lstatSync(seed, { bigint: true })
      if (fd.dev !== path.dev || fd.ino !== path.ino) return bytes
    }
    reads++
    if (race) {
      race = false
      fs.writeFileSync(seed, 'race')
    }
    return bytes
  })
  syncBuiltinESMExports()
  t.after(async () => {
    spy.mock.restore()
    syncBuiltinESMExports()
    assert.equal(await scratch.dispose(), null)
  })

  assert.equal(await scratch.prepare(tree, base, false), null)
  assert.equal(reads, 1, 'the seed is read during preparation')
  await scratch.restore()
  assert.equal(reads, 1, 'unchanged ignored files are not read again')

  fs.writeFileSync(seed, 'edit')
  fs.utimesSync(seed, mtime, mtime)
  await scratch.restore()
  assert.ok(reads > 1, 'the same-size rewrite is read despite the restored mtime')
  assert.equal(read(seed, 'utf8'), 'base')

  fs.utimesSync(seed, mtime + 1, mtime + 1)
  const beforeRace = reads
  race = true
  await scratch.restore()
  assert.equal(reads, beforeRace + 2, 'restore verification rereads the file that changed during hashing')
  assert.deepEqual(await scratch.prepare(tree, base, false), { reason: 'unsafe-path' })
})
