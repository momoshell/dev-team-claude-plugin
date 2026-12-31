// Runs the Blood package's own checks inside the project suite, so a lane's
// suite gate covers blood/ (blood/PLAN.md, phase 0 step 0.3).
//
// A missing toolchain fails: a skipped Blood check would read as green.
// Blind spot: the count below compares picked tests with `test "` blocks in
// the source, so a test Blood drops for another reason is caught, but a test
// that asserts nothing still passes.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../blood/', import.meta.url))
const TIMEOUT_MS = 1_200_000
// Blood starts as many workers as memory allows, and many of its tests start four processes of their own.
// Beside `node --test`, which takes nearly every core, that ran tests into their time limits.
const JOBS = String(Math.max(2, Math.floor(availableParallelism() / 2)))

function bloodBinary() {
  if (process.env.BLOOD_BIN) return process.env.BLOOD_BIN
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'blood'))) return join(dir, 'blood')
  }
  const installed = join(homedir(), '.blood', 'bin', 'blood')
  return existsSync(installed) ? installed : null
}

const blood = bloodBinary()
const pinned = /toolchain:\s*"([^"]+)"/.exec(readFileSync(join(root, 'package.blood'), 'utf8'))?.[1]

function run(args) {
  assert.ok(blood, `blood is not installed (looked at BLOOD_BIN, PATH and ~/.blood/bin). Install Blood ${pinned}.`)
  return spawnSync(blood, args, {
    cwd: root, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    env: { BLOOD_JOBS: JOBS, ...process.env, BLOOD_NO_VERDICT_CACHE: '1' },
  })
}

function declaredTests(dir) {
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) count += declaredTests(path)
    else if (entry.name.endsWith('_tests.blood')) count += readFileSync(path, 'utf8').split('\n').filter((line) => /^\s*test "/.test(line)).length
  }
  return count
}

test('the installed Blood is the version package.blood pins', { timeout: TIMEOUT_MS }, () => {
  assert.ok(pinned, 'blood/package.blood names no toolchain')
  const out = run(['--version'])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout.trim().split(' ').slice(0, 2).join(' '), `blood ${pinned}`)
})

test('blood check passes', { timeout: TIMEOUT_MS }, () => {
  const out = run(['check'])
  assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`)
})

// Proof copies this file alone onto the old source, so it looks for the leftovers itself.
test('cont-killed leaves no live seat process', { timeout: TIMEOUT_MS }, () => {
  assert.ok(blood, `blood is not installed. Install Blood ${pinned}.`)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cont-killed-')))
  // The processes, zombies aside, whose command names a path under `folder`.
  const live = (folder) => spawnSync('ps', ['-axww', '-o', 'pid=,stat=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout
    .split('\n').filter((line) => line.includes(`${folder}/`) && !/^\s*\d+\s+Z/.test(line))
  try {
    const bin = join(dir, 'crew'), worlds = join(dir, 'world')
    const built = run(['build', 'crew.main', '-o', bin])
    assert.equal(built.status, 0, built.stderr)
    mkdirSync(worlds)
    // On Linux the seat agent exits by itself when the killed crew's end of its channel closes; a Mac has
    // kept it running. This one stays on any host, so only the scene's own cleanup ends it.
    const stays = join(dir, 'stays.cjs')
    // The same preload runs the scene alone: it has no title of its own, on the old source too, so it gets one as it loads.
    writeFileSync(stays, `if (String(process.argv[1]).endsWith('/cont-killed/bin/claude-agent-acp')) process.exit = () => { setInterval(() => {}, 1000) }
require('node:module').registerHooks({ load(url, context, next) {
  const loaded = next(url, context)
  if (!url.endsWith('/testdata/lean-world.mjs')) return loaded
  const source = String(loaded.source), scene = "if (mine()) {\\n  const lane = world('cont', 'cont-killed', "
  if (!source.includes(scene)) throw new Error('the cont-killed scene was not found in lean-world.mjs, so it cannot run alone')
  return { ...loaded, source: source.replace(scene, scene.replace('mine()', "mine('cont-killed')")) }
} })
`)
    const ran = spawnSync(process.execPath, [join(root, 'testdata/lean-world.mjs'), bin, worlds, 'cont-killed'], {
      encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NODE_TEST_CONTEXT: undefined, WORLD_WORKER: undefined, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${stays}"` },
    })
    assert.equal(ran.status, 0, `${ran.error ?? ''}\n${ran.stderr.slice(-8000)}`)
    // The scene ran as far as releasing its held seat, and then passed.
    assert.ok(existsSync(join(worlds, 'cont-killed/home/.crew/dt-lane/lane/task/release')), 'cont-killed did not run')
    assert.deepEqual(live(join(worlds, 'cont-killed')), [])
  } finally {
    for (const line of live(dir)) try { process.kill(Number.parseInt(line, 10), 'SIGKILL') } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every Blood test is picked, runs and passes', { timeout: TIMEOUT_MS }, () => {
  const out = run(['test', '--format=json'])
  assert.equal(out.error, undefined, String(out.error))
  let report
  try { report = JSON.parse(out.stdout) } catch { assert.fail(`blood test printed no JSON report (exit ${out.status}):\n${out.stdout.slice(0, 2000)}\n${out.stderr.slice(0, 2000)}`) }
  const refusals = (report.refusals || []).map((r) => `${r.name}: ${r.why}`)
  assert.deepEqual(refusals, [], 'blood refused the package')
  const notPassed = report.choices
    .filter((c) => c.refusal || c.observation?.stop !== 'Complete')
    .map((c) => `${c.name}: ${c.refusal || c.observation?.stop} ${c.observation?.detail || ''}`.trim())
  assert.deepEqual(notPassed, [], 'Blood tests that did not pass')
  const declared = declaredTests(root)
  assert.ok(declared > 0, 'no Blood test is declared')
  const counts = { picked: report.picked, executed: report.executed, passed: report.passed, failed: report.failed, skipped: report.skipped, refused: report.refused, omitted: report.omitted }
  assert.deepEqual(counts, { picked: declared, executed: declared, passed: declared, failed: 0, skipped: 0, refused: 0, omitted: 0 })
  assert.equal(report.ok, true)
  assert.equal(out.status, 0)
})
