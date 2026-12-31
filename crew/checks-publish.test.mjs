import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git, scratchDir } from '../test/helpers.mjs'
import { CHECK_REASONS, commitChanges, openPullRequest, rebaseBranch, runSuite } from './checks.mjs'
import { withBaseWorktree } from './proof.mjs'

const reasonOf = (result) => {
  assert.ok(result.reason === null || CHECK_REASONS.includes(result.reason), `reason ${result.reason} is outside the closed vocabulary`)
  return result.reason
}

const FAKE_OK = (stdout = '') => ({ status: 'green', reason: null, code: 0, signal: null, stdout, stderr: '', timedOut: false })
const FAKE_BAD = { status: 'red', reason: 'exit-nonzero', code: 1, signal: null, stdout: '', stderr: 'injected failure', timedOut: false }
const FAKE_UNMEASURED = (reason) => ({ status: 'unmeasured', reason, code: null, signal: null, stdout: '', stderr: '', timedOut: false })
const through = (override) => async (spec) => (await override(spec)) ?? runSuite(spec)
const has = (spec, word) => spec.command === 'git' && spec.args.includes(word)

function laneRepo(files = { 'a.txt': 'base\n', 'outside.txt': 'base\n' }) {
  const cwd = scratchDir('checks-lane-')
  git(cwd, 'init', '-q', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Lane')
  git(cwd, 'config', 'user.email', 'lane@example.invalid')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text)
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'base')
  git(cwd, 'checkout', '-qb', 'lane')
  return cwd
}
const snapshot = (cwd) => ({
  head: git(cwd, 'rev-parse', 'HEAD'),
  status: git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
  entries: git(cwd, 'ls-files', '--stage', '-z'),
  bytes: ['a.txt', 'outside.txt'].map((name) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null)),
})
const committed = (cwd) => git(cwd, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD').split('\0').filter(Boolean).sort()
function conflictLane() {
  const cwd = laneRepo()
  writeFileSync(join(cwd, 'a.txt'), 'lane\n')
  writeFileSync(join(cwd, 'outside.txt'), 'lane\n')
  git(cwd, 'commit', '-qam', 'lane')
  git(cwd, 'checkout', '-q', 'main')
  writeFileSync(join(cwd, 'a.txt'), 'main\n')
  writeFileSync(join(cwd, 'outside.txt'), 'main\n')
  git(cwd, 'commit', '-qam', 'main')
  git(cwd, 'checkout', '-q', 'lane')
  return cwd
}

test('commitChanges commits deletions whether staged or not, and a rename only with both ends', async () => {
  const cwd = laneRepo({ 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n' })
  rmSync(join(cwd, 'a.txt'))
  git(cwd, 'rm', '-q', 'b.txt')
  git(cwd, 'mv', 'c.txt', 'd.txt')
  const before = snapshot(cwd)
  const half = await commitChanges({ cwd, files: ['a.txt', 'b.txt', 'd.txt'], subject: 'feat: half rename' })
  assert.equal(half.status, 'unmeasured')
  assert.equal(reasonOf(half), 'invalid-input')
  assert.deepEqual(snapshot(cwd), before)
  const whole = await commitChanges({ cwd, files: ['a.txt', 'b.txt', 'c.txt', 'd.txt'], subject: 'feat: whole' })
  assert.equal(whole.status, 'green', JSON.stringify(whole))
  assert.deepEqual(committed(cwd), ['a.txt', 'b.txt', 'c.txt', 'd.txt'])
  assert.equal(git(cwd, 'status', '--porcelain'), '')
})

test('commitChanges refuses an empty or unchanged scope without staging or committing', async () => {
  const cwd = laneRepo()
  const calls = []
  const run = through((spec) => { calls.push(spec) })
  writeFileSync(join(cwd, 'outside.txt'), 'changed\n')
  for (const files of [[], ['never-created.txt'], ['a.txt']]) {
    const result = await commitChanges({ cwd, files, subject: 'feat: nothing' }, { run })
    assert.equal(result.status, 'red')
    assert.equal(reasonOf(result), 'nothing-to-commit')
  }
  assert.ok(!calls.some((spec) => has(spec, 'add') || has(spec, 'commit')))
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), '')
})

test('commitChanges refuses invalid input as unmeasured without running anything', async () => {
  const cwd = laneRepo()
  mkdirSync(join(cwd, 'dir'))
  writeFileSync(join(cwd, 'dir/f.txt'), 'x\n')
  const calls = []
  const run = async (spec) => { calls.push(spec); return FAKE_OK() }
  const base = { cwd, files: ['a.txt'], subject: 'feat: x' }
  const cases = [
    { cwd: '' }, { cwd: 5 }, { files: 'a.txt' }, { files: [1] }, { files: ['/etc/passwd'] }, { files: ['../x'] }, { files: ['.git/config'] }, { files: ['dir/'] }, { files: ['a\\b'] },
    { files: ['dir'] }, { subject: '' }, { subject: 'a\nb' }, { subject: 5 }, { body: 5 }, { closes: ['1'] }, { closes: [0] }, { closes: [1.5] }, { closes: 'x' }, { refs: [-1] },
    { timeoutMs: 0 }, { timeoutMs: 'x' },
  ]
  for (const patch of cases) {
    const result = await commitChanges({ ...base, ...patch }, { run })
    assert.equal(result.status, 'unmeasured', JSON.stringify(patch))
    assert.equal(reasonOf(result), 'invalid-input', JSON.stringify(patch))
  }
  assert.equal((await commitChanges()).reason, 'invalid-input')
  assert.equal((await commitChanges(null, null)).status, 'unmeasured')
  assert.equal(calls.length, 0)
})

test('commitChanges refuses a checkout with a merge, lock or unmerged state in progress and changes nothing', async () => {
  for (const marker of ['MERGE_HEAD', 'index.lock', 'CHERRY_PICK_HEAD']) {
    const cwd = laneRepo()
    writeFileSync(join(cwd, 'a.txt'), 'changed\n')
    const before = snapshot(cwd)
    writeFileSync(join(cwd, '.git', marker), `${git(cwd, 'rev-parse', 'HEAD').trim()}\n`)
    const result = await commitChanges({ cwd, files: ['a.txt'], subject: 'feat: x' })
    assert.equal(result.status, 'red', marker)
    assert.equal(reasonOf(result), 'dirty-worktree')
    assert.deepEqual(snapshot(cwd), before)
  }
  const cwd = conflictLane()
  assert.throws(() => git(cwd, 'merge', 'main'))
  const ordinary = Array.from({ length: 40 }, (_, i) => `0-${String(i).padStart(2, '0')}.txt`)
  for (const path of ordinary) writeFileSync(join(cwd, path), 'ordinary\n')
  git(cwd, 'add', '--', ...ordinary)
  const before = snapshot(cwd)
  const result = await commitChanges({ cwd, files: ['a.txt'], subject: 'feat: x' })
  assert.equal(reasonOf(result), 'dirty-worktree')
  assert.deepEqual(result.paths, ['a.txt', 'outside.txt', ...ordinary.slice(0, 38)])
  assert.deepEqual(snapshot(cwd), before)
})

test('commitChanges restores HEAD, index and tree when staging or the commit fails after taking effect', async () => {
  for (const word of ['add', 'commit']) {
    const cwd = laneRepo()
    writeFileSync(join(cwd, 'a.txt'), 'change\n')
    writeFileSync(join(cwd, 'outside.txt'), 'staged\n')
    writeFileSync(join(cwd, 'fresh.txt'), 'new\n')
    git(cwd, 'add', 'outside.txt')
    const before = snapshot(cwd)
    let attempted = 0
    const run = through(async (spec) => {
      if (!has(spec, word)) return undefined
      attempted++
      await runSuite(spec)
      return FAKE_BAD
    })
    const result = await commitChanges({ cwd, files: ['a.txt', 'fresh.txt'], subject: 'feat: fails' }, { run })
    assert.equal(attempted, 1, word)
    assert.equal(result.status, 'red', word)
    assert.equal(reasonOf(result), 'commit-failed')
    assert.deepEqual(snapshot(cwd), before, word)
  }
})

test('commitChanges never claims a restore it could not prove', async () => {
  const cwd = laneRepo()
  writeFileSync(join(cwd, 'a.txt'), 'change\n')
  const run = through(async (spec) => {
    if (has(spec, 'update-ref')) return FAKE_BAD
    if (!has(spec, 'commit')) return undefined
    await runSuite(spec)
    return FAKE_BAD
  })
  const result = await commitChanges({ cwd, files: ['a.txt'], subject: 'feat: fails' }, { run })
  assert.equal(result.status, 'unmeasured')
  assert.equal(reasonOf(result), 'cleanup-unproven')
  assert.ok(result.problems.length > 0)
})

test('commitChanges and rebaseBranch turn every runner failure into an unmeasured result', async () => {
  const cwd = laneRepo()
  const runners = [
    ['runner-threw', async () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }) }],
    ['runner-threw', async () => undefined],
    ['runner-threw', async () => ({ ...FAKE_OK(), code: 1 })],
    ['runner-threw', async () => ({ ...FAKE_OK(), stdout: null })],
    ['spawn-error', async () => FAKE_UNMEASURED('spawn-error')],
    ['signal', async () => FAKE_UNMEASURED('signal')],
    ['timeout', async () => FAKE_UNMEASURED('timeout')],
  ]
  for (const [reason, run] of runners) {
    for (const result of [await commitChanges({ cwd, files: ['a.txt'], subject: 'feat: x' }, { run }), await rebaseBranch({ cwd, base: 'main' }, { run })]) {
      assert.equal(result.status, 'unmeasured', reason)
      assert.equal(reasonOf(result), reason)
    }
  }
})

