// The dispatch gate for a built Blood `crew`, run by hand:
//
//   blood build crew.main -o /tmp/crew-blood && node testdata/dispatch-check.mjs /tmp/crew-blood
//
// `node --test testdata/dispatch-check.mjs` runs only the board install check, on a binary it builds.
//
// Everything runs in a temporary folder with fake crew homes. It reads no
// journal, starts no lane and leaves nothing behind.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { projectHash } from '../../crew/onboard.mjs'

const binary = process.argv[2] ? resolve(process.argv[2]) : ''
const checkout = fileURLToPath(new URL('../../', import.meta.url))
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'crew-dispatch-')))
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
  ['onboard', '--bogus'], ['onboard', '--boards', '--seats'], ['start'], ['show'], ['record-pr'], ['closeout'], ['finish'], ['pause'], ['lanes', '--bogus'],
  ['inbox', '--bogus'], ['ci-checks'], ['wait'], ['leftovers', '--since', 'nope'], ['steps', '--since', 'nope'],
  ['viz', '--bogus'], ['where', 'extra'], ['update', '--bogus'], ['update', '--force', '--force'],
]

const PORTED = ['closeout', 'onboard', 'pause', 'lanes', 'wait', 'steps', 'record-pr', 'leftovers', 'inbox', 'show', 'ci-checks', 'start', 'finish', 'where', 'update']

// A node that only records that it was started.
const trip = join(scratch, 'tripped')
chmodSync(file(join(dir('tripwire'), 'node'), `#!/bin/sh\n: > '${trip}'\n`), 0o755)
const noNode = { CREW_HOME: checkout, PATH: join(scratch, 'tripwire'), CREW_NO_NODE: '1' }

