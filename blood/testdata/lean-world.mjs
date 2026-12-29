// The world of Blood lanes: a bare origin, a `gh` double and an ACP agent that does each seat's
// work from the prompt it is sent, over the replayed claude recording. A lane's mode says what its seats do. Argv: CREW_BINARY SCRATCH.
import { publishedOpenPoints } from '../../crew/finish.mjs'
import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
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
    // An open-findings turn: a saved test and an answer for each owed item, or a first return that changed nothing.
    if (mode === 'outward-held' && nth === 2) return void envelope({ summary: 'nothing to do' }, 'insufficient')
    const owed = [...prompt.matchAll(/^(\{"id":"outward-item-.*)$/gm)].map((found) => JSON.parse(found[1]))
    for (const { candidate } of owed) writeFileSync(candidate, mode === 'outward-items'
      ? "import test from 'node:test'\\nimport assert from 'node:assert'\\nimport { readFileSync } from 'node:fs'\\ntest('greets', () => assert.equal(readFileSync('a.txt', 'utf8'), 'hello 2\\\\n'))\\n"
      // A saved test that writes into the lane, which the guard stops.
      : mode === 'outward-touched' ? "import test from 'node:test'\\nimport { writeFileSync } from 'node:fs'\\ntest('greets', () => writeFileSync(" + JSON.stringify(work + '/stray') + ", 'x'))\\n"
      // One that is still running when the lane is told to stop.
      : mode === 'outward-signal' ? "import test from 'node:test'\\nimport { writeFileSync } from 'node:fs'\\ntest('greets', async () => { writeFileSync(" + JSON.stringify(task + '/stop.ready') + ", ''); await new Promise((done) => setTimeout(done, 30000)) })\\n"
      : 'saved test\\n')
    writeFileSync(work + '/a.txt', 'hello ' + nth + '\\n')
    if (owed.length && mode === 'outward-measured') {
      // One item left, one without a test, one whose test is green before the fix and one still red after it.
      for (const [at, pass] of [[2, true], [3, false]]) writeFileSync(owed[at].candidate, "import test from 'node:test'\\nimport assert from 'node:assert'\\ntest('t', () => assert.ok(" + pass + "))\\n")
      const answers = [{ result: 'left', reason: 'item-wrong', citation: 'a.txt:1' }, { result: 'untested', reason: 'no seam', writer: 'a.txt:1' }, ...['g', 'r'].map((name) => ({ result: 'fixed', file: name + '.test.mjs', title: 't', input: 'run it', writer: 'a.txt:1' }))]
      return void envelope({ summary: 'answered', tests: [], notes: 'built', outwardAnswers: owed.map(({ id }, at) => ({ id, ...answers[at] })) })
    }
    if (owed.length) return void envelope({ summary: 'fixed it', tests: [], notes: 'built', outwardAnswers: owed.map(({ id }) => ({ id, result: 'fixed', file: 'o.test.mjs', title: 'greets', input: 'run it', writer: 'a.txt:1' })) })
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
  } else if (prompt.includes('Use status done for a completed report')) {
    const item = (id, kind) => ({ id, kind, location: 'a.txt:1', other: 'README.md:1', summary: 'The ' + kind + ' point. Closes #7.', fix: 'say it' })
    envelope(mode === 'outward-held' ? { items: [item('D1', 'docs')] } : ['outward-items', 'outward-touched', 'outward-staged'].includes(mode) || mode === 'outward-signal' ? { items: [item('O1', 'reader'), item('D1', 'docs'), { id: 'bad' }] } : mode === 'outward-measured' ? { items: ['L', 'U', 'G', 'R'].map((id) => item(id, 'reader')) } : mode === 'outward-refused' ? { items: {} } : { items: [] })
  } else {
    if (mode === 'stray') writeFileSync(work + '/stray.txt', 'x')
    // A review that commits, and one whose change is only staged, which no snapshot shows.
    if (mode === 'review-commits') spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'seat'], { cwd: work })
    if (mode === 'outward-staged' && nth === 3) spawnSync('git', ['rm', '-q', '--cached', 'a.txt'], { cwd: work })
    // What the prescribed command shows this reviewer.
    const [, tree] = /changed since tree ([0-9a-f]{40})/.exec(prompt) ?? []
    if (tree) writeFileSync(task + '/delta', spawnSync('git', ['diff', '--name-status', tree], { cwd: work, encoding: 'utf8' }).stdout)
    const changes = mode === 'rounds' || mode === 'one-round' || (['rework', 'part-read'].includes(mode) && nth === 1) || (mode === 'outward-raised' && nth === 3)
    // Under the cap mode each review raises a should-fix of its own, so one is always left to send.
    const findings = changes ? [{ id: 'F1', severity: 'must-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }]
      : mode === 'outward-raised' && nth === 1 ? [{ id: 'F1', severity: 'should-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }]
      : mode === 'outward-cap' ? [{ id: 'S' + nth, severity: 'should-fix', summary: 'point ' + nth, location: 'a.txt:1', trigger: 'run it' }] : []
    envelope({ verdict: changes ? 'changes-needed' : 'pass', findings, closed: ['rework', 'part-read'].includes(mode) && nth === 2 ? [{ id: 'F1', evidence: 'fixed' }] : mode === 'outward-items' && nth === 3 ? [{ id: 'outward-doc-1', evidence: 'a.txt:1 says it' }] : [], quality: [], requirements: [{ requirement: 'greet', status: 'met', evidence: 'read' }], failure_modes: [], coverage: { read: ['a.txt'], complete: mode !== 'part-read' || nth === 2 } })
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
  ['pr', null, 'planner builder reviewer reviewer'],
  // The batch, its free build and free review, with the builder and reviewer already out of rounds.
  ['outward-items', null, 'planner builder reviewer reviewer builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: { ...seat, rounds: 1 } } } }],
  ['outward-measured', null, 'planner builder reviewer reviewer builder reviewer'],
  ['outward-held', null, 'planner builder reviewer reviewer builder'],
  ['outward-cap', null, 'planner builder reviewer reviewer builder reviewer builder reviewer builder reviewer'],
  ['outward-touched', 'dirty-worktree', 'planner builder reviewer reviewer builder reviewer'],
  ['outward-staged', 'dirty-worktree', 'planner builder reviewer reviewer builder reviewer'],
  // A should-fix raised to a must-fix under its own id: the next review may not pass without closing it.
  ['outward-raised', 'envelope-refused', 'planner builder reviewer reviewer builder reviewer builder reviewer reviewer'],
  ['outward-refused', null, 'planner builder reviewer reviewer'],
  ['repair', null, 'planner planner builder reviewer reviewer'],
  ['rework', null, 'planner builder reviewer builder reviewer reviewer'],
  // A tier override can seat the tech-lead; the roster row names it.
  ['part-read', null, 'planner builder reviewer builder reviewer reviewer', { roster: { overrides: { planner: seat, builder: seat, reviewer: seat, 'tech-lead': { ...seat, tiers: { build: seat } } } } }],
  // Two failures that end in the same 2,000 characters are two failures.
  ['fast-differs', null, 'planner builder builder builder reviewer reviewer', { fastChecks: ['node check.cjs'], roster: { overrides: { planner: seat, builder: { ...seat, rounds: 3 }, reviewer: seat } } }],
  ['continue', null, 'planner builder builder reviewer reviewer'],
  ['rounds', 'lead-unavailable', 'planner builder reviewer builder reviewer'],
  ['question', 'lead-unavailable', 'planner builder'],
  ['silent', 'no-progress', 'planner builder builder'],
  ['commits', 'head-moved', 'planner builder'],
  ['stray', 'dirty-worktree', 'planner builder reviewer'],
  ['review-commits', 'head-moved', 'planner builder reviewer'],
  // A red fast check goes back to the builder, unless the base is red too.
  ['fast-red', 'no-progress', 'planner builder builder', { fastChecks: ['node check.cjs'] }],
  ['base-red', 'base-red', 'planner builder', { fastChecks: ['false'] }],
  // A protected path would raise the tier, which needs the unported second review.
  ['protected', 'seat-unmeasured', 'planner', { protectedPaths: ['a.txt'] }],
  // The builder's own changes are held to it too, not only the planned scope.
  ['stray-protected', 'seat-unmeasured', 'planner builder', { protectedPaths: ['guard/'] }],
  // A seat's `rounds` bounds its turns.
  ['one-round', 'lead-unavailable', 'planner builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: seat } } }],
  ['moved-base', null, 'planner builder reviewer reviewer'],
  ['conflict', 'rebase-conflict', 'planner builder reviewer reviewer'],
  ['taken', 'push-unmeasured', 'planner builder reviewer reviewer'],
  ['other-base', 'pr-unmeasured', 'planner builder reviewer reviewer'],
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
  if (mode === 'outward-touched') assert.deepEqual(rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome, { status: 'unmeasured', reason }, context())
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
  for (const step of ['proof', 'suite', 'recheck', 'ci', 'lead', 'second-review']) assert.match(body, new RegExp(`- ${step}: not run \\(step-not-ported\\)`))
  assert.match(body, /\nHow: added(\n| — )/)
  // The scan is one uncounted reviewer turn whose report the PR shows.
  const scan = rows.find((row) => row.event === 'envelope' && row.outwardReview)
  const ended = rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-review').outcome
  assert.equal(scan.counted, false, context())
  // Node's journal reader takes the report, its checks and the published tree.
  const points = publishedOpenPoints(rows, 'build')
  assert.equal(points.outwardReport?.checksUnreadable, undefined, context())
  if (mode === 'outward-items') assert.deepEqual(points.outward, [], context())
  assert.deepEqual(ended, mode === 'outward-refused' ? { status: 'unmeasured', reason: 'report-refused' } : { status: 'done', reason: null }, context())
  if (mode === 'outward-items') {
    assert.deepEqual([scan.report.docsIds, scan.report.dropped.count], [['outward-doc-1'], 1], context())
    // The scan has its own charter, and the builder's feedback holds every item it owes an answer for.
    assert.match(lane.prompt('reviewer', 4), /^# Outward review\n/m, context())
    assert.match(lane.prompt('builder', 5), /^\[\{"id":"outward-doc-1".*"id":"outward-item-1"/m, context())
    assert.match(body, /## Outward review\n\n- O1 \(reader, resolved\): a\.txt:1 <> README\.md:1: The reader point\.\n- D1 \(docs, resolved\): /, context())
    assert.match(body, /1 item dropped: /)
    assert.doesNotMatch(body, /## Open points/, context())
    // The saved bytes are frozen under the issued turn, with their digest.
    const answered = rows.find((row) => row.event === 'stage-end' && row.outcome.openFindingsFix).outcome.outward
    const { artifact, sha256 } = answered.checks[0].repro
    assert.equal(artifact, 'outward-repro-5-1.bin', context())
    assert.equal(sha256, createHash('sha256').update(readFileSync(join(lane.task, artifact))).digest('hex'), context())
    assert.equal(answered.outwardId, 'lane.reviewer.4', context())
    // Red on the tree before the fix, green on the checked tree, measured by code.
    const rerun = rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome
    const { initial, rerun: after } = rerun.checks[0].repro
    assert.deepEqual([rerun.status, initial.state, after.state], ['done', 'red', 'green'], context())
    assert.equal(rows.filter((row) => row.check === 'outward-published-tree').length, 1, context())
    assert.deepEqual(rows.filter((row) => row.openFindingsTurn).map((row) => [row.stage, row.openFindingsTurn, row.owesAnswers]), [['build', 1, true]], context())
  } else if (mode === 'outward-measured') {
    assert.match(body, /- L \(reader, left: item-wrong\).*\n- U \(reader, fixed without a test: no seam\).*\n- G \(reader, not reproduced, test green before the fix\).*\n- R \(reader, reproduced, not fixed\)/, context())
  } else if (mode === 'outward-refused') {
    assert.match(body, /## Outward review\n\nNot measured: report-refused\./, context())
  } else if (mode === 'outward-held') {
    assert.match(body, /## Open points\n\n- outward docs: The docs point\./, context())
  } else assert.match(body, /## Outward review\n\nNo items\./, context())
  const fixes = { 'outward-items': 1, 'outward-measured': 1, 'outward-held': 1, 'outward-cap': 3 }[mode] ?? 0
  assert.deepEqual(rows.find((row) => row.event === 'commit').openFixes, { turns: fixes, boundEnded: mode === 'outward-cap' }, context())
  assert.match(body, new RegExp(`\nOpen-findings turns: ${fixes}\\.`), context())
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

// A stop signal during a saved test ends the lane only after its scratch checkout is gone.
{
  const lane = world('outward-signal')
  const ended = await lane.stop((task) => existsSync(join(task, 'stop.ready')))
  assert.ok(existsSync(join(lane.task, 'stop.ready')), 'the saved test ran')
  assert.notEqual(ended.status, 0)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1)
  assert.equal(lane.rows().some((row) => row.event === 'commit'), false)
}
