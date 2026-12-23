import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { git, scratchDir } from '../test/helpers.mjs'
import { runSuite } from './checks.mjs'
import { outwardCheckTree } from './outward-check.mjs'

test('outward scratch reuses only stable file digests', async (t) => {
  const cwd = scratchDir('outward-repo-'), taskDir = scratchDir('outward-task-')
  git(cwd, 'init', '-q')
  fs.writeFileSync(join(cwd, '.gitignore'), '/cache/\n*.out\n')
  fs.writeFileSync(join(cwd, 'tracked'), 'base')
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base')
  const base = git(cwd, 'rev-parse', 'HEAD').trim(), tree = git(cwd, 'rev-parse', 'HEAD^{tree}').trim()
  const mtime = 1_700_000_000, hidden = ['cache/a', 'one.out']
  let seed, reads = 0, hiddenReads = 0, race = false, onScan
  const write = (root, file, text) => {
    fs.writeFileSync(join(root, file), text)
    fs.utimesSync(join(root, file), mtime, mtime)
  }
  const create = () => outwardCheckTree({ cwd, taskDir, project: { proof: [], worktreeSetup: 'seed' },
    runCommand(input) {
      if (input.command !== 'seed') {
        if (input.args.at(-1) === 'write-tree') onScan?.()
        return runSuite(input)
      }
      seed = join(input.cwd, 'seed')
      fs.mkdirSync(join(input.cwd, 'cache'))
      for (const file of [...hidden, 'cache/linked']) write(input.cwd, file, 'hidden-base')
      for (const alias of ['cache/alias', 'cache/twin']) fs.linkSync(join(input.cwd, 'cache/linked'), join(input.cwd, alias))
      fs.symlinkSync('a', join(input.cwd, 'cache/latest'))
      write(input.cwd, 'tracked', 'base')
      write(input.cwd, 'seed', 'base')
      return { status: 'green' }
    },
  })
  const scratch = create(), other = create()

  const read = fs.readFileSync, copy = fs.cpSync, copies = []
  const spy = t.mock.method(fs, 'readFileSync', (input, ...args) => {
    const bytes = read(input, ...args)
    if (String(bytes).startsWith('hidden-')) hiddenReads++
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
  const copySpy = t.mock.method(fs, 'cpSync', (from, to, options) => {
    copy(from, to, options)
    copies.push({ from, to, bare: !['seed', ...hidden].some((file) => fs.existsSync(join(to, file))) })
  })
  syncBuiltinESMExports()
  t.after(async () => {
    spy.mock.restore()
    copySpy.mock.restore()
    syncBuiltinESMExports()
    assert.equal(await scratch.dispose(), null)
    assert.equal(await other.dispose(), null)
  })

  assert.equal(await scratch.prepare(tree, base), null)
  assert.equal(reads, 1, 'the seed is read during preparation')
  assert.equal(hiddenReads, 0, 'ignored files are compared without being read')
  assert.ok(copies.length && copies.every(({ bare }) => bare), 'only the snapshot root is copied on the event loop')
  await scratch.restore()
  assert.equal(reads, 1, 'unchanged files are not read again')

  const at = (file) => join(scratch.cwd, file)
  for (const file of ['cache/added', 'added.out']) write(scratch.cwd, file, 'hidden-new')
  write(scratch.cwd, 'cache/a', 'hidden-edit')
  write(scratch.cwd, 'tracked', 'edit')
  fs.rmSync(at('one.out'))
  fs.rmSync(at('cache/latest'))
  write(scratch.cwd, 'cache/latest', 'hidden-new')
  await scratch.restore()
  assert.equal(hiddenReads, 0)
  assert.equal(fs.readlinkSync(at('cache/latest')), 'a')
  assert.deepEqual(['cache/added', 'added.out'].map((file) => fs.existsSync(at(file))), [false, false])
  assert.deepEqual([...hidden, 'tracked'].map((file) => read(at(file), 'utf8')), ['hidden-base', 'hidden-base', 'base'])
  const placed = hidden.map((file) => fs.lstatSync(at(file)).ino)
  await scratch.restore()
  assert.deepEqual(hidden.map((file) => fs.lstatSync(at(file)).ino), placed, 'a restored file is accepted as it stands')
  assert.equal(await scratch.prepare(tree, base), null)

  const ino = (file) => fs.lstatSync(at(file)).ino, linked = ino('cache/linked')
  fs.rmSync(at('cache/alias'))
  write(scratch.cwd, 'cache/alias', 'hidden-base')
  fs.utimesSync(at('cache/alias'), mtime + 60, mtime + 60)
  // Held open so the checker's inode number cannot be reused by the restored copy.
  const held = fs.openSync(at('cache/alias'), 'r')
  await scratch.restore()
  assert.notEqual(ino('cache/alias'), fs.fstatSync(held).ino, "the checker's replacement is not kept")
  assert.notEqual(fs.lstatSync(at('cache/alias')).mtimeMs, (mtime + 60) * 1000)
  assert.equal(ino('cache/linked'), linked)
  fs.closeSync(held)

  let scans = 0
  onScan = () => { if (++scans === 2) fs.linkSync(at('cache/linked'), join(scratchDir('outward-outside-'), 'link')) }
  await scratch.restore()
  onScan = undefined
  assert.equal(await scratch.prepare(tree, base), null, 'a link made elsewhere between the restore scans is not an edit')
  assert.equal(ino('cache/linked'), linked)

  write(scratch.cwd, 'cache/twin', 'hidden-edit')
  await scratch.restore()
  assert.deepEqual(['cache/linked', 'cache/twin'].map((file) => read(at(file), 'utf8')), ['hidden-base', 'hidden-base'])

  const locked = ['cache/locked', 'cache/locked-too']
  write(scratch.cwd, locked[0], 'hidden-new')
  fs.linkSync(at(locked[0]), at(locked[1]))
  fs.chmodSync(at(locked[0]), 0)
  await scratch.restore()
  assert.deepEqual(locked.map((file) => fs.existsSync(at(file))), [false, false])
  assert.equal(await scratch.prepare(tree, base), null)

  write(scratch.cwd, 'seed', 'edit')
  const beforeRewrite = reads
  await scratch.restore()
  assert.ok(reads > beforeRewrite, 'the same-size rewrite is read despite the restored mtime')
  assert.equal(read(seed, 'utf8'), 'base')

  fs.utimesSync(seed, mtime + 1, mtime + 1)
  const beforeRace = reads
  race = true
  await scratch.restore()
  assert.equal(reads, beforeRace + 2, 'restore verification rereads the file that changed during hashing')
  assert.deepEqual(await scratch.prepare(tree, base), { reason: 'unsafe-path' })

  assert.equal(await other.prepare(tree, base), null)
  const saved = copies.findLast(({ from }) => from === other.cwd).to
  write(saved, 'cache/a', 'hidden-evil')
  write(other.cwd, 'cache/a', 'hidden-edit')
  await other.restore()
  assert.deepEqual(await other.prepare(tree, base), { reason: 'unsafe-path' }, 'a changed saved input is never installed as verified')
  assert.equal(fs.existsSync(join(other.cwd, 'cache/a')), false)
})

test('a macOS snapshot is cloned without Node, and an unusable clone never becomes the snapshot', { skip: process.platform !== 'darwin' && 'macOS cp only' }, async (t) => {
  const cwd = scratchDir('clone-repo-'), taskDir = scratchDir('clone-task-')
  git(cwd, 'init', '-q')
  fs.writeFileSync(join(cwd, '.gitignore'), '/cache/\n')
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base')
  const base = git(cwd, 'rev-parse', 'HEAD').trim(), tree = git(cwd, 'rev-parse', 'HEAD^{tree}').trim()
  const copy = fs.promises.cp
  let nodeCopies
  const spy = t.mock.method(fs.promises, 'cp', (...args) => { nodeCopies++; return copy(...args) })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
  for (const name of ['clone', 'immutable', 'failed', 'locked-failed', 'fifo', 'unproven']) await t.test(name, async (t) => {
    nodeCopies = 0
    const locked = ['immutable', 'locked-failed'].includes(name), broken = name.endsWith('failed')
    let file, dest
    const scratch = outwardCheckTree({ cwd, taskDir, project: { proof: [], worktreeSetup: 'seed', ...(name === 'unproven' ? { outwardWarmup: 'warm' } : {}) },
      async runCommand(input) {
        if (input.command === 'seed') {
          file = join(input.cwd, 'cache/a')
          fs.mkdirSync(join(input.cwd, 'cache'))
          fs.writeFileSync(file, 'base')
          if (locked) execFileSync('chflags', ['uchg', file])
          if (name === 'fifo') execFileSync('mkfifo', [join(input.cwd, 'cache/pipe')])
          return { status: 'green' }
        }
        const result = await runSuite(input)
        if (input.command !== '/bin/cp') return result
        dest = input.args.at(-1)
        assert.match(input.args[0], /c/, 'cp is asked to clone')
        if (broken) {
          fs.writeFileSync(join(dest, 'junk'), 'junk')
          return { ...result, status: 'red', reason: 'exit-nonzero', code: 1 }
        }
        return name === 'unproven' ? { ...result, cleanup: 'unproven' } : result
      },
    })
    t.after(async () => {
      if (locked && fs.existsSync(file)) execFileSync('chflags', ['nouchg', file])
      const disposed = await scratch.dispose()
      if (name !== 'unproven') return assert.equal(disposed, null)
      fs.rmSync(dirname(dest), { recursive: true, force: true })
      git(cwd, 'worktree', 'prune')
      assert.equal(disposed?.reason, 'cleanup-unproven')
    })
    const prepared = await scratch.prepare(tree, base)
    if (name === 'fifo') assert.equal(prepared?.reason, 'setup-failed', 'a pipe that restore cannot recreate is refused')
    else if (name === 'unproven') {
      assert.deepEqual(prepared, { reason: 'cleanup-unproven' })
      assert.equal(fs.existsSync(dest), true, 'a copy that may still be running keeps its destination')
    } else {
      assert.equal(prepared, null)
      assert.equal(nodeCopies, broken ? 1 : 0)
      assert.equal(fs.existsSync(join(dest, 'junk')), false, 'a failed clone is discarded')
      if (locked) execFileSync('chflags', ['nouchg', file])
      fs.writeFileSync(file, 'edit')
      await scratch.restore()
      assert.equal(fs.readFileSync(file, 'utf8'), 'base')
    }
  })
  await t.test('empty', async (t) => {
    const commands = [], empty = git(cwd, 'mktree').trim()
    const scratch = outwardCheckTree({ cwd, taskDir, project: { proof: [] }, runCommand: (input) => { commands.push(input.command); return runSuite(input) } })
    t.after(async () => assert.equal(await scratch.dispose(), null))
    assert.equal(await scratch.prepare(empty, base), null)
    assert.equal(commands.includes('/bin/cp'), false)
  })
})