async function main() {
  // Usage errors match Node's (onboard's come from Blood), and CREW_NO_NODE=1 refuses by name each verb that is not in PORTED.
  assert.deepEqual([...new Set(USAGE.map(([verb]) => verb))], VERBS)
  for (const args of USAGE) {
    // `where` and `update` act on their home and need no script in it, so their probes get an empty
    // one: no `update` here points at the checkout or an install.
    const env = { CREW_HOME: ['where', 'update'].includes(args[0]) ? dir('probe-home') : checkout }
    const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args], { env })
    assert.equal(node.status, 2, `${args}: ${node.stderr}`)
    assert.deepEqual(run(binary, args, { env }), node, args.join(' '))
    if (PORTED.includes(args[0])) assert.deepEqual(run(binary, args, { env: { ...noNode, ...env } }), node, args.join(' '))
    else refusal(run(binary, args, { env: noNode }), 1, new RegExp(`^crew ${args[0]}: not ported`))
  }
  for (const args of [[], [''], ['boot'], ['handshake'], ['a"b\\c\n\t\r\b\f\u0001\u001f\u007f é \u2028']]) {
    const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args], { env: { CREW_HOME: checkout } })
    assert.equal(node.status, 2)
    for (const env of [noNode, { PATH: join(scratch, 'tripwire'), CREW_HOME: join(scratch, 'absent') }]) {
      assert.deepEqual(run(binary, args, { env }), node, JSON.stringify(args))
    }
  }
  assert.equal(existsSync(trip), false, 'a refusal started node')

  // The ported verbs read a settled lane without Node.
  const task = dir('ported', '.crew', 'dt-one', 'one', 'task')
  file(join(task, '..', 'crew.json'), '{"members":{"planner":{"agent":"pi","transport":"lean-acp"}}}')
  file(join(task, 'lean', 'planner', 'one.planner.1.jsonl'), '{"type":"prompt","text":"hi"}\n')
  file(join(task, 'lean.json'), '{"id":"one"}')
  file(join(task, 'journal.jsonl'), `{"event":"verdict","stage":"build","status":"done","at":${Date.now() - 60_000}}\n`)
  for (const args of [['lanes'], ['wait', 'one'], ['steps'], ['steps', '--json'], ['show', 'one'], ['show', 'one', 'planner'], ['show', 'one', 'planner', '--json']]) {
    const env = { HOME: join(scratch, 'ported') }
    const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args], { env })
    assert.equal(node.status, 0, String(node.stderr))
    assert.deepEqual(run(binary, args, { env: { ...noNode, ...env } }), node, args.join(' '))
  }
  // `inbox` reads its sources without Node, and takes the checkout's `.env.local` under what is exported.
  const stubs = dir('stubs')
  chmodSync(file(join(stubs, 'claude'), "#!/bin/sh\necho '[]'\n"), 0o755)
  const inbox = { ...noNode, PATH: `${stubs}${delimiter}${noNode.PATH}${delimiter}/usr/bin${delimiter}/bin`, HOME: join(scratch, 'ported') }
  const listed = run(binary, ['inbox', '--json'], { env: inbox })
  assert.equal(listed.status, 0, String(listed.stderr))
  assert.ok(JSON.parse(listed.stdout).sources.every((source) => source.readable), String(listed.stdout))
  const settings = dir('settings')
  file(join(settings, '.env.local'), 'DEVTEAM_INBOX_REMOTE_TIMEOUT_MS=0\n')
  refusal(run(binary, ['inbox'], { env: { ...inbox, CREW_HOME: settings } }), 2, /DEVTEAM_INBOX_REMOTE_TIMEOUT_MS/)
  assert.equal(run(binary, ['inbox'], { env: { ...inbox, CREW_HOME: settings, DEVTEAM_INBOX_REMOTE_TIMEOUT_MS: '5' } }).status, 0)
  assert.match(String(run(binary, ['inbox'], { env: { ...inbox, CREW_HOME: join(scratch, 'absent') } }).stderr), /\.env\.local was not read: no crew home at .*absent/)
  // A `claude` that cannot be run is not reported as missing.
  const blocked = dir('blocked')
  file(join(blocked, 'claude'), '')
  const unrunnable = { ...inbox, PATH: `${blocked}${delimiter}${noNode.PATH}` }
  const reported = run(binary, ['inbox', '--json'], { env: unrunnable })
  const byNode = run(process.execPath, [join(checkout, 'bin/crew.mjs'), 'inbox', '--json'], { env: { ...unrunnable, CREW_HOME: checkout } })
  const reasons = (out) => JSON.parse(out.stdout).sources.map((source) => source.reason)
  assert.deepEqual(reasons(reported), reasons(byNode))
  assert.match(String(reported.stdout), /could not run: EACCES/)
  // record-pr writes the row Node writes, but for the time it measures.
  const journal = join(task, 'journal.jsonl')
  const stopped = '{"event":"verdict","stage":"build","status":"stopped"}\n'
  const record = (cmd, argv, env) => {
    writeFileSync(journal, stopped)
    const out = run(cmd, [...argv, 'record-pr', 'one', '--pr', 'https://github.com/o/r/pull/1'], { env: { HOME: join(scratch, 'ported'), ...env } })
    assert.equal(out.status, 0, String(out.stderr))
    return { ...out, journal: readFileSync(journal, 'utf8').replace(/"at":\d+/, '"at":0') }
  }
  assert.deepEqual(record(binary, [], noNode), record(process.execPath, [join(checkout, 'bin/crew.mjs')]))
  // A pause of a lane this process stands for, which Node's listing then shows.
  const live = dir('paused', '.crew', 'dt-one', 'one', 'task')
  file(join(live, '..', 'crew.json'), '{"members":{"planner":{"agent":"pi"}}}')
  file(join(live, 'lean.json'), '{"id":"one"}')
  file(join(live, 'journal.jsonl'), '{"event":"stage-start","stage":"build"}\n')
  file(join(live, 'run.pid'), `${process.pid}\n`)
  const invocation = dir('paused', '.crew', 'dt-one', 'one', 'task', 'pause-00000000-0000-0000-0000-000000000000')
  file(join(invocation, 'invocation.json'), JSON.stringify({ pid: process.pid }))
  const paused = { HOME: join(scratch, 'paused') }
  const asked = run(binary, ['pause', 'one'], { env: { ...noNode, ...paused } })
  assert.equal(asked.status, 0, String(asked.stderr))
  assert.match(readFileSync(join(invocation, 'request'), 'utf8'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\n$/)
  assert.deepEqual(run(process.execPath, [join(checkout, 'bin/crew.mjs'), 'pause', 'one'], { env: paused }), asked)
  assert.match(String(run(process.execPath, [join(checkout, 'bin/crew.mjs'), 'lanes'], { env: paused }).stdout), /\(pause requested\)/)
  assert.equal(existsSync(trip), false, 'a ported verb started node')

  const repo = dir('leftovers-repo')
  assert.equal(run('/usr/bin/git', ['init', '-q'], { at: repo }).status, 0)
  assert.equal(run('/usr/bin/git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { at: repo }).status, 0)
  // The tripwire is not on this PATH: the verb starts git, so it needs the system's folders.
  const home = { HOME: join(scratch, 'ported') }
  const leftovers = run(process.execPath, [join(checkout, 'bin/crew.mjs'), 'leftovers'], { env: home, at: repo })
  assert.equal(leftovers.status, 0, String(leftovers.stderr))
  assert.deepEqual(run(binary, ['leftovers'], { env: { ...home, CREW_NO_NODE: '1' }, at: repo }), leftovers)

  // Arguments, cwd, environment, stdin, both outputs and the exit code pass through.
  const echo = dir('echo')
  file(join(echo, 'bin/crew.mjs'), `import { readFileSync } from 'node:fs'
process.stdout.write(Buffer.concat([Buffer.from([0, 255]), readFileSync(0)]))
process.stderr.write(JSON.stringify([process.argv.slice(2), process.cwd(), process.env.SENTINEL, process.env.CREW_HOME, process.env.PATH, process.execPath]))
process.exitCode = 7
`)
  const args = ['viz', '', 'a b', '$(x); *', 'é ☃', '-n']
  const input = Buffer.from([1, 0, 254, 10])
  for (const env of [{}, { CREW_NO_NODE: '0' }, { CREW_NO_NODE: '01' }, { CREW_NO_NODE: '' }]) {
    const opts = { env: { CREW_HOME: echo, SENTINEL: 'kept', ...env }, input }
    const node = run(process.execPath, [join(echo, 'bin/crew.mjs'), ...args], opts)
    assert.equal(node.status, 7)
    assert.deepEqual(run(binary, args, opts), node)
  }
  assert.equal(run(binary, ['viz'], { env: { CREW_HOME: '../echo' } }).status, 7, 'relative CREW_HOME')
  refusal(run(binary, ['viz'], { env: { CREW_HOME: join(scratch, 'absent') } }), 1, /^crew viz: cannot find bin\/crew\.mjs/)

  // Without CREW_HOME, the nearest folder above the resolved program wins.
  const copy = join(dir('tree', 'deep', 'er'), 'crew')
  writeFileSync(copy, readFileSync(binary))
  chmodSync(copy, 0o755)
  const link = join(dir('links'), 'crew')
  symlinkSync(copy, link)
  refusal(run(link, ['viz']), 1, /cannot find bin\/crew\.mjs/)
  file(join(scratch, 'bin/crew.mjs'), 'process.exitCode = 3\n')
  file(join(scratch, 'tree/bin/crew.mjs'), 'process.exitCode = 4\n')
  assert.equal(run(link, ['viz']).status, 4)
  assert.equal(run(link, ['viz'], { env: { CREW_HOME: '' }, at: echo }).status, 4, 'empty CREW_HOME is unset')

  // A missing or unrunnable node is env's own message.
  file(join(dir('decoy'), 'node'), 'not executable\n')
  file(join(dir('broken'), 'node'), '#!/no/such/interpreter\n')
  chmodSync(join(scratch, 'broken/node'), 0o755)
  for (const path of ['empty', 'decoy', 'broken']) {
    const out = run(binary, ['viz'], { env: { CREW_HOME: echo, PATH: join(scratch, path) } })
    assert.ok([126, 127].includes(out.status), `${path}: ${out.status}`)
    assert.equal(String(out.stdout), '')
    assert.match(String(out.stderr), /^env: .*(node|interpreter)/)
  }

  // The system searches PATH: relative and empty entries, and on past an entry it cannot use.
  const tools = dir('cwd', 'tools')
  chmodSync(file(join(tools, 'node'), '#!/bin/sh\nexit 9\n'), 0o755)
  for (const [path, at, status] of [['tools', cwd, 9], ['./tools', cwd, 9], ['', tools, 9], [`${join(scratch, 'empty')}:`, tools, 9],
    [`${join(scratch, 'decoy')}:${join(scratch, 'empty')}:${copy}:${nodeDir}`, cwd, 7]]) {
    const out = run(binary, ['viz'], { env: { CREW_HOME: echo, PATH: path }, at })
    assert.equal(out.status, status, `${path}: ${out.stderr}`)
  }

  // An argument that is not UTF-8 is refused before node starts. A shell passes the raw byte.
  refusal(run('/bin/sh', ['-c', '"$0" viz "$(printf "\\377")"', binary], { env: { CREW_HOME: echo } }), 1, /^crew viz: .* not UTF-8/)

  // An unset PATH never means the current folder.
  const stub = dir('stub')
  chmodSync(file(join(stub, 'node'), '#!/bin/sh\nexit 66\n'), 0o755)
  const unset = spawnSync(binary, ['viz'], { cwd: stub, env: { HOME: base.HOME, CREW_HOME: echo }, input: '' })
  assert.notEqual(unset.status, 66, 'ran ./node with PATH unset')

  await ciChecks()
  await signals()
  spikes()
}

// `text` as one word of shell text.
const word = (text) => `'${text.replaceAll("'", "'\\''")}'`

// `ci-checks` on a synthetic project found from the working directory: it lists as Node does, and
// shows the whole script and its question while standard input is still open.
async function ciChecks() {
  const home = dir('ci-checks', 'home')
  const repo = dir('ci-checks', 'repo')
  const env = { ...noNode, PATH: `${noNode.PATH}${delimiter}/usr/bin${delimiter}/bin`, HOME: home }
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'base'], ['remote', 'add', 'origin', 'https://github.com/O/R.git']]) {
    assert.equal(run('git', args, { at: repo }).status, 0)
  }
  const record = join(home, '.crew/projects/github.com/o/r')
  const project = { suite: 'npm test', proof: [], suiteGate: 'ci' }
  file(join(record, 'project.json'), JSON.stringify({ ...project, onboarded: { hash: projectHash(project) } }))
  const seen = (lane) => ({ lane, at: 1, workflow: 'CI', jobName: 'lint', step: 'Run lint', command: 'true', tests: false })
  file(join(record, 'ci-learning.json'), JSON.stringify({ version: 1, observations: [seen('a'), seen('b')], dismissed: {} }))
  const node = run(process.execPath, [join(checkout, 'bin/crew.mjs'), 'ci-checks', 'list'], { env: { HOME: home }, at: repo })
  assert.equal(node.status, 0, String(node.stderr))
  assert.deepEqual(run(binary, ['ci-checks', 'list'], { env, at: repo }), node)

  const id = createHash('sha256').update(JSON.stringify(['o/r', 'CI', 'lint', 'Run lint'])).digest('hex').slice(0, 16)
  const ran = join(scratch, 'ci-checks', 'ran')
  const child = spawn(binary, ['ci-checks', 'accept', id, '--command', `: > ${word(ran)}`], { cwd: repo, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  // `close`, not `exit`: the last of stderr can arrive after the child exits.
  const ended = new Promise((done) => child.on('close', done))
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  let out = ''
  let err = ''
  child.stderr.on('data', (text) => { err += text })
  const asked = new Promise((done) => child.stdout.on('data', (text) => { out += text; if (out.endsWith('[y/N] ')) done(true) }))
  assert.ok(await Promise.race([asked, ended.then(() => false)]), `no question before the answer: ${out}${err}`)
  assert.ok(out.includes(`| : > ${word(ran)}\n`), `the preview does not show the command: ${out}`)
  child.stdin.write('n\n')
  assert.equal(await ended, 1, err)
  clearTimeout(timer)
  assert.match(err, /not confirmed/)
  assert.equal(existsSync(ran), false)
  child.stdin.destroy()
  relativeScratch({ env, repo, record, id, project })
}

// The script's path is `TMPDIR` as it was given. A relative one is read from the launch folder when
// the script is written and from the checkout when Bash opens it, so this needs a known launch folder.
function relativeScratch({ env, repo, record, id, project }) {
  const target = join(record, 'project.json')
  const onboarded = (value) => JSON.stringify({ ...value, onboarded: { hash: projectHash(value) } })
  const entries = () => readdirSync(record).sort()
  const untimed = (out) => ({ ...out, ...Object.fromEntries(['stdout', 'stderr'].map((key) => [key, String(out[key])
    .replace(/crew-proof-\w{6}/g, 'crew-proof-#').replace(/took [\d.]+s/g, 'took #s').replace(/(ci-check-\w{16})-\d+/g, '$1-#')])) })
  const ran = join(scratch, 'ci-checks', 'ran')
  const accept = (verb, tmp, at) => {
    const [cmd, first] = verb === 'node' ? [process.execPath, [join(checkout, 'bin/crew.mjs')]] : [binary, []]
    const out = run(cmd, [...first, 'ci-checks', 'accept', id, '--command', `: > ${word(ran)}`, '--checkout', repo], { env: { ...env, TMPDIR: tmp }, at, input: 'y\n' })
    assert.deepEqual(readdirSync(at).filter((name) => name.startsWith('crew-proof-')), [], `${verb} ${tmp}: a scratch folder is left`)
    assert.equal(String(run('git', ['worktree', 'list'], { at: repo }).stdout).trim().split('\n').length, 1, `${verb} ${tmp}: a checkout is left registered`)
    return untimed(out)
  }
  const before = onboarded(project)
  writeFileSync(target, before)
  const folder = entries()

  // Nothing is at the path from the checkout: Bash finds no script, in both.
  const launch = dir('ci-checks', 'launch')
  const missing = accept('node', '.', launch)
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /exit 127[^]*crew-proof-#\/ci-check\.sh: No such file/)
  assert.deepEqual(accept('blood', '.', launch), missing)
  assert.equal(existsSync(ran), false)
  assert.equal(readFileSync(target, 'utf8'), before)
  assert.deepEqual(entries(), folder)

  // Two levels up from the launch folder and from the checkout is one place: the script runs.
  const deep = dir('ci-checks', 'deep', 'er')
  const green = accept('node', '../..', deep)
  assert.equal(green.status, 0, green.stderr)
  for (const name of entries()) if (!folder.includes(name)) rmSync(join(record, name))
  writeFileSync(target, before)
  rmSync(ran)
  assert.deepEqual(accept('blood', '../..', deep), green)
  assert.equal(existsSync(ran), true)
  assert.equal(entries().length, folder.length + 1)
  for (const name of entries()) if (!folder.includes(name)) rmSync(join(record, name))
  rmSync(ran)
  assert.deepEqual(readdirSync(join(scratch, 'ci-checks')).filter((name) => name.startsWith('crew-proof-')), [])

  // Setup leaves another script at that path: it is not the one shown, so it is not run.
  file(join(record, 'setup.sh'), `d=$(basename "$(dirname "$PWD")")\nmkdir "$d"\nprintf '%s\\n' ${word(`: > ${word(ran)}`)} > "$d/ci-check.sh"\n`)
  const planted = onboarded({ ...project, worktreeSetup: 'sh {projectDir}/setup.sh' })
  writeFileSync(target, planted)
  const other = accept('blood', '.', launch)
  assert.equal(other.status, 1, other.stderr)
  assert.match(other.stderr, /names another file in the scratch checkout, so the command was not run/)
  assert.equal(existsSync(ran), false)
  assert.equal(readFileSync(target, 'utf8'), planted)
}

// The pass-through replaces the Blood process, so a signal to its PID is a signal to Node.
async function signals() {
  const home = dir('signals')
  file(join(home, 'bin/crew.mjs'), `setInterval(() => {}, 1000)
console.log(process.pid)
`)
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const child = spawn(binary, ['viz'], { cwd, env: { ...base, CREW_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] })
    const ended = new Promise((done) => child.on('exit', (status, name) => done(name)))
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    try {
      const line = new Promise((done) => child.stdout.once('data', (text) => done(String(text))))
      const pid = await Promise.race([line, ended.then(() => assert.fail('crew ended before it printed its PID'))])
      assert.equal(Number(pid), child.pid, 'node keeps the PID')
      child.kill(signal)
      assert.equal(await ended, signal)
    } finally {
      clearTimeout(timer)
      child.kill('SIGKILL')
      await ended
    }
  }
}

