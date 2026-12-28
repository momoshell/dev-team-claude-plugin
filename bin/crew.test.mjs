import { test } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rebuildPlan } from './crew.mjs'

const BIN = fileURLToPath(new URL('./crew.mjs', import.meta.url))
const scratch = (name) => realpathSync(mkdtempSync(join(tmpdir(), `bin-crew-${name}-`)))

// A fake crew home whose entry points print what they were handed.
function fakeHome(root) {
  const echo = (code) => `process.stdout.write(JSON.stringify({ entry: process.argv[1], argv: process.argv.slice(2), cwd: process.cwd() })); process.exitCode = ${code}\n`
  mkdirSync(join(root, 'crew'), { recursive: true })
  mkdirSync(join(root, 'scripts', 'factory'), { recursive: true })
  writeFileSync(join(root, 'crew', 'start.mjs'), echo(0))
  writeFileSync(join(root, 'crew', 'show.mjs'), echo(7))
  writeFileSync(join(root, 'crew', 'record-pr.mjs'), echo(0))
  writeFileSync(join(root, 'crew', 'closeout.mjs'), echo(0))
  writeFileSync(join(root, 'crew', 'finish.mjs'), echo(0))
  writeFileSync(join(root, 'crew', 'lanes.mjs'), echo(0))
  writeFileSync(join(root, 'scripts', 'factory', 'ledger.mjs'), echo(0))
  return root
}

function fakeBin(root, name, script) {
  const dir = join(root, 'fakebin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return dir
}

function crew(args, { cwd, env = {}, input }) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', input })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

// origin (bare) -> home on branch stable, with node_modules and a built dist so
// a plain fast-forward obliges no npm step.
function gitHome(root) {
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'README'), 'one\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'one')
  const origin = join(root, 'origin.git')
  git(root, 'clone', '-q', '--bare', seed, origin)
  const home = join(root, 'home')
  git(root, 'clone', '-q', origin, home)
  git(home, 'checkout', '-qb', 'stable')
  mkdirSync(join(home, 'node_modules'))
  mkdirSync(join(home, 'visualizer', 'web', 'dist'), { recursive: true })
  writeFileSync(join(home, 'visualizer', 'web', 'dist', 'index.html'), '')
  return { seed, origin, home }
}

