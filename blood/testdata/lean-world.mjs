// The world of Blood lanes: a bare origin, a `gh` double and an ACP agent that does each seat's
// work from the prompt it is sent, over the replayed claude recording. A lane's mode says what its seats do. Argv: CREW_BINARY SCRATCH.
import { publishedOpenPoints } from '../../crew/finish.mjs'
import { execFile, spawn, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { proveTests } from '../../crew/proof.mjs'

const [crew, scratch] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
const checkout = join(here, '..', '..')

const agentSource = (task, work, mode) => `#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs')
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
  const warm = existsSync(task + '/warm.mode') ? readFileSync(task + '/warm.mode', 'utf8') : ''
  // A test holds a role's turn to request a pause while it runs, then releases it.
  if (existsSync(task + '/hold-' + role)) {
    writeFileSync(task + '/held', '')
    for (let i = 0; i < 1500 && !existsSync(task + '/release'); i++) spawnSync('sleep', ['0.02'])
  }
  const envelope = (details, status = 'done') => writeFileSync(task + '/' + role + '-' + n + '.json', JSON.stringify({ role, id: 'lane.' + role + '.' + n, status, summary: 'ok', details }))
  if (role === 'lead') {
    if (mode === 'proof-held-lead') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    envelope(mode === 'outward-accept' && nth === 1 ? { decision: 'accept', instructions: 'leave it' } : ['replan', 'proof-replan', 'proof-beside-replan'].includes(mode) ? { decision: 'bounce', target: 'planner', instructions: 'plan the greeting' } : ['lead-bounce', 'lead-again', 'continue', 'outward-lead', 'outward-accept'].includes(mode) ? { decision: 'bounce', target: 'builder', instructions: 'say hello properly' } : { decision: 'escalate', question: 'which way?' })
  } else if (role === 'planner') {
    writeFileSync(task + '/planned-on', spawnSync('git', ['status', '--porcelain'], { cwd: work, encoding: 'utf8' }).stdout)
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
    // An open-findings turn: a saved test and an answer for each owed item, or a first return that changed nothing.
    if (mode === 'outward-held' && nth === 2) return void envelope({ summary: 'nothing to do' }, 'insufficient')
    // It owes answers and gives none: the lead sends it on.
    if (mode === 'outward-lead' && nth === 2) return void envelope({ summary: 'nothing to do' }, 'insufficient')
    if (mode === 'outward-accept' && nth === 2) return void envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    if (mode === 'outward-question' && nth === 2) return void envelope({ summary: 'stuck' }, 'escalate')
    const owed = [...prompt.matchAll(/^(\{"id":"outward-item-.*)$/gm)].map((found) => JSON.parse(found[1]))
    // The proof of this turn is where the lane is told to stop.
    if (owed.length && mode === 'proof-held-warm') writeFileSync(task + '/owed', '')
    // The lane is told to stop while a warmed outward checkout waits for its saved tests.
    if (owed.length && warm === 'held') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    for (const { candidate } of owed) writeFileSync(candidate, ['outward-items', 'outward-lead', 'outward-accept', 'outward-judge'].includes(mode)
      ? "import test from 'node:test'\\nimport assert from 'node:assert'\\nimport { readFileSync } from 'node:fs'\\ntest('greets', () => assert.equal(readFileSync('a.txt', 'utf8'), 'hello 2\\\\n'))\\n"
      // Red before the fix, and green on the fix and on the base it is moved to.
      : mode === 'outward-rebased' ? "import test from 'node:test'\\nimport assert from 'node:assert'\\nimport { readFileSync } from 'node:fs'\\ntest('greets', () => assert.match(readFileSync('a.txt', 'utf8'), /^hello (2|both)/))\\n"
      // A saved test that writes into the lane, which the guard stops.
      : mode === 'outward-touched' ? "import test from 'node:test'\\nimport { writeFileSync } from 'node:fs'\\ntest('greets', () => writeFileSync(" + JSON.stringify(work + '/stray') + ", 'x'))\\n"
      // One that is still running when the lane is told to stop.
      : mode === 'outward-signal' ? "import test from 'node:test'\\nimport { writeFileSync } from 'node:fs'\\ntest('greets', async () => { writeFileSync(" + JSON.stringify(task + '/stop.ready') + ", ''); await new Promise((done) => setTimeout(done, 30000)) })\\n"
      : 'saved test\\n')
    // A conflict turn: finish the rebase the way the prompt names it, keeping the lane's line.
    const onto = /git log HEAD\\.\\.([0-9a-f]{40})/.exec(prompt)?.[1]
    // resolved-silent is asked again after the rebase: it leaves an edit half made, then commits it.
    if (mode === 'resolved-silent' && prompt.includes('"rebase-resolved"')) {
      writeFileSync(work + '/more.txt', 'more')
      if (nth === 3) return void envelope({ summary: 'half' }, 'insufficient')
      spawnSync('sh', ['-c', 'git add -A && git commit -qm more'], { cwd: work })
      return void envelope({ summary: 'resolved', tests: [], notes: 'kept both' })
    }
    // The turn after the resolution names one of the two tests the build named.
    if (mode === 'proof-renamed' && prompt.includes('"rebase-resolved"')) return void envelope({ summary: 'resolved', tests: [{ file: 'a.test.mjs', title: 'greets' }], notes: 'kept both' })
    if ((mode.startsWith('resolved') || ['late-conflict', 'late-raised', 'proof-renamed', 'outward-rebased'].includes(mode)) && onto) {
      spawnSync('sh', ['-c', 'git rebase ' + onto + ' || { echo hello both > a.txt && git add a.txt && GIT_EDITOR=true git rebase --continue; }'], { cwd: work })
      if (mode === 'resolved-escalate') envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
      else if (['resolved-silent', 'proof-renamed'].includes(mode)) envelope({ summary: 'stuck' }, 'escalate')
      else if (mode === 'resolved-gap') envelope({ summary: 'half', gap: 'the plan misses a file' }, 'insufficient')
      else envelope({ summary: 'resolved', tests: [], notes: 'kept both' })
      return
    }
    // A conflict turn that leaves the rebase undone and asks.
    if (mode === 'conflict-escalate' && onto) return void envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    if (mode === 'lead-again' && nth <= 2) return void envelope({ summary: 'stuck', question: 'which ' + nth + '?' }, 'escalate')
    // An answer without an edit: the tree is the one the first review passed.
    if (mode !== 'outward-answered' || nth === 1) writeFileSync(work + '/a.txt', 'hello ' + nth + '\\n')
    // The base moves in a conflict while the builder answers.
    if (mode === 'outward-rebased' && owed.length) spawnSync('sh', ['-c', 'git clone -q -b trunk ../origin.git ../other && cd ../other && echo theirs > a.txt && git add -A && git commit -qm theirs && git push -q origin trunk'], { cwd: work })
    if (mode.startsWith('late-lock')) writeFileSync(work + '/package-lock.json', readFileSync(work + '/package-lock.json', 'utf8').replace(/^one$/m, 'ours'))
    if (mode.startsWith('split')) { mkdirSync(work + '/lib'); writeFileSync(work + '/lib/b.txt', 'b\\n') }
    if (owed.length && mode === 'outward-measured') {
      // One item left, one without a test, one whose test is green before the fix and one still red after it.
      // Each of the two waits, in both passes, until the other runs too: they are on two checkouts at once.
      for (const [at, pass] of [[2, true], [3, false]]) writeFileSync(owed[at].candidate, "import test from 'node:test'\\nimport assert from 'node:assert'\\nimport { execFileSync } from 'node:child_process'\\nimport { existsSync, writeFileSync } from 'node:fs'\\ntest('t', async () => {\\n  const mark = " + JSON.stringify(task + '/pair-') + " + execFileSync('git', ['rev-parse', 'HEAD']).toString().trim()\\n  writeFileSync(mark + '-" + pass + "', '')\\n  const until = Date.now() + 40000\\n  while (!existsSync(mark + '-" + !pass + "')) { assert.ok(Date.now() < until, 'alone'); await new Promise((r) => setTimeout(r, 20)) }\\n  assert.ok(" + pass + ")\\n})\\n")
      // Or both hang, so that the lane is told to stop while each checkout runs one.
      if (warm === 'hang') for (const at of [2, 3]) writeFileSync(owed[at].candidate, "import test from 'node:test'\\nimport { writeFileSync } from 'node:fs'\\ntest('t', async () => { writeFileSync(" + JSON.stringify(task + '/slot-' + at + '.pid') + ", String(process.pid)); await new Promise((done) => setTimeout(done, 30000)) })\\n")
      const answers = [{ result: 'left', reason: 'item-wrong', citation: 'a.txt:1' }, { result: 'untested', reason: 'no seam', writer: 'a.txt:1' }, ...['g', 'r'].map((name) => ({ result: 'fixed', file: name + '.test.mjs', title: 't', input: 'run it', writer: 'a.txt:1' }))]
      return void envelope({ summary: 'answered', tests: [], notes: 'built', outwardAnswers: owed.map(({ id }, at) => ({ id, ...answers[at] })) })
    }
    if (owed.length) return void envelope({ summary: 'fixed it', tests: [], notes: 'built', outwardAnswers: owed.map(({ id }) => ({ id, result: 'fixed', file: 'o.test.mjs', title: 'greets', input: 'run it', writer: 'a.txt:1' })) })
    const sh = (line) => spawnSync('sh', ['-c', line], { cwd: work })
    if (mode === 'rework' && nth === 2) writeFileSync(work + '/late.txt', 'late\\n')
    if (mode === 'symlink-kept' || (mode === 'symlink' && nth === 1)) sh('ln -sfn a.txt link')
    if (mode === 'symlink' && nth === 2) sh('rm link')
    if (['conflict', 'conflict-escalate', 'resolved', 'resolved-escalate', 'resolved-silent', 'resolved-gap', 'moved-base', 'proof-moved-base', 'ci-moved'].includes(mode) || (mode.startsWith('proof-after') && nth === 1)) sh('git clone -q -b trunk ../origin.git ../other && cd ../other && echo theirs > ' + (mode.endsWith('moved-base') || mode === 'ci-moved' ? 'b.txt' : 'a.txt') + ' && git add -A && git commit -qm theirs && git push -q origin trunk')
    // Work a restart has to discard: an edit of a tracked file, and a new one.
    if (['mech-gap', 'mech-guard'].includes(mode) && nth === 1) sh('echo x >> "$(git ls-files | head -1)"; echo x > left.txt')
    // The fast check moves the base once, between the proof's refresh and the prediction.
    if (mode === 'proof-renamed') writeFileSync(work + '/../theirs.sh', '[ -d ../other ] && exit 0\\ngit clone -q -b trunk ../origin.git ../other && cd ../other && echo theirs > a.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm theirs && git push -q origin trunk\\n')
    if (mode === 'stray-protected') sh('mkdir -p guard && echo x > guard/x')
    if (mode === 'taken') sh('git push -q origin $(git commit-tree -p HEAD -m other HEAD^{tree}):refs/heads/lane')
    if (mode === 'commits') { spawnSync('git', ['add', '-A'], { cwd: work }); spawnSync('git', ['commit', '-qm', 'seat'], { cwd: work }) }
    // The builder and the old source's build each wait for the other's mark.
    if (mode.startsWith('proof-beside') && nth === 1) {
      writeFileSync(task + '/builder.ready', '')
      for (let i = 0; i < 3000 && !existsSync(task + '/build.ready'); i++) spawnSync('sleep', ['0.02'])
      if (!existsSync(task + '/build.ready')) process.exit(4)
      if (mode === 'proof-beside-halt') process.exit(3)
      if (mode === 'proof-beside-stop') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    }
    if (mode === 'proof-held-again' && nth === 1) return void envelope({ summary: 'half' }, 'insufficient')
    // The next turn finds its session file already there, so it ends in an IoError.
    if (mode === 'proof-held-io') { sh(": > '" + task + "/lean/builder/lane.builder.3.jsonl'"); return void envelope({ summary: 'half' }, 'insufficient') }
    if (mode === 'proof-held-again') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    if (mode === 'question' || mode === 'proof-held-lead' || (['replan', 'proof-beside-replan'].includes(mode) && nth === 1) || (mode === 'proof-replan' && nth === 2)) envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    else if (mode === 'silent') envelope({ summary: 'stuck' }, 'escalate')
    else if (mode === 'continue' && nth === 1) envelope({ summary: 'half' }, 'insufficient')
    else if (mode === 'continue' && nth === 2) envelope({ summary: 'stuck', question: 'which?' }, 'escalate')
    else if (mode === 'question-blank' && nth === 1) envelope({ summary: 'stuck', question: ' ' }, 'escalate')
    else if (mode === 'mech-gap' && nth === 1) envelope({ summary: 'half', gap: 'which greeting' }, 'insufficient')
    else if (mode.startsWith('proof') && mode !== 'proof-silent') {
      // Each run of the test says which side it ran on.
      const body = ['proof-reuse', 'proof-replan'].includes(mode) ? "appendFileSync(" + JSON.stringify(task + '/runs') + ", existsSync(new URL('./a.txt', import.meta.url)) && readFileSync(new URL('./a.txt', import.meta.url), 'utf8').startsWith('hello') ? 'build\\\\n' : 'old\\\\n'); assert.match(readFileSync(new URL('./a.txt', import.meta.url), 'utf8'), /^hello/)" : mode.startsWith('proof-unproven') ? 'assert.ok(true)' : mode === 'proof-timeout' ? 'return new Promise((done) => setTimeout(done, 60000))' : "assert.match(readFileSync(new URL('./a.txt', import.meta.url), 'utf8'), /^hello/)"
      writeFileSync(work + '/a.test.mjs', "import test from 'node:test'\\nimport assert from 'node:assert/strict'\\nimport { readFileSync, appendFileSync, existsSync } from 'node:fs'\\ntest('greets', () => { " + body + " })\\n" + (mode === 'proof-renamed' ? "test('greets too', () => { " + body + " })\\n" : ''))
      envelope({ summary: 'added', tests: mode === 'proof-mech-dropped' && nth > 1 ? [] : mode === 'proof-renamed' ? [{ file: 'a.test.mjs', title: 'greets' }, { file: 'a.test.mjs', title: 'greets too' }] : [{ file: 'a.test.mjs', title: 'greets' }], notes: 'built' , ...(mode.startsWith('proof-mech') ? { subject: 'feat(greet): greet by hand' } : {}) })
    } else envelope({ summary: 'added', tests: [], notes: 'built', ...(mode.startsWith('mech') ? { subject: 'feat(greet): greet by hand' } : {}) })
    if (mode === 'stop-returned') { ready(); return 'hold' }
  } else if (prompt.includes('Use status done for a completed report')) {
    // The outward review and the warm-up each wait for the other's mark.
    if (warm === 'meet' || warm === 'stop') {
      writeFileSync(task + '/scan.ready', '')
      for (let i = 0; i < 3000 && !existsSync(task + '/warm.ready'); i++) spawnSync('sleep', ['0.02'])
      if (!existsSync(task + '/warm.ready')) process.exit(4)
      if (warm === 'stop') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    }
    const item = (id, kind) => ({ id, kind, location: 'a.txt:1', other: 'README.md:1', summary: 'The ' + kind + ' point. Closes #7.', fix: 'say it' })
    envelope(mode === 'outward-held' ? { items: [item('D1', 'docs')] } : ['outward-items', 'outward-judge', 'outward-lead', 'outward-accept', 'outward-touched', 'outward-staged', 'outward-answered', 'outward-question', 'outward-rebased', 'proof-held-warm'].includes(mode) || mode === 'outward-signal' ? { items: [item('O1', 'reader'), item('D1', 'docs'), { id: 'bad' }] } : mode === 'outward-measured' ? { items: ['L', 'U', 'G', 'R'].map((id) => item(id, 'reader')) } : mode === 'outward-refused' ? { items: {} } : { items: [] })
  } else {
    // Turns that run side by side, a split review's and a judge lane's first two: each writes its mark
    // and waits for the others'. A turn that waits alone fails.
    const [prefix, want] = mode.startsWith('split') && Number(n) <= 5 ? ['split', 3] : ['judge', 'pair-halt', 'pair-stop'].includes(mode) && Number(n) <= 4 ? ['pair', 2] : ['', 0]
    if (want) {
      writeFileSync(task + '/' + prefix + '-' + n + '.ready', '')
      for (let i = 0; readdirSync(task).filter((name) => name.startsWith(prefix + '-') && name.endsWith('.ready')).length < want; i++) {
        if (i === 1500) process.exit(3)
        spawnSync('sleep', ['0.02'])
      }
    }
    // The first part of a split review fails while the others have yet to answer.
    if (mode === 'split-halt' && n === '3') process.exit(3)
    if (mode === 'split-stop' && want) { writeFileSync(task + '/pid-' + n, String(process.pid)); return 'hold' }
    // Each part answers only once the turn after it has, so they end in the reverse of their order.
    if (mode === 'split-order' && want && Number(n) < 5) {
      const after = () => readFileSync(task + '/journal.jsonl', 'utf8').split('\\n').some((line) => line.includes('"event":"envelope"') && line.includes('lane.reviewer.' + (Number(n) + 1) + '"'))
      for (let i = 0; !after(); i++) {
        if (i === 1500) process.exit(4)
        spawnSync('sleep', ['0.02'])
      }
    }
    if (['pair-halt', 'pair-halt-threw'].includes(mode) && role === 'tech-lead') process.exit(3)
    if (mode === 'pair-stop') { writeFileSync(task + '/pid-' + role, String(process.pid)); return 'hold' }
    // The review beside the suite: each side writes its mark and waits for the other's.
    if (mode.startsWith('beside') && nth === 1) {
      writeFileSync(task + '/review.ready', '')
      writeFileSync(task + '/agent.pid', String(process.pid))
      // A suite that waits for the lock has no mark to show.
      if (!['beside-lock', 'beside-queued'].includes(mode)) {
        for (let i = 0; i < 3000 && !existsSync(task + '/suite.ready'); i++) spawnSync('sleep', ['0.02'])
        if (!existsSync(task + '/suite.ready')) process.exit(4)
      }
      if (mode === 'beside-halt') process.exit(3)
      if (mode === 'beside-stop') { writeFileSync(task + '/stop.ready', ''); return 'hold' }
    }
    // The reserve review answers only after the suite beside it has ended by itself.
    if (mode === 'reserve-late' && nth === 2) {
      const ended = () => readFileSync(task + '/journal.jsonl', 'utf8').split('\\n').filter((line) => line.includes('"check":"suite"')).length >= 2
      for (let i = 0; !ended(); i++) {
        if (i === 1500) process.exit(4)
        spawnSync('sleep', ['0.02'])
      }
    }
    if (mode === 'stray') writeFileSync(work + '/stray.txt', 'x')
    // A review that commits, and one whose change is only staged, which no snapshot shows.
    if (mode === 'review-commits') spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'seat'], { cwd: work })
    if (mode === 'outward-staged' && nth === 3) spawnSync('git', ['rm', '-q', '--cached', 'a.txt'], { cwd: work })
    // The base moves after the refresh and the prediction, so only the publication recheck sees it.
    if (['late-base', 'proof-late-base', 'late-conflict', 'late-raised', 'absorbed'].includes(mode)) spawnSync('sh', ['-c', 'git clone -q -b trunk ../origin.git ../other && cd ../other && ' + (mode === 'absorbed' ? 'echo hello 1 > a.txt' : ['late-conflict', 'late-raised'].includes(mode) ? 'echo theirs > a.txt' : 'echo theirs > b.txt') + ' && git add -A && git commit -qm theirs && git push -q origin trunk'], { cwd: work })
    if (mode.startsWith('late-lock') && nth === 1) spawnSync('sh', ['-c', 'git clone -q -b trunk ../origin.git ../other && cd ../other && sed s/^nine$/theirs/ package-lock.json > next && mv next package-lock.json && git commit -qam theirs && git push -q origin trunk'], { cwd: work })
    // The base moves again during the lock-only review: the commit is published where it is.
    if (mode === 'late-lock' && nth === 3) spawnSync('sh', ['-c', 'cd ../other && echo again > b.txt && git add -A && git commit -qm again && git push -q origin trunk'], { cwd: work })
    // What the prescribed command shows this reviewer.
    const [, tree] = /changed since tree ([0-9a-f]{40})/.exec(prompt) ?? []
    if (tree) writeFileSync(task + '/delta', spawnSync('git', ['diff', '--name-status', tree], { cwd: work, encoding: 'utf8' }).stdout)
    const changes = ['rounds', 'one-round', 'reserve', 'reserve-late'].includes(mode) || (['beside-changes', 'beside-lock', 'proof-reuse', 'proof-replan'].includes(mode) && nth === 1) || (mode === 'lead-bounce' && nth <= 2) || (['rework', 'part-read', 'lead-again'].includes(mode) && nth === 1) || (mode === 'judge' && role === 'reviewer' && nth === 1) || (mode === 'reserve-judge' && (role === 'tech-lead' || nth === 1)) || (mode === 'outward-raised' && nth === 3)
    // Under the cap mode each review raises a should-fix of its own, so one is always left to send.
    const findings = changes ? [{ id: 'F1', severity: 'must-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }]
      : (mode === 'outward-raised' && nth === 1) || (mode === 'late-raised' && nth === 3) ? [{ id: 'F1', severity: 'should-fix', summary: 'greet better', location: 'a.txt:1', trigger: 'run it' }]
      : mode === 'split-order' ? [{ id: 'X' + n, severity: 'consider', summary: 'part ' + n, location: 'a.txt:1', trigger: 'run it' }]
      : mode === 'outward-cap' || (mode === 'outward-once' && [1, 3].includes(nth)) ? [{ id: 'S' + nth, severity: 'should-fix', summary: 'point ' + nth, location: 'a.txt:1', trigger: 'run it' }] : []
    envelope({ verdict: changes ? 'changes-needed' : 'pass', findings, closed: (['rework', 'part-read', 'lead-again', 'beside-changes', 'beside-lock', 'proof-reuse', 'proof-replan'].includes(mode) && nth === 2) || (['judge', 'reserve-judge'].includes(mode) && role === 'reviewer' && nth === 2) || (mode === 'lead-bounce' && nth === 3) ? [{ id: 'F1', evidence: 'fixed' }] : role === 'reviewer' && ['outward-items', 'outward-lead', 'outward-judge'].includes(mode) && nth === 3 ? [{ id: 'outward-doc-1', evidence: 'a.txt:1 says it' }] : [], quality: [], requirements: [{ requirement: 'greet', status: 'met', evidence: 'read' }], failure_modes: [], coverage: { read: ['a.txt'], complete: (mode !== 'part-read' || nth === 2) && !(mode === 'reserve-judge' && role === 'tech-lead' && nth === 1) } })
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

// A Node suite run under the lock; its result is written to argv[1].
const NODE_SUITE = `const { runSuite } = await import(${JSON.stringify(join(checkout, 'crew/checks.mjs'))})
const [out, command, ...args] = process.argv.slice(1)
const fs = await import('node:fs')
// The lock's two-second poll marks this lane as queued.
const later = setTimeout
globalThis.setTimeout = (run, ms, ...rest) => { if (ms === 2000) fs.writeFileSync(out + '.queued', ''); return later(run, ms, ...rest) }
const got = await runSuite({ cwd: process.cwd(), command, args, suiteLock: true, lane: 'node' })
fs.writeFileSync(out, JSON.stringify(got))`

// The project suite; its argument says how it behaves.
const suiteSource = (task) => `const fs = require('node:fs')
const task = ${JSON.stringify(task)}, how = process.argv[2]
const said = fs.existsSync('a.txt') ? fs.readFileSync('a.txt', 'utf8') : ''
const red = (line) => { console.log(line); process.exit(1) }
if (how === 'red-once' && said.startsWith('hello 1')) red('test at test/greet.test.mjs:3:1\\n\\u2716 greets the reader (1ms)')
if (how === 'red') red('not ok 1 - greets the reader')
if (how === 'environment') red('ENVIRONMENT-BROKE')
if (how === 'slow') setTimeout(() => {}, 30000)
// Beside the review: it marks that it runs, then waits for the review's mark, or for its own cancel.
if (how.startsWith('beside')) {
  fs.writeFileSync(task + '/suite.pid', String(process.pid))
  fs.writeFileSync(task + '/suite.ready', '')
  if (how === 'beside') {
    const until = Date.now() + 60000
    const poll = setInterval(() => { if (fs.existsSync(task + '/review.ready')) clearInterval(poll); else if (Date.now() > until) red('no review beside the suite') }, 20)
  } else if (said.startsWith('hello 1')) setTimeout(() => fs.writeFileSync(task + '/suite.ended', ''), 80000)
}
// Green on the first build, still running when its time is up on the second.
if (how === 'late' && !said.startsWith('hello 1')) setTimeout(() => {}, 30000)
// A Node lane queues behind this turn.
if (how === 'contended') {
  require('node:child_process').spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(NODE_SUITE)}, task + '/node.json', 'true'], { detached: true, stdio: 'ignore' }).unref()
  const until = Date.now() + 60000
  const poll = setInterval(() => { if (fs.existsSync(task + '/node.json.queued') || Date.now() > until) clearInterval(poll) }, 20)
}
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
if (${JSON.stringify(mode.startsWith('ci-'))}) {
  const { execFileSync } = require('node:child_process')
  const root = ${JSON.stringify(root)}, mode = ${JSON.stringify(mode)}, url = 'https://github.com/o/r/pull/1'
  const head = () => execFileSync('git', ['-C', root + '/origin.git', 'rev-parse', 'lane'], { encoding: 'utf8' }).trim()
  const say = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
  const rerun = existsSync(root + '/rerun')
  appendFileSync(root + '/gh.log', JSON.stringify(args) + '\\n')
  if (args[1] === 'list' && args[0] === 'pr') say(existsSync(open) ? readFileSync(open, 'utf8') : '[]')
  else if (args[1] === 'create') { writeFileSync(root + '/first', head()); writeFileSync(open, JSON.stringify([{ number: 1, url, state: 'OPEN', headRefName: 'lane', baseRefName: 'trunk', isCrossRepository: false }])) }
  else if (args[1] === 'edit') writeFileSync(root + '/body', args[args.indexOf('--body') + 1])
  else if (args[1] === 'graphql') {
    // GitHub refuses a query whose braces do not close.
    const query = args.find((arg) => arg.startsWith('query='))
    if (query.split('{').length !== query.split('}').length) { process.stderr.write('Expected NAME, actual: (none)'); process.exit(1) }
    const oid = head(), first = readFileSync(root + '/first', 'utf8')
    const red = mode === 'ci-base-red' || (mode === 'ci-repair' && oid === first) || (mode === 'ci-environment' && !rerun)
    const job = rerun ? 8 : 7
    say({ data: { repository: { pullRequest: { headRefOid: oid, baseRefName: 'trunk', state: 'OPEN', mergeable: 'MERGEABLE', commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'test', status: mode === 'ci-timeout' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: mode === 'ci-timeout' ? null : red ? 'FAILURE' : 'SUCCESS', isRequired: true, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/' + job, checkSuite: { app: { slug: 'github-actions' }, workflowRun: { resourcePath: '/o/r/actions/runs/5', event: 'pull_request', workflow: { name: 'CI' } } } }] } } } }] } } } } })
  } else if (args[0] === 'pr') say(args.includes('body') ? { body: readFileSync(root + '/body', 'utf8') } : { headRefOid: head(), baseRefName: 'trunk', state: 'OPEN' })
  else if (args[1] === 'rerun') writeFileSync(root + '/rerun', '')
  else if (args[1] === 'list') say([{ databaseId: 4, attempt: 1, headBranch: 'trunk', event: 'push', status: 'completed', conclusion: mode === 'ci-base-red' ? 'failure' : 'success' }])
  else if (args.includes('--log-failed')) say('test\\tRun tests\\t2026-01-01T00:00:30Z ' + (mode === 'ci-environment' ? 'runner lost' : 'assertion broke') + '\\n')
  else say({ attempt: rerun ? 2 : 1, status: 'completed', workflowDatabaseId: 3, jobs: [{ databaseId: args[2] === '4' ? 6 : rerun ? 8 : 7, name: 'test', status: 'completed', conclusion: rerun ? 'success' : 'failure', steps: [] }] })
  process.exit(0)
}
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
  // Edits a tracked file once, at the first Git call after the suite stage ended.
  if (mode === 'beside-late-edit') {
    const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(bin, 'git'), `#!/bin/sh
root="\${0%/*}/.."
if [ ! -e "$root/edited" ] && grep '"stage-end"' "$root/home/.crew/dt-lane/lane/task/journal.jsonl" 2>/dev/null | grep -q '"suite"'; then : > "$root/edited"; echo 'changed after suite' > "$root/work/a.txt"; fi
exec '${real}' "$@"
`)
    chmodSync(join(bin, 'git'), 0o755)
  }
  // Holds the removal of the first scratch checkout, after the proof has measured everything, or refuses it once.
  if (mode === 'proof-unproven-stop' || mode === 'proof-base-kept') {
    const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$*" in *'worktree remove'*) ${mode === 'proof-base-kept' ? `[ -e '${root}/refused' ] || { : > '${root}/refused'; exit 1; }` : `: > '${task}/stop.ready'; sleep 1`};; esac
exec '${real}' "$@"
`)
    chmodSync(join(bin, 'git'), 0o755)
  }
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
  writeFileSync(join(work, 'check.cjs'), ['proof-absent', 'proof-unmeasured', 'proof-base-red', 'proof-base-once', 'proof-base-kept'].includes(mode) || /^proof-(beside|held|after)/.test(mode) ? runner : mode === 'fast-differs' ? "const f = require('node:fs'); const said = f.existsSync('a.txt') ? f.readFileSync('a.txt', 'utf8') : 'hello 3'; if (!said.startsWith('hello 3')) { console.error(said + 'x'.repeat(3000)); process.exit(1) }\n" : "if (require('node:fs').existsSync('a.txt')) { console.error('greeting-broken'); process.exit(1) }\n")
  writeFileSync(join(work, 'suite.cjs'), suiteSource(task))
  if (mode.startsWith('late-lock')) writeFileSync(join(work, 'package-lock.json'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n')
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
  const stop = async (ready, changes = {}) => {
    writeFileSync(specPath, JSON.stringify({ ...spec, ...changes }))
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

  const node = (changes = {}, ...how) => {
    writeFileSync(specPath, JSON.stringify({ ...spec, ...changes }))
    return spawnSync(process.execPath, [join(here, 'node-lane.mjs'), specPath, join(bin, 'claude-agent-acp'), ...how], { cwd: work, env, encoding: 'utf8', timeout: 90000 })
  }

  const prompt = (role, n) => JSON.parse(readFileSync(join(task, `lean/${role}/lane.${role}.${n}.jsonl`), 'utf8').split('\n')[0]).text
  return { env, bin, prompt, root, origin, lean, node, rows, git, journal, readers, task, work, stop, spec, specPath }
}

// Ids, times, paths and commit ids are each run's own.
function owned(rows, lane) {
  const stages = ['conflict', 'conflict-undo', 'base-commit', 'uncommit', 'rebase', 'commit', 'ci', 'ci-repair']
  const kept = rows.filter((row) => ['conflict-prediction', 'pre-check-base-move', 'recheck-scope', 'ci-progress', 'pr', 'wave-label-failed'].includes(row.event)
    || ['base-ci', 'ci'].includes(row.check) || (['stage-start', 'stage-end'].includes(row.event) && stages.includes(row.stage)) || (row.event === 'verdict' && row.status !== 'reviewed'))
  for (const row of kept) {
    // A stage's outcome is compared by the fields `crew finish` and the stops read.
    if (row.event === 'stage-end') row.outcome = Object.fromEntries(['status', 'reason', 'head', 'onto', 'conflicts', 'repair'].map((key) => [key, row.outcome?.[key] ?? null]).concat([['envelope', row.outcome?.envelope?.status ?? null], ['held', row.outcome?.held?.reason ?? null]]))
    if (['push-unmeasured', 'pr-unmeasured'].includes(row.reason)) delete row.observation
    if (row.reason === 'rebase-conflict') for (const key of ['detail', 'busy', 'paths']) delete row.observation.turn[key]
  }
  return JSON.parse(JSON.stringify(kept, (key, value) => ['at', 'id', 'lane', 'ms', 'seconds', 'elapsedMs', 'waitedMs', 'checkpoint', 'checkpointReason'].includes(key) ? undefined : value)
    .replaceAll(lane.root, 'ROOT').replace(/\b[0-9a-f]{40}\b/g, 'OID'))
}

// Every refusal comes before any seat runs.
const part = process.argv[4]
const refused = part ? null : world('refused')
for (const [changes, flag] of part ? [] : [[{}, false], [{ suiteGate: 'later' }, true], [{ shape: 'finish' }, true], [{ roster: { overrides: { planner: { agent: 'muse', model: 'meta/m' } } } }, true]]) {
  const before = refused.rows().length
  assert.notEqual(refused.lean(changes, flag).status, 0)
  // Without the flag nothing is written; every other refusal is one stopped verdict and no seat.
  assert.deepEqual(refused.rows().slice(before).map((row) => [row.event, row.status]), flag ? [['verdict', 'stopped'], ['run-end-command', 'green']] : [])
}

const judged = { overrides: { planner: seat, builder: seat, reviewer: seat, 'tech-lead': { ...seat, tiers: { judge: seat } } } }
const unstamped = { suite: 'true', proof: [] }
for (const [project, reason] of part ? [] : [[undefined, 'not-onboarded'], [unstamped, 'not-onboarded'], [{ ...unstamped, onboarded: null }, 'onboarding-stale']]) {
  const before = refused.rows().length
  assert.notEqual(refused.lean({ onboarded: 'x', project }).status, 0)
  assert.equal(refused.rows()[before].reason, reason)
}
// The lanes are independent, so four processes share them: each takes the next one that none has claimed.
if (!part) {
  const failed = []
  await Promise.all(['1', '2', '3', '4'].map((name) => new Promise((done) => {
    execFile(process.execPath, [fileURLToPath(import.meta.url), crew, scratch, name], { maxBuffer: 1 << 26 }, (error, out, err) => { if (error) failed.push(out + err); done() })
  })))
  if (failed.length) console.error(failed.join('\n'))
  process.exit(failed.length ? 1 : 0)
}
let lanes = 0
const mine = () => {
  try {
    mkdirSync(join(scratch, `claim-${lanes++}`))
    return true
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return false
  }
}

// The scenarios that guard one of this step's stops or rows. The others belong to earlier steps.
const OWNED_LANES = ['pr', 'moved-base', 'conflict', 'conflict-escalate', 'resolved', 'resolved-escalate', 'resolved-silent', 'resolved-gap', 'late-base', 'late-conflict', 'late-raised', 'late-lock', 'late-lock-red', 'absorbed', 'taken', 'other-base']
// The rows, stage names and stops this step owns are Node's on the same scenario. Allowed
// differences, each removed by `owned` and no other:
// - `push-unmeasured`, `pr-unmeasured`: Blood's observation is `detail`, Node's the command result.
// - a conflict stop's `turn`: the failed rebase is `{reason, status, detail}` in Blood and carries
//   `busy` and `paths` instead of `detail` in Node.
function compare(mode, changes, ran, rows, lane) {
  const oracle = world(mode, `node-${mode}`)
  const node = oracle.node(changes)
  const a = owned(rows, lane), b = owned(oracle.rows(), oracle)
  assert.deepEqual(a, b, `${mode}: ${node.stderr}\n${node.stdout}`)
}

// The seat turns by role. Every reviewed lane takes one outward scan, which is left out.
// A judge lane's two reviews end in either order.
const turnsOf = (rows) => rows.filter((row) => row.event === 'seat-turn' && row.stage !== 'outward-review').map((row) => row.role).join(' ').replaceAll('tech-lead reviewer', 'reviewer tech-lead')

// Mode, stop reason (null for an opened PR), seat turns by role.
const LANES = [
  ['pr', null, 'planner builder reviewer'],
  // The batch, its free build and free review, with the builder and reviewer already out of rounds.
  ['outward-items', null, 'planner builder reviewer builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: { ...seat, rounds: 1 } } } }],
  // Both reviews read the turn, and neither is counted.
  ['outward-judge', null, 'planner builder reviewer tech-lead builder reviewer tech-lead', { tier: 'judge', roster: judged }],
  // A first return that changed nothing but owes answers goes to the lead, and its bounce grants the next turn.
  ['outward-lead', null, 'planner builder reviewer builder lead builder reviewer', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: { ...seat, rounds: 1 } } } }],
  // The lead may not accept a return that still owes answers.
  ['outward-accept', null, 'planner builder reviewer builder lead lead builder reviewer'],
  // Only the turn itself is free: with no round left its retry is the lead's to decide.
  ['outward-question', 'lead-escalated', 'planner builder reviewer builder lead', { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: { ...seat, rounds: 1 } } } }],
  ['outward-answered', null, 'planner builder reviewer builder reviewer'],
  ['outward-rebased', null, 'planner builder reviewer builder builder reviewer'],
  ['outward-measured', null, 'planner builder reviewer builder reviewer'],
  ['outward-held', null, 'planner builder reviewer builder'],
  ['outward-cap', null, 'planner builder reviewer builder reviewer builder reviewer builder reviewer'],
  // A should-fix is sent once: one nobody closes stays open on the PR and starts no further turn.
  ['outward-once', null, 'planner builder reviewer builder reviewer builder reviewer'],
  ['outward-touched', 'dirty-worktree', 'planner builder reviewer builder reviewer'],
  ['outward-staged', 'dirty-worktree', 'planner builder reviewer builder reviewer'],
  // A should-fix raised to a must-fix under its own id: the next review may not pass without closing it.
  ['outward-raised', 'envelope-refused', 'planner builder reviewer builder reviewer builder reviewer reviewer'],
  ['outward-refused', null, 'planner builder reviewer'],
  ['repair', null, 'planner planner builder reviewer'],
  ['rework', null, 'planner builder reviewer builder reviewer'],
  // A tier override can seat the tech-lead; the roster row names it.
  ['part-read', null, 'planner builder reviewer builder reviewer', { roster: { overrides: { planner: seat, builder: seat, reviewer: seat, 'tech-lead': { ...seat, tiers: { build: seat } } } } }],
  // Two failures that end in the same 2,000 characters are two failures.
  ['fast-differs', null, 'planner builder builder builder reviewer', { projectDir: '/', fastChecks: ['node check.cjs', 'test -d {projectDir}'], roster: { overrides: { planner: seat, builder: { ...seat, rounds: 3 }, reviewer: seat } } }],
  ['continue', null, 'planner builder builder lead builder reviewer'],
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
  // A blank question is no question.
  ['question-blank', null, 'planner builder builder reviewer'],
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
  // The base-side change of the same file stops before any review.
  ['conflict', 'rebase-conflict', 'planner builder builder'],
  ['resolved', null, 'planner builder builder reviewer'],
  // The turn's return is routed by what it left: an undone rebase stops as a conflict, a finished
  // one keeps the resolution.
  ['conflict-escalate', 'rebase-conflict', 'planner builder builder'],
  ['resolved-escalate', 'seat-escalated', 'planner builder builder'],
  ['resolved-silent', null, 'planner builder builder builder builder reviewer'],
  // A gap over a finished rebase is the lead's to rule on, and the stop names the lead's decision.
  ['resolved-gap', 'lead-escalated', 'planner builder builder lead'],
  ['symlink', null, 'planner builder builder reviewer'],
  ['symlink-kept', 'no-progress', 'planner builder builder'],
  ['late-base', null, 'planner builder reviewer'],
  ['late-conflict', null, 'planner builder reviewer builder reviewer'],
  // A finding of the review after the commit is a point on the PR, never an open-findings turn.
  ['late-raised', null, 'planner builder reviewer builder reviewer'],
  // Only a lock file is shared: the commit gets the fast checks and a scoped review, and no suite.
  ['late-lock', null, 'planner builder reviewer reviewer', { fastChecks: ['true'], roster: { overrides: { planner: seat, builder: seat, reviewer: { ...seat, rounds: 1 } } } }],
  // The lock-only fast check is red on the new base too.
  ['late-lock-red', 'base-red', 'planner builder reviewer', { fastChecks: [`node -e process.exit(require('fs').readFileSync('package-lock.json','utf8').includes('theirs')?1:0)`] }],
  ['absorbed', 'nothing-to-commit', 'planner builder reviewer'],
  ['taken', 'push-unmeasured', 'planner builder reviewer'],
  ['other-base', 'pr-unmeasured', 'planner builder reviewer'],
]
for (const [mode, reason, turns, changes] of LANES) {
  if (!mine()) continue
  const lane = world(mode)
  const ran = lane.lean(changes)
  const rows = lane.rows()
  const context = () => `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['envelope', 'stage-end', 'verdict'].includes(row.event)))}`
  const result = JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}')
  assert.equal(result.reason, reason, context())
  assert.equal(ran.status, reason === null ? 0 : 1, context())
  assert.equal(turnsOf(rows), turns, context())
  assert.equal(rows.at(-1).event, 'run-end-command', context())
  assert.deepEqual(rows.slice(0, 2).map((row) => row.event), ['run-start', 'roster'], context())
  // One number per turn over the whole lane, as Node counts; a repair or rerun keeps its turn's.
  const issued = [...new Set(rows.filter((row) => row.event === 'seat-turn').map((row) => row.id))]
  // Turns that run side by side, a split review's and a judge lane's two, write their rows as they end.
  const numbers = issued.map((id) => Number(id.split('.').at(-1)))
  if (mode.startsWith('split') || issued.some((id) => id.includes('.tech-lead.'))) numbers.sort((a, b) => a - b)
  assert.deepEqual(numbers, issued.map((_, i) => i + 1), context())
  // A builder that goes on hears that once, ahead of what it was already told, and the lead never does.
  if (mode === 'continue') {
    assert.match(lane.prompt('builder', 3), /\[\{"id":"builder-continue","summary":"Your insufficient names no plan gap/, context())
    assert.doesNotMatch(lane.prompt('lead', 4) + lane.prompt('builder', 5), /builder-continue/, context())
  }
  if (mode === 'lead-bounce') assert.match(lane.prompt('builder', 7), /\{"id":"lead-bounce","summary":"say hello properly"\}/, context())
  // The base is checked once, however often a build is red.
  if (mode === 'fast-differs') assert.equal(rows.filter((row) => row.check === 'base-fast-check').length, 1, context())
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
  assert.deepEqual(Object.keys(rows[1].seats), ['lead', 'planner', 'builder', 'reviewer', ...(['part-read', 'judge', 'reserve-judge', 'outward-judge'].includes(mode) ? ['tech-lead'] : [])], context())
  assert.equal(rows.find((row) => row.event === 'memory-empty').stage, 'plan', context())
  // A moved base is rebased before the review, or rechecked before publishing.
  const moves = rows.filter((row) => ['pre-check-base-move', 'recheck-scope'].includes(row.event)).map((row) => [row.event, row.review])
  assert.deepEqual(moves, ['moved-base', 'resolved', 'resolved-silent'].includes(mode) ? [['pre-check-base-move', 'fresh']] : mode === 'late-base' ? [['recheck-scope', 'skipped']] : ['late-conflict', 'late-raised'].includes(mode) ? [['recheck-scope', 'fresh']] : mode === 'late-lock' ? [['recheck-scope', 'scoped']] : [], context())
  assert.equal(rows.some((row) => row.check === 'base-ci'), false, context())
  if (turns.includes('reviewer')) assert.equal(rows.find((row) => row.event === 'conflict-prediction').result, 'clean', context())
  lane.readers()
  if (OWNED_LANES.includes(mode)) compare(mode, changes, ran, rows, lane)
  // An unresolved conflict is undone: the build is uncommitted on the old base again.
  if (mode === 'conflict') {
    assert.equal(rows.at(-2).observation.conflicts.join(), 'a.txt', context())
    assert.equal(rows.at(-2).observation.turn.status, 'red', context())
    assert.equal(lane.git(lane.work, 'rev-list', '--count', 'trunk..lane'), '0', context())
    assert.equal(readFileSync(join(lane.work, 'a.txt'), 'utf8'), 'hello 1\n', context())
  }
  const pushed = lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane')
  if (mode === 'outward-touched') assert.deepEqual(rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome, { status: 'unmeasured', reason }, context())
  if (reason !== null) {
    // A stopped lane opens no PR and ends in exactly one verdict. Only the publication stages can
    // stop with a commit made, and a remote branch someone else moved is left as it was.
    if (mode === 'taken') assert.equal(lane.git(lane.origin, 'log', '-1', '--format=%s', 'lane'), 'other')
    else assert.equal(pushed, '', mode)
    assert.equal(rows.some((row) => row.event === 'pr'), false, mode)
    assert.equal(rows.some((row) => row.event === 'commit'), ['late-lock-red', 'absorbed', 'taken', 'other-base'].includes(mode), mode)
    assert.equal(rows.filter((row) => row.status === 'stopped').length, 1, mode)
    // The stop names the stage that was running, not the lead's, whose rows come last.
    // Node names none for a decision over a conflict turn.
    if (reason === 'lead-escalated') assert.equal(rows.find((row) => row.status === 'stopped').stage, mode === 'resolved-gap' ? null : 'build', mode)
    continue
  }
  assert.equal(result.pr, 'https://example.invalid/pr/1')
  assert.match(lane.git(lane.origin, 'show', 'lane:a.txt'), ['resolved', 'resolved-silent', 'late-conflict', 'late-raised', 'outward-rebased'].includes(mode) ? /^hello both$/ : /^hello \d$/)
  // The committed tree is the one the last complete reviewer verdict read.
  const snapshot = rows.findLast((row) => row.event === 'verdict' && row.reviewerSnapshot)?.reviewerSnapshot
  const scope = rows.find((row) => row.event === 'recheck-scope' && row.review !== 'fresh')
  if (scope) assert.equal(scope.rebased, lane.git(lane.origin, 'rev-parse', 'lane'), context())
  const checked = scope && mode !== 'late-lock' ? lane.git(lane.work, 'rev-parse', `${scope.reviewed}^{tree}`) : lane.git(lane.origin, 'rev-parse', 'lane^{tree}')
  if (mode !== 'moved-base') assert.equal(snapshot?.tree, checked, context())
  assert.equal(rows.some((row) => row.event === 'check' && row.check === 'checked-tree'), true, context())
  assert.equal(rows.some((row) => row.event === 'tier-raised' && row.to === 'judge' && row.reason === 'protected-path'), mode.endsWith('protected'), context())
  if (mode === 'judge') assert.equal(rows.filter((row) => row.event === 'verdict' && row.role === 'tech-lead').length, 2, context())
  if (mode === 'split') {
    const assigned = rows.filter((row) => row.event === 'envelope' && row.reviewAssignment).map((row) => row.reviewAssignment)
    // Each ends when it ends.
    assert.deepEqual(assigned.map((one) => one.id).sort(), ['part-1', 'part-2', 'seam'], context())
    assert.equal(new Set(assigned.map((one) => one.roundId)).size, 1, context())
    assert.equal(rows.filter((row) => row.event === 'verdict' && row.status === 'reviewed').length, 1, context())
  }
  if (mode === 'replan') assert.equal(rows.some((row) => row.event === 'stage-end' && row.stage === 'replan'), true, context())
  if (mode === 'lead-bounce') assert.equal(rows.some((row) => row.event === 'lead-rulings'), true, context())
  assert.equal(lane.git(lane.origin, 'rev-list', '--count', 'trunk..lane'), '1')
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /^feat\(greet\): add a greeting\n\nSource: "issue 7"\n\n## Measurements\n- proof: none, no criterion is machine-checked\n(\n## Should-fix\n- (S5 \(reviewer\) at a\.txt:1: point 5|F1 \(reviewer\) at a\.txt:1: greet better)\n)?\nCloses: #7$/)
  const created = readFileSync(join(lane.root, 'gh.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args[1] === 'create')
  assert.equal(created.length, 1)
  const body = created[0].join('\n')
  assert.doesNotMatch(body, /step-not-ported/)
  // A follow-up after a conflict is the builder's latest account of the build; an open-findings turn adds to it.
  assert.match(body, mode === 'resolved-silent' ? /\nHow: resolved\n/ : /\nHow: added(\n| — )/)
  assert.match(body, /Proof: no criterion is machine-checked\./)
  // The scan is one uncounted reviewer turn whose report the PR shows.
  const scan = rows.find((row) => row.event === 'envelope' && row.outwardReview)
  const ended = rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-review').outcome
  assert.equal(scan.counted, false, context())
  // No recheck, CI repair or later turn scans again.
  assert.equal(rows.filter((row) => row.event === 'stage-start' && row.stage === 'outward-review').length, 1, context())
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
  } else if (mode === 'outward-judge') {
    const uncounted = rows.filter((row) => row.event === 'verdict' && row.counted === false).map((row) => row.role ?? 'reviewer')
    assert.deepEqual(uncounted, ['reviewer', 'tech-lead'], context())
    for (const role of ['reviewer', 'tech-lead']) assert.match(lane.prompt(role, role === 'reviewer' ? 7 : 8), /"builderAnswer":\{"result":"fixed"/, context())
    assert.doesNotMatch(lane.prompt('tech-lead', 8), /outward-doc-1/, context())
  } else if (mode === 'outward-lead') {
    assert.match(lane.prompt('lead', 6), /"id":"open-findings-incomplete"/, context())
    assert.match(lane.prompt('builder', 7), /"id":"open-findings-incomplete".*"id":"lead-bounce"/, context())
    assert.match(lane.prompt('builder', 7), /outward-candidate-7-1/, context())
  } else if (mode === 'outward-accept') {
    assert.match(lane.prompt('lead', 7), /"id":"accept-owes-answers"/, context())
  } else if (mode === 'outward-once') {
    for (const at of [1, 3]) assert.ok(body.includes('point ' + at), context())
  } else if (mode === 'outward-answered') {
    // The answer is reviewed although the tree already passed.
    assert.match(lane.prompt('reviewer', 6), /"builderAnswer":\{"result":"fixed"/, context())
    assert.equal(rows.some((row) => row.event === 'review-reused'), false, context())
  } else if (mode === 'outward-rebased') {
    assert.match(body, /- O1 \(reader, resolved\): /, context())
  } else if (mode === 'outward-measured') {
    // The handshake of the two saved tests held on the tree before the fix and on the checked one.
    const { checks } = rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome
    assert.deepEqual(checks.slice(2).map(({ repro }) => [repro.initial.state, repro.rerun.state]), [['green', 'green'], ['red', 'red']], context())
    assert.match(body, /- L \(reader, left: item-wrong\).*\n- U \(reader, fixed without a test: no seam\).*\n- G \(reader, not reproduced, test green before the fix\).*\n- R \(reader, reproduced, not fixed\)/, context())
  } else if (mode === 'outward-refused') {
    assert.match(body, /## Outward review\n\nNot measured: report-refused\./, context())
  } else if (mode === 'outward-held') {
    assert.match(body, /## Open points\n\n- outward docs: The docs point\./, context())
  } else assert.match(body, /## Outward review\n\nNo items\./, context())
  const fixes = { 'outward-items': 1, 'outward-judge': 1, 'outward-lead': 1, 'outward-accept': 1, 'outward-once': 2, 'outward-measured': 1, 'outward-answered': 1, 'outward-rebased': 1, 'outward-held': 1, 'outward-cap': 3 }[mode] ?? 0
  assert.deepEqual(rows.find((row) => row.event === 'commit').openFixes, { turns: fixes, boundEnded: mode === 'outward-cap' }, context())
  assert.match(body, new RegExp(`\nOpen-findings turns: ${fixes}\\.`), context())
  assert.match(body, /Closes: #7/)
  // A conflict turn's notes are the build's.
  if (mode === 'resolved') assert.match(body, /> kept both/)
  if (mode === 'late-raised') assert.match(body, /\n- should-fix: greet better \(a\.txt:1\)\n/)
  // `crew finish` undoes a rebased commit from the last green `rebase` outcome.
  if (mode === 'late-base' || mode === 'late-lock') {
    const last = rows.filter((row) => row.event === 'stage-end' && row.stage === 'rebase').at(-1).outcome
    assert.deepEqual([last.status, last.head, last.onto], ['green', lane.git(lane.work, 'rev-parse', 'HEAD'), lane.git(lane.work, 'rev-parse', 'HEAD^')], context())
    // The base's own rebase and the publication's: none follows the lock-only review.
    assert.equal(rows.filter((row) => row.event === 'stage-start' && row.stage === 'rebase').length, 2, context())
  }
  assert.match(body, /\n- Suite: not run \(no suite configured\)/)
  assert.deepEqual(rows.find((row) => row.event === 'stage-end' && row.stage === 'suite').outcome, { status: 'unmeasured', reason: 'no-suite' })
}

const suite = (how, more = {}) => ({ suite: { command: 'node', args: ['suite.cjs', how], ...more } })
const ran = (lane, changes) => {
  const got = lane.lean(changes)
  const rows = lane.rows()
  const result = JSON.parse(got.stdout.trim().split('\n').at(-1) || '{}')
  const checks = rows.filter((row) => row.check === 'suite')
  const turns = turnsOf(rows)
  const context = `${got.stderr}\n${got.stdout}\n${JSON.stringify(rows.filter((row) => ['check', 'envelope', 'stage-end', 'verdict'].includes(row.event)))}`
  const made = () => readFileSync(join(lane.root, 'gh.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args[1] === 'create')[0].join('\n')
  return { rows, result, checks, turns, context, made }
}
const stopped = (lane, got, reason, turns) => {
  assert.equal(got.result.reason, reason, got.context)
  assert.equal(got.turns, turns, got.context)
  assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '', got.context)
}

// Red goes back to the builder with the failing names, after the review beside it has ended; the green run
// is what the PR says.
if (mine()) {
  const lane = world('suite-red-green')
  const got = ran(lane, suite('red-once'))
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'planner builder reviewer builder reviewer', got.context)
  assert.deepEqual(got.checks.map((row) => row.result.status), ['red', 'green'], got.context)
  assert.match(got.checks[0].outputFile, /^check-suite-\d+\.json$/)
  const repair = lane.prompt('builder', 4)
  for (const wanted of [/suite-repair/, /failingTests/, /greets the reader/, /test\/greet\.test\.mjs/, /node suite\.cjs red-once/]) assert.match(repair, wanted)
  assert.match(got.made(), /\n- Suite: green; exit 0; node suite\.cjs red-once\./)
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /- Suite: green; exit 0; node suite\.cjs red-once\./)
  lane.readers()
}
if (mine()) {
  const lane = world('suite-env')
  const got = ran(lane, { ...suite('environment'), environmentSignatures: ['ENVIRONMENT-BROKE'] })
  stopped(lane, got, 'red-after-environment-rerun', 'planner builder reviewer')
  assert.deepEqual(got.checks.map((row) => row.environmentSignature), [undefined, 'ENVIRONMENT-BROKE'], got.context)
}
if (mine()) {
  const lane = world('suite-timeout')
  const got = ran(lane, suite('slow', { timeoutMs: 500 }))
  stopped(lane, got, 'timeout', 'planner builder reviewer')
  assert.equal(got.checks.length, 1, got.context)
}
// These suites wait for the review's mark, so the review beside each has always started from the clean tree.
const besideReview = (lane, then) => ({ suite: { command: 'sh', args: ['-c', 'touch "$1/suite.ready"; i=0; while [ ! -e "$1/review.ready" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; ' + then, 'sh', lane.task] } })
// A green suite that changed the tree is not what would be committed. The review has already passed here.
if (mine()) {
  const lane = world('beside-dirty')
  const got = ran(lane, besideReview(lane, `i=0; while ! grep '"stage-end"' "$1/journal.jsonl" | grep -q '"stage":"review"' && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; touch made.txt`))
  stopped(lane, got, 'dirty-worktree', 'planner builder reviewer')
  assert.equal(got.rows.findLast((row) => row.event === 'verdict').stage, 'suite', got.context)
}
// A red suite that committed moved the lane: no build, restart or review goes on from its commit.
if (mine()) {
  const lane = world('beside-commits')
  stopped(lane, ran(lane, besideReview(lane, 'git commit -qm suite; exit 1')), 'head-moved', 'planner builder reviewer')
}
// An edit after the green suite is not committed as what the suite passed; its review ran beside it.
if (mine()) {
  const lane = world('beside-late-edit')
  stopped(lane, ran(lane, suite('beside')), 'dirty-worktree', 'planner builder reviewer')
  assert.ok(existsSync(join(lane.root, 'edited')))
}
// Mechanical: no planner or reviewer, the builder's subject, one repair turn.
if (mine()) {
  const lane = world('mech-green')
  const got = ran(lane, { tier: 'mechanical', ...suite('red-once') })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'builder builder', got.context)
  assert.match(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane'), /^feat\(greet\): greet by hand\n[^]*\n## Measurements\n- proof: none, mechanical lane, not reviewed\n- Suite: green;/)
  assert.match(got.made(), /not reviewed/)
}
if (mine()) {
  const lane = world('mech-red')
  stopped(lane, ran(lane, { tier: 'mechanical', ...suite('red') }), 'exit-nonzero', 'builder builder')
}
// A mechanical build that needs a plan, or changes a protected path, is discarded and planned on a higher tier.
for (const [mode, more, turns, tier] of [
  ['mech-gap', {}, 'builder planner builder reviewer', 'build'],
  ['mech-guard', { protectedPaths: ['a.txt'] }, 'builder planner builder reviewer tech-lead', 'judge'],
]) {
  if (!mine()) continue
  const lane = world(mode)
  const got = ran(lane, { tier: 'mechanical', roster: judged, ...suite('green'), ...more })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, turns, got.context)
  assert.equal(got.rows.find((row) => row.event === 'tier-raised').to, tier, got.context)
  assert.equal(got.rows.filter((row) => row.check === 'discard').length, 2, got.context)
  assert.match(lane.prompt('planner', 2), /mechanical-restart/, got.context)
  assert.equal(readFileSync(join(lane.task, 'planned-on'), 'utf8'), '', got.context)
  assert.doesNotMatch(got.made(), /not reviewed/)
}
// On a judge lane both reviews wait for a green suite, and the builder hears the suite alone.
if (mine()) {
  const lane = world('judge-red')
  const got = ran(lane, { tier: 'judge', roster: judged, ...suite('red-once') })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'planner builder builder reviewer tech-lead', got.context)
  const order = got.rows.filter((row) => row.event === 'stage-start').map((row) => row.stage).join(' ')
  assert.match(order, /fast-check checked-tree suite review second-review outward-review commit/, got.context)
}
// One lock with Node, in both orders.
if (mine()) {
  const lane = world('lock-node-first')
  // Node's lane holds the turn until this lane's builder has returned, and a little longer.
  const script = 'touch "$1/held"; i=0; while ! grep -q \'"role":"builder"\' "$1/journal.jsonl" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; sleep 3'
  spawn(process.execPath, ['--input-type=module', '-e', NODE_SUITE, join(lane.task, 'node.json'), 'sh', '-c', script, 'sh', lane.task], { cwd: lane.work, env: lane.env, stdio: 'ignore' })
  for (let i = 0; i < 1000 && !existsSync(join(lane.task, 'held')); i++) await new Promise((done) => setTimeout(done, 20))
  const got = ran(lane, { ...suite('green'), suiteLock: true })
  assert.equal(got.result.reason, null, got.context)
  // A turn that was had names no holder, in Node's rows as in these.
  assert.ok(got.checks[0].result.suite_lock_wait_s > 1, got.context)
  assert.equal(got.checks[0].result.suite_lock_slot, 1, got.context)
}
if (mine()) {
  const lane = world('lock-blood-first')
  const got = ran(lane, { ...suite('contended'), suiteLock: true })
  assert.equal(got.result.reason, null, got.context)
  const file = join(lane.task, 'node.json')
  for (let i = 0; i < 500 && !existsSync(file); i++) await new Promise((done) => setTimeout(done, 20))
  await new Promise((done) => setTimeout(done, 100))
  const node = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(node.status, 'green', JSON.stringify(node))
  assert.ok(node.suite_lock_wait_s > 1, JSON.stringify(node))
}
if (mine()) {
  const lane = world('lock-unusable')
  writeFileSync(join(lane.work, '.git/crew-suite-lock'), '')
  const got = ran(lane, { ...suite('green'), suiteLock: true })
  stopped(lane, got, 'suite-lock-unavailable', 'planner builder reviewer')
}
// The suite and the review run together: each waits for the other's mark.
const gone = (file) => {
  const pid = Number(readFileSync(file, 'utf8'))
  try { process.kill(pid, 0) } catch (error) { return error.code === 'ESRCH' }
  // A member the lane did not reap yet has ended all the same.
  return /^Z|^$/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim())
}
if (mine()) {
  const lane = world('beside')
  const got = ran(lane, suite('beside'))
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'planner builder reviewer', got.context)
  lane.readers()
}
// A review that asks for changes cancels the suite, which is no stop; the next build has both again.
if (mine()) {
  const lane = world('beside-changes')
  const got = ran(lane, suite('beside-hang'))
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'planner builder reviewer builder reviewer', got.context)
  assert.deepEqual(got.checks.map((row) => row.result.status), ['cancelled', 'green'], got.context)
}
// A review that stops the lane cancels the suite, and the stop names the review.
if (mine()) {
  const lane = world('beside-halt')
  const got = ran(lane, suite('beside-hang'))
  assert.notEqual(got.result.reason, null, got.context)
  assert.equal(got.rows.at(-2).stage, 'review', got.context)
  assert.deepEqual(got.checks.map((row) => row.result.status), ['cancelled'], got.context)
  assert.ok(gone(join(lane.task, 'suite.pid')), got.context)
  // Nothing was prepared, so no discard is journaled.
  assert.equal(got.rows.some((row) => row.event === 'base-proof-discard'), false, got.context)
}
// One of a judge lane's reviews fails: the other still ends, and both stages end before the stop.
if (mine()) {
  const lane = world('pair-halt')
  const ran = lane.lean({ tier: 'judge', roster: judged })
  const rows = lane.rows(), context = `${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.slice(-6))}`
  assert.notEqual(ran.status, 0, context)
  assert.equal(rows.at(-2).stage, 'second-review', context)
  assert.deepEqual(rows.filter((row) => row.event === 'stage-end' && ['review', 'second-review'].includes(row.stage)).map((row) => row.stage), ['review', 'second-review'], context)
}
// One review ends in an I/O error and the other stops the lane: as Node, the stop names the seat that stopped.
if (mine()) {
  const lane = world('pair-halt-threw')
  // The reviewer's turn finds its session file already there.
  const task = join(scratch, 'pair-halt-threw/home/.crew/dt-lane/lane/task')
  mkdirSync(join(task, 'lean/reviewer'), { recursive: true })
  writeFileSync(join(task, 'lean/reviewer/lane.reviewer.3.jsonl'), '')
  const ran = lane.lean({ tier: 'judge', roster: judged })
  const rows = lane.rows(), context = `${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.slice(-8))}`
  const stop = rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
  assert.equal(stop?.stage, 'second-review', context)
  assert.notEqual(stop.reason, 'runner-threw', context)
  // What failed is still named on its own stage.
  assert.match(rows.find((row) => row.event === 'stage-end' && row.stage === 'review').outcome.threw, /lane\.reviewer\.3\.jsonl$/, context)
}
// The lead turn of a spent seat fails inside the pair: the other review is still recorded.
if (mine()) {
  const lane = world('reserve-judge', 'pair-lead-threw')
  // A file where the lead's session folder goes makes its turn fail with an I/O error.
  const task = join(scratch, 'pair-lead-threw/home/.crew/dt-lane/lane/task')
  mkdirSync(join(task, 'lean'), { recursive: true })
  writeFileSync(join(task, 'lean/lead'), '')
  const ran = lane.lean({ tier: 'judge', roster: { overrides: { ...judged.overrides, 'tech-lead': { ...seat, rounds: 1, tiers: { judge: seat } } } } })
  const rows = lane.rows(), context = `${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.slice(-8))}`
  assert.notEqual(ran.status, 0, context)
  assert.equal(rows.filter((row) => row.event === 'verdict' && row.status === 'reviewed' && !row.role).length, 2, context)
  assert.equal(rows.filter((row) => row.event === 'stage-end' && row.stage === 'second-review').length, 2, context)
}
// The parts of a split review end last to first, and are still fused in their order.
if (mine()) {
  const lane = world('split-order')
  const got = ran(lane, { reviewPartLines: 1, ...suite('green') })
  assert.equal(got.result.reason, null, got.context)
  const ended = got.rows.filter((row) => row.event === 'envelope' && row.role === 'reviewer').map((row) => Number(String(row.id).split('.').at(-1)))
  assert.deepEqual(ended.slice(0, 3), [5, 4, 3], got.context)
  const { findings } = got.rows.find((row) => row.event === 'stage-end' && row.stage === 'review').outcome.envelope.details
  assert.deepEqual(findings.map((one) => one.summary), ['part 3', 'part 4', 'part 5'], got.context)
}
// One part fails: the others still end before the stop.
if (mine()) {
  const lane = world('split-halt')
  const ran = lane.lean({ reviewPartLines: 1, ...suite('green') })
  const rows = lane.rows(), context = `${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.slice(-8))}`
  assert.notEqual(ran.status, 0, context)
  assert.equal(rows.at(-2).stage, 'review', context)
  assert.equal(rows.filter((row) => row.event === 'envelope' && ['lane.reviewer.4', 'lane.reviewer.5'].includes(row.id)).length, 2, context)
}
// Node, running the same work side by side, stops for the same reason over the same rows. Rows of work
// that overlaps may land in either order, so they are compared sorted.
for (const [mode, changes] of [
  ['beside', suite('beside')],
  ['beside-changes', suite('beside-hang')],
  ['beside-halt', suite('beside-hang')],
  ['judge', { tier: 'judge', roster: judged, ...suite('green') }],
  ['split', { reviewPartLines: 1, ...suite('green') }],
  ['proof-reuse', { ...suite('green') }],
]) {
  if (!mine()) continue
  const blood = world(mode, `pair-${mode}`), oracle = world(mode, `pair-node-${mode}`)
  const got = ran(blood, changes)
  const node = oracle.node(changes, 'beside')
  const context = `${mode}: ${got.context}\n${node.stderr}\n${node.stdout}`
  const said = JSON.parse(node.stdout.trim().split('\n').at(-1))
  assert.equal(got.result.reason ?? null, said.reason ?? null, context)
  // Node journals bookkeeping stages Blood does not have, so the stages of the work itself are compared.
  const shape = (rows) => rows.filter((row) => (['stage-start', 'stage-end'].includes(row.event) && ['review', 'second-review', 'suite'].includes(row.stage)) || (row.event === 'verdict' && row.status !== 'reviewed') || (row.event === 'check' && ['suite', 'proof'].includes(row.check)))
    // What a review's `stage-end` holds is each runtime's own, so only that it ended is compared.
    .map((row) => JSON.stringify([row.event, row.stage ?? null, row.check ?? null, row.event === 'stage-end' && row.stage !== 'suite' ? null : row.status ?? row.result?.status ?? (row.outcome?.status === 'green' ? 'done' : row.outcome?.status) ?? null, row.reason ?? row.result?.reason ?? (row.event === 'stage-end' && row.stage !== 'suite' ? null : row.outcome?.reason) ?? null, row.result?.rows?.map((one) => one.oldSource ?? null) ?? null])).sort()
  assert.deepEqual(shape(got.rows), shape(oracle.rows()), context)
}

// A stop signal while two seats, or two outward checkouts, each hold a child ends both and their checkouts.
for (const [mode, how, names, changes] of [
  ['pair-stop', '', ['pid-reviewer', 'pid-tech-lead'], { tier: 'judge', roster: judged }],
  ['outward-measured', 'hang', ['slot-2.pid', 'slot-3.pid'], {}],
  ['split-stop', '', ['pid-3', 'pid-4', 'pid-5'], { reviewPartLines: 1 }],
]) {
  if (!mine()) continue
  const lane = world(mode, `stop-${mode}`)
  writeFileSync(join(lane.task, 'warm.mode'), how)
  const started = (task) => names.every((name) => existsSync(join(task, name)) && readFileSync(join(task, name), 'utf8') !== '')
  const ended = await lane.stop(started, changes)
  const context = `${mode}: ${JSON.stringify(ended)}\n${JSON.stringify(lane.rows().slice(-6))}`
  assert.ok(started(lane.task), context)
  assert.deepEqual(ended, { status: null, signal: 'SIGTERM' }, context)
  for (const name of names) assert.ok(gone(join(lane.task, name)), `${name}: ${context}`)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, context)
}

// Cancelled while it waits for its turn: another lane holds the lock until the second build.
if (mine()) {
  const lane = world('beside-lock')
  const script = 'touch "$1/held"; i=0; while [ ! -e "$1/builder-4.json" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done'
  spawn(process.execPath, ['--input-type=module', '-e', NODE_SUITE, join(lane.task, 'node.json'), 'sh', '-c', script, 'sh', lane.task], { cwd: lane.work, env: lane.env, stdio: 'ignore' })
  for (let i = 0; i < 1000 && !existsSync(join(lane.task, 'held')); i++) await new Promise((done) => setTimeout(done, 20))
  const got = ran(lane, { ...suite('green'), suiteLock: true })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, 'planner builder reviewer builder reviewer', got.context)
  assert.deepEqual(got.checks.map((row) => row.result.status), ['cancelled', 'green'], got.context)
}
// A stop signal while both hold a child ends the process after both, with the suite turn given back.
if (mine()) {
  const lane = world('beside-stop')
  Object.assign(lane.spec, suite('beside-hang'), { suiteLock: true })
  const ended = await lane.stop((task) => existsSync(join(task, 'stop.ready')) && existsSync(join(task, 'suite.ready')))
  const context = `${JSON.stringify(ended)}\n${JSON.stringify(lane.rows().slice(-6))}`
  assert.notEqual(ended.signal, 'SIGKILL', context)
  assert.ok(gone(join(lane.task, 'suite.pid')), context)
  assert.ok(gone(join(lane.task, 'agent.pid')), context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, context)
  const next = join(lane.task, 'next.json')
  spawnSync(process.execPath, ['--input-type=module', '-e', NODE_SUITE, next, 'true'], { cwd: lane.work, env: lane.env, timeout: 30000 })
  assert.equal(JSON.parse(readFileSync(next, 'utf8')).status, 'green', context)
}
// Another lane's branch changes a planned file.
if (mine()) {
  const lane = world('overlap')
  lane.git(lane.work, 'checkout', '-q', '-b', 'other')
  writeFileSync(join(lane.work, 'a.txt'), 'theirs\n')
  lane.git(lane.work, 'add', 'a.txt')
  lane.git(lane.work, 'commit', '-q', '-m', 'theirs')
  lane.git(lane.work, 'checkout', '-q', 'lane')
  const other = join(lane.task, '../../../dt-other/other/task')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'lean.json'), JSON.stringify({ id: 'other', cwd: lane.work, base: 'trunk', branch: 'other' }))
  writeFileSync(join(other, 'journal.jsonl'), '')
  const got = ran(lane, { laneOverlapStop: true })
  stopped(lane, got, 'lane-overlap', 'planner')
  assert.match(JSON.stringify(got.rows), /merge-order: lane:other lane:lane/)
  assert.equal(got.rows.find((row) => row.event === 'lane-overlap-unreadable')?.source, 'open PR list', got.context)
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
const rolesOf = (lane) => [...new Map(lane.rows().filter((row) => row.event === 'seat-turn' && row.stage !== 'outward-review').map((row) => [row.id, row.role])).values()].join(' ')
const resume = (lane, guidance) => ({ resume: { continuation: join(lane.task, verdictOf(lane).observation.continuation), guidance } })
// Resumes a pause as the operator does, in the runtime that paused, and waits for the run it starts.
async function returned(lane, runtime, guidance) {
  if (runtime === 'node') return launch(lane, NODE, resume(lane, guidance)).ended
  const words = join(lane.root, 'words.txt')
  writeFileSync(words, guidance)
  const said = verb(lane, [crew, 'finish', 'lane', '--return', words])
  assert.equal(said.status, 0, said.stderr)
  const pid = Number(readFileSync(join(lane.task, 'run.pid'), 'utf8').split(' ')[0])
  await until(() => { try { process.kill(pid, 0) } catch { return true } }, 'the returned run never ended')
  const out = readFileSync(join(lane.env.HOME, '.crew/briefs/started/lane.run.log'), 'utf8')
  return { status: /"status":"done"/.test(out) ? 0 : 1, out }
}
const invocations = (lane) => readdirSync(lane.task).filter((name) => name.startsWith('pause-'))
function moveBase(lane, file = 'b.txt') {
  const other = join(lane.root, 'other')
  if (!existsSync(other)) lane.git(lane.root, 'clone', '-q', '-b', 'trunk', lane.origin, 'other')
  writeFileSync(join(other, file), 'theirs\n')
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

// A pause asked for while the suite runs beside the review takes effect after both.
if (mine()) {
  const lane = world('rounds', 'pause-suite')
  const ran = await pausedRun(lane, BLOOD, 'reviewer', NODE_PAUSE)
  assert.equal(verdictOf(lane)?.reason, 'paused', `${ran.out}\n${JSON.stringify(lane.rows().slice(-6))}`)
  assert.equal(lane.rows().filter((row) => row.check === 'suite').length, 1, ran.out)
}

// A pause asked for while two reviews run takes effect once both have ended, and the resumed lane ends.
if (mine()) {
  const lane = world('judge', 'pause-pair')
  const ran = await pausedRun(lane, BLOOD, 'reviewer', NODE_PAUSE, { tier: 'judge', roster: judged })
  const stop = verdictOf(lane)
  assert.equal(stop?.reason, 'paused', `${ran.out}\n${JSON.stringify(lane.rows().slice(-6))}`)
  const before = lane.rows()
  assert.deepEqual(before.filter((row) => row.event === 'stage-end' && ['review', 'second-review'].includes(row.stage)).map((row) => row.stage).sort(), ['review', 'second-review'], ran.out)
  const resumed = await launch(lane, BLOOD, { tier: 'judge', roster: { ...judged, files: [] }, ...resume(lane, 'go on') }).ended
  assert.equal(resumed.status, 0, `${resumed.out}\n${JSON.stringify(lane.rows().slice(-8))}`)
}

if (mine()) {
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
      stops.push([row.observation.lastStage, row.stage, rolesOf(lane)])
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
    const ran = await returned(lane, runtime, 'second words')
    assert.equal(ran.status, 0, `${runtime}: ${ran.out}`)
    for (const words of [/first words/, /second words/]) assert.match(lane.prompt('builder', 4), words, runtime)
    lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
    assert.equal(lane.rows().filter((row) => row.event === 'run-start').length, 1, runtime)
    seen[runtime] = { stops, next, turns: rolesOf(lane) }
    assert.equal(lane.rows().filter((row) => row.event === 'stage-start' && row.stage === 'outward-review').length, 1, runtime)
  }
  // The same pauses after the same turns, so no turn is repeated. Blood has no `build-paths` stage.
  assert.deepEqual(seen.blood.stops, seen.node.stops)
  assert.deepEqual([seen.blood.next, seen.node.next], [['fetch', 'build'], ['build-paths', 'build']])
  assert.equal(seen.node.turns, seen.blood.turns)
}

// Paused before the outward scan and again with its answers owed, while the base moves: the scan and the
// builder hear the guidance, the items are sent once and the saved test is measured on the build's base.
if (mine()) {
  const outwardSeen = {}
  for (const [runtime, program, ask] of [['blood', BLOOD, NODE_PAUSE], ['node', NODE, BLOOD_PAUSE]]) {
    const lane = world('outward-items', `cont-outward-${runtime}`, 'dt-lane')
    // Each commit made without a branch, to see what the saved test's trees sit on.
    gitDouble(lane, `case " $* " in *" commit-tree "*) echo "$*" >> '${lane.root}/commits';; esac\nexec '${REAL_GIT}' "$@"\n`)
    const base = lane.git(lane.work, 'rev-parse', 'origin/trunk')
    const stops = [], next = []
    const note = (ran) => {
      assert.equal(verdictOf(lane)?.reason, 'paused', `${runtime}: ${ran.out}`)
      stops.push([verdictOf(lane).observation.lastStage, rolesOf(lane)])
      next.push(verdictOf(lane).observation.nextStage)
    }
    note(await pausedRun(lane, program, 'reviewer', ask))
    note(await pausedRun(lane, program, 'reviewer', ask, resume(lane, 'first words')))
    assert.match(lane.prompt('reviewer', 4), /first words/, runtime)
    moveBase(lane)
    const ran = await launch(lane, program, resume(lane, 'second words')).ended
    assert.equal(ran.status, 0, `${runtime}: ${ran.out}`)
    // Node names its own step for the changed paths, as above.
    assert.deepEqual(next, ['outward-review', runtime === 'blood' ? 'build' : 'paths'])
    for (const words of [/first words/, /second words/, /"id":"outward-item-1"/]) assert.match(lane.prompt('builder', 5), words, runtime)
    lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
    const parents = readFileSync(join(lane.root, 'commits'), 'utf8').trim().split('\n').filter((line) => / -m (crew )?outward/.test(line)).map((line) => / -p (\S+)/.exec(line)[1])
    assert.deepEqual([...new Set(parents)], [base], runtime)
    const rows = lane.rows(), ends = (stage) => rows.filter((row) => row.event === 'stage-end' && row.stage === stage)
    const measured = ends('outward-rerun').at(-1).outcome, { repro } = measured.checks.find((check) => check.repro)
    outwardSeen[runtime] = { stops, turns: rolesOf(lane), scans: ends('outward-review').length, fixes: ends('build').filter((row) => row.outcome.openFindingsFix).length, reruns: ends('outward-rerun').length, id: measured.outwardId, repro: [repro.initial.state, repro.rerun.state] }
  }
  assert.deepEqual(outwardSeen.blood, outwardSeen.node)
  assert.deepEqual([outwardSeen.blood.scans, outwardSeen.blood.fixes, outwardSeen.blood.reruns, outwardSeen.blood.id, outwardSeen.blood.repro], [1, 1, 1, 'lane.reviewer.4', ['red', 'green']])
}

// A request taken after the last rebase: the resumed run takes the moved base in before publishing,
// also when that rebase had moved the commit already. The PR names the commit the suite ran on.
for (const moved of [false, true]) {
  if (!mine()) continue
  const lane = world('cont', `cont-late-${moved}`, 'dt-lane')
  // Once `late` exists, the next rebase raises the request.
  gitDouble(lane, `'${REAL_GIT}' "$@"; code=$?\ncase " $* " in *" rebase "*) [ -f '${lane.task}/late' ] && for d in '${lane.task}'/pause-*; do : > "$d/request"; done;; esac\nexit $code\n`)
  writeFileSync(join(lane.task, 'hold-reviewer'), '')
  const run = launch(lane, BLOOD)
  await until(() => existsSync(join(lane.task, 'held')), 'the reviewer was never held')
  if (moved) moveBase(lane, 'c.txt')
  for (const file of ['late', 'release']) writeFileSync(join(lane.task, file), '')
  rmSync(join(lane.task, 'hold-reviewer'))
  const stopped = await run.ended
  assert.equal(verdictOf(lane)?.observation.nextStage, moved ? 'recheck' : 'publish', stopped.out)
  rmSync(join(lane.task, 'late'))
  moveBase(lane)
  const ran = await launch(lane, BLOOD, resume(lane)).ended
  assert.equal(ran.status, 0, ran.out)
  lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
  assert.equal(rolesOf(lane), 'planner builder reviewer')
  const committed = lane.rows().find((row) => row.event === 'commit').head
  assert.ok(readFileSync(join(lane.root, 'gh.log'), 'utf8').includes(`Suite on pre-rebase commit ${committed}: green`))
}

// Paused after a lock-only commit was reviewed, and the base moves again: the recheck starts over at
// the commit the suite ran on, so the PR claims that commit and no other.
for (const [stage, asked, count] of [['review', '"event":"recheck-scope"', 1], ['publish', '"event":"seat-turn".*"role":"reviewer"', 3]]) {
  if (!mine()) continue
  const lane = world('late-lock', `cont-lock-${stage}`, 'dt-lane')
  const changes = { fastChecks: ['true'] }
  // Once the journal has `count` such rows, the next Git command raises the request.
  gitDouble(lane, `[ ! -f '${lane.task}/asked' ] && [ "$(grep -c '${asked}' '${lane.task}/journal.jsonl')" -ge ${count} ] && : > '${lane.task}/asked' && for d in '${lane.task}'/pause-*; do : > "$d/request"; done\nexec '${REAL_GIT}' "$@"\n`)
  const stopped = await launch(lane, BLOOD, changes).ended
  assert.equal(verdictOf(lane)?.observation.nextStage, stage, stopped.out)
  moveBase(lane)
  const ran = await launch(lane, BLOOD, { ...changes, ...resume(lane) }).ended
  assert.equal(ran.status, 0, ran.out)
  lane.git(lane.origin, 'merge-base', '--is-ancestor', 'trunk', 'lane')
  const committed = lane.rows().find((row) => row.event === 'commit').head
  assert.deepEqual(lane.rows().filter((row) => row.event === 'recheck-scope').map((row) => [row.reviewed, row.reason]), [[committed, 'lockfile-only'], [committed, 'lockfile-only']])
  assert.ok(readFileSync(join(lane.root, 'gh.log'), 'utf8').includes(`The suite ran on pre-rebase commit ${committed} `))
}

// Paused between the last fetch and the last rebase, then resumed where the base cannot be fetched:
// nothing is rebased on the old base or published.
if (mine()) {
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

if (mine()) {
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
if (mine()) {
  const lane = world('cont', 'cont-published', 'dt-lane')
  const ran = await pausedRun(lane, BLOOD, 'gh', BLOOD_PAUSE)
  assert.equal(ran.status, 0, ran.out)
  assert.equal(verdictOf(lane), undefined)
  assert.deepEqual(invocations(lane), [])
  for (const ask of [BLOOD_PAUSE, NODE_PAUSE]) assert.match(verb(lane, ask).stderr, /already has a recorded PR/)
}

// A checkout that cannot be read cannot be paused.
if (mine()) {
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
if (mine()) {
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
// `suiteGate: ci`: the required checks of the pushed head decide the lane. Mode, stop reason, seat
// turns, the `check: ci` actions, spec changes.
const CI_LANES = [
  ['ci-green', null, 'planner builder reviewer', ['wait']],
  ['ci-repair', null, 'planner builder reviewer builder reviewer', ['wait', 'base-comparison', 'wait'], { roster: { overrides: { planner: seat, builder: { ...seat, rounds: 1 }, reviewer: { ...seat, rounds: 1 } } } }],
  ['ci-base-red', 'ci-base-red', 'planner builder reviewer', ['wait', 'base-comparison']],
  ['ci-environment', null, 'planner builder reviewer', ['wait', 'rerun', 'wait'], { environmentSignatures: ['runner lost'] }],
  ['ci-moved', null, 'planner builder reviewer', ['wait']],
  ['ci-timeout', 'ci-timeout', 'planner builder reviewer', ['wait'], { ciTimeoutMs: 1500 }],
]
for (const [mode, reason, turns, actions, changes] of CI_LANES) {
  if (!mine()) continue
  const lane = world(mode)
  const ran = lane.lean({ suiteGate: 'ci', ...changes })
  const rows = lane.rows()
  const context = () => `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['check', 'stage-end', 'verdict'].includes(row.event)))}`
  assert.equal(JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}').reason, reason, context())
  assert.equal(turnsOf(rows), turns, context())
  assert.deepEqual(rows.filter((row) => row.check === 'ci').map((row) => row.action), actions, context())
  assert.deepEqual(rows.filter((row) => row.event === 'pr').map((row) => row.awaitingCi), [true], context())
  assert.deepEqual(rows.filter((row) => row.event === 'verdict' && row.status !== 'reviewed').map((row) => [row.status, row.reason]), [[reason === null ? 'done' : 'stopped', reason]], context())
  assert.equal(rows.some((row) => row.event === 'ci-progress'), true, context())
  assert.equal(rows.filter((row) => row.check === 'base-ci').length, mode === 'ci-moved' ? 1 : 0, context())
  // A repair is one more commit on the same PR branch, with its body read back.
  assert.equal(lane.git(lane.origin, 'rev-list', '--count', 'trunk..lane'), mode === 'ci-repair' ? '2' : '1', context())
  assert.equal(existsSync(join(lane.root, 'body')), mode === 'ci-repair', context())
  if (mode === 'ci-repair') assert.match(lane.prompt('builder', 5), /assertion broke/, context())
  lane.readers()
  compare(mode, { suiteGate: 'ci', ...changes }, ran, rows, lane)
}

for (const [mode, ready, sessions] of [
  ['stop-working', held, ['lane.builder.2.jsonl']],
  ['stop-returned', held, ['lane.builder.2.jsonl']],
  ['stop-rerun', held, ['lane.builder.2.jsonl', 'lane.builder.2.rerun.jsonl']],
  ['stop-overloaded', asleep, ['lane.builder.2.jsonl']],
  ['stop-teardown', null, ['lane.builder.2.jsonl']],
]) {
  if (!mine()) continue
  const lane = world(mode)
  assert.deepEqual(await lane.stop(ready), { status: null, signal: 'SIGTERM' }, mode)
  assert.deepEqual(readdirSync(join(lane.task, 'lean/builder')).filter((name) => name.endsWith('.jsonl')).sort(), sessions, mode)
  assert.equal(existsSync(join(lane.task, 'lean/reviewer')), false, mode)
  assert.deepEqual(lane.rows().filter((row) => row.event === 'seat-turn' && row.role !== 'planner').map((row) => row.id), mode === 'stop-rerun' ? ['lane.builder.2'] : [], mode)
  assert.equal(lane.git(lane.work, 'rev-list', '--count', 'trunk..lane'), '0', mode)
  assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '', mode)
}

// A stop signal during a saved test ends the lane only after its scratch checkout is gone.
if (mine()) {
  const lane = world('outward-signal')
  const ended = await lane.stop((task) => existsSync(join(task, 'stop.ready')))
  assert.ok(existsSync(join(lane.task, 'stop.ready')), 'the saved test ran')
  assert.notEqual(ended.status, 0)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1)
  assert.equal(lane.rows().some((row) => row.event === 'commit'), false)
}

// With `outwardWarmup` the first outward checkout is warmed beside the outward review and is the one the
// saved tests run in. A stop, during the review or a later turn, leaves neither the warm-up nor the checkout.
for (const how of ['meet', 'stop', 'held']) {
  if (!mine()) continue
  const lane = world('outward-items', 'warm-' + how)
  writeFileSync(join(lane.task, 'warm.mode'), how)
  const mark = (name) => `'${join(lane.task, name)}'`
  writeFileSync(join(lane.root, 'warm.sh'), `echo $$ >> ${mark('warm.pid')}\n: > ${mark('warm.ready')}\n`
    + (how === 'meet' ? `i=0; while [ ! -e ${mark('scan.ready')} ] && [ $i -lt 3000 ]; do sleep 0.02; i=$((i+1)); done\n[ -e ${mark('scan.ready')} ]\n` : how === 'stop' ? 'exec sleep 30\n' : ''))
  const changes = { projectDir: lane.root, project: { proof: [], outwardWarmup: 'sh {projectDir}/warm.sh' } }
  if (how === 'meet') {
    const got = ran(lane, changes)
    assert.equal(got.result.reason, null, got.context)
    assert.deepEqual(got.rows.filter((row) => row.check === 'outward-warmup').map((row) => [row.kept, row.discardReason]), [[true, null]], got.context)
    assert.equal(got.rows.some((row) => row.event === 'stage-end' && row.stage === 'outward-rerun' && row.outcome.status === 'done'), true, got.context)
  } else {
    assert.deepEqual(await lane.stop((task) => existsSync(join(task, 'stop.ready')), changes), { status: null, signal: 'SIGTERM' }, how)
    assert.throws(() => process.kill(Number(readFileSync(join(lane.task, 'warm.pid'), 'utf8')), 0), how)
  }
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, how)
}

// A review with nothing to test does not wait for the warm-up beside it, and its checkout is removed.
if (mine()) {
  const lane = world('pr', 'warm-unused')
  writeFileSync(join(lane.task, 'warm.mode'), 'meet')
  writeFileSync(join(lane.root, 'warm.sh'), `: > '${join(lane.task, 'warm.ready')}'\nexec sleep 40\n`)
  const got = ran(lane, { projectDir: lane.root, project: { proof: [], outwardWarmup: 'sh {projectDir}/warm.sh' } })
  assert.equal(got.result.reason, null, got.context)
  assert.deepEqual(got.rows.filter((row) => row.check === 'outward-warmup').map((row) => [row.kept, row.discardReason]), [[false, 'cancelled']], got.context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, got.context)
}

// The proof step. Where an attempt ran, Node's `proveTests` over the same worktree reads the same rows;
// the `check` rows carry the status and reason Node's loop journals over them.
const outcome = (got) => ({ status: got.status, reason: got.reason ?? null, rows: got.rows.map((row) => [row.file, row.title, row.base.state, row.base.reason ?? null, row.build.state, row.build.reason ?? null, row.proven, row.reason ?? null]) })
const entry = (more) => ({ project: { proof: [{ match: '*.test.mjs', run: 'node check.cjs {report}', ...more }] } })
for (const [mode, reason, turns, checks, changes] of [
  ['proof', null, 'planner builder reviewer', [['green', null]]],
  // A second build on the same base takes the old-source result from the first.
  ['proof-reuse', null, 'planner builder reviewer builder reviewer', [['green', null], ['green', null]]],
  // The proof runs on the base the build moved to, and again when the commit is rebased.
  ['proof-moved-base', null, 'planner builder reviewer', [['green', null]]],
  ['proof-late-base', null, 'planner builder reviewer', [['green', null], ['green', null]]],
  // What was proved on the base before a conflict, and is not named again, is no longer claimed.
  ['proof-renamed', null, 'planner builder builder builder reviewer', [['green', null], ['green', null]], { fastChecks: ['sh ../theirs.sh'] }],
  // A replan forgets them: the same test on the same base is measured again.
  ['proof-replan', null, 'planner builder reviewer builder lead planner builder reviewer', [['green', null], ['green', null]]],
  ['proof-silent', 'no-progress', 'planner builder builder', []],
  ['proof-unproven', 'no-progress', 'planner builder builder', [['red', 'proof-unproven'], ['red', 'proof-unproven']]],
  ['proof-setup', 'setup-failed', 'planner builder', [['unmeasured', 'setup-failed']], { project: { proof: [], worktreeSetup: 'false' } }],
  ['proof-timeout', 'proof-timeout', 'planner builder', [['unmeasured', 'proof-timeout'], ['unmeasured', 'proof-timeout']], { proofTimeoutMs: 2000 }],
  ['proof-absent', null, 'planner builder reviewer', [['green', null]], entry({ newTestFile: true })],
  ['proof-unmeasured', 'base-build-unmeasured', 'planner builder', [['unmeasured', 'base-build-unmeasured']], entry()],
  ['proof-base-red', 'base-red', 'planner builder', [['unmeasured', 'base-build-unmeasured']], { ...entry(), fastChecks: ['test -f a.txt'] }],
]) {
  if (!mine()) continue
  const lane = world(mode)
  const ran = lane.lean(changes)
  const rows = lane.rows()
  const context = () => `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['check', 'stage-end', 'verdict'].includes(row.event)))}`
  assert.equal(JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}').reason, reason, context())
  assert.equal(turnsOf(rows), turns, context())
  const checked = rows.filter((row) => row.event === 'check' && row.check === 'proof')
  assert.deepEqual(checked.map((row) => [row.result.status, row.result.reason]), checks, context())
  assert.equal(rows.findLast((row) => row.event === 'verdict').stage, reason === 'base-red' ? 'base-fast-check' : reason === null ? 'review' : null, context())
  const shown = lane.readers()
  if (mode === 'proof-reuse') {
    assert.equal(readFileSync(join(lane.task, 'runs'), 'utf8').split('\n').filter((line) => line === 'old').length, 1, context())
    assert.deepEqual(checked.map((row) => row.result.rows.map((one) => one.oldSource)), [['measured'], ['reused']], context())
  }
  if (mode === 'proof-replan') assert.equal(readFileSync(join(lane.task, 'runs'), 'utf8').split('\n').filter((line) => line === 'old').length, 2, context())
  if (mode === 'proof-silent') assert.match(lane.prompt('builder', 3), /proof-no-tests/, context())
  if (mode === 'proof-timeout') {
    assert.deepEqual(checked.map((row) => [row.result.proofTimeoutMs, row.retryOfTimeoutMs, row.timeoutMs]), [[2000, undefined, undefined], [4000, 2000, 4000]], context())
    assert.deepEqual(rows.at(-2).observation, checked[1].result, context())
    assert.match(shown, /Test: .*greets/, context())
  } else if (checks.length) {
    const node = await proveTests({ cwd: lane.work, base: lane.git(lane.work, 'rev-parse', 'trunk'), tests: [{ file: 'a.test.mjs', title: 'greets' }], lane: 'lane', ...changes, ...changes?.project })
    // Node proves the last build's names.
    const last = mode === 'proof-renamed' ? checked.at(-1) : checked[0]
    assert.deepEqual(outcome(last.result).rows, outcome(node).rows, context())
    assert.equal(checked[0].result.setupReason, node.setupReason, context())
    // Which rows never ran the old source. Node writes `oldSource` only with a cache (`proof.mjs:983`).
    assert.deepEqual(last.result.rows.map((row) => row.oldSource === 'not-run'), node.rows.map((row) => row.base.reason === 'not-run'), context())
  }
  const said = { proof: 'red on the old source', 'proof-reuse': 'red on the old source (result reused from an earlier proof in this run)', 'proof-replan': 'red on the old source', 'proof-moved-base': 'red on the old source', 'proof-late-base': 'red on the old source', 'proof-renamed': 'red on the old source', 'proof-absent': 'test file absent on the old source (base-test-absent)' }[mode]
  if (said) {
    assert.ok(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane').includes(`\n## Measurements\n- proof: a.test.mjs "greets": ${said}, green on the build\n`), context())
    const body = readFileSync(join(lane.root, 'gh.log'), 'utf8')
    assert.ok(!body.includes('greets too'), context())
    assert.ok(body.includes(`a.test.mjs: greets ${mode === 'proof-reuse' ? 'was red on the old source (result reused from an earlier proof in this run)' : mode !== 'proof-absent' ? 'was red on the old source' : 'had its test file absent on the old source (base-test-absent)'}, green on ${mode === 'proof-late-base' ? 'rebased commit ' : 'the build.'}`), context())
    assert.equal(/, green on rebased commit [0-9a-f]{40} \(proof repeated against the new base\)\./.test(body), mode === 'proof-late-base', context())
  } else assert.equal(lane.git(lane.origin, 'for-each-ref', 'refs/heads/lane'), '', context())
}