// One claude seat turn against the replay agent, one pi turn on the RPC double, and a refusal that spawns nothing. The fake home's
// bin/crew.mjs trips if either is handed to Node.
function seatTurn(doubles) {
  const home = dir('seat', 'home')
  const ran = join(scratch, 'seat', 'dispatched')
  file(join(home, 'bin/crew.mjs'), `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(ran)}, '')\n`)
  const task = dir('seat', 'task')
  const sessionFile = join(task, 'lean', 'turn.jsonl')
  const request = (agent, name = agent) => file(join(scratch, 'seat', `${name}.json`), JSON.stringify({
    definition: { agent, model: 'anthropic/x', effort: 'low', role: 'builder', writes: 'repo', wait_s: 20 },
    cwd: dir('seat', 'work'), taskDir: task, prompt: 'hi', sessionFile,
    binaries: { claudeAcp: join(doubles, 'seat-replay.mjs'), claude: process.execPath, pi: join(doubles, 'pi-double.mjs') },
  }))
  const env = { CREW_HOME: home, CREW_NO_NODE: '1', SEAT_FIXTURE: join(checkout, 'test/fixtures/acp/claude-turn.ndjson') }
  const refused = run(binary, ['seat-turn', request('muse')], { env })
  assert.equal(refused.status, 1, String(refused.stderr))
  assert.equal(JSON.parse(refused.stdout).message, 'unsupported agent: muse')
  assert.equal(existsSync(sessionFile), false, 'a refused agent started a seat')
  const out = run(binary, ['seat-turn', request('claude')], { env })
  assert.equal(out.status, 0, `${out.stdout}${out.stderr}`)
  assert.equal(JSON.parse(out.stdout).stopReason, 'end_turn')
  assert.equal(existsSync(sessionFile), true)
  // The pi launch needs the real checkout's forwarder.
  const pi = run(binary, ['seat-turn', request('pi')], { env: { ...env, CREW_HOME: checkout } })
  assert.equal(pi.status, 0, `${pi.stdout}${pi.stderr}`)
  assert.equal(JSON.parse(pi.stdout).stopReason, 'end_turn')
  assert.equal(existsSync(ran), false, 'seat-turn started the Node CLI')
}

