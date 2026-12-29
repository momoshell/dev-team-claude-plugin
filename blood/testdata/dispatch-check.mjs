// The dispatch gate for a built Blood `crew`, run by hand:
//
//   blood build crew.main -o /tmp/crew-blood && node testdata/dispatch-check.mjs /tmp/crew-blood
//
// Everything runs in a temporary folder with fake crew homes. It reads no
// journal, starts no lane and leaves nothing behind.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.ok(process.argv[2], 'usage: node dispatch-check.mjs <built crew>')
const binary = resolve(process.argv[2])
const checkout = fileURLToPath(new URL('../../', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'crew-dispatch-'))
const nodeDir = dirname(process.execPath)

function dir(...parts) {
  const path = join(scratch, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}
function file(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}
const base = { PATH: `${nodeDir}${delimiter}/usr/bin${delimiter}/bin`, HOME: dir('user'), DEVTEAM_VIZ_REMOTES: '' }
const cwd = dir('cwd')
function run(cmd, args, { env = {}, input, at = cwd } = {}) {
  const out = spawnSync(cmd, args, { cwd: at, env: { ...base, ...env }, input, timeout: 30_000 })
  assert.equal(out.error, undefined, String(out.error))
  return { status: out.status, signal: out.signal, stdout: out.stdout, stderr: out.stderr }
}
const refusal = (out, status, pattern) => {
  assert.equal(out.status, status, String(out.stderr))
  assert.equal(String(out.stdout), '')
  assert.match(String(out.stderr), pattern)
  assert.equal(String(out.stderr).split('\n').length, 2, String(out.stderr))
}

const VERBS = ['onboard', 'start', 'show', 'record-pr', 'closeout', 'finish', 'pause', 'lanes', 'inbox', 'ci-checks', 'wait', 'leftovers', 'steps', 'viz', 'where', 'update']
const USAGE = [
  ['onboard', '--bogus'], ['start'], ['show'], ['record-pr'], ['closeout'], ['finish'], ['pause'], ['lanes', '--bogus'],
  ['inbox', '--bogus'], ['ci-checks'], ['wait'], ['leftovers', '--since', 'nope'], ['steps', '--since', 'nope'],
  ['viz', '--bogus'], ['where', 'extra'], ['update', '--bogus'], ['update', '--force', '--force'],
]

// A node that only records that it was started.
const trip = join(scratch, 'tripped')
chmodSync(file(join(dir('tripwire'), 'node'), `#!/bin/sh\n: > '${trip}'\n`), 0o755)
const noNode = { CREW_HOME: checkout, PATH: join(scratch, 'tripwire'), CREW_NO_NODE: '1' }

async function main() {
  // Usage errors are Node's own, and CREW_NO_NODE=1 refuses each verb by name.
  assert.deepEqual([...new Set(USAGE.map(([verb]) => verb))], VERBS)
  for (const args of USAGE) {
    const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args], { env: { CREW_HOME: checkout } })
    assert.equal(node.status, 2, `${args}: ${node.stderr}`)
    assert.deepEqual(run(binary, args, { env: { CREW_HOME: checkout } }), node, args.join(' '))
    refusal(run(binary, args, { env: noNode }), 1, new RegExp(`^crew ${args[0]}: not ported`))
  }
  for (const args of [[], [''], ['boot'], ['a"b\\c\n\t\r\b\f\u0001\u001f\u007f é \u2028']]) {
    const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args], { env: { CREW_HOME: checkout } })
    assert.equal(node.status, 2)
    for (const env of [noNode, { PATH: join(scratch, 'tripwire'), CREW_HOME: join(scratch, 'absent') }]) {
      assert.deepEqual(run(binary, args, { env }), node, JSON.stringify(args))
    }
  }
  assert.equal(existsSync(trip), false, 'a refusal started node')

  // Arguments, cwd, environment, stdin, both outputs and the exit code pass through.
  const echo = dir('echo')
  file(join(echo, 'bin/crew.mjs'), `import { readFileSync } from 'node:fs'
process.stdout.write(Buffer.concat([Buffer.from([0, 255]), readFileSync(0)]))
process.stderr.write(JSON.stringify([process.argv.slice(2), process.cwd(), process.env.SENTINEL, process.env.CREW_HOME, process.env.PATH, process.execPath]))
process.exitCode = 7
`)
  const args = ['show', '', 'a b', '$(x); *', 'é ☃', '-n']
  const input = Buffer.from([1, 0, 254, 10])
  for (const env of [{}, { CREW_NO_NODE: '0' }, { CREW_NO_NODE: '01' }, { CREW_NO_NODE: '' }]) {
    const opts = { env: { CREW_HOME: echo, SENTINEL: 'kept', ...env }, input }
    const node = run(process.execPath, [join(echo, 'bin/crew.mjs'), ...args], opts)
    assert.equal(node.status, 7)
    assert.deepEqual(run(binary, args, opts), node)
  }
  assert.equal(run(binary, ['show'], { env: { CREW_HOME: '../echo' } }).status, 7, 'relative CREW_HOME')
  refusal(run(binary, ['show'], { env: { CREW_HOME: join(scratch, 'absent') } }), 1, /^crew show: cannot find bin\/crew\.mjs/)

  // Without CREW_HOME, the nearest folder above the resolved program wins.
  const copy = join(dir('tree', 'deep', 'er'), 'crew')
  writeFileSync(copy, readFileSync(binary))
  chmodSync(copy, 0o755)
  const link = join(dir('links'), 'crew')
  symlinkSync(copy, link)
  refusal(run(link, ['show']), 1, /cannot find bin\/crew\.mjs/)
  file(join(scratch, 'bin/crew.mjs'), 'process.exitCode = 3\n')
  file(join(scratch, 'tree/bin/crew.mjs'), 'process.exitCode = 4\n')
  assert.equal(run(link, ['show']).status, 4)
  assert.equal(run(link, ['show'], { env: { CREW_HOME: '' }, at: echo }).status, 4, 'empty CREW_HOME is unset')

  // A missing or unrunnable node is one line.
  file(join(dir('decoy'), 'node'), 'not executable\n')
  file(join(dir('broken'), 'node'), '#!/no/such/interpreter\n')
  chmodSync(join(scratch, 'broken/node'), 0o755)
  for (const path of ['empty', 'decoy', 'broken']) {
    refusal(run(binary, ['show'], { env: { CREW_HOME: echo, PATH: join(scratch, path) } }), 1, /^crew show: cannot run node/)
  }

  await signals()
  await viz()
  spikes()
}

