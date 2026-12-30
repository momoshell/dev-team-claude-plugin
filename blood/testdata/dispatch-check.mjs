// The dispatch gate for a built Blood `crew`, run by hand:
//
//   blood build crew.main -o /tmp/crew-blood && node testdata/dispatch-check.mjs /tmp/crew-blood
//
// Everything runs in a temporary folder with fake crew homes. It reads no
// journal, starts no lane and leaves nothing behind.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectHash } from '../../crew/onboard.mjs'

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

const PORTED = ['onboard', 'pause', 'lanes', 'wait', 'steps', 'record-pr', 'leftovers', 'inbox', 'show', 'ci-checks', 'start', 'where', 'update']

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
  const args = ['finish', '', 'a b', '$(x); *', 'é ☃', '-n']
  const input = Buffer.from([1, 0, 254, 10])
  for (const env of [{}, { CREW_NO_NODE: '0' }, { CREW_NO_NODE: '01' }, { CREW_NO_NODE: '' }]) {
    const opts = { env: { CREW_HOME: echo, SENTINEL: 'kept', ...env }, input }
    const node = run(process.execPath, [join(echo, 'bin/crew.mjs'), ...args], opts)
    assert.equal(node.status, 7)
    assert.deepEqual(run(binary, args, opts), node)
  }
  assert.equal(run(binary, ['finish'], { env: { CREW_HOME: '../echo' } }).status, 7, 'relative CREW_HOME')
  refusal(run(binary, ['finish'], { env: { CREW_HOME: join(scratch, 'absent') } }), 1, /^crew finish: cannot find bin\/crew\.mjs/)

  // Without CREW_HOME, the nearest folder above the resolved program wins.
  const copy = join(dir('tree', 'deep', 'er'), 'crew')
  writeFileSync(copy, readFileSync(binary))
  chmodSync(copy, 0o755)
  const link = join(dir('links'), 'crew')
  symlinkSync(copy, link)
  refusal(run(link, ['finish']), 1, /cannot find bin\/crew\.mjs/)
  file(join(scratch, 'bin/crew.mjs'), 'process.exitCode = 3\n')
  file(join(scratch, 'tree/bin/crew.mjs'), 'process.exitCode = 4\n')
  assert.equal(run(link, ['finish']).status, 4)
  assert.equal(run(link, ['finish'], { env: { CREW_HOME: '' }, at: echo }).status, 4, 'empty CREW_HOME is unset')

  // A missing or unrunnable node is env's own message.
  file(join(dir('decoy'), 'node'), 'not executable\n')
  file(join(dir('broken'), 'node'), '#!/no/such/interpreter\n')
  chmodSync(join(scratch, 'broken/node'), 0o755)
  for (const path of ['empty', 'decoy', 'broken']) {
    const out = run(binary, ['finish'], { env: { CREW_HOME: echo, PATH: join(scratch, path) } })
    assert.ok([126, 127].includes(out.status), `${path}: ${out.status}`)
    assert.equal(String(out.stdout), '')
    assert.match(String(out.stderr), /^env: .*(node|interpreter)/)
  }

  // The system searches PATH: relative and empty entries, and on past an entry it cannot use.
  const tools = dir('cwd', 'tools')
  chmodSync(file(join(tools, 'node'), '#!/bin/sh\nexit 9\n'), 0o755)
  for (const [path, at, status] of [['tools', cwd, 9], ['./tools', cwd, 9], ['', tools, 9], [`${join(scratch, 'empty')}:`, tools, 9],
    [`${join(scratch, 'decoy')}:${join(scratch, 'empty')}:${copy}:${nodeDir}`, cwd, 7]]) {
    const out = run(binary, ['finish'], { env: { CREW_HOME: echo, PATH: path }, at })
    assert.equal(out.status, status, `${path}: ${out.stderr}`)
  }

  // An argument that is not UTF-8 is refused before node starts. A shell passes the raw byte.
  refusal(run('/bin/sh', ['-c', '"$0" finish "$(printf "\\377")"', binary], { env: { CREW_HOME: echo } }), 1, /^crew finish: .* not UTF-8/)

  // An unset PATH never means the current folder.
  const stub = dir('stub')
  chmodSync(file(join(stub, 'node'), '#!/bin/sh\nexit 66\n'), 0o755)
  const unset = spawnSync(binary, ['finish'], { cwd: stub, env: { HOME: base.HOME, CREW_HOME: echo }, input: '' })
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
    const child = spawn(binary, ['finish'], { cwd, env: { ...base, CREW_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] })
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
  // `lean` is Blood's own verb, refused without its flag while a step is pass-through.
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

try {
  await main()
  console.log('dispatch check: ok')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