function spikes() {
  const env = { CREW_NO_NODE: '1' }
  // `serve` answers without Node, refuses other arguments, and ends when its input does.
  for (const args of [['serve'], ['serve', '--crew-root'], ['serve', '--root', scratch]]) refusal(run(binary, args, { env }), 2, /^usage: crew serve --crew-root <dir>/)
  assert.equal(String(run(binary, ['serve', '--crew-root', join(scratch, 'none')], { env, input: '' }).stdout), '')
  const served = run(binary, ['serve', '--crew-root', join(scratch, 'none')], { env, input: '{"id":1,"method":"identify","params":{}}\n' })
  assert.equal(served.status, 0, String(served.stderr))
  assert.equal(String(served.stdout), '{"id":1,"result":{"lean":false}}\n')
  for (const args of [['seat-turn'], ['seat-turn', 'a', 'b'], ['pi-turn', 'hello']]) {
    const out = run(binary, args, { env })
    assert.equal(out.status, 2)
    assert.match(String(out.stderr), /^usage: crew seat-turn/)
  }
  // `lean` is Blood's own verb, refused without its flag.
  for (const [args, pattern] of [[['lean'], /^usage: crew lean <spec\.json>/], [['lean', 'spec.json'], /set CREW_BLOOD_LOOP=1/]]) {
    const out = run(binary, args, { env: { ...env, CREW_HOME: checkout } })
    assert.equal(out.status, 2, String(out.stderr))
    assert.match(String(out.stderr), pattern)
  }
  const doubles = join(checkout, 'blood/testdata')
  seatTurn(doubles)
  const turn = run(binary, ['pi-turn', 'hello', process.execPath, join(doubles, 'pi-double.mjs'), 'turn'], { env })
  assert.equal(turn.status, 0, String(turn.stderr))
  assert.equal(JSON.parse(turn.stdout).aborted, false)
}