// MUTATION: skip the regenerate run and gen.txt keeps the base copy.
test('rebaseBranch resolves conflicts only in declared generated paths with the base copy, completes the rebase, regenerates and commits the result on the lane tip', async () => {
  for (const twice of [false, true]) {
    const cwd = laneRepo({ 'gen.txt': 'generated:base\n', 'src.txt': 'base\n' })
    writeFileSync(join(cwd, 'src.txt'), 'lane\n')
    writeFileSync(join(cwd, 'gen.txt'), 'generated:lane\n')
    git(cwd, 'commit', '-qam', 'lane')
    if (twice) { writeFileSync(join(cwd, 'gen.txt'), 'generated:lane again\n'); git(cwd, 'commit', '-qam', 'generated again') }
    git(cwd, 'checkout', '-q', 'main')
    writeFileSync(join(cwd, 'gen.txt'), 'generated:main\n')
    git(cwd, 'commit', '-qam', 'main')
    const onto = git(cwd, 'rev-parse', 'HEAD').trim()
    git(cwd, 'checkout', '-q', 'lane')
    const generated = { paths: ['gen.txt'], command: process.execPath, args: ['-e', "const fs=require('fs'); if(fs.readFileSync('gen.txt','utf8')!=='generated:main\\n') process.exit(3); fs.writeFileSync('gen.txt','generated:'+fs.readFileSync('src.txt','utf8'))"] }
    const result = await rebaseBranch({ cwd, base: 'main', generated })
    assert.equal(result.status, 'green', JSON.stringify(result))
    assert.equal(result.onto, onto)
    assert.deepEqual(result.regenerated.paths, ['gen.txt'])
    assert.equal(git(cwd, 'rev-parse', 'HEAD^').trim(), onto)
    assert.equal(readFileSync(join(cwd, 'gen.txt'), 'utf8'), 'generated:lane\n')
    assert.equal(readFileSync(join(cwd, 'src.txt'), 'utf8'), 'lane\n')
    assert.equal(git(cwd, 'status', '--porcelain'), '')
    assert.equal(existsSync(join(cwd, '.git', 'rebase-merge')), false)
  }
  const cwd = laneRepo({ 'gen.txt': 'base\n' })
  writeFileSync(join(cwd, 'gen.txt'), 'lane\n')
  git(cwd, 'commit', '-qam', 'lane only generated')
  git(cwd, 'checkout', '-q', 'main')
  writeFileSync(join(cwd, 'gen.txt'), 'main\n')
  git(cwd, 'commit', '-qam', 'main')
  const onto = git(cwd, 'rev-parse', 'HEAD').trim()
  git(cwd, 'checkout', '-q', 'lane')
  const result = await rebaseBranch({ cwd, base: 'main', generated: { paths: ['gen.txt'], command: process.execPath, args: ['-e', "require('fs').writeFileSync('gen.txt','rebuilt\\n')"] } })
  assert.equal(result.status, 'green', JSON.stringify(result))
  assert.equal(git(cwd, 'rev-parse', 'HEAD^').trim(), onto)
  assert.equal(git(cwd, 'log', '-1', '--format=%s').trim(), 'lane only generated')
  assert.equal(readFileSync(join(cwd, 'gen.txt'), 'utf8'), 'rebuilt\n')
})