// A stop signal while the scratch checkouts are removed changes no measured result.
if (mine()) {
  const lane = world('proof-unproven-stop')
  assert.deepEqual(await lane.stop(held), { status: null, signal: 'SIGTERM' })
  const checked = lane.rows().filter((row) => row.check === 'proof')
  assert.deepEqual(checked.map((row) => [row.result.status, row.result.reason]), [['red', 'proof-unproven']], JSON.stringify(lane.rows().slice(-4)))
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1)
}

// The base is checked once for a red fast check and a proof that measured nothing. A checkout Git does not
// remove is named in the row and does not stop the lane.
for (const mode of ['proof-base-once', 'proof-base-kept']) {
  if (!mine()) continue
  const lane = world(mode)
  writeFileSync(join(lane.root, 'fast.sh'), "! grep -qs 'hello 1' a.txt\n")
  const got = ran(lane, { ...entry(), projectDir: lane.root, fastChecks: ['sh {projectDir}/fast.sh'] })
  assert.equal(got.result.reason, 'base-build-unmeasured', got.context)
  assert.equal(got.turns, 'planner builder builder', got.context)
  const based = got.rows.filter((row) => row.check === 'base-fast-check').map((row) => [row.result.status, row.result.reason, Boolean(row.result.kept)])
  assert.deepEqual(based, [mode === 'proof-base-once' ? ['green', null, false] : ['unmeasured', 'cleanup-unproven', true]], got.context)
}

