// The world of Blood lanes: a bare origin, a `gh` double and an ACP agent that does each seat's
// work from the prompt it is sent, over the replayed claude recording. A lane's mode says what its seats do. Argv: CREW_BINARY SCRATCH.
import { spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [crew, scratch] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
const checkout = join(here, '..', '..')

const agentSource = (task, work, mode) => `#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const task = ${JSON.stringify(task)}, work = ${JSON.stringify(work)}, mode = ${JSON.stringify(mode)}
const replay = spawn(process.execPath, [${JSON.stringify(join(here, 'seat-replay.mjs'))}], { stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, SEAT_FIXTURE: ${JSON.stringify(join(checkout, 'test/fixtures/acp/claude-turn.ndjson'))} } })
replay.on('exit', (code) => process.exit(code ?? 1))
function act(prompt) {
  const [, role, n] = /\\/(lead|planner|builder|reviewer|tech-lead)-(\\d+)\\.json/.exec(prompt)
  const repaired = existsSync(task + '/asked')
  // Turns are numbered over the lane; a seat acts on how many turns its own role has had.
  const seen = task + '/count-' + role, ids = existsSync(seen) ? readFileSync(seen, 'utf8').split(' ') : []
  if (!ids.includes(n)) { ids.push(n); writeFileSync(seen, ids.join(' ')) }
  const nth = ids.indexOf(n) + 1
  const envelope = (details, status = 'done') => writeFileSync(task + '/' + role + '-' + n + '.json', JSON.stringify({ role, id: 'lane.' + role + '.' + n, status, summary: 'ok', details }))
  if (role === 'lead') {
    envelope(mode === 'replan' ? { decision: 'bounce', target: 'planner', instructions: 'plan the greeting' } : ['lead-bounce', 'lead-again'].includes(mode) ? { decision: 'bounce', target: 'builder', instructions: 'say hello properly' } : { decision: 'escalate', question: 'which way?' })
  } else if (role === 'planner') {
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
    if (mode === 'lead-again' && nth <= 2) return void envelope({ summary: 'stuck', question: 'which ' + nth + '?' }, 'escalate')
    writeFileSync(work + '/a.txt', 'hello ' + nth + '\\n')
    if (mode === 'split') { mkdirSync(work + '/lib'); writeFileSync(work + '/lib/b.txt', 'b\\n') }
    const sh = (line) => spawnSync('sh', ['-c', line], { cwd: work })
    if (mode === 'rework' && nth === 2) writeFileSync(work + '/late.txt', 'late\\n')
    if (mode === 'conflict' || mode === 'moved-base') sh('git clone -q -b trunk ../origin.git ../other && cd ../other && echo theirs > ' + (mode === 'conflict' ? 'a.txt' : 'b.txt') + ' && git add -A && git commit -qm theirs && git push -q origin trunk')
    if (mode === 'stray-protected') sh('mkdir -p guard && echo x > guard/x')
    if (mode === 'taken') sh('git push -q origin $(git commit-tree -p HEAD -m other HEAD^{tree}):refs/heads/lane')
    if (mode === 'commits') { spawnSync('git', ['add', '-A'], { cwd: work }); spawnSync('git', ['commit', '-qm', 'seat'], { cwd: work }) }
    if (mode === 'question' || (mode === 'replan' && nth === 1)) envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    else if (mode === 'silent') envelope({ summary: 'stuck' }, 'escalate')
    else if (mode === 'continue' && nth === 1) envelope({ summary: 'half' }, 'insufficient')
    else envelope({ summary: 'added', tests: [], notes: 'built' })
    if (mode === 'stop-returned') { ready(); return 'hold' }
  } else {
    if (mode === 'stray') writeFileSync(work + '/stray.txt', 'x')
    // What the prescribed command shows this reviewer.
    const [, tree] = /changed since tree ([0-9a-f]{40})/.exec(prompt) ?? []
    if (tree) writeFileSync(task + '/delta', spawnSync('git', ['diff', '--name-status', tree], { cwd: work, encoding: 'utf8' }).stdout)
    const changes = ['rounds', 'one-round', 'reserve'].includes(mode) || (mode === 'lead-bounce' && nth <= 2) || (['rework', 'part-read', 'lead-again'].includes(mode) && nth === 1) || (mode === 'judge' && role === 'reviewer' && nth === 1) || (mode === 'reserve-judge' && (role === 'tech-lead' || nth === 1))
    const findings = changes ? [{ id: 'F1', severity: 'must-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }] : []
    envelope({ verdict: changes ? 'changes-needed' : 'pass', findings, closed: (['rework', 'part-read', 'lead-again'].includes(mode) && nth === 2) || (['judge', 'reserve-judge'].includes(mode) && role === 'reviewer' && nth === 2) || (mode === 'lead-bounce' && nth === 3) ? [{ id: 'F1', evidence: 'fixed' }] : [], quality: [], requirements: [{ requirement: 'greet', status: 'met', evidence: 'read' }], failure_modes: [], coverage: { read: ['a.txt'], complete: (mode !== 'part-read' || nth === 2) && !(mode === 'reserve-judge' && role === 'tech-lead' && nth === 1) } })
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
for (const [changes, flag] of [[{}, false], [{ suiteGate: 'ci' }, true], [{ shape: 'finish' }, true], [{ roster: { overrides: { planner: { agent: 'muse', model: 'meta/m' } } } }, true]]) {
  const before = refused.rows().length
  assert.notEqual(refused.lean(changes, flag).status, 0)
  // Without the flag nothing is written; every other refusal is one stopped verdict and no seat.
  assert.deepEqual(refused.rows().slice(before).map((row) => [row.event, row.status]), flag ? [['verdict', 'stopped'], ['run-end-command', 'green']] : [])
}

const judged = { overrides: { planner: seat, builder: seat, reviewer: seat, 'tech-lead': { ...seat, tiers: { judge: seat } } } }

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
  // A spent builder asks the lead, which escalates here and bounces once below.
  ['rounds', 'lead-escalated', 'planner builder reviewer builder reviewer lead'],
  ['lead-bounce', null, 'planner builder reviewer builder reviewer lead builder reviewer'],
  // The first review gives the lead its rounds back: it is asked a third time.
  ['lead-again', null, 'planner builder lead builder lead builder reviewer lead builder reviewer'],
  ['question', 'lead-escalated', 'planner builder lead'],
  // A lead bounce to the planner replans, and the builder continues on the revised plan.
  ['replan', null, 'planner builder lead planner builder reviewer'],
  // Both reviews run before the builder gets their findings.
  ['judge', null, 'planner builder reviewer tech-lead builder reviewer tech-lead', { tier: 'judge', roster: judged }],
  ['silent', 'no-progress', 'planner builder builder'],
  ['commits', 'head-moved', 'planner builder'],
  ['stray', 'dirty-worktree', 'planner builder reviewer'],
  // A red fast check goes back to the builder, unless the base is red too.
  ['fast-red', 'no-progress', 'planner builder builder', { fastChecks: ['node check.cjs'] }],
  ['base-red', 'base-red', 'planner builder', { fastChecks: ['false'] }],
  // A protected path raises the tier to judge.
  ['protected', null, 'planner builder reviewer tech-lead', { protectedPaths: ['a.txt'], roster: judged }],
  // The builder's own changes are held to it too, not only the planned scope.
  ['stray-protected', null, 'planner builder reviewer tech-lead', { protectedPaths: ['guard/'], roster: judged }],
  // A seat's `rounds` bounds its turns.
  ['one-round', 'lead-escalated', 'planner builder reviewer lead', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: seat } } }],
  // A diff over `reviewPartLines` is reviewed part by part, then the seam, as one round.
  ['split', null, 'planner builder reviewer reviewer reviewer', { reviewPartLines: 1 }],
  // The last reviewer turn asking for changes buys one reserve; asking again stops the lane.
  ['reserve', 'round-bound', 'planner builder reviewer builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 3 }, reviewer: { ...seat, rounds: 1 } } } }],
  // A spent reserve leaves no review for another build, whoever asked for it.
  ['reserve-judge', 'round-bound', 'planner builder reviewer tech-lead builder reviewer tech-lead', { tier: 'judge', roster: { overrides: { ...judged.overrides, builder: { ...seat, rounds: 3 }, reviewer: { ...seat, rounds: 1 } } } }],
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
  // A builder that goes on hears that once, ahead of what it was already told.
  if (mode === 'continue') assert.match(lane.prompt('builder', 3), /\[\{"id":"builder-continue","summary":"Your insufficient names no plan gap/, context())
  if (mode === 'lead-bounce') assert.match(lane.prompt('builder', 7), /\{"id":"lead-bounce","summary":"say hello properly"\}/, context())
  if (mode === 'fast-red') assert.match(lane.prompt('builder', 3), /greeting-broken/, context())
  // A repeat review is given the tree the last one read, unless that one left paths unread.
  if (mode === 'rework') {
    const [, tree] = /changed since tree ([0-9a-f]{40})\. Use git diff/.exec(lane.prompt('reviewer', 5)) ?? []
    assert.equal(lane.git(lane.work, 'show', `${tree}:a.txt`), 'hello 1', context())
    assert.equal(readFileSync(join(lane.task, 'delta'), 'utf8'), 'M\ta.txt\nA\tlate.txt\n', context())
  }
  if (mode === 'part-read') assert.match(lane.prompt('reviewer', 5), /\n## Full review\n/, context())
  // Nor is the tech-lead told to review the change first after a review that left paths unread.
  if (mode === 'judge') assert.match(lane.prompt('tech-lead', 7), /\n## Tech-lead change review\n/, context())
  if (mode === 'reserve-judge') assert.doesNotMatch(lane.prompt('tech-lead', 7), /\n## Tech-lead change review\n/, context())
  // The judge tier's own roster raises the builder's effort.
  assert.deepEqual(rows[1].seats.builder, { agent: 'claude', model: 'anthropic/m', effort: mode.endsWith('judge') ? 'xhigh' : 'low' }, context())
  assert.deepEqual(Object.keys(rows[1].seats), ['lead', 'planner', 'builder', 'reviewer', ...(['part-read', 'judge', 'reserve-judge'].includes(mode) ? ['tech-lead'] : [])], context())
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
    // The stop names the stage that was running, not the lead's, whose rows come last.
    if (reason === 'lead-escalated') assert.equal(rows.find((row) => row.status === 'stopped').stage, 'build', mode)
    continue
  }
  assert.equal(result.pr, 'https://example.invalid/pr/1')
  // The committed tree is the one the last complete reviewer verdict read.
  const snapshot = rows.findLast((row) => row.event === 'verdict' && row.reviewerSnapshot)?.reviewerSnapshot
  if (mode !== 'moved-base') assert.equal(snapshot?.tree, lane.git(lane.origin, 'rev-parse', 'lane^{tree}'), context())
  assert.equal(rows.some((row) => row.event === 'check' && row.check === 'checked-tree'), true, context())
  assert.equal(rows.some((row) => row.event === 'tier-raised' && row.to === 'judge' && row.reason === 'protected-path'), mode.endsWith('protected'), context())
  if (mode === 'judge') assert.equal(rows.filter((row) => row.event === 'verdict' && row.role === 'tech-lead').length, 2, context())
  if (mode === 'split') {
    const assigned = rows.filter((row) => row.event === 'envelope' && row.role === 'reviewer').map((row) => row.reviewAssignment)
    assert.deepEqual(assigned.map((one) => one.id), ['part-1', 'part-2', 'seam'], context())
    assert.equal(new Set(assigned.map((one) => one.roundId)).size, 1, context())
    assert.equal(rows.filter((row) => row.event === 'verdict' && row.status === 'reviewed').length, 1, context())
  }
  if (mode === 'replan') assert.equal(rows.some((row) => row.event === 'stage-end' && row.stage === 'replan'), true, context())
  if (mode === 'lead-bounce') assert.equal(rows.some((row) => row.event === 'lead-rulings'), true, context())
  assert.match(lane.git(lane.origin, 'show', 'lane:a.txt'), /^hello \d$/)
  assert.equal(lane.git(lane.origin, 'rev-list', '--count', 'trunk..lane'), '1')
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /^feat\(greet\): add a greeting\n\nSource: "issue 7"\n\nCloses: #7$/)
  const created = readFileSync(join(lane.root, 'gh.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args[1] === 'create')
  assert.equal(created.length, 1)
  const body = created[0].join('\n')
  for (const step of ['proof', 'suite', 'outward-check', 'recheck', 'ci']) assert.match(body, new RegExp(`- ${step}: not run \\(step-not-ported\\)`))
  assert.match(body, /\nHow: added\n/)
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
