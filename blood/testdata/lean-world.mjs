// The world of Blood lanes: a bare origin, a `gh` double and an ACP agent that does each seat's
// work from the prompt it is sent, over the replayed claude recording. A lane's mode says what its seats do. Argv: CREW_BINARY SCRATCH.
import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [crew, scratch] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
const checkout = join(here, '..', '..')

const agentSource = (task, work, mode) => `#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const task = ${JSON.stringify(task)}, work = ${JSON.stringify(work)}, mode = ${JSON.stringify(mode)}
const replay = spawn(process.execPath, [${JSON.stringify(join(here, 'seat-replay.mjs'))}], { stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, SEAT_FIXTURE: ${JSON.stringify(join(checkout, 'test/fixtures/acp/claude-turn.ndjson'))} } })
replay.on('exit', (code) => process.exit(code ?? 1))
function act(prompt) {
  const [, role, n] = /\\/(planner|builder|reviewer)-(\\d+)\\.json/.exec(prompt)
  const repaired = existsSync(task + '/asked')
  // Turns are numbered over the lane; a seat acts on how many turns its own role has had.
  const seen = task + '/count-' + role, ids = existsSync(seen) ? readFileSync(seen, 'utf8').split(' ') : []
  if (!ids.includes(n)) { ids.push(n); writeFileSync(seen, ids.join(' ')) }
  const nth = ids.indexOf(n) + 1
  // A test holds a role's turn to request a pause while it runs, then releases it.
  if (existsSync(task + '/hold-' + role)) {
    writeFileSync(task + '/held', '')
    for (let i = 0; i < 1500 && !existsSync(task + '/release'); i++) spawnSync('sleep', ['0.02'])
  }
  const envelope = (details, status = 'done') => writeFileSync(task + '/' + role + '-' + n + '.json', JSON.stringify({ role, id: 'lane.' + role + '.' + n, status, summary: 'ok', details }))
  if (role === 'planner') {
    writeFileSync(task + '/plan.md', '# Plan\\n\\n## Drill steps\\n\\nRun it.\\n')
    const subject = mode === 'repair' && !repaired ? 'no type' : 'feat(greet): add a greeting'
    if (mode === 'repair') writeFileSync(task + '/asked', '')
    envelope({ subject, plan_path: task + '/plan.md', tests: [], files_in_scope: ['a.txt'] })
  } else if (role === 'builder') {
    // The test sends TERM once stop.ready exists; a held prompt is never answered.
    const ready = () => writeFileSync(task + '/stop.ready', '')
    if (mode === 'stop-working' || (mode === 'stop-rerun' && existsSync(task + '/asked'))) { ready(); return 'hold' }
    if (mode === 'stop-rerun') { writeFileSync(task + '/asked', ''); process.exit(3) }
    if (mode === 'stop-overloaded') return 'overloaded'
    if (mode === 'stop-teardown') {
      // A member of the seat's group that stops crew when the teardown signals it, after the turn failed.
      spawn('sh', ['-c', 'trap "kill -TERM $(cat "$0/crew.pid"); exit" TERM; : > "$0/trapped"; sleep 30 & wait', task], { stdio: 'ignore' })
      while (!existsSync(task + '/trapped')) spawnSync('sleep', ['0.02'])
      process.exit(3)
    }
    writeFileSync(work + '/a.txt', 'hello ' + nth + '\\n')
    const sh = (line) => spawnSync('sh', ['-c', line], { cwd: work })
    if (mode === 'rework' && nth === 2) writeFileSync(work + '/late.txt', 'late\\n')
    if (mode === 'conflict' || mode === 'moved-base') sh('git clone -q -b trunk ../origin.git ../other && cd ../other && echo theirs > ' + (mode === 'conflict' ? 'a.txt' : 'b.txt') + ' && git add -A && git commit -qm theirs && git push -q origin trunk')
    if (mode === 'stray-protected') sh('mkdir -p guard && echo x > guard/x')
    if (mode === 'taken') sh('git push -q origin $(git commit-tree -p HEAD -m other HEAD^{tree}):refs/heads/lane')
    if (mode === 'commits') { spawnSync('git', ['add', '-A'], { cwd: work }); spawnSync('git', ['commit', '-qm', 'seat'], { cwd: work }) }
    if (mode === 'question') envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    else if (mode === 'silent') envelope({ summary: 'stuck' }, 'escalate')
    else if (mode === 'continue' && nth === 1) envelope({ summary: 'half' }, 'insufficient')
    else envelope({ summary: 'added', tests: [], notes: 'built' })
    if (mode === 'stop-returned') { ready(); return 'hold' }
  } else {
    if (mode === 'stray') writeFileSync(work + '/stray.txt', 'x')
    // What the prescribed command shows this reviewer.
    const [, tree] = /changed since tree ([0-9a-f]{40})/.exec(prompt) ?? []
    if (tree) writeFileSync(task + '/delta', spawnSync('git', ['diff', '--name-status', tree], { cwd: work, encoding: 'utf8' }).stdout)
    const changes = mode === 'rounds' || mode === 'one-round' || (['rework', 'part-read'].includes(mode) && nth === 1)
    const findings = changes ? [{ id: 'F1', severity: 'must-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }] : []
    envelope({ verdict: changes ? 'changes-needed' : 'pass', findings, closed: ['rework', 'part-read'].includes(mode) && nth === 2 ? [{ id: 'F1', evidence: 'fixed' }] : [], quality: [], requirements: [{ requirement: 'greet', status: 'met', evidence: 'read' }], failure_modes: [], coverage: { read: ['a.txt'], complete: mode !== 'part-read' || nth === 2 } })
  }
}
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line)
  const held = frame.method === 'session/prompt' && act(frame.params.prompt.map((part) => part.text).join(''))
  if (held === 'overloaded') return void process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'busy', data: { errorKind: 'overloaded' } } }) + '\\n')
  if (held === 'hold') return
  replay.stdin.write(line + '\\n')
}).on('close', () => replay.stdin.end())
`