// The old source is built beside the builder, and the proof takes that checkout over. A turn that stops
// the lane, and a stop signal, leave neither the build running nor its checkout behind.
for (const mode of ['proof-beside', 'proof-beside-halt', 'proof-beside-stop']) {
  if (!mine()) continue
  const lane = world(mode)
  const mark = (name) => `'${join(lane.task, name)}'`
  writeFileSync(join(lane.root, 'build.sh'), `echo run >> ${mark('builds')}\n: > ${mark('build.ready')}\n`
    + (mode === 'proof-beside' ? `i=0; while [ ! -e ${mark('builder.ready')} ] && [ $i -lt 3000 ]; do sleep 0.02; i=$((i+1)); done\n[ -e ${mark('builder.ready')} ]\n` : `sleep 30\n: > ${mark('build.done')}\n`))
  const changes = { projectDir: lane.root, ...entry({ newTestFile: true, build: 'sh {projectDir}/build.sh' }) }
  if (mode === 'proof-beside-stop') assert.deepEqual(await lane.stop((task) => existsSync(join(task, 'stop.ready')), changes), { status: null, signal: 'SIGTERM' }, mode)
  else {
    const ran = lane.lean(changes)
    assert.equal(JSON.parse(ran.stdout.trim().split('\n').at(-1)).reason, mode === 'proof-beside' ? null : 'seat-unmeasured', `${mode}: ${ran.stderr}\n${JSON.stringify(lane.rows().slice(-5))}`)
  }
  const rows = lane.rows()
  assert.equal(readFileSync(join(lane.task, 'builds'), 'utf8'), 'run\n', mode)
  assert.equal(existsSync(join(lane.task, 'build.done')), false, mode)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, mode)
  assert.equal(rows.filter((row) => row.event === 'base-proof-discard').length, mode === 'proof-beside' ? 0 : 1, `${mode}: ${JSON.stringify(rows.slice(-5))}`)
  if (mode === 'proof-beside') assert.deepEqual(rows.find((row) => row.check === 'proof').result.build, [{ entry: 0, status: 'green', reason: null }], mode)
}