// --- Board setup: `onboard --boards` and `--board`, beside Node on one scripted `gh`. ---

// Answers each `gh api` call from `scenario.json` beside its folder and traces what it was asked.
const FAKE_GH = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const root = path.dirname(__dirname)
const scenario = JSON.parse(fs.readFileSync(path.join(root, 'scenario.json')))
const argv = process.argv.slice(2), rest = argv.slice(3)
const value = (name) => argv.find((arg) => arg.startsWith(name + '='))?.slice(name.length + 1)
let key = rest[0] === '-i' ? 'user' : rest[0].startsWith('repos/') ? 'assignee' : 'board'
if (rest[0] === 'graphql' && value('query').includes('projectsV2(first')) key = 'linked'
if (rest[0] === 'graphql' && value('query').includes('node(id:$project)')) key = 'fields:' + value('project')
if (value('after') !== undefined) key += '@' + value('after')
fs.appendFileSync(path.join(root, 'trace.jsonl'), JSON.stringify({ key, argv, repo: process.env.GH_REPO, cwd: process.cwd() }) + '\\n')
const reply = scenario[key] ?? { status: 9, err: 'unscripted ' + key }
if (reply.mkdir) fs.mkdirSync(reply.mkdir, { recursive: true })
const answer = () => {
  process.stdout.write(reply.out ?? '')
  process.stderr.write(reply.err ?? '')
  process.exitCode = reply.status ?? 0
}
if (reply.hang) {
  process.on('SIGTERM', () => {})
  const child = require('node:child_process').spawn('/bin/sleep', ['60'], { stdio: 'inherit' })
  fs.writeFileSync(path.join(root, 'hung.json'), JSON.stringify([process.pid, child.pid]))
  setInterval(() => {}, 1000)
} else setTimeout(answer, reply.delay ?? 0)
`

const account = (scopes = 'repo, project', login = 'me') => ({ out: `HTTP/2.0 200 OK\r\n${scopes === null ? '' : `X-Oauth-Scopes: ${scopes}\r\n`}\r\n${JSON.stringify({ login })}` })
const data = (value) => ({ out: JSON.stringify({ data: value }) })
const gqlError = (...types) => ({ status: 1, out: JSON.stringify({ errors: types.map((type) => ({ type })) }) })
const page = (nodes, next) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null } })
const project = (id, number, title, closed = false, owner = 'o') => ({ id, number, title, closed, owner: { login: owner } })
const linked = (nodes, next) => data({ repository: { projectsV2: page(nodes, next) } })
const single = (name, ...options) => ({ name, options: options.map((option) => ({ name: option })) })
const fields = (nodes, next) => data({ node: { fields: page(nodes, next) } })
const boardAnswer = (field = { id: 'F', options: [{ id: '1', name: 'In progress' }, { id: '2', name: 'Done' }] }) => data({ repositoryOwner: { projectV2: { id: 'P', field } } })
const FULL = { project: { owner: 'o', number: 3 }, columns: { started: 'In progress', done: 'Done' } }
const OK = { user: account(), assignee: {}, board: boardAnswer() }
const oneBoard = { linked: linked([project('A', 3, 'Board')]), 'fields:A': fields([single('Status', 'In progress', 'Done'), {}]) }

// A scratch checkout, home, scripted `gh` and project record folder.
function boardWorld(root) {
  const at = (...parts) => join(root, ...parts)
  const repo = at('repo'), home = at('home'), record = at('home/.crew/projects/github.com/o/r')
  for (const path of [repo, home, at('shims'), at('bare')]) mkdirSync(path, { recursive: true })
  writeFileSync(at('shims/gh'), FAKE_GH, { mode: 0o755 })
  const git = String(spawnSync('/bin/sh', ['-c', 'command -v git']).stdout).trim()
  symlinkSync(git, at('bare/git'))
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/O/R.git']]) assert.equal(spawnSync(git, args, { cwd: repo }).status, 0)
  const env = { PATH: `${at('shims')}${delimiter}${nodeDir}${delimiter}/usr/bin${delimiter}/bin`, HOME: home, CREW_HOME: checkout, DEVTEAM_VIZ_REMOTES: '' }
  return { at, repo, home, record, env }
}

function tree(path, out = {}) {
  if (!existsSync(path)) return out
  const stat = lstatSync(path)
  out[path] = [stat.mode, stat.isFile() ? readFileSync(path, 'utf8') : null]
  if (stat.isDirectory()) for (const name of readdirSync(path).sort()) tree(join(path, name), out)
  return out
}

// Runs one side from a clean home and returns everything it can be told apart by.
function boardSide(world, command, { args, scenario = {}, draft, before, env = {}, at = world.repo }) {
  rmSync(world.home, { recursive: true, force: true })
  mkdirSync(world.home, { recursive: true })
  for (const name of ['trace.jsonl', 'hung.json']) rmSync(world.at(name), { force: true })
  writeFileSync(world.at('scenario.json'), JSON.stringify(typeof scenario === 'function' ? scenario(world) : scenario))
  rmSync(world.at('draft.json'), { recursive: true, force: true })
  if (draft !== undefined && draft !== null) writeFileSync(world.at('draft.json'), typeof draft === 'string' ? draft : JSON.stringify(draft))
  before?.(world)
  const started = Date.now()
  const out = spawnSync(command[0], [...command.slice(1), ...args], { cwd: at, env: { ...world.env, ...env }, timeout: 40_000 })
  assert.equal(out.error, undefined, String(out.error))
  const took = Date.now() - started
  const calls = existsSync(world.at('trace.jsonl')) ? readFileSync(world.at('trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const files = tree(join(world.home, '.crew'))
  assert.deepEqual(Object.keys(files).filter((path) => path.includes('/.board-')), [], 'a staged file is left')
  if (existsSync(world.at('hung.json'))) {
    const [leader, child] = JSON.parse(readFileSync(world.at('hung.json')))
    for (const pid of [-leader, leader, child]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `process ${pid} is left`)
  }
  return { took, seen: { status: out.status, stdout: String(out.stdout), stderr: String(out.stderr), calls, files } }
}

const nodeOnboard = [process.execPath, join(checkout, 'bin/crew.mjs'), 'onboard']
const bloodOnboard = (built) => [built, 'onboard']

const seedBoard = (text) => (world) => file(join(world.record, 'board.json'), text)
const BOARDS = ['--boards']
const BOARD = ['--board', '../draft.json']

function setupRows() {
  const rows = []
  const add = (name, row) => rows.push([name, row])
  const list = (name, scenario, more) => add(name, { args: BOARDS, scenario, ...more })
  const install = (name, scenario, draft = FULL, more) => add(name, { args: BOARD, scenario, draft, ...more })
  for (const args of [['--board'], ['--board', '-x'], ['--board', ''], ['--boards', '--boards'], ['--board', 'a', '--board', 'b'], ['--boards', '--board', 'a'], ['--boards', '--check', 'a']]) add(args.join(' '), { args })
  add('no checkout', { args: BOARDS, at: '/' })
  list('explicit checkout', { user: account(), ...oneBoard }, { args: ['--boards', '--checkout', 'repo'], at: undefined })
  for (const [name, env] of [['whitespace home', { HOME: 'a b' }], ['empty home', { HOME: '' }]]) list(name, {}, { env })
  list('a file above the project', {}, { before: (world) => file(join(world.home, '.crew/projects'), '') })
  list('a link above the project', {}, { before: (world) => { mkdirSync(join(world.home, '.crew')); symlinkSync(world.repo, join(world.home, '.crew/projects')) } })

  // Drafts and targets that are refused before any `gh` call.
  install('no draft', OK, null)
  for (const draft of ['', '{', '{"a":}', '[]', 'null', { extra: 1 }, { 'a\u001b[1mb': 1 }, { assignee: null }, { assignee: '-x' }, { assignee: 'a b' }, { project: FULL.project }, { columns: {} },
    { project: [], columns: {} }, { project: { owner: 'o', number: 3, x: 1 }, columns: {} }, { project: { owner: '', number: 3 }, columns: {} },
    ...[0, -1, 1.5, '3', 9007199254740992].map((number) => ({ project: { owner: 'o', number }, columns: {} })),
    { project: { ...FULL.project, field: ' ' }, columns: {} }, { project: { ...FULL.project, field: 'a\u0007' }, columns: {} },
    { project: FULL.project, columns: [] }, { project: FULL.project, columns: { other: 'x' } }, { project: FULL.project, columns: { done: 2 } }]) install(`draft ${JSON.stringify(draft)}`, OK, draft)
  install('a directory draft', OK, null, { before: (world) => mkdirSync(world.at('draft.json')) })
  install('a directory target', OK, FULL, { before: (world) => mkdirSync(join(world.record, 'board.json'), { recursive: true }) })
  install('a linked target', OK, FULL, { before: (world) => { mkdirSync(world.record, { recursive: true }); symlinkSync(world.at('draft.json'), join(world.record, 'board.json')) } })
  install('a pipe target', OK, FULL, { before: (world) => { mkdirSync(world.record, { recursive: true }); assert.equal(spawnSync('mkfifo', [join(world.record, 'board.json')]).status, 0) } })

  // Installs.
  install('clean install', OK)
  install('replaces an invalid file', OK, FULL, { before: seedBoard('not json') })
  install('assignment only, default', { user: account(null), assignee: {} }, {})
  install('assignment only, no scope', { user: account('repo'), assignee: {} }, { assignee: '@me' })
  install('explicit bot login and 1e0', OK, '{"assignee":"x-y[bot]","project":{"number":3e0,"owner":"o","field":"Status"},"columns":{"done":"Done"}}')

  // Refusals from GitHub, with and without a file to keep.
  const refuse = (name, scenario, draft) => {
    install(name, scenario, draft)
    install(`${name}, kept`, scenario, draft, { before: seedBoard('{"assignee":"old"}\n') })
  }
  refuse('no project scope', { ...OK, user: account('repo, read:project') })
  refuse('empty scopes', { ...OK, user: account('') })
  for (const [name, user] of [['fails', { status: 1 }], ['no body', { out: 'HTTP/2.0 200 OK' }], ['bad json', { out: 'H\n\n{' }], ['bad login', account('project', 'a b')]]) refuse(`user ${name}`, { user })
  refuse('not assignable', { ...OK, assignee: { status: 1, err: 'gh: Not Found (HTTP 404)' } }, { ...FULL, assignee: 'other' })
  refuse('assignee unchecked', { ...OK, assignee: { status: 1, err: 'HTTP 500' } })
  refuse('no board', { ...OK, board: data({ repositoryOwner: { projectV2: null } }), ...oneBoard })
  refuse('board not found', { ...OK, board: gqlError('NOT_FOUND'), linked: linked([]) })
  refuse('no field', { ...OK, board: boardAnswer(null), ...oneBoard }, { ...FULL, project: { ...FULL.project, field: 'Stage\u2028x' } })
  refuse('no columns', OK, { ...FULL, columns: { started: 'in progress', review: 'In review', done: 'Done' } })
  refuse('incomplete alternatives', { ...OK, board: boardAnswer(null), linked: linked([project('A', 3, 'Board'), project('B', 4, 'Two')]), 'fields:A': { status: 1 }, 'fields:B': fields([single('Status', 'x')]) })
  refuse('listing fails', { ...OK, board: boardAnswer(null), linked: { status: 1 } })

  // `gh` failures, on both commands.
  for (const [name, board] of [['failed', { status: 1 }], ['not json', { out: 'x' }], ['no data', { out: '{}' }], ['list data', data([])], ['not found', gqlError('NOT_FOUND')],
    ['mixed errors', gqlError('NOT_FOUND', 'OTHER')], ['scopes', gqlError('INSUFFICIENT_SCOPES')], ['forbidden', gqlError('FORBIDDEN')]]) {
    refuse(`board ${name}`, { ...OK, board, linked: linked([]) })
    list(`linked ${name}`, { user: account(), linked: board })
  }
  list('forbidden, denied', { user: account('repo'), linked: gqlError('FORBIDDEN') })
  list('forbidden, unmeasured', { user: account(null), linked: gqlError('FORBIDDEN') })
  list('gh missing', {}, { env: { PATH: 'MISSING' } })
  install('gh missing on install', {}, FULL, { env: { PATH: 'MISSING' } })
  list('nothing linked', { user: account(), linked: linked([]) })
  list('closed only', { user: account('repo'), linked: linked([project('A', 3, 'Old', true)]), 'fields:A': fields([single('Status', 'Done')]) })
  list('proposals', {
    user: account(null),
    linked: linked([project('A', 3, 'Mixed\u001b[2J  case')], 'c1'),
    'linked@c1': linked([project('B', 4, 'No status'), project('C', 5, 'Empty')]),
    'fields:A': fields([single('STATUS', 'in PROGRESS', 'In review', 'blocked', 'DONE', 'a\u2028\u{e0001}b')], 'f1'),
    'fields:A@f1': fields([single('Other\u202e', 'x')]),
    'fields:B': fields([single('Stage', 'Done')]),
    'fields:C': fields([single('Status')]),
  })
  list('bad cursor', { user: account(), linked: data({ repository: { projectsV2: { nodes: [], pageInfo: { hasNextPage: true } } } }) })
  list('endless pages', Object.fromEntries([['user', account()], ['linked', linked([], 'c')], ['linked@c', linked([], 'c')]]))
  list('no owner and a failed board', { user: account(), linked: linked([{ id: 'A', number: 1, title: 't' }, project('B', 2, 'u')]), 'fields:B': fields([single('Status', 'Done')]) })
  list('scope stops the list', { user: account(), linked: linked([project('A', 3, 'a'), project('B', 4, 'b')]), 'fields:A': gqlError('INSUFFICIENT_SCOPES') })
  // The last `gh` puts a folder where the file goes, after the target was checked.
  install('publish fails', (world) => ({ ...OK, board: { ...boardAnswer(), mkdir: join(world.record, 'board.json') } }))
  return rows
}

// The rename error names the staged file, whose name each run draws.
const unstaged = (seen) => ({ ...seen, stdout: seen.stdout.replace(/\.board-[0-9a-f-]+/g, '.board-#') })

function setupGate(built, gate) {
  const world = boardWorld(dir('board'))
  const prepared = (row) => {
    const env = { ...row.env }
    if (env.PATH === 'MISSING') env.PATH = world.at('bare')
    if (env.HOME === 'a b') env.HOME = world.at('a b')
    return { ...row, env, at: row.at === undefined && 'at' in row ? world.at() : row.at }
  }
  const compare = (name, row, node = nodeOnboard, blood = bloodOnboard(built)) => {
    const want = boardSide(world, node, prepared(row))
    const got = boardSide(world, blood, prepared(row))
    assert.deepEqual(unstaged(got.seen), unstaged(want.seen), name)
    return got
  }
  // Node runs itself by its own path, so `gh-missing` needs no `node` on PATH.
  for (const [name, row] of setupRows()) compare(name, row, nodeOnboard, [built, 'onboard'])

  // A hang, against a short limit: Node's test seam and Blood's gate entry.
  const limit = 3000
  const short = [process.execPath, '-e', `import(${JSON.stringify(join(checkout, 'crew/onboard.mjs'))}).then(async (m) => { process.exitCode = await m.main(process.argv.slice(2), { boardDeps: { moveBudgetMs: ${limit} } }) })`, '.']
  const hang = { hang: true }
  const late = { ...account(), delay: 2000 }
  for (const [name, row] of [
    ['account hangs', { args: BOARDS, scenario: { user: hang } }],
    ['list hangs late', { args: BOARDS, scenario: { user: late, linked: hang } }],
    ['fields hang', { args: BOARDS, scenario: { user: account(), linked: linked([project('A', 1, 'a'), project('B', 2, 'b')]), 'fields:A': hang } }],
    ['assignee hangs late', { args: BOARD, draft: FULL, scenario: { user: late, assignee: hang } }],
    ['lookup hangs', { args: BOARD, draft: FULL, scenario: { ...OK, board: hang } }],
    ['alternatives hang', { args: BOARD, draft: FULL, scenario: { ...OK, board: boardAnswer(null), linked: hang } }],
    ['probe hangs', { args: BOARDS, scenario: { user: hang, linked: gqlError('FORBIDDEN') } }],
  ]) {
    const got = compare(name, row, short, [gate, String(limit)])
    assert.ok(got.took >= limit && got.took < limit + 1500, `${name}: ${got.took}ms`)
    assert.match(got.seen.stdout, /timeout/, name)
  }
  // The public flags, at the 20 s default.
  for (const row of [{ args: BOARDS, scenario: { user: hang } }, { args: BOARD, draft: FULL, scenario: { user: hang } }]) {
    const got = compare('default limit', row)
    assert.ok(got.took >= 20_000 && got.took < 22_000, `${got.took}ms`)
  }
}

// Under `node --test`: builds this tree's `crew` and proves what an install may write.
function installProof() {
  const built = join(scratch, 'crew')
  const out = spawnSync('blood', ['build', 'crew.main', '-o', built], { cwd: join(checkout, 'blood') })
  assert.equal(out.status, 0, `${out.error ?? ''}${out.stdout}${out.stderr}`)
  const world = boardWorld(dir('proof'))
  const config = file(join(world.record, 'project.json'), '{}\n')
  const roster = file(join(world.record, 'agents.json'), '{}\n')
  const kept = () => [readFileSync(config, 'utf8'), readFileSync(roster, 'utf8')]
  const install = (command, scenario) => {
    writeFileSync(world.at('scenario.json'), JSON.stringify(scenario))
    const run = spawnSync(command[0], [...command.slice(1), ...BOARD], { cwd: world.repo, env: { ...world.env, ...(command === nodeOnboard ? {} : { CREW_NO_NODE: '1' }) }, timeout: 30_000 })
    return { status: run.status, stdout: String(run.stdout), stderr: String(run.stderr), files: tree(world.record) }
  }
  writeFileSync(world.at('draft.json'), JSON.stringify(FULL))
  const refused = { ...OK, user: account('repo') }
  const target = join(world.record, 'board.json')
  const node = install(nodeOnboard, OK)
  assert.equal(node.status, 0, node.stderr)
  rmSync(target)
  assert.deepEqual(install(bloodOnboard(built), OK), node)
  assert.equal(readFileSync(target, 'utf8'), `${JSON.stringify(FULL, null, 2)}\n`)
  writeFileSync(target, '{"assignee":"old"}\n')
  const again = install(bloodOnboard(built), refused)
  assert.equal(again.status, 1, again.stdout)
  assert.equal(readFileSync(target, 'utf8'), '{"assignee":"old"}\n')
  assert.deepEqual(again, install(nodeOnboard, refused))
  assert.deepEqual(kept(), ['{}\n', '{}\n'])
}

if (process.argv[2]) {
  try {
    await main()
    const gate = join(scratch, 'board-gate')
    const out = spawnSync('blood', ['build', 'crew.board_gate.main', '-o', gate], { cwd: join(checkout, 'blood') })
    assert.equal(out.status, 0, `${out.error ?? ''}${out.stdout}${out.stderr}`)
    setupGate(binary, gate)
    console.log('dispatch check: ok')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
} else {
  test('Blood onboard validates before replacing board.json', () => {
    try {
      installProof()
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}