const seat = { agent: 'claude', model: 'anthropic/m', effort: 'low', advisor: null }

// `name` and `checkoutName` tell two worlds of one mode apart; a checkpoint wants `dt-<lane>`.
function world(mode, name = mode, checkoutName = 'work') {
  const root = join(scratch, name)
  const [origin, work, home, bin] = ['origin.git', checkoutName, 'home', 'bin'].map((part) => join(root, part))
  // Where `crew start` puts a lane, so both runtimes' readers find it.
  const task = join(home, '.crew/dt-lane/lane/task')
  for (const dir of [task, bin, join(home, '.crew')]) mkdirSync(dir, { recursive: true })
  const gh = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2), open = ${JSON.stringify(join(root, 'pr.json'))}
appendFileSync(${JSON.stringify(join(root, 'gh.log'))}, JSON.stringify(args) + '\\n')
if (args[1] === 'list') process.stdout.write(existsSync(open) ? readFileSync(open) : ${JSON.stringify(mode === 'other-base' ? '[{"number":2,"url":"https://example.invalid/pr/2","state":"OPEN","headRefName":"lane","baseRefName":"main","isCrossRepository":false}]' : '[]')})
else {
  const task = ${JSON.stringify(task)}
  if (args[1] === 'create' && existsSync(task + '/hold-gh')) {
    writeFileSync(task + '/held', '')
    for (let i = 0; i < 1500 && !existsSync(task + '/release'); i++) require('node:child_process').spawnSync('sleep', ['0.02'])
  }
  writeFileSync(open, JSON.stringify([{ number: 1, url: 'https://example.invalid/pr/1', state: 'OPEN', headRefName: 'lane', baseRefName: 'trunk', isCrossRepository: false }]))
}
`
  writeFileSync(join(bin, 'claude-agent-acp'), agentSource(task, work, mode))
  writeFileSync(join(bin, 'gh'), gh)
  for (const name of ['claude-agent-acp', 'gh']) chmodSync(join(bin, name), 0o755)
  writeFileSync(join(bin, 'package.json'), '{"type":"commonjs"}')
  symlinkSync('/bin/sh', join(bin, 'claude'))
  // A builder is refused where `fff-mcp` is not installed; the replayed seat never starts it.
  symlinkSync('/bin/sh', join(bin, 'fff-mcp'))
  writeFileSync(join(home, '.crew/settings.json'), '{"runEndCommand":"/usr/bin/true"}')
  writeFileSync(join(task, '../crew.json'), '{"members":{"planner":{"agent":"claude","transport":"lean-acp"}}}')

  const env = { ...process.env, CREW_MEMORY_DIR: undefined, PATH: `${bin}:${process.env.PATH}`, HOME: home, CREW_HOME: checkout, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  delete env.CREW_BLOOD_LOOP
  const git = (cwd, ...args) => {
    const ran = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
    assert.equal(ran.status, 0, ran.stderr)
    return ran.stdout.trim()
  }
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'clone', '-q', origin, work)
  git(work, 'checkout', '-q', '-b', 'trunk')
  writeFileSync(join(work, 'README.md'), 'x\n')
  writeFileSync(join(work, 'check.cjs'), mode === 'fast-differs' ? "const f = require('node:fs'); const said = f.existsSync('a.txt') ? f.readFileSync('a.txt', 'utf8') : 'hello 3'; if (!said.startsWith('hello 3')) { console.error(said + 'x'.repeat(3000)); process.exit(1) }\n" : "if (require('node:fs').existsSync('a.txt')) { console.error('greeting-broken'); process.exit(1) }\n")
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'base')
  git(work, 'push', '-q', 'origin', 'trunk')
  git(work, 'checkout', '-q', '-b', 'lane')

  const spec = { id: 'lane', cwd: work, taskDir: task, tier: 'build', shape: 'standard', brief: 'Greet. Closes #7.', source: 'issue 7', branch: 'lane', base: 'trunk', closes: [7], suiteGate: 'lane', roster: { overrides: { planner: seat, builder: seat, reviewer: seat } } }
  const specPath = join(root, 'lean.json')
  const lean = (changes = {}, flag = true) => {
    writeFileSync(specPath, JSON.stringify({ ...spec, ...changes }))
    return spawnSync(crew, ['lean', specPath], { cwd: work, env: flag ? { ...env, CREW_BLOOD_LOOP: '1' } : env, encoding: 'utf8', timeout: 90000 })
  }
  const journal = join(task, 'journal.jsonl')
  const rows = () => existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  // What each runtime's `lanes`, `show` and `steps` print over this lane.
  const read = (program, args) => {
    const ran = spawnSync(program, args, { cwd: work, env, encoding: 'utf8', timeout: 60000 })
    return { status: ran.status, stdout: ran.stdout.replace(/\d+s ago|\d+m ago/g, 'ago'), stderr: ran.stderr }
  }
  const readers = () => {
    for (const args of [['lanes'], ['show', 'lane'], ['steps']]) {
      const node = read(process.execPath, [join(checkout, 'bin/crew.mjs'), ...args])
      assert.equal(node.status, 0, `${mode}: ${args}: ${node.stderr}`)
      assert.deepEqual(read(crew, args), node, `${mode}: ${args}`)
    }
  }
  // Starts the lane and, unless the seat does it, sends TERM once `ready` holds.
  const stop = async (ready) => {
    writeFileSync(specPath, JSON.stringify(spec))
    const child = spawn(crew, ['lean', specPath], { cwd: work, env: { ...env, CREW_BLOOD_LOOP: '1' }, stdio: 'ignore' })
    writeFileSync(join(task, 'crew.pid'), String(child.pid))
    const ended = new Promise((done) => child.on('exit', (status, signal) => done({ status, signal })))
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
    if (ready) {
      while (!ready(task) && child.exitCode === null && child.signalCode === null) await new Promise((done) => setTimeout(done, 20))
      child.kill('SIGTERM')
    }
    const result = await ended
    clearTimeout(timer)
    return result
  }

  const prompt = (role, n) => JSON.parse(readFileSync(join(task, `lean/${role}/lane.${role}.${n}.jsonl`), 'utf8').split('\n')[0]).text
  return { prompt, root, origin, lean, rows, git, journal, readers, task, work, stop, spec, specPath, env, bin }
}

// Every refusal comes before any seat runs.
const refused = world('refused')
for (const [changes, flag] of [[{}, false], [{ tier: 'judge' }, true], [{ suiteGate: 'ci' }, true], [{ shape: 'finish' }, true], [{ roster: { overrides: { planner: { agent: 'muse', model: 'meta/m' } } } }, true]]) {
  const before = refused.rows().length
  assert.notEqual(refused.lean(changes, flag).status, 0)
  // Without the flag nothing is written; every other refusal is one stopped verdict and no seat.
  assert.deepEqual(refused.rows().slice(before).map((row) => [row.event, row.status]), flag ? [['verdict', 'stopped'], ['run-end-command', 'green']] : [])
}

// Mode, stop reason (null for an opened PR), seat turns by role.
const LANES = [
  ['pr', null, 'planner builder reviewer'],
  ['repair', null, 'planner planner builder reviewer'],
  ['rework', null, 'planner builder reviewer builder reviewer'],
  // A tier override can seat the tech-lead; the roster row names it.
  ['part-read', null, 'planner builder reviewer builder reviewer', { roster: { overrides: { planner: seat, builder: seat, reviewer: seat, 'tech-lead': { ...seat, tiers: { build: seat } } } } }],
  // Two failures that end in the same 2,000 characters are two failures.
  ['fast-differs', null, 'planner builder builder builder reviewer', { fastChecks: ['node check.cjs'], roster: { overrides: { planner: seat, builder: { ...seat, rounds: 3 }, reviewer: seat } } }],
  ['continue', null, 'planner builder builder reviewer'],
  ['rounds', 'lead-unavailable', 'planner builder reviewer builder reviewer'],
  ['question', 'lead-unavailable', 'planner builder'],
  ['silent', 'no-progress', 'planner builder builder'],
  ['commits', 'head-moved', 'planner builder'],
  ['stray', 'dirty-worktree', 'planner builder reviewer'],
  // A red fast check goes back to the builder, unless the base is red too.
  ['fast-red', 'no-progress', 'planner builder builder', { fastChecks: ['node check.cjs'] }],
  ['base-red', 'base-red', 'planner builder', { fastChecks: ['false'] }],
  // A protected path would raise the tier, which needs the unported second review.
  ['protected', 'seat-unmeasured', 'planner', { protectedPaths: ['a.txt'] }],
  // The builder's own changes are held to it too, not only the planned scope.
  ['stray-protected', 'seat-unmeasured', 'planner builder', { protectedPaths: ['guard/'] }],
  // A seat's `rounds` bounds its turns.
  ['one-round', 'lead-unavailable', 'planner builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: seat } } }],
  ['moved-base', null, 'planner builder reviewer'],
  ['conflict', 'rebase-conflict', 'planner builder reviewer'],
  ['taken', 'push-unmeasured', 'planner builder reviewer'],
  ['other-base', 'pr-unmeasured', 'planner builder reviewer'],
]
for (const [mode, reason, turns, changes] of LANES) {
  const lane = world(mode)
  const ran = lane.lean(changes)
  const rows = lane.rows()
  const context = () => `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['envelope', 'stage-end', 'verdict'].includes(row.event)))}`
  const result = JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}')
  assert.equal(result.reason, reason, context())
  assert.equal(ran.status, reason === null ? 0 : 1, context())
  assert.equal(rows.filter((row) => row.event === 'seat-turn').map((row) => row.role).join(' '), turns, context())
  assert.equal(rows.at(-1).event, 'run-end-command', context())
  assert.deepEqual(rows.slice(0, 2).map((row) => row.event), ['run-start', 'roster'], context())
  // One number per turn over the whole lane, as Node counts; a repair or rerun keeps its turn's.
  const issued = [...new Set(rows.filter((row) => row.event === 'seat-turn').map((row) => row.id))]
  assert.deepEqual(issued.map((id) => Number(id.split('.').at(-1))), issued.map((_, i) => i + 1), context())
  if (mode === 'fast-red') assert.match(lane.prompt('builder', 3), /greeting-broken/, context())
  // A repeat review is given the tree the last one read, unless that one left paths unread.
  if (mode === 'rework') {
    const [, tree] = /changed since tree ([0-9a-f]{40})\. Use git diff/.exec(lane.prompt('reviewer', 5)) ?? []
    assert.equal(lane.git(lane.work, 'show', `${tree}:a.txt`), 'hello 1', context())
    assert.equal(readFileSync(join(lane.task, 'delta'), 'utf8'), 'M\ta.txt\nA\tlate.txt\n', context())
  }
  if (mode === 'part-read') assert.match(lane.prompt('reviewer', 5), /\n## Full review\n/, context())
  assert.deepEqual(rows[1].seats.builder, { agent: 'claude', model: 'anthropic/m', effort: 'low' }, context())
  assert.deepEqual(Object.keys(rows[1].seats), ['lead', 'planner', 'builder', 'reviewer', ...(mode === 'part-read' ? ['tech-lead'] : [])], context())
  assert.equal(rows.find((row) => row.event === 'memory-empty').stage, 'plan', context())
  lane.readers()
  const pushed = lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane')
  if (reason !== null) {
    // A stopped lane opens no PR and ends in exactly one verdict. Only the publication stages can
    // stop with a commit made, and a remote branch someone else moved is left as it was.
    if (mode === 'taken') assert.equal(lane.git(lane.origin, 'log', '-1', '--format=%s', 'lane'), 'other')
    else assert.equal(pushed, '', mode)
    assert.equal(rows.some((row) => row.event === 'pr'), false, mode)
    assert.equal(rows.some((row) => row.event === 'commit'), ['conflict', 'taken', 'other-base'].includes(mode), mode)
    assert.equal(rows.filter((row) => row.status === 'stopped').length, 1, mode)
    continue
  }
  assert.equal(result.pr, 'https://example.invalid/pr/1')
  assert.match(lane.git(lane.origin, 'show', 'lane:a.txt'), /^hello \d$/)
  assert.equal(lane.git(lane.origin, 'rev-list', '--count', 'trunk..lane'), '1')
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /^feat\(greet\): add a greeting\n\nSource: "issue 7"\n\nCloses: #7$/)
  const created = readFileSync(join(lane.root, 'gh.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args[1] === 'create')
  assert.equal(created.length, 1)
  const body = created[0].join('\n')
  for (const step of ['proof', 'suite', 'outward-check', 'recheck', 'ci', 'lead', 'second-review']) assert.match(body, new RegExp(`- ${step}: not run \\(step-not-ported\\)`))
  assert.match(body, /\nHow: added\n/)
  assert.match(body, /Closes: #7/)
  assert.deepEqual(rows.find((row) => row.event === 'stage-end' && row.stage === 'suite').outcome, { status: 'unmeasured', reason: 'step-not-ported' })
}

// Pause and resume, both runtimes on the same scenario. Each pause is asked through the other
// runtime's verb.
const NODE = [process.execPath, join(checkout, 'crew/lean.mjs')]
const BLOOD = [crew, 'lean']
const NODE_PAUSE = [process.execPath, join(checkout, 'bin/crew.mjs'), 'pause', 'lane']
const BLOOD_PAUSE = [crew, 'pause', 'lane']
const until = async (ready, what) => {
  for (let i = 0; !ready(); i++) {
    assert.ok(i < 3000, what)
    await new Promise((done) => setTimeout(done, 20))
  }
}
// Starts a lane as `crew start` does, its pid in `run.pid`.
function launch(lane, program, changes = {}) {
  // `crew pause` finds a lane by the spec in its task folder.
  const specPath = join(lane.task, 'lean.json')
  writeFileSync(specPath, JSON.stringify({ ...lane.spec, roster: { ...lane.spec.roster, files: [] }, suite: { command: 'true', args: [], timeoutMs: 60000 }, ...changes }))
  const child = spawn(program[0], [...program.slice(1), specPath], { cwd: lane.work, env: { ...lane.env, CREW_BLOOD_LOOP: '1' } })
  writeFileSync(join(lane.task, 'run.pid'), `${child.pid} ${Date.now()}\n`)
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { out += data })
  const timer = setTimeout(() => child.kill('SIGKILL'), 90000)
  const ended = new Promise((done) => child.on('close', (status, signal) => { clearTimeout(timer); done({ status, signal, out }) }))
  return { child, ended, output: () => out }
}
const verb = (lane, [program, ...args]) => spawnSync(program, args, { cwd: lane.work, env: lane.env, encoding: 'utf8', timeout: 60000 })
// Runs a lane that is asked to pause while `held` holds it.
async function pausedRun(lane, program, held, ask, changes, during = () => {}) {
  for (const file of ['held', 'release']) rmSync(join(lane.task, file), { force: true })
  writeFileSync(join(lane.task, 'hold-' + held), '')
  const run = launch(lane, program, changes)
  await until(() => existsSync(join(lane.task, 'held')) || run.child.exitCode !== null, `${held} was never held`)
  const asked = verb(lane, ask)
  assert.equal(asked.status, 0, `${asked.stderr}\n${run.output()}`)
  during()
  rmSync(join(lane.task, 'hold-' + held))
  writeFileSync(join(lane.task, 'release'), '')
  return run.ended
}
const verdictOf = (lane) => lane.rows().filter((row) => row.event === 'verdict' && row.status === 'stopped').at(-1)
const turnsOf = (lane) => [...new Map(lane.rows().filter((row) => row.event === 'seat-turn').map((row) => [row.id, row.role])).values()].join(' ')
const resume = (lane, guidance) => ({ resume: { continuation: join(lane.task, verdictOf(lane).observation.continuation), guidance } })
const invocations = (lane) => readdirSync(lane.task).filter((name) => name.startsWith('pause-'))
function moveBase(lane) {
  lane.git(lane.root, 'clone', '-q', '-b', 'trunk', lane.origin, 'other')
  const other = join(lane.root, 'other')
  writeFileSync(join(other, 'b.txt'), 'theirs\n')
  lane.git(other, 'add', '-A')
  lane.git(other, 'commit', '-qm', 'theirs')
  lane.git(other, 'push', '-q', 'origin', 'trunk')
}

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
// Puts a `git` that runs `body` ahead of the real one.
function gitDouble(lane, body) {
  writeFileSync(join(lane.bin, 'git'), `#!/bin/sh\n${body}`)
  chmodSync(join(lane.bin, 'git'), 0o755)
}
// Lists the task folder when a checkpoint is committed: no pause invocation is open by then.
const atCapture = (lane) => `*" commit-tree "*) ls '${lane.task}' > '${lane.task}/at-capture';;`
const closedAtCapture = (lane) => assert.doesNotMatch(readFileSync(join(lane.task, 'at-capture'), 'utf8'), /^pause-[^.]*$/m)