// A build of the old source that failed meanwhile is taken over by the proof. A replan drops the prepared
// checkout and the next build has its own. A checkout that cannot be removed replaces the stop's reason.
for (const mode of ['proof-beside-failed', 'proof-beside-scripts', 'proof-beside-replan', 'proof-beside-kept']) {
  if (!mine()) continue
  const lane = world(mode === 'proof-beside-kept' ? 'proof-beside-halt' : ['proof-beside-failed', 'proof-beside-scripts'].includes(mode) ? 'proof-beside' : mode, mode)
  const mark = (name) => `'${join(lane.task, name)}'`
  const projectDir = join(lane.root, 'project')
  mkdirSync(projectDir)
  writeFileSync(join(projectDir, 'build.sh'), `echo run >> ${mark('builds')}\n: > ${mark('build.ready')}\n`
    + (mode === 'proof-beside-scripts' ? `echo built >> '${join(projectDir, 'out')}'\n` : '')
    + (mode === 'proof-beside-failed' ? `[ -e ${mark('failed')} ] || { : > ${mark('failed')}; exit 1; }\n` : mode === 'proof-beside-kept' ? 'sleep 30\n' : ''))
  if (mode === 'proof-beside-kept') gitDouble(lane, `case "$*" in *'worktree remove'*) exit 1;; esac\nexec '${REAL_GIT}' "$@"\n`)
  const ran = lane.lean({ projectDir, ...entry({ newTestFile: true, build: 'sh {projectDir}/build.sh' }) })
  const rows = lane.rows(), context = `${mode}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(rows.filter((row) => ['check', 'verdict', 'base-proof-discard'].includes(row.event)))}`
  const said = JSON.parse(ran.stdout.trim().split('\n').at(-1))
  if (mode === 'proof-beside-kept') {
    const stopped = rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
    assert.equal(said.reason, 'cleanup-unproven', context)
    assert.equal(stopped.observation.stoppedFor, 'seat-unmeasured', context)
    assert.ok(existsSync(stopped.observation.kept), context)
  } else {
    assert.equal(said.reason ?? null, null, context)
    // A failed build is not repeated: the proof takes it over and measures in a plain checkout.
    assert.equal(readFileSync(join(lane.task, 'builds'), 'utf8'), mode === 'proof-beside-replan' ? 'run\nrun\n' : 'run\n', context)
    assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, context)
    // A result measured beside a failed build, or across a build that changed the scripts, is not kept.
    const refused = { 'proof-beside-failed': 'prebuild-failed', 'proof-beside-scripts': 'prebuild-scripts-changed' }[mode]
    if (refused) assert.equal(rows.find((row) => row.check === 'proof').result.rows[0].oldSourceReason, refused, context)
  }
}