// The command text comes from a CI log a pull request can influence: only a confirmed, green run installs it.
test('ci-checks installs only a confirmed green command from a scratch HEAD', () => {
  const root = scratch('ci-checks')
  try {
    const repo = join(root, 'repo'), projectDir = join(root, '.crew/projects/github.com/o/r'), target = join(projectDir, 'project.json')
    mkdirSync(repo)
    mkdirSync(projectDir, { recursive: true })
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'README'), 'committed\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'base')
    git(repo, 'remote', 'add', 'origin', 'https://github.com/O/R.git')
    writeFileSync(join(repo, 'README'), 'dirty\n')
    writeFileSync(join(projectDir, 'setup.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('setup-marker', '')\n")
    const worktreeSetup = `${process.execPath} {projectDir}/setup.mjs`
    const project = { suite: 'npm test', proof: [], worktreeSetup, suiteGate: 'ci', fastChecks: ['node --version'], fastChecksTimeoutMs: 3000,
      onboarded: { hash: createHash('sha256').update(JSON.stringify(['npm test', [], worktreeSetup])).digest('hex') } }
    writeFileSync(target, JSON.stringify(project))
    // Inside the test's root and outside the scratch checkout, so it shows whether the command ran at all.
    const ran = join(root, 'ran')
    const green = `test -f setup-marker\ntest "$(cat README)" = committed\n: > '${ran}'`
    const id = createHash('sha256').update(JSON.stringify(['o/r', 'CI', 'lint', 'Run lint'])).digest('hex').slice(0, 16)
    const seen = (lane, command) => ({ lane, at: 1, run: '1', job: lane, workflow: 'CI', jobName: 'lint', step: 'Run lint', command, tests: false })
    writeFileSync(join(projectDir, 'ci-learning.json'), JSON.stringify({ version: 1, observations: [seen('a', green), seen('b', 'deploy --token ***')], dismissed: {} }))
    const before = readFileSync(target, 'utf8')
    const scripts = () => readdirSync(projectDir).filter((name) => name.startsWith('ci-check-'))
    const accept = (input, ...command) => crew(['ci-checks', 'accept', id, ...command, '--checkout', repo], { cwd: root, env: { CREW_HOME: '', HOME: root }, input })

    for (const [name, input, command, refusal] of [
      ['no consent', 'n\n', ['--command', green], /not confirmed/],
      ['closed stdin', '', ['--command', green], /not confirmed/],
      ['masked recorded text', 'y\n', [], /masked secret/],
      ['control characters', 'y\n', ['--command', 'true \x1b[2J'], /control characters/],
      ['red', 'y\n', ['--command', 'exit 3\ntrue'], /did not pass: exit-nonzero \(exit 3\)/],
      ['over the deadline', 'y\n', ['--command', 'sleep 30'], /did not pass: timeout/],
      // Setup leaves only `setup-marker`: with it gone the status is empty, and still changed.
      ['dirty to clean', 'y\n', ['--command', 'rm setup-marker'], /changed the scratch checkout.*gone: \?\? setup-marker/],
    ]) {
      const out = accept(input, ...command)
      assert.equal(out.status, 1, `${name}: ${out.stderr}${out.stdout}`)
      assert.match(out.stderr, refusal, name)
      assert.equal(readFileSync(target, 'utf8'), before, name)
      assert.deepEqual(scripts(), [], name)
      assert.equal(existsSync(ran), false, name)
    }

    const setup = readFileSync(join(projectDir, 'setup.mjs'), 'utf8')
    writeFileSync(join(projectDir, 'setup.mjs'), `${setup}import { execFileSync } from 'node:child_process'\nexecFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'setup'])\n`)
    const moved = accept('y\n', '--command', green)
    assert.equal(moved.status, 1, moved.stderr + moved.stdout)
    assert.match(moved.stderr, /worktreeSetup moved HEAD/)
    assert.equal(readFileSync(target, 'utf8'), before)
    assert.equal(existsSync(ran), false)
    writeFileSync(join(projectDir, 'setup.mjs'), setup)

    // A green command whose record changed while it ran: not published, and the time is still shown.
    const unpublished = accept('y\n', '--command', `printf ' ' >> '${target}'`)
    assert.equal(unpublished.status, 1, unpublished.stderr + unpublished.stdout)
    assert.match(unpublished.stderr, /changed while the check ran\nthe command took \d+\.\ds; nothing was changed/)
    assert.equal(readFileSync(target, 'utf8'), `${before} `)
    assert.deepEqual(scripts(), [])
    writeFileSync(target, before)

    const out = accept('y\n', '--command', green)
    assert.equal(out.status, 0, out.stderr + out.stdout)
    assert.match(out.stdout, /\| test -f setup-marker/)
    assert.match(out.stdout, /the command took \d+\.\ds/)
    assert.equal(existsSync(ran), true)
    const [script] = scripts()
    assert.equal(readFileSync(join(projectDir, script), 'utf8'), `set -eo pipefail\nprintf '%s\\n' 'CI step: CI / lint / Run lint'\n${green}\n`)
    const entry = `bash {projectDir}/${script}`
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { ...project, fastChecks: [...project.fastChecks, entry] })
    // The loop splits an entry on whitespace and expands {projectDir}, with no shell.
    const [command, ...args] = entry.split(' ').map((part) => part.replace('{projectDir}', projectDir))
    writeFileSync(join(repo, 'README'), 'committed\n')
    writeFileSync(join(repo, 'setup-marker'), '')
    assert.equal(spawnSync(command, args, { cwd: repo }).status, 0)
    assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('onboard --check writes the external project.json only when the pass probe reads green and the fail probe red by failure', () => {
  const root = scratch('onboard')
  try {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'README'), 'base\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'base')
    git(repo, 'remote', 'add', 'origin', 'https://github.com/O/R.git')
    const draft = join(root, 'draft.json'), target = join(root, '.crew/projects/github.com/o/r/project.json')
    const entry = { match: 'probe/**', run: 'node --test --test-reporter=junit --test-reporter-destination={report} {file}', calibrate: { file: 'probe/calibrate.mjs', text: "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('passes', () => {})\ntest('fails', () => assert.fail())\n", pass: 'passes', fail: 'fails' } }
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof: [entry] }))
    const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
    const dir = fakeBin(root, 'git', `exec "${gitPath}" "$@"`)
    fakeBin(root, 'node', `exec "${process.execPath}" "$@"`)
    const env = { CREW_HOME: '', HOME: root, PATH: dir }
    const out = crew(['onboard', '--check', draft, '--checkout', repo], { cwd: root, env })
    assert.equal(out.status, 0, out.stderr + out.stdout)
    const project = JSON.parse(readFileSync(target, 'utf8'))
    assert.deepEqual(project.proof, [{ match: entry.match, run: entry.run }])
    assert.equal(project.onboarded.hash, createHash('sha256').update(JSON.stringify(['npm test', [[entry.match, null, entry.run]]])).digest('hex'))
    assert.equal(git(repo, 'status', '--porcelain'), '')
    rmSync(target)
    entry.calibrate.text = entry.calibrate.text.replace('assert.fail()', '{}')
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof: [entry] }))
    const failed = crew(['onboard', '--check', draft, '--checkout', repo], { cwd: root, env })
    assert.equal(failed.status, 1, failed.stderr + failed.stdout)
    assert.equal(existsSync(target), false)

    entry.calibrate.text = entry.calibrate.text.replace("test('fails', () => {})", "test('fails', () => assert.fail())")
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', worktreeSetup: 'node -e process.exit(1)', proof: [{ ...entry, build: 'node -e 0' }] }))
    fakeBin(root, 'git', `if [ "$1 $2" = "worktree remove" ]; then exit 1; fi\nexec "${gitPath}" "$@"`)
    const kept = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith(`worktree ${root}/crew-onboard-`)).map((line) => line.slice('worktree '.length))
    try {
      const refused = crew(['onboard', '--check', draft, '--checkout', repo], { cwd: root, env: { ...env, TMPDIR: root } })
      assert.equal(refused.status, 1, refused.stderr + refused.stdout)
      assert.match(refused.stdout, /probe\/\*\*: worktreeSetup: exit-nonzero/)
      assert.equal(kept().length, 1)
      assert.ok(refused.stdout.includes(`; kept ${kept()[0]}`), refused.stdout)
      assert.equal(existsSync(target), false)
    } finally { for (const path of kept()) git(repo, 'worktree', 'remove', '--force', '--force', path) }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an unknown or missing verb is refused with exit 2 and runs nothing', () => {
  const root = scratch('unknown')
  try {
    const home = fakeHome(join(root, 'home'))
    for (const args of [['boot', '--task', 'x'], []]) {
      const out = crew(args, { cwd: root, env: { CREW_HOME: home } })
      assert.equal(out.status, 2)
      assert.equal(out.stdout, '')
      assert.match(out.stderr, /^crew: unknown verb ".*"; expected onboard, start, show, record-pr, closeout, finish, pause, lanes, inbox, ci-checks, wait, leftovers, steps, viz, where or update$/m)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// MUTATION: drop the result.error check in git().
test('a git step whose output overflows maxBuffer is reported as exceeded output, not a git failure', () => {
  const root = scratch('git-overflow')
  try {
    const dir = fakeBin(root, 'git', 'head -c 20000000 /dev/zero')
    const out = crew(['where'], { cwd: root, env: { CREW_HOME: root, PATH: `${dir}:${process.env.PATH}` } })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /^crew where: git log -1 --format=%h %s: output exceeded \d+ bytes\n$/)
    assert.equal(out.stderr.trim().split('\n').length, 1)
    assert.doesNotMatch(out.stderr, /\n\s+at /)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// MUTATION: drop the result.error check in homeProcesses().
test('update refuses when pgrep cannot run, rather than reading it as no processes', () => {
  const root = scratch('pgrep-overflow')
  try {
    const { seed, origin, home } = gitHome(root)
    const head = git(home, 'rev-parse', 'HEAD')
    writeFileSync(join(seed, 'README'), 'two\n')
    git(seed, 'commit', '-qam', 'two')
    git(seed, 'push', '-q', origin, 'main')
    const dir = fakeBin(root, 'pgrep', 'head -c 20000000 /dev/zero')
    const out = crew(['update', '--force'], { cwd: root, env: { CREW_HOME: home, PATH: `${dir}:${process.env.PATH}` } })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /^crew update: pgrep -(?:fl|af) .*: output exceeded \d+ bytes\n$/)
    assert.equal(out.stderr.trim().split('\n').length, 1)
    assert.equal(git(home, 'rev-parse', 'HEAD'), head)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('update plans a web rebuild for a shared visualizer change', () => {
  assert.equal(rebuildPlan(['visualizer/shared/agent-files.js'], { hasModules: true, hasDist: true }).build, true)
})

test('update fast-forwards stable to origin/main and reports the range', () => {
  const root = scratch('ff')
  try {
    const { seed, origin, home } = gitHome(root)
    writeFileSync(join(seed, 'README'), 'two\n')
    git(seed, 'commit', '-qam', 'two')
    git(seed, 'push', '-q', origin, 'main')
    const out = crew(['update'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 0, out.stderr)
    assert.equal(git(home, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'))
    assert.match(out.stdout, /^crew update: [0-9a-f]{8}\.\.[0-9a-f]{8}$/m)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('update refuses a home off stable and a home with local changes, and moves nothing', () => {
  const root = scratch('refuse')
  try {
    const { home } = gitHome(root)
    const head = git(home, 'rev-parse', 'HEAD')
    git(home, 'checkout', '-q', 'main')
    let out = crew(['update'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /is on main, not stable/)
    git(home, 'checkout', '-q', 'stable')
    writeFileSync(join(home, 'README'), 'edited\n')
    out = crew(['update'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /has local changes/)
    assert.equal(git(home, 'rev-parse', 'HEAD'), head)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('update refuses while a process runs from the home, and --force goes ahead', async () => {
  const root = scratch('busy')
  const { home } = gitHome(root)
  writeFileSync(join(home, 'idle.mjs'), 'setInterval(() => {}, 1000)\n')
  const child = spawn(process.execPath, [join(home, 'idle.mjs')], { stdio: 'ignore' })
  try {
    await new Promise((done) => child.once('spawn', done))
    let out = crew(['update'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /process\(es\) run from/)
    assert.match(out.stderr, new RegExp(`^  ${child.pid} `, 'm'))
    out = crew(['update', '--force'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /--force used/)
  } finally {
    process.kill(child.pid)
    rmSync(root, { recursive: true, force: true })
  }
})

test('viz injects the caller cwd as DEVTEAM_VIZ_CHECKOUT unless preset', () => {
  const root = scratch('viz')
  try {
    const home = fakeHome(join(root, 'home'))
    mkdirSync(join(home, 'visualizer', 'server'), { recursive: true })
    writeFileSync(join(home, 'visualizer', 'server', 'server.mjs'), 'process.stdout.write(JSON.stringify({ env: process.env.DEVTEAM_VIZ_CHECKOUT ?? null, cwd: process.cwd() }))\n')
    const caller = join(root, 'caller')
    mkdirSync(caller, { recursive: true })
    const clean = { ...process.env }
    delete clean.DEVTEAM_VIZ_CHECKOUT
    const unset = crew(['viz'], { cwd: caller, env: { ...clean, CREW_HOME: home } })
    assert.equal(unset.status, 0, unset.stderr)
    assert.deepEqual(JSON.parse(unset.stdout), { env: caller, cwd: home })
    const preset = crew(['viz'], { cwd: caller, env: { ...clean, CREW_HOME: home, DEVTEAM_VIZ_CHECKOUT: '/preset/checkout' } })
    assert.equal(preset.status, 0, preset.stderr)
    assert.equal(JSON.parse(preset.stdout).env, '/preset/checkout')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('where and update refuse arguments they do not read with exit 2 and run nothing', () => {
  const root = scratch('argv')
  try {
    const { home } = gitHome(root)
    const head = git(home, 'rev-parse', 'HEAD')
    for (const args of [['where', 'extra'], ['update', '--bogus'], ['update', '--force', '--force']]) {
      const out = crew(args, { cwd: root, env: { CREW_HOME: home } })
      assert.equal(out.status, 2)
      assert.match(out.stderr, /^usage: crew /)
      assert.equal(out.stdout, '')
      assert.equal(git(home, 'rev-parse', 'HEAD'), head)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a failed git step in update prints one crew update line and no stack', () => {
  const root = scratch('git-failure')
  try {
    const { home } = gitHome(root)
    git(home, 'remote', 'set-url', 'origin', join(root, 'missing.git'))
    const out = crew(['update', '--force'], { cwd: root, env: { CREW_HOME: home } })
    assert.equal(out.status, 1)
    assert.ok(/^crew update: git fetch/.test(out.stderr))
    assert.doesNotMatch(out.stderr, /\n\s+at /)
    assert.equal(out.stderr.trim().split('\n').length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