// MUTATION: change every declared conflict to some and the mixed conflict runs the command.
test('rebaseBranch with a generated declaration stops rebase-conflict on an undeclared conflict, a failed regenerate or leftover conflict markers, names which, and leaves the checkout as found', async () => {
  for (const mode of ['undeclared-path', 'undeclared-change', 'regenerate-failed', 'conflict-markers', 'timeout', 'spawn-error', 'signal', 'cleanup-unproven']) {
    const cwd = laneRepo({ 'gen.txt': 'base\n', 'outside.txt': 'base\n' })
    writeFileSync(join(cwd, 'gen.txt'), 'lane\n')
    if (mode === 'undeclared-path') writeFileSync(join(cwd, 'outside.txt'), 'lane\n')
    git(cwd, 'commit', '-qam', 'lane')
    git(cwd, 'checkout', '-q', 'main')
    writeFileSync(join(cwd, 'gen.txt'), 'main\n')
    if (mode === 'undeclared-path') writeFileSync(join(cwd, 'outside.txt'), 'main\n')
    git(cwd, 'commit', '-qam', 'main')
    git(cwd, 'checkout', '-q', 'lane')
    const before = snapshot(cwd), bytes = readFileSync(join(cwd, 'gen.txt'), 'utf8')
    const source = ['undeclared-path', 'undeclared-change'].includes(mode) ? "require('fs').writeFileSync('sentinel','x')" : mode === 'regenerate-failed' ? 'process.exit(1)' : "require('fs').writeFileSync('gen.txt','<<<<<<< ours\\n')"
    const unknown = ['timeout', 'spawn-error', 'signal', 'cleanup-unproven'].includes(mode)
    const run = through((spec) => unknown && spec.command === process.execPath ? FAKE_UNMEASURED(mode) : undefined)
    const result = await rebaseBranch({ cwd, base: 'main', generated: { paths: ['gen.txt'], command: process.execPath, args: ['-e', source] } }, { run })
    assert.equal(result.status, unknown ? 'unmeasured' : 'red', JSON.stringify(result))
    assert.equal(result.reason, unknown ? mode : 'rebase-conflict', JSON.stringify(result))
    if (!unknown) assert.equal(result.regenerate, mode === 'undeclared-change' ? 'undeclared-path' : mode)
    if (mode === 'undeclared-path') assert.deepEqual(result.conflicts.sort(), ['gen.txt', 'outside.txt'])
    if (mode === 'regenerate-failed') assert.equal(result.cause, 'exit-nonzero')
    assert.deepEqual(snapshot(cwd), before)
    assert.equal(readFileSync(join(cwd, 'gen.txt'), 'utf8'), bytes)
    assert.equal(existsSync(join(cwd, 'sentinel')), false)
  }
  const calls = []
  const invalid = await rebaseBranch({ cwd: '/unused', base: 'main', generated: { paths: ['../bad'], command: 'make', args: [] } }, { run: (spec) => { calls.push(spec) } })
  assert.equal(invalid.reason, 'invalid-input')
  assert.equal(invalid.status, 'unmeasured')
  assert.deepEqual(calls, [])
})