// A reused absence is refused once Git cannot list what the key or the absence rests on.
for (const [name, fails, reason] of [['kept', '', undefined], ['unlisted', 'ls-tree -r ', 'links-unlisted'], ['unconfirmed', 'ls-tree --full-tree --name-only', 'absence-unconfirmed']]) {
  if (!mine()) continue
  const lane = world('proof-absent', `reuse-${name}`)
  if (fails) gitDouble(lane, `case " $* " in *' ${fails}'*) grep -q '"check":"proof"' '${lane.task}/journal.jsonl' 2>/dev/null && exit 1;; esac\nexec '${REAL_GIT}' "$@"\n`)
  const ran = lane.lean({ ...entry({ newTestFile: true }), ...suite('red-once') })
  const checked = lane.rows().filter((row) => row.event === 'check' && row.check === 'proof')
  const context = `${name}: ${ran.stderr}\n${ran.stdout}\n${JSON.stringify(checked)}`
  const second = checked[1]?.result.rows[0]
  assert.equal(second?.oldSourceReason, reason, context)
  assert.equal(second.oldSource === 'reused', !fails, context)
}

// A raise and a pause drop the prepared checkout, and a paused lane resumes without it.
if (mine()) {
  const lane = world('proof-absent', 'raise-prepared')
  const got = ran(lane, { ...entry({ newTestFile: true, build: 'true' }), protectedPaths: ['a.txt'], roster: judged })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.rows.some((row) => row.event === 'tier-raised' && row.to === 'judge'), true, got.context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, got.context)
}
if (mine()) {
  const lane = world('proof-absent', 'pause-prepared')
  const changes = entry({ newTestFile: true, build: 'true' })
  const ran = await pausedRun(lane, BLOOD, 'builder', NODE_PAUSE, changes)
  assert.equal(verdictOf(lane)?.reason, 'paused', `${ran.out}\n${JSON.stringify(lane.rows().slice(-6))}`)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, ran.out)
  const resumed = await launch(lane, BLOOD, { ...changes, ...resume(lane, 'go on') }).ended
  assert.equal(resumed.status, 0, `${resumed.out}\n${JSON.stringify(lane.rows().slice(-8))}`)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, resumed.out)
}