const pgrep = (flag, id) => String(spawnSync('pgrep', [flag, String(id)]).stdout).split('\n').filter(Boolean).map(Number)
const alive = (pid) => {
  try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return false }
  // A zombie still takes signal 0; only /proc, where there is one, tells it apart.
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return true }
}
async function until(what, check) {
  const end = Date.now() + 10_000
  while (!check()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 20))
  }
}
/** Starts the Blood crew, waits for `ready` on stdout, signals its PID only and waits for it to end. */
async function signalled(args, env, ready, signal) {
  const child = spawn(binary, args, { cwd, env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  child.stdout.on('data', (chunk) => { text += chunk })
  child.stderr.on('data', (chunk) => { text += chunk })
  const closed = new Promise((done) => child.on('exit', (status, by) => done({ status, by })))
  try {
    await until(`${args[0]} to be ready, got: ${text}`, () => ready.test(text))
    const launcher = pgrep('-P', child.pid)
    assert.equal(launcher.length, 1, 'one launcher under crew')
    const found = pgrep('-g', launcher[0])
    child.kill(signal)
    const end = await Promise.race([closed, new Promise((done) => setTimeout(done, 10_000, null).unref())])
    assert.ok(end, `${args[0]} did not end after ${signal}`)
    await until(`processes ${found} to end`, () => !found.some(alive))
    return { ...end, found, text }
  } finally {
    child.kill('SIGKILL')
  }
}
async function signals() {
  const home = dir('signals')
  file(join(home, 'worker.mjs'), `for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { console.log('worker got ' + signal); if (!process.env.STUBBORN) process.exit(0) })
setInterval(() => {}, 1000)
console.log('ready')
`)
  file(join(home, 'bin/crew.mjs'), `import { spawnSync } from 'node:child_process'
spawnSync(process.execPath, [new URL('../worker.mjs', import.meta.url).pathname], { stdio: 'inherit' })
`)
  for (const signal of ['SIGTERM', 'SIGINT']) {
    for (const STUBBORN of ['', '1']) {
      const out = await signalled(['finish'], { CREW_HOME: home, STUBBORN }, /ready/, signal)
      assert.equal(out.by, signal)
      assert.equal(out.found.length, 2, 'launcher and worker')
      assert.match(out.text, new RegExp(`worker got ${signal}`))
    }
  }
}

async function viz() {
  const out = await signalled(['viz', '--port', '0', '--crew-root', dir('crew-root')], { CREW_HOME: checkout, DEVTEAM_VIZ_LINK: '' }, /"listening":true/, 'SIGTERM')
  assert.ok(out.found.length >= 2, out.text)
}

function spikes() {
  const env = { CREW_NO_NODE: '1' }
  for (const args of [['handshake'], ['pi-turn', 'hello']]) {
    const out = run(binary, args, { env })
    assert.equal(out.status, 2)
    assert.match(String(out.stderr), /^usage: crew handshake/)
  }
  const doubles = join(checkout, 'blood/testdata')
  const shake = run(binary, ['handshake', process.execPath, join(doubles, 'replay-agent.mjs'), join(checkout, 'test/fixtures/acp/pi-handshake.ndjson')], { env })
  assert.equal(shake.status, 0, String(shake.stderr))
  assert.equal(JSON.parse(shake.stdout).protocolVersion, 1)
  const turn = run(binary, ['pi-turn', 'hello', process.execPath, join(doubles, 'pi-double.mjs'), 'turn'], { env })
  assert.equal(turn.status, 0, String(turn.stderr))
  assert.equal(JSON.parse(turn.stdout).aborted, false)
}

try {
  await main()
  console.log('dispatch check: ok')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
