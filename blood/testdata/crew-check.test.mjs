// Under `node --test`: builds this tree's `crew` and runs `crew check` as a lane's seat would.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const onPath = [...(process.env.PATH || '').split(delimiter).filter(Boolean), join(homedir(), '.blood', 'bin')]
const blood = process.env.BLOOD_BIN || onPath.map((dir) => join(dir, 'blood')).find(existsSync) || 'blood'

const lines = (path) => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
const alive = (pid) => {
  try { process.kill(pid, 0) } catch { return false }
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return process.platform !== 'linux' }
}

test('Blood crew check runs only the requested lane check', { timeout: 600_000 }, (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'crew-check-')))
  const pids = join(scratch, 'pids')
  t.after(() => {
    for (const pid of lines(pids)) { try { process.kill(pid, 'SIGKILL') } catch {} }
    rmSync(scratch, { recursive: true, force: true })
  })
  const built = join(scratch, 'crew')
  const build = spawnSync(blood, ['build', 'crew.main', '-o', built], { cwd: source, encoding: 'utf8' })
  assert.equal(build.status, 0, `${build.error ?? ''}${build.stdout}${build.stderr}`)

  const script = (name, body) => {
    const path = join(scratch, name)
    writeFileSync(path, `import { appendFileSync, writeFileSync } from 'node:fs'\nimport { spawn } from 'node:child_process'\n${body}\n`)
    return path
  }
  const compiled = join(scratch, 'compiled')
  const ran = join(scratch, 'ran')
  const note = `appendFileSync(${JSON.stringify(compiled)}, JSON.stringify(process.argv.slice(2)) + '\\n')`
  const ok = script('ok.mjs', `${note}\nconsole.log('CHATTER')`)
  const bad = script('bad.mjs', `${note}\nconsole.log('a.ts(1,1): error KNOWN')\nprocess.exit(1)`)
  const slow = script('slow.mjs', `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
const loose = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n' + loose.pid + '\\n')
setInterval(() => {}, 1000)`)
  const buried = script('buried.mjs', `console.log('a.ts(1,1): error BURIED')\nconsole.log('progress\\n'.repeat(4000))\nprocess.exitCode = 1`)
  const noisy = script('noisy.mjs', `console.log('PREAMBLE')\nconsole.log('a.ts(1,1): error NOISY')\nconsole.log('  expected DETAIL')\nconsole.log('routine\\n'.repeat(400) + 'TRAILING')\nprocess.exitCode = 1`)
  // A worker in its own group that holds the output, and whose parent is gone when the limit passes.
  const orphan = script('orphan.mjs', `const loose = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' })
appendFileSync(${JSON.stringify(pids)}, loose.pid + '\\n')
loose.unref()
setTimeout(() => process.exit(0), 500)`)
  // A worker in the group that holds the output after the leader has exited.
  const holder = script('holder.mjs', `const held = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
appendFileSync(${JSON.stringify(pids)}, held.pid + '\\n')
held.unref()`)
  // A worker in the group with its own stdio, left by a compile that passes.
  const leaver = script('leaver.mjs', `const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
appendFileSync(${JSON.stringify(pids)}, left.pid + '\\n')
left.unref()`)
  const traced = script('traced.mjs', `console.log('Traceback (most recent call last):\\n  File "check.py", line 3, in <module>\\n    main()')
console.log('pkg.ConfigInvalid: missing key foo\\n  in section EXTRA')
console.log('routine\\n'.repeat(400))
process.exitCode = 1`)
  // A traceback whose exception line is ahead of more indented detail than an answer holds.
  const deepTrace = script('deep-trace.mjs', `console.log('Traceback (most recent call last):\\n  File "check.py", line 3, in <module>\\n    main()')
console.log('pkg.ConfigInvalid: missing key foo')
console.log('  detail line\\n'.repeat(2000))
process.exitCode = 1`)
  // A long exception line, then another failure with more detail than the end of an answer holds.
  const twice = script('twice.mjs', `console.log('Traceback (most recent call last):\\n  File "check.py", line 3, in <module>')
console.log('pkg.ConfigInvalid: ' + 'x'.repeat(7800))
console.log('error SECOND_FAILURE')
console.log('  detail line\\n'.repeat(1000))
process.exitCode = 1`)
  // A long failure line whose reason is at its end, then more detail than an answer holds.
  const longLine = script('long-line.mjs', `console.log('error: ' + 'x'.repeat(1100) + ' required key database.url is missing')
console.log('  detail line\\n'.repeat(2000))
process.exitCode = 1`)
  // Long failure lines, a short one after them, and one longer than all the room there is.
  const crowd = script('crowd.mjs', `for (let i = 0; i < 8; i++) console.log('error: START' + i + ' ' + 'é'.repeat(i === 7 ? 9000 : 1500) + ' END' + i)
console.log('error SHORT_ONE')
console.log('  detail line\\n'.repeat(2000))
process.exitCode = 1`)
  // More failure lines than the head of an answer holds.
  const many = script('many.mjs', `for (let i = 0; i < 500; i++) console.log('error: N' + i + ' ' + 'x'.repeat(200))
console.log('  detail line\\n'.repeat(2000))
process.exitCode = 1`)
  // One failure line more than the head holds, which the end of the answer still shows.
  const edge = script('edge.mjs', `const line = (i, size) => console.log(('error: N' + i + ' ').padEnd(size, 'x'))
line(0, 79)
console.log('  detail line\\n'.repeat(2000))
for (let i = 1; i < 99; i++) line(i, 79)
line(99, 71)
console.log('  detail\\n'.repeat(881))
process.exitCode = 1`)
  // A compile that puts a FIFO where the check's own journal goes.
  const journalled = script('journalled.mjs', `spawnSync('mkfifo', [process.env.CREW_TASK_DIR + '/crew-check.jsonl'])`)
  writeFileSync(journalled, `import { spawnSync } from 'node:child_process'\n${readFileSync(journalled, 'utf8')}`)
  // A compile that puts a FIFO where the named test was.
  const piped = script('piped.mjs', `const fifo = 'ignored/a.test.mjs'
rmSync(fifo)
spawnSync('mkfifo', [fifo])
console.log('a.ts(1,1): error KNOWN')
process.exitCode = 1`)
  writeFileSync(piped, `import { rmSync } from 'node:fs'\nimport { spawnSync } from 'node:child_process'\n${readFileSync(piped, 'utf8')}`)
  // A runner that leaves a FIFO where its report belongs.
  const blocker = script('blocker.mjs', `spawnSync('mkfifo', [process.argv[2]])`)
  writeFileSync(blocker, `import { spawnSync } from 'node:child_process'\n${readFileSync(blocker, 'utf8')}`)
  // A clean filter that, under the snapshot's `git status` alone, starts a detached worker and waits.
  const filter = script('filter.mjs', `const ps = (field, pid) => spawnSync('ps', ['-o', field + '=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
if ((ps('args', process.ppid) + ps('args', ps('ppid', process.ppid))).includes(' status ')) {
  const loose = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + loose.pid + '\\n')
  setInterval(() => {}, 1000)
} else process.stdin.pipe(process.stdout)`)
  writeFileSync(filter, `import { spawnSync } from 'node:child_process'\n${readFileSync(filter, 'utf8')}`)
  // A filter that leaves a zombie in Git's group, under a parent the sweep cannot find: its cleanup
  // cannot be proved.
  const zombie = join(scratch, 'zombie.py')
  writeFileSync(zombie, `import os, sys, time
group = os.getpgrp()
first = os.fork()
if first == 0:
    if os.fork(): os._exit(0)
    os.setpgid(0, 0)
    if os.fork() == 0:
        os.setpgid(0, group)
        os._exit(0)
    with open(${JSON.stringify(pids)}, 'a') as out: out.write(str(os.getpid()) + '\\n')
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2): os.dup2(null, fd)
    time.sleep(120)
    os._exit(0)
os.waitpid(first, 0)
time.sleep(120)
`)
  const runner = script('runner.mjs', `const [file, title, report] = process.argv.slice(2)
appendFileSync(${JSON.stringify(ran)}, JSON.stringify(title) + '\\n')
writeFileSync(report, '<testsuite><testcase name="' + title + '"/></testsuite>')`)

  let count = 0
  const lane = (project, changed = true) => {
    const root = join(scratch, `lane-${++count}`)
    const cwd = join(root, 'work')
    const task = join(root, 'task')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(task)
    const git = (...args) => {
      const out = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(out.status, 0, out.stderr)
      return out.stdout.trim()
    }
    const put = (name, text) => writeFileSync(join(cwd, name), text)
    git('init', '-q')
    put('a.ts', 'a\n')
    put('js.test.mjs', `import { test } from 'node:test'
import { appendFileSync, readFileSync } from 'node:fs'
const say = (name) => appendFileSync(${JSON.stringify(ran)}, JSON.stringify([name, readFileSync(${JSON.stringify(compiled)}, 'utf8') !== '']) + '\\n')
test('adds (a.b) [1]', () => say('one'))
test('other', () => say('two'))
`)
    put('x.py', '')
    put('helper.mjs', "import { test } from 'node:test'\ntest('works', () => {})\n")
    put('two.test.mjs', "import { test } from 'node:test'\nimport './helper.mjs'\ntest('works', () => {})\n")
    put('one.spec.txt', '')
    put('empty.test.mjs', "import { describe } from 'node:test'\ndescribe('group', () => {})\n")
    put('.gitignore', 'ignored/\n')
    // The helper's case is top level, as the suite that holds the matched case is.
    put('helper.cjs', "require('node:test')('works', () => {})\n")
    put('suite.test.cjs', "const { describe, it } = require('node:test')\ndescribe('works', () => { it('works', () => {}) })\nrequire('./helper.cjs')\n")
    put('inner.test.mjs', "import { describe, it } from 'node:test'\ndescribe('group', () => { it('inner', () => {}) })\n")
    // The helper's case is on line 1, and its title ends in the name of the file that imports it.
    put('line1.cjs', "require('node:test')('loads three.test.cjs', () => {})\n")
    put('three.test.cjs', "require('./line1.cjs'); require('node:test')('loads three.test.cjs', () => {})\n")
    git('add', '-A')
    git('commit', '-qm', 'base')
    writeFileSync(join(task, 'lean.json'), JSON.stringify({ id: 'alpha', cwd, taskDir: task, project: { suite: 'true', proof: [], ...project } }))
    if (changed) {
      put('a.ts', 'changed\n')
      put('new file.ts', 'new\n')
    }
    const env = { ...process.env, HOME: root, CREW_HOME: join(source, '..'), CREW_NO_NODE: '1', CREW_TASK_DIR: task, CREW_CHECK_BASE: git('rev-parse', 'HEAD') }
    const check = (args = [], more = {}) => {
      const out = spawnSync(built, ['check', ...args], { cwd, env: { ...env, ...more }, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' })
      return { status: out.status, said: `${out.stdout}${out.stderr}` }
    }
    const rows = () => lines(join(task, 'crew-check.jsonl'))
    return { cwd, task, check, rows, put, git }
  }
  const by = (compileCheck, more = {}) => ({ checksBy: 'crew', compileCheck, ...more })
  const clear = () => { rmSync(compiled, { force: true }); rmSync(ran, { force: true }) }

  // Green: the changed and new files are one argument each; the answer is short.
  const green = lane(by(`node ${ok} {files}`))
  assert.deepEqual(green.check(), { status: 0, said: 'crew check: green\n' })
  assert.deepEqual(lines(compiled), [['a.ts', 'new file.ts']])
  assert.deepEqual(green.rows().map((row) => [row.result, row.reused, typeof row.seconds]), [['green', false, 'number']])
  assert.equal(existsSync(join(green.task, 'journal.jsonl')), false)
  // Reused while nothing changes; a tracked edit and an edit of a new file each run it again.
  assert.deepEqual(green.check(), { status: 0, said: 'crew check: green (reused)\n' })
  assert.equal(lines(compiled).length, 1)
  assert.equal(green.rows().at(-1).reused, true)
  appendFileSync(join(green.cwd, 'a.ts'), 'more\n')
  assert.equal(green.check().said, 'crew check: green\n')
  appendFileSync(join(green.cwd, 'new file.ts'), 'more\n')
  assert.equal(green.check().said, 'crew check: green\n')
  assert.equal(lines(compiled).length, 3)

  // A conflict turn's base is the commit rebased onto: what it changed is not the lane's change.
  clear()
  const moved = lane(by(`node ${ok} {files}`))
  moved.put('x.py', 'upstream')
  moved.git('add', 'x.py')
  const onto = moved.git('commit-tree', moved.git('write-tree'), '-p', 'HEAD', '-m', 'upstream')
  moved.git('checkout', '-q', 'HEAD', '--', 'x.py')
  assert.equal(moved.check([], { CREW_CHECK_BASE: onto }).status, 0)
  assert.deepEqual(lines(compiled), [['a.ts', 'new file.ts']])

  clear()
  assert.equal(lane(by(`node ${ok} plain`)).check().status, 0)
  assert.deepEqual(lines(compiled), [['plain']])

  const red = lane(by(`node ${bad}`))
  const failed = red.check()
  assert.equal(failed.status, 1)
  assert.match(failed.said, /^crew check: red\n[\s\S]*error KNOWN/)
  assert.deepEqual(red.rows().map((row) => row.result), ['red'])

  // A diagnostic ahead of more output than an answer holds is not cut off.
  assert.match(lane(by(`node ${buried}`)).check().said, /error BURIED/)
  // A recognised failure comes with what follows it, without the routine output.
  const loud = lane(by(`node ${noisy}`)).check().said
  assert.match(loud, /error NOISY\n  expected DETAIL\n/)
  assert.doesNotMatch(loud, /PREAMBLE|TRAILING|routine/)
  assert.ok(loud.length < 500, loud)
  // A traceback keeps its exception line, which no mark names, and what goes on from it.
  const raised = lane(by(`node ${traced}`)).check().said
  assert.match(raised, /main\(\)\npkg\.ConfigInvalid: missing key foo\n  in section EXTRA\n/)
  assert.doesNotMatch(raised, /routine/)
  // A cut answer leads with the exception line of a traceback.
  const cut = lane(by(`node ${deepTrace}`)).check().said
  assert.match(cut, /^crew check: red\n[\s\S]*pkg\.ConfigInvalid: missing key foo\n/)
  assert.ok(Buffer.byteLength(cut) <= 16000 + 'crew check: red\n\n'.length, String(cut.length))
  const both = lane(by(`node ${twice}`)).check().said
  assert.match(both, /pkg\.ConfigInvalid: x{100}[\s\S]*error SECOND_FAILURE\n/)
  assert.ok(Buffer.byteLength(both) <= 16000 + 'crew check: red\n\n'.length, String(both.length))
  assert.match(lane(by(`node ${longLine}`)).check().said, /error: x{1100} required key database\.url is missing\n/)
  const crowded = lane(by(`node ${crowd}`)).check().said
  for (let i = 0; i < 8; i++) assert.match(crowded, new RegExp(`error: START${i} é+…é+ END${i}\n`))
  assert.match(crowded, /\nerror SHORT_ONE\n/)
  assert.ok(Buffer.byteLength(crowded) <= 16000 + 'crew check: red\n\n'.length, String(crowded.length))
  const counted = lane(by(`node ${many}`)).check().said
  const edged = lane(by(`node ${edge}`)).check().said
  for (let i = 0; i < 100; i++) assert.match(edged, new RegExp(`^error: N${i} x+$`, 'm'))
  assert.doesNotMatch(edged, /more failure lines/)
  const uncounted = Number(counted.match(/\((\d+) more failure lines left out\)\n/)[1])
  assert.equal(counted.match(/^error: N\d+ x+…x+$/gm).length + uncounted, 500)
  assert.ok(Buffer.byteLength(counted) <= 16000 + 'crew check: red\n\n'.length, String(counted.length))

  const over = lane(by(`node ${slow}`, { checkTimeoutMs: 4000 }))
  const late = over.check()
  assert.equal(late.status, 1, late.said)
  assert.match(late.said, /not measured[\s\S]*over the limit/)
  assert.equal(over.rows().at(-1).result, 'not-measured')
  const [leader, child, loose] = lines(pids)
  assert.ok(leader && child && loose, 'the fixture started')
  assert.deepEqual([alive(leader), alive(child), alive(loose)], [false, false, false])

  // A worker whose parent exited before the limit was recorded while it ran.
  rmSync(pids)
  const left = lane(by(`node ${orphan}`, { checkTimeoutMs: 4000 })).check()
  assert.match(left.said, /not measured[\s\S]*over the limit/)
  const [stray] = lines(pids)
  assert.ok(stray, 'the fixture started')
  assert.equal(alive(stray), false)

  // A worker in the group ends with it, though the leader has exited and holds the group's number.
  rmSync(pids)
  assert.match(lane(by(`node ${holder}`, { checkTimeoutMs: 4000 })).check().said, /not measured\nover the limit\n/)
  const [holding] = lines(pids)
  assert.ok(holding, 'the fixture started')
  assert.equal(alive(holding), false)
  // A command that passes keeps its exit code, and what it left in its group ends too.
  rmSync(pids)
  assert.deepEqual(lane(by(`node ${leaver}`)).check(), { status: 0, said: 'crew check: green\n' })
  const [remaining] = lines(pids)
  assert.ok(remaining, 'the fixture started')
  assert.equal(alive(remaining), false)

  // The snapshot's Git calls lose what left their group, too.
  const filtered = (command) => {
    const got = lane(by(`node ${ok}`, { checkTimeoutMs: 4000 }))
    got.git('config', 'filter.held.clean', command)
    // The request's own `git diff` would else refresh the index, and `git status` would not ask the filter.
    got.git('config', 'diff.autoRefreshIndex', 'false')
    writeFileSync(join(got.cwd, '.git', 'info', 'attributes'), 'x.py filter=held\n')
    // Its content is the same, so only the filter can tell Git that.
    got.put('x.py', '')
    utimesSync(join(got.cwd, 'x.py'), 1, 1)
    return got
  }
  clear()
  rmSync(pids)
  const held = filtered(`node ${filter}`)
  assert.match(held.check().said, /not measured[\s\S]*over the limit/)
  const [waiting, worker] = lines(pids)
  assert.ok(waiting && worker, 'the fixture started')
  assert.deepEqual([alive(waiting), alive(worker)], [false, false])
  assert.deepEqual(held.rows().map((row) => [row.result, row.key]), [['not-measured', '']])
  // A cut command whose cleanup is not proved still gets its row, which says both things.
  if (process.platform === 'linux') {
    rmSync(pids)
    const doubted = filtered(`python3 ${zombie}`)
    assert.match(doubted.check().said, /not measured\nover the limit; cleanup not proved/)
    assert.deepEqual(doubted.rows().map((row) => [row.result, row.key]), [['not-measured', '']])
    for (const pid of lines(pids)) process.kill(pid, 'SIGKILL')
    rmSync(pids)
  }

  // `{files}` gets files alone: not the directory that took one's place, never a link, and it cannot be the program.
  clear()
  const swapped = lane(by(`node ${ok} {files}`), false)
  rmSync(join(swapped.cwd, 'x.py'))
  mkdirSync(join(swapped.cwd, 'x.py'))
  swapped.put('x.py/in.ts', 'in\n')
  assert.equal(swapped.check().status, 0)
  assert.deepEqual(lines(compiled), [['x.py/in.ts']])
  symlinkSync(ok, join(swapped.cwd, 'out.ts'))
  assert.match(swapped.check().said, /symbolic link/)
  assert.match(lane(by('{files}')).check().said, /no compileCheck command/)
  assert.match(lane(by(`node ${ok} --inputs={files}`)).check().said, /no compileCheck command/)
  assert.equal(lines(compiled).length, 1)
  // A changed nested repository is no file to compile, and nothing was deleted.
  const inner = lane(by(`node ${ok} {files}`), false)
  inner.git('init', '-q', 'sub')
  inner.put('sub/in.ts', 'in\n')
  const omitted = inner.check()
  assert.equal(omitted.status, 1, omitted.said)
  assert.match(omitted.said, /sub\/?: a nested repository or submodule/)
  assert.doesNotMatch(omitted.said, /deleted/)
  assert.equal(lines(compiled).length, 1)

  // Nothing is run, and no Node crew is asked.
  clear()
  for (const [what, got, why] of [
    ['no compile command', lane({ checksBy: 'crew' }).check(), /no compileCheck command/],
    ['no change', lane(by(`node ${ok}`), false).check(), /no file differs/],
    ['unknown form', lane(by(`node ${ok}`)).check(['--all']), /usage: crew check/],
    ['unset', lane({ compileCheck: `node ${ok}` }).check(), /does not set checksBy/],
    ['model', lane(by(`node ${ok}`, { checksBy: 'model' })).check(), /does not set checksBy/],
    ['no task folder', lane(by(`node ${ok}`)).check([], { CREW_TASK_DIR: '' }), /not in a lane seat/],
  ]) {
    assert.notEqual(got.status, 0, what)
    assert.match(got.said, why, what)
  }
  assert.deepEqual(lines(compiled), [])

  // One named test, after the compile, under Node's own runner.
  const named = lane(by(`node ${ok}`))
  const title = 'adds (a.b) [1]'
  assert.deepEqual(named.check(['--test', 'js.test.mjs', title]), { status: 0, said: 'crew check: green\n' })
  assert.deepEqual(lines(ran), [['one', true]])
  assert.equal(named.check(['--test', 'js.test.mjs', 'other']).said, 'crew check: green\n')
  assert.deepEqual(lines(ran), [['one', true], ['two', true]])
  for (const [file, name, why] of [
    ['js.test.mjs', 'adds (aXb) [1]', /matched 0 tests/],
    ['missing.test.mjs', title, /not a regular file/],
    ['x.py', title, /no test runner takes x\.py/],
    // A suite with no case in it ran no test.
    ['empty.test.mjs', 'group', /matched 0 tests/],
    // A top-level case from an import is no parent of the one in the suite.
    ['suite.test.cjs', 'works', /ran other tests too/],
    ['../work/js.test.mjs', title, /not a regular file/],
  ]) {
    const got = named.check(['--test', file, name])
    assert.equal(got.status, 1, file)
    assert.match(got.said, why, file)
    assert.doesNotMatch(got.said, /green/, file)
  }
  assert.equal(lines(ran).length, 2)
  // A test of the same title that an import registered is a second test, not part of the file's.
  assert.match(named.check(['--test', 'two.test.mjs', 'works']).said, /ran other tests too/)
  assert.match(named.check(['--test', 'three.test.cjs', 'loads three.test.cjs']).said, /ran other tests too/)
  // A named test the snapshot does not list is run again.
  mkdirSync(join(named.cwd, 'ignored'))
  named.put('ignored/a.test.mjs', "import { test } from 'node:test'\ntest('held', () => {})\n")
  assert.equal(named.check(['--test', 'ignored/a.test.mjs', 'held']).said, 'crew check: green\n')
  named.put('ignored/a.test.mjs', "import { test } from 'node:test'\ntest('held', () => { throw new Error('EDITED') })\n")
  assert.match(named.check(['--test', 'ignored/a.test.mjs', 'held']).said, /^crew check: red\n[\s\S]*EDITED/)
  // One case in a suite is one case.
  assert.equal(named.check(['--test', 'inner.test.mjs', 'inner']).said, 'crew check: green\n')
  // A test in a nested repository is reused while it is unchanged.
  mkdirSync(join(named.cwd, 'nested'))
  named.git('init', '-q', 'nested')
  const nested = `import { test } from 'node:test'\nimport { appendFileSync } from 'node:fs'\ntest('deep', () => appendFileSync(${JSON.stringify(ran)}, '"deep"\\n'))\n`
  named.put('nested/a.test.mjs', nested)
  clear()
  const deep = () => named.check(['--test', 'nested/a.test.mjs', 'deep']).said
  assert.equal(deep(), 'crew check: green\n')
  assert.equal(deep(), 'crew check: green (reused)\n')
  assert.deepEqual(lines(ran), ['deep'])
  appendFileSync(join(named.cwd, 'nested/a.test.mjs'), '// more\n')
  assert.equal(deep(), 'crew check: green\n')
  assert.deepEqual(lines(ran), ['deep', 'deep'])

  // A compile that leaves a FIFO for the named test does not block the fingerprint.
  const blocked = lane(by(`node ${piped}`))
  mkdirSync(join(blocked.cwd, 'ignored'))
  blocked.put('ignored/a.test.mjs', "import { test } from 'node:test'\ntest('held', () => {})\n")
  const stuck = blocked.check(['--test', 'ignored/a.test.mjs', 'held'])
  assert.match(stuck.said, /^crew check: red\n[\s\S]*error KNOWN/)
  assert.deepEqual(blocked.rows().map((row) => [row.result, row.key]), [['red', '']])
  rmSync(join(blocked.cwd, 'ignored/a.test.mjs'))

  // Nor does one that leaves a FIFO for the journal: there is no row, so the answer is a refusal.
  const unkept = lane(by(`node ${journalled}`))
  const lost = unkept.check()
  assert.notEqual(lost.status, 0)
  assert.match(lost.said, /crew-check\.jsonl is not a regular file/)
  rmSync(join(unkept.task, 'crew-check.jsonl'))

  // The runner `proof` names for the file, told the title; one that takes none is not used.
  clear()
  const entry = (run) => by(`node ${ok}`, { proof: [{ match: '*.spec.txt', run }] })
  assert.equal(lane(entry(`node ${runner} {file} {title} {report}`)).check(['--test', 'one.spec.txt', 'a spaced title']).said, 'crew check: green\n')
  assert.deepEqual(lines(ran), ['a spaced title'])
  assert.match(lane(entry(`node ${runner} {file}`)).check(['--test', 'one.spec.txt', 'x']).said, /cannot run one test/)
  assert.equal(lines(ran).length, 1)
  // The title cannot be the program.
  const marker = join(scratch, 'marker.sh')
  writeFileSync(marker, `#!/bin/sh\necho '"title ran"' >> ${ran}\n`)
  chmodSync(marker, 0o755)
  assert.match(lane(entry('{title} {file} {report}')).check(['--test', 'one.spec.txt', marker]).said, /does not name its program/)
  assert.equal(lines(ran).length, 1)
  // A FIFO where the report belongs is not opened.
  const unread = lane(entry(`node ${blocker} {report} {title}`))
  assert.match(unread.check(['--test', 'one.spec.txt', 'x']).said, /^crew check: not measured\nthe report could not be read\n/)
  assert.deepEqual(unread.rows().map((row) => row.result), ['not-measured'])
  rmSync(join(unread.task, 'crew-check-report'), { recursive: true, force: true })
})
