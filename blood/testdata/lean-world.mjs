// The world of Blood lanes: a bare origin, a `gh` double and an ACP agent that does each seat's
// work from the prompt it is sent, over the replayed claude recording. A lane's mode says what its seats do. Argv: CREW_BINARY SCRATCH.
import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { proveTests } from '../../crew/proof.mjs'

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
  const envelope = (details, status = 'done') => writeFileSync(task + '/' + role + '-' + n + '.json', JSON.stringify({ role, id: 'lane.' + role + '.' + n, status, summary: 'ok', details }))
  if (role === 'planner') {
    writeFileSync(task + '/plan.md', '# Plan\\n\\n## Drill steps\\n\\nRun it.\\n')
    const subject = mode === 'repair' && !repaired ? 'no type' : 'feat(greet): add a greeting'
    if (mode === 'repair') writeFileSync(task + '/asked', '')
    const proof = mode.startsWith('proof')
    envelope({ subject, plan_path: task + '/plan.md', tests: proof ? [{ file: 'a.test.mjs', title: 'greets' }] : [], files_in_scope: proof ? ['a.txt', 'a.test.mjs'] : ['a.txt'] })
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
    else if (mode.startsWith('proof') && mode !== 'proof-silent') {
      const body = mode === 'proof-unproven' ? 'assert.ok(true)' : mode === 'proof-timeout' ? 'return new Promise((done) => setTimeout(done, 60000))' : "assert.match(readFileSync(new URL('./a.txt', import.meta.url), 'utf8'), /^hello/)"
      writeFileSync(work + '/a.test.mjs', "import test from 'node:test'\\nimport assert from 'node:assert/strict'\\nimport { readFileSync } from 'node:fs'\\ntest('greets', () => { " + body + " })\\n")
      envelope({ summary: 'added', tests: [{ file: 'a.test.mjs', title: 'greets' }], notes: 'built' })
    } else envelope({ summary: 'added', tests: [], notes: 'built' })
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

function world(mode) {
  const root = join(scratch, mode)
  const [origin, work, home, bin] = ['origin.git', 'work', 'home', 'bin'].map((name) => join(root, name))
  // Where `crew start` puts a lane, so both runtimes' readers find it.
  const task = join(home, '.crew/dt-lane/lane/task')
  for (const dir of [task, bin, join(home, '.crew')]) mkdirSync(dir, { recursive: true })
  const gh = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2), open = ${JSON.stringify(join(root, 'pr.json'))}
appendFileSync(${JSON.stringify(join(root, 'gh.log'))}, JSON.stringify(args) + '\\n')
if (args[1] === 'list') process.stdout.write(existsSync(open) ? readFileSync(open) : ${JSON.stringify(mode === 'other-base' ? '[{"number":2,"url":"https://example.invalid/pr/2","state":"OPEN","headRefName":"lane","baseRefName":"main","isCrossRepository":false}]' : '[]')})
else writeFileSync(open, JSON.stringify([{ number: 1, url: 'https://example.invalid/pr/1', state: 'OPEN', headRefName: 'lane', baseRefName: 'trunk', isCrossRepository: false }]))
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
  // A proof entry's runner: it reports only where the builder's `a.txt` is.
  const runner = "const f = require('node:fs'); if (!f.existsSync('a.txt')) process.exit(1); f.writeFileSync(process.argv[2], '<testsuite><testcase name=\"greets\"/></testsuite>')\n"
  writeFileSync(join(work, 'check.cjs'), ['proof-absent', 'proof-unmeasured', 'proof-base-red'].includes(mode) ? runner : mode === 'fast-differs' ? "const f = require('node:fs'); const said = f.existsSync('a.txt') ? f.readFileSync('a.txt', 'utf8') : 'hello 3'; if (!said.startsWith('hello 3')) { console.error(said + 'x'.repeat(3000)); process.exit(1) }\n" : "if (require('node:fs').existsSync('a.txt')) { console.error('greeting-broken'); process.exit(1) }\n")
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
    return read(crew, ['show', 'lane']).stdout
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
  return { prompt, root, origin, lean, rows, git, journal, readers, task, work, stop }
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
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /^feat\(greet\): add a greeting\n\nSource: "issue 7"\n\n## Measurements\n- proof: none, no criterion is machine-checked\n\nCloses: #7$/)
  const created = readFileSync(join(lane.root, 'gh.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args[1] === 'create')
  assert.equal(created.length, 1)
  const body = created[0].join('\n')
  for (const step of ['suite', 'outward-check', 'recheck', 'ci', 'lead', 'second-review']) assert.match(body, new RegExp(`- ${step}: not run \\(step-not-ported\\)`))
  assert.match(body, /\nHow: added\n/)
  assert.match(body, /Proof: no criterion is machine-checked\./)
  assert.match(body, /Closes: #7/)
  assert.deepEqual(rows.find((row) => row.event === 'stage-end' && row.stage === 'suite').outcome, { status: 'unmeasured', reason: 'step-not-ported' })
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

// The proof step. Where an attempt ran, Node's `proveTests` over the same worktree reads the same rows;
// the `check` rows carry the status and reason Node's loop journals over them.
const outcome = (got) => ({ status: got.status, reason: got.reason ?? null, rows: got.rows.map((row) => [row.file, row.title, row.base.state, row.base.reason ?? null, row.build.state, row.build.reason ?? null, row.proven, row.reason ?? null]) })
const entry = (more) => ({ project: { proof: [{ match: '*.test.mjs', run: 'node check.cjs {report}', ...more }] } })
for (const [mode, reason, turns, checks, changes] of [
  ['proof', null, 'planner builder reviewer', [['green', null]]],
  ['proof-silent', 'no-progress', 'planner builder builder', []],
  ['proof-unproven', 'no-progress', 'planner builder builder', [['red', 'proof-unproven'], ['red', 'proof-unproven']]],
  ['proof-setup', 'setup-failed', 'planner builder', [['unmeasured', 'setup-failed']], { project: { proof: [], worktreeSetup: 'false' } }],
  ['proof-timeout', 'proof-timeout', 'planner builder', [['unmeasured', 'proof-timeout'], ['unmeasured', 'proof-timeout']], { proofTimeoutMs: 2000 }],
  ['proof-absent', null, 'planner builder reviewer', [['green', null]], entry({ newTestFile: true })],
  ['proof-unmeasured', 'base-build-unmeasured', 'planner builder', [['unmeasured', 'base-build-unmeasured']], entry()],
  ['proof-base-red', 'base-red', 'planner builder', [['unmeasured', 'base-build-unmeasured']], { ...entry(), fastChecks: ['test -f a.txt'] }],
]) {
  const lane = world(mode)
  const ran = lane.lean(changes)
  const rows = lane.rows()
  const context = () => `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['check', 'stage-end', 'verdict'].includes(row.event)))}`
  assert.equal(JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}').reason, reason, context())
  assert.equal(rows.filter((row) => row.event === 'seat-turn').map((row) => row.role).join(' '), turns, context())
  const checked = rows.filter((row) => row.event === 'check' && row.check === 'proof')
  assert.deepEqual(checked.map((row) => [row.result.status, row.result.reason]), checks, context())
  assert.equal(rows.findLast((row) => row.event === 'verdict').stage, reason === 'base-red' ? 'base-fast-check' : reason === null ? 'review' : null, context())
  const shown = lane.readers()
  if (mode === 'proof-silent') assert.match(lane.prompt('builder', 3), /proof/, context())
  if (mode === 'proof-timeout') {
    assert.deepEqual(checked.map((row) => [row.result.proofTimeoutMs, row.retryOfTimeoutMs, row.timeoutMs]), [[2000, undefined, undefined], [4000, 2000, 4000]], context())
    assert.deepEqual(rows.at(-2).observation, checked[1].result, context())
    assert.match(shown, /Test: .*greets/, context())
  } else if (checks.length) {
    const node = await proveTests({ cwd: lane.work, base: lane.git(lane.work, 'rev-parse', 'trunk'), tests: [{ file: 'a.test.mjs', title: 'greets' }], lane: 'lane', ...changes, ...changes?.project })
    assert.deepEqual(outcome(checked[0].result).rows, outcome(node).rows, context())
    assert.equal(checked[0].result.setupReason, node.setupReason, context())
  }
  const said = { proof: 'red on the old source', 'proof-absent': 'test file absent on the old source (base-test-absent)' }[mode]
  if (said) {
    assert.ok(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane').includes(`\n## Measurements\n- proof: a.test.mjs "greets": ${said}, green on the build\n`), context())
    const body = readFileSync(join(lane.root, 'gh.log'), 'utf8')
    assert.ok(body.includes(`a.test.mjs: greets ${mode === 'proof' ? 'was red on the old source' : 'had its test file absent on the old source (base-test-absent)'}, green on the build.`), context())
  } else assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '', context())
}