// A stop while the old source's checkout is still being added journals the wait before the add ends.
if (mine()) {
  const lane = world('proof-beside-halt', 'slow-add')
  const task = lane.task
  gitDouble(lane, `case " $* " in *' worktree add '*) : > '${task}/build.ready'; i=0; while ! grep -q '"base-proof-discard"' '${task}/journal.jsonl' && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; [ $i -lt 1500 ] && : > '${task}/journaled';; esac\nexec '${REAL_GIT}' "$@"\n`)
  const ran = lane.lean({ projectDir: lane.root, ...entry({ newTestFile: true, build: 'true' }) })
  const context = `${ran.stderr}\n${ran.stdout}\n${JSON.stringify(lane.rows().slice(-5))}`
  assert.equal(JSON.parse(ran.stdout.trim().split('\n').at(-1)).reason, 'seat-unmeasured', context)
  assert.ok(existsSync(join(task, 'journaled')), context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, context)
}

// The proof and the suite in one lane: each build is proved before its suite, and both are in the commit and the PR.
for (const [mode, tier, turns, steps] of [
  ['proof-build', 'build', 'planner builder reviewer builder reviewer', 'build proof suite review suite-repair proof suite review'],
  ['proof-judge', 'judge', 'planner builder builder reviewer tech-lead', 'build proof suite suite-repair proof suite review second-review'],
  ['proof-mech', 'mechanical', 'builder builder', 'build proof suite suite-repair proof suite'],
  // The repair names no test: the first build's name does not stand in for it.
  ['proof-mech-dropped', 'mechanical', 'builder builder', 'build proof suite suite-repair suite'],
]) {
  if (!mine()) continue
  const lane = world(mode)
  const got = ran(lane, { tier, ...suite('red-once'), ...(tier === 'judge' ? { roster: judged } : {}) })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, turns, got.context)
  assert.equal(got.rows.filter((row) => row.event === 'stage-start' && ['build', 'suite-repair', 'proof', 'suite', 'review', 'second-review'].includes(row.stage)).map((row) => row.stage).join(' '), steps, got.context)
  // The repair leaves the base and the test as they were: the second proof does not run the old source again.
  const [first, second] = got.rows.filter((row) => row.check === 'proof')
  if (second) assert.deepEqual([second.result.rows[0].oldSource, second.result.rows[0].measuredBy, second.baseSeconds], ['reused', first.proofId, null], got.context)
  const dropped = mode === 'proof-mech-dropped', unreviewed = tier === 'mechanical'
  const reused = second ? ' (result reused from an earlier proof in this run)' : ''
  const measured = dropped ? '- proof: none, mechanical lane, not reviewed' : `- proof: a.test.mjs "greets": red on the old source${reused}, green on the build`
  const suiteLine = '- Suite: green; exit 0; node suite.cjs red-once.'
  assert.ok(lane.git(lane.origin, 'log', '-1', '--format=%B', 'lane').includes(`\n## Measurements\n${measured}\n${suiteLine}\n${unreviewed && !dropped ? '- Review: none, mechanical lane, not reviewed.\n' : ''}\nCloses`), got.context)
  const target = dropped ? 'an earlier build turn; the last build turn did not name it.' : 'the build.'
  assert.ok(got.made().includes(`- a.test.mjs: greets was red on the old source${reused}, green on ${target}\n${unreviewed ? 'Review: none, mechanical lane, not reviewed.\n' : ''}${suiteLine}\n`), got.made())
  assert.doesNotMatch(lane.prompt('builder', tier === 'mechanical' ? 1 : 2), /does not run in this lane/, got.context)
}