// MUTATION: run the regenerate command in the checkout instead of the scratch worktree.
test('rebaseBranch runs the regenerate command in a scratch worktree, so ignored files in the checkout survive a green or failed regenerate and are never committed', async () => {
  for (const mode of ['green', 'failed', 'collision', 'truncated-list']) {
    const cwd = laneRepo({ 'gen.txt': 'base\n', '.gitignore': '*.log\n' })
    writeFileSync(join(cwd, 'gen.txt'), 'lane\n')
    git(cwd, 'commit', '-qam', 'lane')
    git(cwd, 'checkout', '-q', 'main')
    writeFileSync(join(cwd, 'gen.txt'), 'main\n')
    git(cwd, 'commit', '-qam', 'main')
    git(cwd, 'checkout', '-q', 'lane')
    const ignored = mode === 'collision' ? 'out.log' : 'keep.log'
    writeFileSync(join(cwd, ignored), 'mine\n')
    const before = snapshot(cwd)
    const source = mode === 'collision'
      ? "const fs=require('fs'); fs.writeFileSync('.gitignore',''); fs.writeFileSync('out.log','theirs'); fs.writeFileSync('gen.txt','rebuilt\\n')"
      : `const fs=require('fs'); fs.writeFileSync('keep.log','theirs'); ${mode === 'failed' ? 'process.exit(1)' : "fs.writeFileSync('gen.txt','rebuilt\\n')"}`
    const paths = mode === 'collision' ? ['gen.txt', '.gitignore', 'out.log'] : ['gen.txt']
    const registrations = git(cwd, 'worktree', 'list', '--porcelain', '-z')
    const truncated = `${registrations.split('\0', 1)[0]}\0`
    const list = ['worktree', 'list', '--porcelain', '-z']
    const run = through((spec) => mode === 'truncated-list' && spec.command === 'git' && spec.args.join(' ') === list.join(' ') ? FAKE_OK(truncated) : undefined)
    const result = await rebaseBranch({ cwd, base: 'main', generated: { paths, command: process.execPath, args: ['-e', source] } }, { run })
    assert.equal(result.status, mode === 'green' ? 'green' : mode === 'truncated-list' ? 'unmeasured' : 'red', JSON.stringify(result))
    if (mode === 'green') {
      assert.ok(!git(cwd, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes('keep.log'))
      assert.equal(readFileSync(join(cwd, 'gen.txt'), 'utf8'), 'rebuilt\n')
    } else if (mode === 'truncated-list') {
      assert.equal(result.reason, 'cleanup-unproven')
      assert.deepEqual(snapshot(cwd), before)
      assert.equal(git(cwd, 'worktree', 'list', '--porcelain', '-z'), registrations)

      const controller = new AbortController(), calls = []
      let root, worked = false
      try {
        const proof = await withBaseWorktree({ cwd, base: 'HEAD', signal: controller.signal, runCommand: (spec) => {
          calls.push(spec)
          if (spec.args.includes('add')) {
            root = spec.args.at(-2)
            mkdirSync(root)
            writeFileSync(join(root, '.git'), '')
            controller.abort()
            return FAKE_BAD
          }
          return FAKE_OK(truncated)
        } }, () => { worked = true })
        assert.equal(calls.length, 2)
        assert.equal(calls[0].signal, undefined)
        assert.deepEqual(calls[1].args, list)
        assert.equal(calls[1].signal, undefined)
        assert.equal(worked, false)
        assert.deepEqual(proof, {
          status: 'unmeasured', reason: 'cleanup-unproven', kept: root,
          detail: 'worktree registration could not be measured', cause: 'exit-nonzero',
        })
        assert.ok(existsSync(root))
      } finally { if (root) rmSync(dirname(root), { recursive: true, force: true }) }
    } else {
      assert.equal(result.reason, mode === 'failed' ? 'rebase-conflict' : 'dirty-worktree')
      if (mode === 'failed') assert.equal(result.regenerate, 'regenerate-failed')
      else assert.deepEqual(result.paths, ['out.log'])
      assert.deepEqual(snapshot(cwd), before)
    }
    assert.equal(readFileSync(join(cwd, ignored), 'utf8'), 'mine\n')
    assert.equal(git(cwd, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
  }
  const cwd = laneRepo({ '.gitignore': '*.log\n' })
  git(cwd, 'checkout', '-q', 'main')
  mkdirSync(join(cwd, 'generated'))
  writeFileSync(join(cwd, 'generated/gen.txt'), 'base\n')
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'generated base')
  git(cwd, 'checkout', '-q', 'lane')
  git(cwd, 'merge', '--ff-only', 'main')
  writeFileSync(join(cwd, 'generated/gen.txt'), 'lane\n')
  git(cwd, 'commit', '-qam', 'lane')
  git(cwd, 'checkout', '-q', 'main')
  writeFileSync(join(cwd, 'generated/gen.txt'), 'main\n')
  git(cwd, 'commit', '-qam', 'main')
  git(cwd, 'checkout', '-q', 'lane')
  const source = "const fs=require('fs'), {execFileSync}=require('child_process'); fs.renameSync('generated/gen.txt','generated/out.log'); execFileSync('git',['add','-f','-A'])"
  const result = await rebaseBranch({ cwd, base: 'main', generated: { paths: ['generated/'], command: process.execPath, args: ['-e', source] } })
  assert.equal(result.status, 'green', JSON.stringify(result))
  assert.ok(!git(cwd, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes('generated/out.log'))
  assert.equal(existsSync(join(cwd, 'generated/out.log')), false)
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
})

test('rebaseBranch refuses a dirty or busy checkout without starting a rebase', async () => {
  const calls = []
  const run = through((spec) => { calls.push(spec) })
  const cases = [
    [['untracked.txt'], (cwd) => writeFileSync(join(cwd, 'untracked.txt'), 'x\n')],
    [['a.txt'], (cwd) => writeFileSync(join(cwd, 'a.txt'), 'edited\n')],
    [['a.txt'], (cwd) => { writeFileSync(join(cwd, 'a.txt'), 'edited\n'); git(cwd, 'add', 'a.txt') }],
    [[], (cwd) => mkdirSync(join(cwd, '.git', 'rebase-merge'))],
    [[], (cwd) => writeFileSync(join(cwd, '.git', 'index.lock'), '')],
    [[], (cwd) => writeFileSync(join(cwd, '.git', 'MERGE_HEAD'), `${git(cwd, 'rev-parse', 'HEAD').trim()}\n`)],
  ]
  for (const [paths, arrange] of cases) {
    const cwd = laneRepo()
    arrange(cwd)
    const before = snapshot(cwd)
    const result = await rebaseBranch({ cwd, base: 'main' }, { run })
    assert.equal(result.status, 'red')
    assert.equal(reasonOf(result), 'dirty-worktree')
    assert.deepEqual(result.paths, paths)
    assert.deepEqual(snapshot(cwd), before)
  }
  assert.ok(!calls.some((spec) => has(spec, 'rebase')))
})

test('rebaseBranch reports an ordinary rebase failure as red rebase-failed with nothing changed', async () => {
  const cwd = laneRepo()
  const before = snapshot(cwd)
  const result = await rebaseBranch({ cwd, base: 'no-such-branch' })
  assert.equal(result.status, 'red')
  assert.equal(reasonOf(result), 'rebase-failed')
  assert.equal(result.conflicts, undefined)
  assert.deepEqual(snapshot(cwd), before)
})

test('rebaseBranch rejects bases that could be read as options or are not ref names', async () => {
  const cwd = laneRepo()
  const calls = []
  const run = through((spec) => { calls.push(spec) })
  for (const base of ['', '-x', '--onto', 'a b', 'a..b', 'a\nb', 5, undefined]) {
    const result = await rebaseBranch({ cwd, base }, { run })
    assert.equal(result.status, 'unmeasured', String(base))
    assert.equal(reasonOf(result), 'invalid-input')
  }
  assert.ok(!calls.some((spec) => has(spec, 'rebase')))
})

test('rebaseBranch cleans up before reporting a stopped or interrupted rebase as unmeasured', async () => {
  for (const reason of ['signal', 'timeout']) {
    const cwd = conflictLane()
    const before = snapshot(cwd)
    const run = through(async (spec) => {
      if (!has(spec, 'rebase') || has(spec, '--abort')) return undefined
      await runSuite(spec)
      return FAKE_UNMEASURED(reason)
    })
    const result = await rebaseBranch({ cwd, base: 'main' }, { run })
    assert.equal(result.status, 'unmeasured', reason)
    assert.equal(reasonOf(result), reason)
    assert.deepEqual(snapshot(cwd), before)
  }
  const cwd = laneRepo()
  const thrown = await rebaseBranch({ cwd, base: 'main' }, { run: through((spec) => { if (has(spec, 'rebase')) throw new Error('boom') }) })
  assert.equal(reasonOf(thrown), 'runner-threw')
})

test('rebaseBranch never credits a cleanup whose abort or restoration probe failed', async () => {
  const aborted = conflictLane()
  const abortFails = through((spec) => (has(spec, '--abort') ? FAKE_BAD : undefined))
  const stuck = await rebaseBranch({ cwd: aborted, base: 'main' }, { run: abortFails })
  assert.equal(stuck.status, 'unmeasured')
  assert.equal(reasonOf(stuck), 'cleanup-unproven')
  assert.equal(existsSync(join(aborted, '.git', 'rebase-merge')), true)

  const probed = conflictLane()
  let abortSeen = false
  const probeFails = through(async (spec) => {
    if (has(spec, '--abort')) { abortSeen = true; return undefined }
    return abortSeen && has(spec, 'ls-files') ? FAKE_BAD : undefined
  })
  const unproven = await rebaseBranch({ cwd: probed, base: 'main' }, { run: probeFails })
  assert.equal(unproven.status, 'unmeasured')
  assert.equal(reasonOf(unproven), 'cleanup-unproven')
})

const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const prRecord = (number, extra = {}) => ({ number, url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', headRefName: 'lane', baseRefName: 'main', isCrossRepository: false, body: 'by hand', ...extra })
const publishSpec = { cwd: process.cwd(), branch: 'lane', base: 'main', title: 'feat: publish', body: 'Fixes #91; issue #92 stays open.', closes: [91], refs: [92] }

// A scripted git remote and gh. `push` and `create` say whether the effect lands and what the command reports; `list` and `lsRemote` override a readback by call number.
function fakeRemote({ remote = OTHER_SHA, prs = [], push = 'lands', create = 'lands', edit = 'lands', view, list, lsRemote, api, head = SHA, branch = 'lane' } = {}) {
  const calls = []
  const state = { remote, prs: prs.map((pr) => ({ ...pr })), listed: 0, lsed: 0 }
  const run = async (spec) => {
    calls.push(spec)
    const { command, args } = spec
    if (command === 'git') {
      if (args[0] === 'rev-parse') return FAKE_OK(`${head}\n`)
      if (args[0] === 'symbolic-ref') return FAKE_OK(`${branch}\n`)
      if (args[0] === 'check-ref-format') return FAKE_OK()
      if (args[0] === 'push') {
        if (push.startsWith('lands')) state.remote = SHA
        return push.endsWith('fails') ? FAKE_BAD : FAKE_OK()
      }
      if (args[0] === 'ls-remote') return lsRemote?.(++state.lsed, state) ?? FAKE_OK(state.remote === '' ? '' : `${state.remote}\trefs/heads/lane\n`)
    }
    if (command === 'gh' && args[0] === 'api' && api) return api(args)
    if (command === 'gh' && args[1] === 'list') return list?.(++state.listed, state) ?? FAKE_OK(JSON.stringify(state.prs))
    if (command === 'gh' && args[1] === 'create') {
      if (create.startsWith('lands')) state.prs.push(prRecord(18, { body: args[args.indexOf('--body') + 1], title: args[args.indexOf('--title') + 1] }))
      return create.endsWith('fails') ? FAKE_BAD : FAKE_OK('https://github.com/o/r/pull/18\n')
    }
    if (command === 'gh' && args[1] === 'edit') {
      const pr = state.prs.find((item) => String(item.number) === args[2])
      assert.ok(pr)
      if (typeof edit === 'function') return edit(spec, pr)
      if (edit === 'lands') pr.body = args[args.indexOf('--body') + 1]
      if (edit === 'lands' && args.includes('--title')) pr.title = args[args.indexOf('--title') + 1]
      return FAKE_OK()
    }
    if (command === 'gh' && args[1] === 'view') {
      const pr = state.prs.find((item) => String(item.number) === args[2])
      assert.ok(pr)
      return view ? view(spec, pr) : FAKE_OK(JSON.stringify({ body: pr.body }))
    }
    throw new Error(`unexpected call ${JSON.stringify(spec)}`)
  }
  const count = (command, word) => calls.filter((spec) => spec.command === command && spec.args.includes(word)).length
  return { run, calls, state, count }
}

// MUTATION: disable the confirmedBody !== composedBody refusal.
test('RP2: reuse refuses failed or unconfirmed body updates', async () => {
  const cases = {
    failed: { edit: () => FAKE_BAD },
    timeout: { edit: () => FAKE_UNMEASURED('timeout') },
    thrown: { edit: () => { throw new Error('interrupted') } },
    malformed: { edit: () => undefined },
    dropped: { edit: 'drops' },
    viewFailed: { view: () => FAKE_BAD },
    viewTimeout: { view: () => FAKE_UNMEASURED('timeout') },
    invalidJson: { view: () => FAKE_OK('{') },
    missing: { view: () => FAKE_OK('{}') },
    nonString: { view: () => FAKE_OK('{"body":42}') },
    newline: { view: (_spec, pr) => FAKE_OK(JSON.stringify({ body: `${pr.body}\n` })) },
  }
  for (const [name, options] of Object.entries(cases)) {
    const f = fakeRemote({ prs: [prRecord(17, { body: 'stale' })], remote: SHA, ...options })
    const result = await openPullRequest(publishSpec, { run: f.run })
    assert.ok(['red', 'unmeasured'].includes(result.status), name)
    assert.ok(CHECK_REASONS.includes(reasonOf(result)), name)
    assert.equal(f.count('gh', 'edit'), 1, name)
    assert.equal(f.count('gh', 'create'), 0, name)
  }
})

test('a pull request form is written only where crew can prove it opened the PR and can hold the report', async () => {
  const prForm = { lane: 'lane', title: 'Form title', text: 'f'.repeat(1_000) }
  const spec = { ...publishSpec, body: 'r'.repeat(65_000), prForm }
  const edits = (f) => f.calls.filter(({ args }) => args[1] === 'edit').map(({ args }) => args.at(-1))
  const posts = (f) => f.calls.filter(({ args }) => args.includes('--method'))

  // A create that did not come back green lists someone else's PR: no edit, no comment.
  const theirs = fakeRemote({ create: 'drops-fails', list: (n, state) => {
    if (n === 1) return
    state.prs = [prRecord(18, { body: 'by hand' })]
  } })
  const uncertain = await openPullRequest({ ...spec, body: 'report' }, { run: theirs.run })
  assert.deepEqual([uncertain.status, uncertain.owned, edits(theirs).length, posts(theirs).length], ['green', undefined, 0, 0])

  // A body that was not listed is unknown, not unstamped, with or without the template.
  for (const input of [spec, publishSpec]) {
    const unread = fakeRemote({ prs: [prRecord(17, { body: undefined })] })
    assert.equal(reasonOf(await openPullRequest(input, { run: unread.run })), 'pr-unmeasured')
    assert.equal(edits(unread).length + unread.count('git', 'push'), 0)
  }

  const stamp = '<!-- crew:pr-form lane -->', otherStamp = '<!-- crew:pr-form other -->'
  const publish = async (input, { earlier = false, body = stamp, comments = [], ...options } = {}) => {
    const f = fakeRemote({ prs: earlier ? [prRecord(17, { body, title: 'Form title' })] : [], remote: earlier ? SHA : OTHER_SHA, api: (args) => {
      if (!args.includes('--method')) return FAKE_OK(JSON.stringify([comments]))
      const text = args.at(-1).slice('body='.length)
      if (args.includes('POST')) comments.push({ id: 1, body: text })
      else comments.find(({ id }) => args.at(-3).endsWith(`/${id}`)).body = text
      return FAKE_OK()
    }, ...options })
    const result = await openPullRequest(input, { run: f.run })
    return { f, result, comments, pr: f.state.prs[0] }
  }
  const unusable = () => [{ id: 'x', body: '<!-- crew:lane-report lane -->\nold' }]

  // Too long together: the report body first, then the comment, then the form and its title in one edit.
  for (const earlier of [false, true]) {
    const { result, pr, comments } = await publish(spec, { earlier })
    assert.deepEqual([result.status, result.owned, pr.title, pr.body], ['green', true, prForm.title, `${prForm.text}\n\n${stamp}`])
    assert.ok(comments[0].body.includes(spec.body))

    // A failed comment leaves the report under today's title.
    const failed = await publish(spec, { earlier, comments: unusable() })
    assert.deepEqual([failed.result.status, failed.pr.title, posts(failed.f).length], ['green', publishSpec.title, 0])
    assert.ok([...failed.pr.body].length <= 65_536 && failed.pr.body.includes(spec.body) && failed.pr.body.includes(`the report comment could not be confirmed. ${stamp}`))
  }

  // The last edit is the only write of a split form, so a failed or dropped one is not green.
  for (const edit of [() => FAKE_BAD, () => FAKE_OK()]) {
    const { result, pr } = await publish(spec, { edit })
    assert.deepEqual([reasonOf(result), pr.title], ['pr-unmeasured', publishSpec.title])
    assert.ok(pr.body.includes(spec.body) && !pr.body.includes(prForm.text))
  }

  // A form GitHub cannot hold leaves today's title and the line.
  const long = await publish({ ...spec, body: 'report', prForm: { ...prForm, text: 'f'.repeat(65_600) } }, { earlier: true })
  assert.deepEqual([long.result.status, long.pr.title], ['green', publishSpec.title])
  assert.ok(long.pr.body.startsWith('report') && long.pr.body.includes(`too long for GitHub. ${stamp}`))

  // With the template gone, an earlier form's stamp still brings today's title back.
  const today = { ...publishSpec, body: 'report' }
  const gone = await publish(today, { earlier: true })
  assert.deepEqual([gone.result.status, gone.result.owned, gone.pr.title, gone.pr.body.startsWith('report')], ['green', true, publishSpec.title, true])
  assert.ok(!Object.hasOwn(gone.result.pr, 'body'))

  // Another lane's stamp proves nothing: today's one body edit, with no title and no comment call.
  const foreign = await publish(today, { earlier: true, body: otherStamp })
  assert.deepEqual([foreign.result.status, foreign.result.owned, foreign.pr.title], ['green', undefined, 'Form title'])
  assert.deepEqual(foreign.f.calls.filter(({ command, args }) => command === 'gh' && !['list', 'view'].includes(args[1])).map(({ args }) => args),
    [['pr', 'edit', '17', '--body', foreign.pr.body]])

  // A quoted stamp of another lane does not hide this lane's own, and only this lane's comment is edited.
  const marked = (lane) => `<!-- crew:lane-report ${lane} -->\nold`
  const quoted = await publish(today, { earlier: true, body: `${otherStamp}\n${stamp}`, comments: [{ id: 1, body: marked('other') }, { id: 2, body: marked('lane') }] })
  assert.deepEqual([quoted.result.owned, quoted.pr.title], [true, publishSpec.title])
  assert.deepEqual(quoted.comments.map(({ body }) => body), [marked('other'), `<!-- crew:lane-report lane -->\n${quoted.pr.body}`])

  // An earlier PR of this lane that shows up only after the create fails is written like a reused one.
  const raced = { create: 'drops-fails', list: (n, state) => {
    if (n === 2) state.prs = [prRecord(17, { body: stamp, title: 'Form title' })]
  } }
  for (const fallback of [{ lane: 'lane', problem: 'Crew did not use it.' }, undefined]) {
    const { result, pr, comments } = await publish({ ...today, prForm: fallback }, { ...raced, comments: [{ id: 2, body: marked('lane') }] })
    assert.deepEqual([result.status, result.owned, result.reused, result.formShown, pr.title], ['green', true, true, true, publishSpec.title])
    const report = 'report\n\nCloses: #91\nRefs: #92'
    assert.ok(pr.body.startsWith(report))
    assert.deepEqual(comments, [{ id: 2, body: `<!-- crew:lane-report lane -->\n${report}` }])
  }
  assert.equal(reasonOf((await publish(today, { ...raced, edit: () => FAKE_BAD })).result), 'pr-unmeasured')

  // These fit in characters, but not together in the bytes one argument can hold.
  const wide = await publish({ ...spec, body: '界'.repeat(30_000), prForm: { ...prForm, text: '界'.repeat(15_000) } })
  assert.equal(wide.result.status, 'green')
  assert.ok(wide.f.calls.every(({ args }) => args.every((arg) => Buffer.byteLength(arg) < 131_072)))
  assert.equal(wide.pr.body, `${'界'.repeat(15_000)}\n\n${stamp}`)
})

test('openPullRequest stops before any PR when the push cannot be proven', async () => {
  const readbacks = {
    mismatch: [{ push: 'drops' }],
    denied: [{ lsRemote: (n) => (n === 1 ? undefined : FAKE_BAD) }],
    empty: [{ lsRemote: (n) => (n === 1 ? undefined : FAKE_OK('')) }],
    malformed: [{ lsRemote: (n) => (n === 1 ? undefined : FAKE_OK('garbage\n')) }],
    foreign: [{ lsRemote: (n) => (n === 1 ? undefined : FAKE_OK(`${SHA}\trefs/heads/other\n`)) }],
    twice: [{ lsRemote: (n) => (n === 1 ? undefined : FAKE_OK(`${SHA}\trefs/heads/lane\n${SHA}\trefs/heads/lane\n`)) }],
    pushFailsUnreadable: [{ push: 'fails', lsRemote: (n) => (n === 1 ? undefined : FAKE_UNMEASURED('timeout')) }],
  }
  for (const [name, [options]] of Object.entries(readbacks)) {
    const f = fakeRemote(options)
    const result = await openPullRequest(publishSpec, { run: f.run })
    assert.equal(result.status, 'unmeasured', name)
    assert.equal(reasonOf(result), 'push-unmeasured', name)
    assert.equal(f.count('gh', 'create'), 0, name)
  }
})

test('openPullRequest treats an unreadable, ambiguous or foreign PR list as unknown, not as no PR', async () => {
  const lists = {
    failed: () => FAKE_BAD,
    notJson: () => FAKE_OK('not json'),
    notArray: () => FAKE_OK('{"number":1}'),
    two: () => FAKE_OK(JSON.stringify([prRecord(1), prRecord(2)])),
    badNumber: () => FAKE_OK(JSON.stringify([prRecord(0)])),
    badUrl: () => FAKE_OK(JSON.stringify([prRecord(3, { url: 'http://github.com/o/r/pull/3' })])),
    noUrl: () => FAKE_OK(JSON.stringify([prRecord(3, { url: 5 })])),
    closed: () => FAKE_OK(JSON.stringify([prRecord(4, { state: 'CLOSED' })])),
    wrongHead: () => FAKE_OK(JSON.stringify([prRecord(5, { headRefName: 'other' })])),
    wrongBase: () => FAKE_OK(JSON.stringify([prRecord(6, { baseRefName: 'dev' })])),
    fork: () => FAKE_OK(JSON.stringify([prRecord(7, { isCrossRepository: true })])),
    forkUnknown: () => FAKE_OK(JSON.stringify([prRecord(8, { isCrossRepository: undefined })])),
    timeout: () => FAKE_UNMEASURED('timeout'),
  }
  for (const [name, list] of Object.entries(lists)) {
    const f = fakeRemote({ list })
    const result = await openPullRequest(publishSpec, { run: f.run })
    assert.equal(result.status, 'unmeasured', name)
    assert.equal(reasonOf(result), 'pr-unmeasured', name)
    assert.equal(f.count('gh', 'create') + f.count('git', 'push'), 0, name)
  }
})

test('openPullRequest reports a create it cannot confirm as unmeasured pr-unmeasured', async () => {
  const cases = {
    unrecorded: fakeRemote({ create: 'drops' }),
    okButAbsent: fakeRemote({ create: 'ok' }),
    readbackFailed: fakeRemote({ list: (n) => (n === 1 ? undefined : FAKE_BAD) }),
    readbackMalformed: fakeRemote({ list: (n) => (n === 1 ? undefined : FAKE_OK('not json')) }),
    readbackTwo: fakeRemote({ list: (n) => (n === 1 ? undefined : FAKE_OK(JSON.stringify([prRecord(18), prRecord(19)]))) }),
  }
  for (const [name, f] of Object.entries(cases)) {
    const result = await openPullRequest(publishSpec, { run: f.run })
    assert.equal(result.status, 'unmeasured', name)
    assert.equal(reasonOf(result), 'pr-unmeasured', name)
    assert.equal(f.count('gh', 'create'), 1, name)
  }
})

test('openPullRequest refuses invalid input and a branch that is not checked out without publishing anything', async () => {
  const cases = [
    { cwd: '' }, { branch: '' }, { branch: '-x' }, { branch: 'a b' }, { branch: 5 }, { base: '--head' }, { base: undefined }, { title: '' }, { title: 'a\nb' }, { body: 5 },
    { closes: [0] }, { refs: ['1'] }, { remote: '-o' }, { remote: 'a b' }, { remote: '' }, { timeoutMs: 0 },
  ]
  for (const patch of cases) {
    const f = fakeRemote()
    const result = await openPullRequest({ ...publishSpec, ...patch }, { run: f.run })
    assert.equal(result.status, 'unmeasured', JSON.stringify(patch))
    assert.equal(reasonOf(result), 'invalid-input', JSON.stringify(patch))
    assert.equal(f.count('gh', 'create') + f.count('git', 'push'), 0)
  }
  const elsewhere = fakeRemote({ branch: 'other' })
  assert.equal((await openPullRequest(publishSpec, { run: elsewhere.run })).reason, 'invalid-input')
  assert.equal(elsewhere.count('git', 'push'), 0)
  assert.equal((await openPullRequest()).reason, 'invalid-input')
})

test('openPullRequest turns runner failures and empty readbacks into unmeasured results, never a PR', async () => {
  const runners = {
    eperm: ['runner-threw', async () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }) }],
    enoent: ['spawn-error', async () => ({ ...FAKE_UNMEASURED('spawn-error'), error: { code: 'ENOENT', message: 'spawn gh ENOENT' } })],
    interrupted: ['signal', async () => FAKE_UNMEASURED('signal')],
    undefinedResult: ['runner-threw', async () => undefined],
  }
  for (const [name, [reason, run]] of Object.entries(runners)) {
    const result = await openPullRequest(publishSpec, { run })
    assert.equal(result.status, 'unmeasured', name)
    assert.notEqual(result.status, 'green')
    assert.equal(reasonOf(result), reason, name)
  }
  const emptyHead = fakeRemote({ head: '' })
  assert.equal((await openPullRequest(publishSpec, { run: emptyHead.run })).reason, 'invalid-remote-data')
  assert.equal(emptyHead.count('gh', 'create'), 0)
})

// MUTATION: drop the detached refusal and a rebase moves HEAD while the lane branch stays behind.
test('rebaseBranch refuses a detached HEAD without moving anything', async () => {
  const cwd = laneRepo({ 'a.txt': 'base\n' })
  git(cwd, 'checkout', '-q', '--detach')
  const before = snapshot(cwd)
  const result = await rebaseBranch({ cwd, base: 'main' })
  assert.equal(result.status, 'unmeasured')
  assert.equal(reasonOf(result), 'invalid-input')
  assert.deepEqual(snapshot(cwd), before)
})

// MUTATION: skip the reset and a rebase whose runner failed after git finished leaves the branch moved.
test('rebaseBranch puts the branch back when its runner reports failure after git finished', async () => {
  const cwd = laneRepo({ 'a.txt': 'base\n' })
  git(cwd, 'checkout', '-q', 'main')
  writeFileSync(join(cwd, 'b.txt'), 'main moved\n')
  git(cwd, 'add', 'b.txt')
  git(cwd, 'commit', '-qm', 'main moves')
  git(cwd, 'checkout', '-q', 'lane')
  writeFileSync(join(cwd, 'c.txt'), 'lane\n')
  git(cwd, 'add', 'c.txt')
  git(cwd, 'commit', '-qm', 'lane work')
  const before = snapshot(cwd)
  const run = through(async (spec) => {
    if (!(has(spec, 'rebase') && !spec.args.includes('--abort'))) return undefined
    await runSuite(spec)
    return FAKE_BAD
  })
  const result = await rebaseBranch({ cwd, base: 'main' }, { run })
  assert.notEqual(result.status, 'green')
  assert.deepEqual(snapshot(cwd), before)
})

// MUTATION: drop the branch-equals-base refusal and the step pushes straight to the base.
test('openPullRequest refuses a lane branch that is its own base before any push', async () => {
  const f = fakeRemote({ branch: 'main' })
  const result = await openPullRequest({ ...publishSpec, branch: 'main' }, { run: f.run })
  assert.equal(result.status, 'unmeasured')
  assert.equal(reasonOf(result), 'invalid-input')
  assert.equal(f.calls.length, 0)
})

test('rebaseBranch refuses an ignored directory collision beyond the expanded listing budget', async () => {
  const cwd = laneRepo({ 'a.txt': 'base\n', '.gitignore': 'cache/\n' })
  git(cwd, 'checkout', '-q', 'main')
  mkdirSync(join(cwd, 'cache/nested'), { recursive: true })
  writeFileSync(join(cwd, 'cache/nested/artifact-0.bin'), 'tracked base bytes\n')
  git(cwd, 'add', '-f', 'cache/nested/artifact-0.bin')
  git(cwd, 'commit', '-qm', 'base tracks nested cache file')
  git(cwd, 'checkout', '-q', 'lane')
  mkdirSync(join(cwd, 'cache/nested'), { recursive: true })
  const cache = Array.from({ length: 16 }, (_, i) => [`cache/nested/artifact-${i}.bin`, Buffer.from([i, 0, 255])])
  for (const [path, bytes] of cache) writeFileSync(join(cwd, path), bytes)
  const budget = 64
  const listing = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard']
  assert.ok(Buffer.byteLength(git(cwd, ...listing)) > budget)
  assert.ok(Buffer.byteLength(git(cwd, ...listing, '--directory')) <= budget)
  const before = snapshot(cwd)
  const calls = []
  const run = async (spec) => {
    calls.push(spec)
    const result = await runSuite(spec)
    return has(spec, '--ignored') && result.status === 'green' && Buffer.byteLength(result.stdout) > budget
      ? FAKE_UNMEASURED('output-limit') : result
  }
  const result = await rebaseBranch({ cwd, base: 'main' }, { run })
  assert.equal(result.status, 'red', JSON.stringify(result))
  assert.equal(reasonOf(result), 'dirty-worktree')
  assert.deepEqual(result.paths, ['cache/'])
  assert.ok(!calls.some((spec) => has(spec, 'rebase')))
  assert.deepEqual(snapshot(cwd), before)
  for (const [path, bytes] of cache) assert.deepEqual(readFileSync(join(cwd, path)), bytes)
})

test('rebaseBranch leaves ignored or base listing failures unmeasured without rebasing', async () => {
  const cwd = laneRepo()
  const before = snapshot(cwd)
  for (const command of ['ls-files', 'ls-tree']) {
    for (const failure of [FAKE_BAD, FAKE_UNMEASURED('output-limit')]) {
      const calls = []
      const run = through((spec) => {
        calls.push(spec)
        if (has(spec, command) && (command === 'ls-tree' || has(spec, '--ignored'))) return failure
      })
      const result = await rebaseBranch({ cwd, base: 'main' }, { run })
      assert.equal(result.status, 'unmeasured', command)
      assert.equal(reasonOf(result), 'rebase-failed')
      assert.equal(result.detail, 'ignored or base paths could not be listed')
      assert.ok(!calls.some((spec) => has(spec, 'rebase')))
      assert.deepEqual(snapshot(cwd), before)
    }
  }
})