const seen = {}
for (const [runtime, program, ask] of [['blood', BLOOD, NODE_PAUSE], ['node', NODE, BLOOD_PAUSE]]) {
  const lane = world('rework', `cont-${runtime}`, 'dt-lane')
  const stops = [], next = []
  const note = (ran) => {
    const row = verdictOf(lane)
    assert.equal(row?.reason, 'paused', `${runtime}: ${ran.out}\n${JSON.stringify(row)}`)
    assert.match(row.checkpoint ?? '', /^[0-9a-f]{40}$/, `${runtime}: ${row.checkpointReason}`)
    assert.equal(lane.git(lane.work, 'rev-parse', 'refs/crew/lane/checkpoint'), row.checkpoint)
    assert.deepEqual(invocations(lane), [], runtime)
    stops.push([row.observation.lastStage, row.stage, turnsOf(lane)])
    next.push(row.observation.nextStage)
  }
  note(await pausedRun(lane, program, 'builder', ask))
  // A changed checkout stays paused and starts no seat; Node's finish refuses Blood's record.
  if (runtime === 'blood') {
    const notes = join(lane.root, 'notes.txt')
    writeFileSync(notes, 'go on\n')
    const returned = verb(lane, [process.execPath, join(checkout, 'bin/crew.mjs'), 'finish', 'lane', '--return', notes])
    assert.notEqual(returned.status, 0)
    assert.match(returned.stderr + returned.stdout, /cannot read lane lane's pause record/)
    const first = resume(lane, 'first words'), built = readFileSync(join(lane.work, 'a.txt'), 'utf8')
    writeFileSync(join(lane.work, 'a.txt'), 'edited\n')
    const before = lane.rows().length
    gitDouble(lane, `case " $* " in ${atCapture(lane)} esac\nexec '${REAL_GIT}' "$@"\n`)
    const ran = await launch(lane, program, first).ended
    rmSync(join(lane.bin, 'git'))
    closedAtCapture(lane)
    const added = lane.rows().slice(before)
    assert.deepEqual(added.map((row) => row.event), ['verdict', 'run-end-command'], ran.out)
    assert.deepEqual([added[0].reason, added[0].observation.changed, added[0].observation.unreadable, added[0].observation.continuation], ['paused', ['a.txt'], undefined, first.resume.continuation.slice(lane.task.length + 1)])
    assert.match(ran.out, /changed while it was paused; changed paths: .*a\.txt.*Restore it/)
    assert.equal(readFileSync(join(lane.work, 'a.txt'), 'utf8'), 'edited\n')
    writeFileSync(join(lane.work, 'a.txt'), built)
    // Another branch at the same commit changes no path, so only the line says what to restore.
    const head = lane.git(lane.work, 'rev-parse', 'HEAD')
    lane.git(lane.work, 'checkout', '-q', '-b', 'elsewhere')
    const moved = await launch(lane, program, first).ended
    assert.ok(moved.out.includes(`(branch or HEAD). Restore it, on refs/heads/lane at ${head}`), moved.out)
    lane.git(lane.work, 'checkout', '-q', 'lane')
  }
  note(await pausedRun(lane, program, 'reviewer', ask, resume(lane, 'first words')))
  assert.match(lane.prompt('reviewer', 3), /first words/, runtime)
  // The base moves while the lane is paused, under a refspec that does not fetch it.
  moveBase(lane)
  lane.git(lane.work, 'config', 'remote.origin.fetch', '+refs/heads/lane*:refs/remotes/origin/lane*')
  const ran = await launch(lane, program, resume(lane, 'second words')).ended
  assert.equal(ran.status, 0, `${runtime}: ${ran.out}`)
  for (const words of [/first words/, /second words/]) assert.match(lane.prompt('builder', 4), words, runtime)
  lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
  assert.equal(lane.rows().filter((row) => row.event === 'run-start').length, 1, runtime)
  seen[runtime] = { stops, next, turns: turnsOf(lane) }
}
// The same pauses after the same turns, so no turn is repeated. Blood has no `build-paths` stage
// yet and no second review, which is Node's one turn more.
assert.deepEqual(seen.blood.stops, seen.node.stops)
assert.deepEqual([seen.blood.next, seen.node.next], [['fast-check', 'build'], ['build-paths', 'build']])
assert.equal(seen.node.turns, `${seen.blood.turns} reviewer`)

// A request taken after the last rebase: the resumed run takes the moved base in before publishing.
{
  const lane = world('cont', 'cont-late', 'dt-lane')
  // Once `late` exists, the next rebase raises the request.
  gitDouble(lane, `'${REAL_GIT}' "$@"; code=$?\ncase " $* " in *" rebase "*) [ -f '${lane.task}/late' ] && for d in '${lane.task}'/pause-*; do : > "$d/request"; done;; esac\nexit $code\n`)
  writeFileSync(join(lane.task, 'hold-reviewer'), '')
  const run = launch(lane, BLOOD)
  await until(() => existsSync(join(lane.task, 'held')), 'the reviewer was never held')
  for (const file of ['late', 'release']) writeFileSync(join(lane.task, file), '')
  rmSync(join(lane.task, 'hold-reviewer'))
  const stopped = await run.ended
  assert.equal(verdictOf(lane)?.observation.nextStage, 'recheck', stopped.out)
  rmSync(join(lane.task, 'late'))
  moveBase(lane)
  const ran = await launch(lane, BLOOD, resume(lane)).ended
  assert.equal(ran.status, 0, ran.out)
  lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
  assert.equal(turnsOf(lane), 'planner builder reviewer')
}

// Paused between the last fetch and the last rebase, then resumed where the base cannot be fetched:
// nothing is rebased on the old base or published.
{
  const lane = world('cont', 'cont-unfetched', 'dt-lane')
  // Once `late` exists the next fetch raises the request; once `offline` exists every fetch fails.
  gitDouble(lane, `case " $* " in *" fetch "*) [ -f '${lane.task}/offline' ] && exit 1;; esac\n'${REAL_GIT}' "$@"; code=$?\ncase " $* " in *" fetch "*) [ -f '${lane.task}/late' ] && for d in '${lane.task}'/pause-*; do : > "$d/request"; done;; esac\nexit $code\n`)
  writeFileSync(join(lane.task, 'hold-reviewer'), '')
  const run = launch(lane, BLOOD)
  await until(() => existsSync(join(lane.task, 'held')), 'the reviewer was never held')
  for (const file of ['late', 'release']) writeFileSync(join(lane.task, file), '')
  rmSync(join(lane.task, 'hold-reviewer'))
  const stopped = await run.ended
  assert.equal(verdictOf(lane)?.observation.nextStage, 'rebase', stopped.out)
  rmSync(join(lane.task, 'late'))
  moveBase(lane)
  writeFileSync(join(lane.task, 'offline'), '')
  const ran = await launch(lane, BLOOD, resume(lane)).ended
  assert.equal(verdictOf(lane).reason, 'rebase-failed', ran.out)
  assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '')
}