// A stop signal at any point where work runs or a scratch checkout is held leaves no process of the lane,
// no worktree and no temp folder. `ready` places the signal by what the lane has written.
// `ps e` prints each process's environment after its command; a Mac hides that of its system programs.
const leftBehind = (lane) => spawnSync('ps', ['axeww', '-o', 'stat=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\n').filter((line) => !line.startsWith('Z') && `${line} `.includes(` HOME=${lane.env.HOME} `))
const isolated = (mode, name = mode) => {
  const lane = world(mode, name)
  lane.env.TMPDIR = join(lane.root, 'tmp')
  mkdirSync(lane.env.TMPDIR)
  return lane
}
const cleanStop = async (lane, ready, changes) => {
  const ended = await lane.stop(ready, changes)
  const context = `${JSON.stringify(ended)}\n${JSON.stringify(lane.rows().slice(-8))}`
  assert.ok(ready(lane.task), context)
  assert.deepEqual(ended, { status: null, signal: 'SIGTERM' }, context)
  assert.deepEqual(leftBehind(lane), [], context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, context)
  assert.deepEqual(readdirSync(lane.env.TMPDIR), [], context)
  return context
}
const passed = (task) => readFileSync(join(task, 'journal.jsonl'), 'utf8').split('\n').some((line) => line.includes('"event":"envelope"') && line.includes('"lane.reviewer.'))

// The review has passed and its suite still runs: the suite is cancelled, not waited for.
if (mine()) {
  const lane = isolated('beside-late')
  const context = await cleanStop(lane, (task) => existsSync(join(task, 'suite.ready')) && passed(task), suite('beside-hang'))
  assert.equal(existsSync(join(lane.task, 'suite.ended')), false, context)
}
// The same while the suite still waits for its turn under the lock.
if (mine()) {
  const lane = isolated('beside-queued')
  const script = 'touch "$1/held"; i=0; while [ ! -e "$1/release" ] && [ $i -lt 900 ]; do sleep 0.1; i=$((i+1)); done'
  const holder = spawn(process.execPath, ['--input-type=module', '-e', NODE_SUITE, join(lane.task, 'node.json'), 'sh', '-c', script, 'sh', lane.task], { cwd: lane.work, env: { ...lane.env, HOME: lane.root }, stdio: 'ignore' })
  const released = new Promise((done) => holder.on('exit', done))
  await until(() => existsSync(join(lane.task, 'held')), 'the lock was never held')
  const context = await cleanStop(lane, (task) => existsSync(join(task, 'journal.jsonl')) && passed(task), { ...suite('beside-hang'), suiteLock: true })
  assert.equal(existsSync(join(lane.task, 'suite.ready')), false, context)
  writeFileSync(join(lane.task, 'release'), '')
  await released
}

// Held checkouts: a second builder turn, a lead consult, the base check and the proof.
const stopReady = (task) => existsSync(join(task, 'stop.ready'))
for (const mode of ['proof-held-again', 'proof-held-lead', 'proof-held-base']) {
  if (!mine()) continue
  const lane = isolated(mode)
  writeFileSync(join(lane.root, 'fast.sh'), `[ -e a.txt ] && exit 1\n: > '${join(lane.task, 'stop.ready')}'\nexec sleep 30\n`)
  const changes = { projectDir: lane.root, ...entry({ newTestFile: true, build: 'true' }), ...(mode === 'proof-held-base' ? { fastChecks: ['sh {projectDir}/fast.sh'] } : {}) }
  await cleanStop(lane, stopReady, changes)
  if (mode === 'proof-held-again') assert.equal(lane.rows().filter((row) => row.event === 'seat-turn' && row.role === 'builder').length, 1, mode)
}
if (mine()) {
  const lane = isolated('proof-held-warm')
  writeFileSync(join(lane.root, 'run.sh'), `[ -e '${join(lane.task, 'owed')}' ] && { : > '${join(lane.task, 'stop.ready')}'; exec sleep 30; }\nexec node check.cjs "$1"\n`)
  const changes = { projectDir: lane.root, project: { proof: [{ match: '*.test.mjs', run: 'sh {projectDir}/run.sh {report}', newTestFile: true }], outwardWarmup: 'true' } }
  const context = await cleanStop(lane, stopReady, changes)
  assert.equal(lane.rows().some((row) => row.check === 'outward-warmup'), true, context)
}

// A base moved before the first fast checks: the old source is built on the new base beside them, each
// waiting for the other's mark, and the proof takes that checkout over. A red check drops the build.
for (const mode of ['proof-after-moved-base', 'proof-after-red-moved-base']) {
  if (!mine()) continue
  const lane = isolated(mode)
  const red = mode === 'proof-after-red-moved-base'
  const mark = (name) => `'${join(lane.task, name)}'`
  const waits = (name) => `i=0; while [ ! -e ${mark(name)} ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; [ -e ${mark(name)} ] || exit 9\n`
  // Only a build on the moved base, the first one there, meets the check.
  writeFileSync(join(lane.root, 'build.sh'), `echo run >> ${mark('builds')}\n[ -e b.txt ] || exit 0\n[ -e ${mark('new.ready')} ] && exit 0\n: > ${mark('new.ready')}\n`
    + (red ? 'exec sleep 30\n' : waits('fast.ready')))
  // Green on the base itself.
  writeFileSync(join(lane.root, 'fast.sh'), `[ -e a.txt ] || exit 0\n[ -e ${mark('fast.ready')} ] && exit 0\n${waits('new.ready')}: > ${mark('fast.ready')}\n${red ? 'exit 1\n' : ''}`)
  const got = ran(lane, { projectDir: lane.root, ...entry({ newTestFile: true, build: 'sh {projectDir}/build.sh' }), fastChecks: ['sh {projectDir}/fast.sh'] })
  assert.equal(got.result.reason, null, got.context)
  assert.equal(got.turns, red ? 'planner builder builder reviewer' : 'planner builder reviewer', got.context)
  assert.equal(readFileSync(join(lane.task, 'builds'), 'utf8'), 'run\n'.repeat(red ? 3 : 2), got.context)
  const discards = got.rows.filter((row) => row.event === 'base-proof-discard')
  assert.deepEqual(discards.map((row) => row.stoppedFor), red ? [undefined] : [], got.context)
  assert.deepEqual(got.rows.find((row) => row.check === 'proof').result.build, [{ entry: 0, status: 'green', reason: null }], got.context)
  assert.equal(lane.git(lane.work, 'worktree', 'list').split('\n').length, 1, got.context)
  assert.deepEqual(readdirSync(lane.env.TMPDIR), [], got.context)
}

// A checkout Git does not remove stops as `cleanup-unproven` wherever it is dropped: the one prepared on
// the old base, the one beside a red fast check, and one held when a builder turn throws.
for (const mode of ['proof-after-old-kept-moved-base', 'proof-after-new-kept-moved-base', 'proof-held-io']) {
  if (!mine()) continue
  const lane = isolated(mode)
  const mark = (name) => `'${join(lane.task, name)}'`
  const waits = (name) => `i=0; while [ ! -e ${mark(name)} ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done; [ -e ${mark(name)} ] || exit 9\n`
  writeFileSync(join(lane.root, 'build.sh'), mode === 'proof-after-old-kept-moved-base' ? `: > ${mark('refuse')}\n`
    : mode === 'proof-held-io' ? `: > ${mark('refuse')}\n` : `[ -e b.txt ] || exit 0\n: > ${mark('new.ready')}\nexec sleep 30\n`)
  writeFileSync(join(lane.root, 'fast.sh'), mode === 'proof-after-new-kept-moved-base' ? `[ -e a.txt ] || exit 0\n${waits('new.ready')}: > ${mark('refuse')}\nexit 1\n` : 'exit 0\n')
  gitDouble(lane, `case "$*" in *'worktree remove'*) [ -e ${mark('refuse')} ] && exit 1;; esac\nexec '${REAL_GIT}' "$@"\n`)
  const got = ran(lane, { projectDir: lane.root, ...entry({ newTestFile: true, build: 'sh {projectDir}/build.sh' }), fastChecks: ['sh {projectDir}/fast.sh'] })
  assert.equal(got.result.reason, 'cleanup-unproven', got.context)
  const stop = got.rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
  assert.equal(stop.observation.stoppedFor, mode === 'proof-held-io' ? 'runner-threw' : undefined, got.context)
  if (mode === 'proof-held-io') assert.match(stop.observation.observation.detail, /^io error at /, got.context)
  assert.ok(existsSync(stop.observation.kept), got.context)
}

// The reserve review asks for changes after its suite ran out of time: the stop is the suite's.
if (mine()) {
  const lane = world('reserve-late')
  const got = ran(lane, { ...suite('late', { timeoutMs: 2000 }), roster: { overrides: { planner: seat, builder: { ...seat, rounds: 3 }, reviewer: { ...seat, rounds: 1 } } } })
  assert.equal(got.result.reason, 'timeout', got.context)
  assert.equal(got.turns, 'planner builder reviewer builder reviewer', got.context)
  const stop = got.rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
  assert.deepEqual([stop.stage, stop.observation?.reason], ['suite', 'timeout'], got.context)
  const ended = got.rows.findLast((row) => row.event === 'stage-end' && row.stage === 'suite').outcome
  assert.deepEqual([ended.status, ended.reason], ['unmeasured', 'timeout'], got.context)
}