{
  // A rebase that gives no answer says why.
  const lane = world('cont', 'rebase-signal', 'dt-lane')
  gitDouble(lane, `case " $* " in *" rebase --abort "*) ;; *" rebase "*) kill -KILL $$;; ${atCapture(lane)} esac\nexec '${REAL_GIT}' "$@"\n`)
  const ran = await launch(lane, BLOOD).ended
  const row = verdictOf(lane)
  assert.equal(row?.reason, 'rebase-failed', ran.out)
  assert.match(row.observation.detail, /^signal/)
  closedAtCapture(lane)
}

// A recorded PR ends the pause: a request made while the PR was being opened is not taken.
{
  const lane = world('cont', 'cont-published', 'dt-lane')
  const ran = await pausedRun(lane, BLOOD, 'gh', BLOOD_PAUSE)
  assert.equal(ran.status, 0, ran.out)
  assert.equal(verdictOf(lane), undefined)
  assert.deepEqual(invocations(lane), [])
  for (const ask of [BLOOD_PAUSE, NODE_PAUSE]) assert.match(verb(lane, ask).stderr, /already has a recorded PR/)
}

// A checkout that cannot be read cannot be paused.
{
  const lane = world('cont', 'cont-unreadable', 'dt-lane')
  const ran = await pausedRun(lane, BLOOD, 'planner', BLOOD_PAUSE, {}, () => {
    rmSync(join(lane.work, 'README.md'))
    assert.equal(spawnSync('mkfifo', [join(lane.work, 'README.md')]).status, 0)
    // Staged first: Git does not list an untracked pipe.
    const pipes = Array.from({ length: 41 }, (_, i) => join(lane.work, `pipe-${i}`))
    for (const pipe of pipes) writeFileSync(pipe, '')
    lane.git(lane.work, 'add', '-A', '--', 'pipe-*')
    for (const pipe of pipes) rmSync(pipe)
    assert.equal(spawnSync('mkfifo', pipes).status, 0)
  })
  assert.equal(verdictOf(lane).reason, 'runner-threw', ran.out)
  assert.match(verdictOf(lane).observation.threw, /README\.md.*could not be resumed/)
  // Node names 40 at most.
  assert.equal(JSON.parse(/\[.*\]/.exec(verdictOf(lane).observation.threw)[0]).length, 40)
  assert.deepEqual(readdirSync(lane.task).filter((name) => name.startsWith('continuation-')), [])
  // A record Node wrote is named as Node's, before any seat, and the lane's last stop stays as it was.
  const before = lane.rows().length
  const refusedRun = lane.lean({ resume: { continuation: join(lane.task, 'continuation-01234567-89ab-4cde-a012-3456789abcde.bin') } })
  assert.match(refusedRun.stderr, /written by Node/)
  assert.deepEqual(lane.rows().slice(before).map((row) => row.event), ['run-end-command'])
}

// A killed run is recorded `run-died` by the readers, as on Node, and leaves nothing to resume.
{
  const lane = world('cont', 'cont-killed', 'dt-lane')
  writeFileSync(join(lane.task, 'hold-builder'), '')
  const run = launch(lane, BLOOD)
  await until(() => existsSync(join(lane.task, 'held')), 'the builder was never held')
  run.child.kill('SIGKILL')
  writeFileSync(join(lane.task, 'release'), '')
  assert.equal((await run.ended).signal, 'SIGKILL')
  lane.readers()
  assert.match(verb(lane, [crew, 'show', 'lane']).stdout, /run-died/)
  assert.deepEqual(readdirSync(lane.task).filter((name) => name.startsWith('continuation-')), [])
}

// A stop signal ends the lane where it is: no rerun, no retry, no review, nothing committed or pushed.
const held = (task) => existsSync(join(task, 'stop.ready'))
// The refused turn's row is written just before the retry's sleep, where no watcher is open.
const asleep = (task) => {
  const session = join(task, 'lean/builder/lane.builder.2.jsonl')
  return existsSync(session) && readFileSync(session, 'utf8').includes('"type":"turn"')
}
for (const [mode, ready, sessions] of [
  ['stop-working', held, ['lane.builder.2.jsonl']],
  ['stop-returned', held, ['lane.builder.2.jsonl']],
  ['stop-rerun', held, ['lane.builder.2.jsonl', 'lane.builder.2.rerun.jsonl']],
  ['stop-overloaded', asleep, ['lane.builder.2.jsonl']],
  ['stop-teardown', null, ['lane.builder.2.jsonl']],
]) {
  const lane = world(mode)
  assert.deepEqual(await lane.stop(ready), { status: null, signal: 'SIGTERM' }, mode)
  assert.deepEqual(readdirSync(join(lane.task, 'lean/builder')).filter((name) => name.endsWith('.jsonl')).sort(), sessions, mode)
  assert.equal(existsSync(join(lane.task, 'lean/reviewer')), false, mode)
  assert.deepEqual(lane.rows().filter((row) => row.event === 'seat-turn' && row.role !== 'planner').map((row) => row.id), mode === 'stop-rerun' ? ['lane.builder.2'] : [], mode)
  assert.equal(lane.git(lane.work, 'rev-list', '--count', 'trunk..lane'), '0', mode)
  assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '', mode)
}
