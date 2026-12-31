// Runs Node's and Blood's `crew finish` on equal synthetic lanes and compares exit code, output and
// every file of the lane. Only times, PIDs and the world's folder name are normalised.
//
//   node testdata/finish-world.mjs <built crew> <empty scratch folder> <report|abandon|accept|return|rebase>
//   node testdata/finish-world.mjs <built crew> <empty scratch folder> undecided <built board gate>
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectHash } from '../../crew/onboard.mjs'
import { auditScratch, owned, tidy } from './world-processes.mjs'

const binary = resolve(process.argv[2])
const scratch = realpathSync(process.argv[3])
const group = process.argv[4]
const gate = process.argv[5] && resolve(process.argv[5])
process.on('exit', () => auditScratch(scratch))
// Node's `finish --accept` whose decision row cannot be appended, as the gate's `accept-undecided` is.
const UNDECIDED = `import(${JSON.stringify(new URL('../../crew/finish.mjs', import.meta.url).href)}).then(async (m) => { const fs = require('node:fs'); process.exitCode = await m.main(process.argv.slice(2), { appendFileSync: (path, text, options) => { if (String(text).includes('"event":"finish-decision"')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); fs.appendFileSync(path, text, options) } }) })`
const repo = fileURLToPath(new URL('../../', import.meta.url))
// A PID that has exited: its run is proven dead.
const dead = spawnSync(process.execPath, ['-e', '']).pid
// A crew home whose loop only records how it was started: a return launches it detached.
const home = join(scratch, 'crew-home')
for (const part of ['bin', 'crew', 'package.json']) cpSync(join(repo, part), join(home, part), { recursive: true })
writeFileSync(join(home, 'crew/lean.mjs'), `import { renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const ran = join(process.env.HOME, 'ran')
writeFileSync(ran + '.part', JSON.stringify([basename(process.argv[2]), process.cwd(), process.env.GIT_GLOB_PATHSPECS ?? null, process.env.GIT_DIR ?? null, process.env.GIT_INDEX_FILE ?? null, Boolean(process.env.PATH)]))
renameSync(ran + '.part', ran)
`)

const stop = (reason = 'round-bound', more = {}) => ({ event: 'verdict', stage: 'review', status: 'stopped', reason, observation: {}, ...more })
const ready = { event: 'finish-ready', lane: 'lane9' }
const started = { event: 'run-start', stage: null }
const pr = { event: 'pr', pr: { number: 4, url: 'https://github.com/o/r/pull/4' } }
const publish = { event: 'stage-end', stage: 'publish', outcome: { status: 'green', pr: pr.pr } }

function world(root, { rows, files = {}, spec = {}, worktree = true, journal, git: checkout, gh = {}, dirty }) {
  const w = { root, home: join(root, 'home'), task: join(root, 'home/.crew/dt-lane9/lane9/task') }
  const cwd = join(root, 'worktree')
  mkdirSync(w.task, { recursive: true })
  if (worktree) mkdirSync(cwd)
  if (checkout) {
    w.head = repository(root, cwd, gh)
    rows = JSON.parse(JSON.stringify(rows).replaceAll('HEAD_OID', w.head).replaceAll('ONTO_OID', git(cwd, 'rev-parse', 'main')))
    if (gh.conflicting) git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git')
  }
  writeFileSync(join(w.task, 'lean.json'), JSON.stringify({ id: 'lane9', cwd, taskDir: w.task, tier: 'build', branch: 'lane9', base: 'main', ...spec }))
  writeFileSync(join(w.task, 'journal.jsonl'), journal ?? rows.map((row) => `${JSON.stringify(row)}\n`).join(''))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(w.task, name), text)
  if (dirty) writeFileSync(join(cwd, 'a.txt'), 'dirty\n')
  return w
}

const GIT_ENV = {
  PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}
const git = (cwd, ...args) => {
  const out = spawnSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout.trim()
}

// A lane checkout with a local origin, and a `gh` that keeps one PR and records its calls.
function repository(root, cwd, gh) {
  git(root, 'init', '-q', '--bare', 'origin.git')
  git(cwd, 'init', '-q', '-b', 'main')
  writeFileSync(join(cwd, 'a.txt'), 'a\n')
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'seed')
  git(cwd, 'remote', 'add', 'origin', join(root, 'origin.git'))
  git(cwd, 'push', '-q', 'origin', 'main')
  git(cwd, 'checkout', '-qb', 'lane9')
  writeFileSync(join(cwd, 'a.txt'), 'b\n')
  git(cwd, 'commit', '-qam', 'build')
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'gh.json'), JSON.stringify({ open: false, body: '', ...gh }))
  writeFileSync(join(root, 'bin/gh'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const at = ${JSON.stringify(join(root, 'gh.json'))}
const state = JSON.parse(fs.readFileSync(at))
fs.appendFileSync(at + '.calls', JSON.stringify(args) + '\\n')
if (process.env.GIT_DIR) fs.appendFileSync(at + '.redirected', process.env.GIT_DIR)
const pr = { number: 4, url: 'https://github.com/o/r/pull/4', state: 'OPEN', headRefName: 'lane9', baseRefName: 'main', isCrossRepository: false, ...(args[args.indexOf('--json') + 1].split(',').includes('body') ? { body: state.body } : {}) }
const body = () => args[args.indexOf('--body') + 1]
// Board moves, on the gate-only worlds that ask: one open issue whose card reads back where it was put.
if (args[0] === 'api' && args.some((arg) => arg.endsWith('/comments') || arg.includes('/issues/comments/'))) {
  // The one comment a form publication keeps the lane's report in.
  if (args.includes('--slurp')) console.log(JSON.stringify([state.comment === undefined ? [] : [{ id: 1, body: state.comment }]]))
  else if (!state.commentLost) state.comment = args.at(-1).slice('body='.length)
} else if (args[0] === 'api' && args[1] === '--hostname' && state.board) {
  const query = args.find((arg) => arg.startsWith('query=')) ?? ''
  const data = (value) => console.log(JSON.stringify({ data: value }))
  if (query.includes('projectItems')) data({ node: { state: 'OPEN', projectItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'C', isArchived: false, project: { id: 'P' }, fieldValueByName: { name: state.column ?? 'Todo' } }] } } })
  else if (query.includes('updateProjectV2ItemFieldValue')) { state.column = state.board[args.find((arg) => arg.startsWith('option=')).slice(7)]; data({}) }
  else if (query) data({ repositoryOwner: { projectV2: { id: 'P', field: { id: 'F', options: state.board.map((name, at) => ({ id: String(at), name })) } } } })
  else console.log(JSON.stringify({ state: 'open', assignees: [], node_id: 'I', number: 7, repository_url: 'https://api.github.com/repos/o/r' }))
} else if (args[0] === 'api') {
  if (state.labelFails) { console.error('no labels here'); process.exit(1) }
  console.log(JSON.stringify(args.includes('GET') || !args.includes('-f') ? {} : [{ name: 'wave:w1' }]))
} else if (args[1] === 'list') console.log(JSON.stringify(state.open ? [pr] : []))
else if (args[1] === 'create' && state.raced !== undefined) {
  // Another writer opened the PR first, with its own text.
  fs.writeFileSync(at, JSON.stringify({ ...state, open: true, body: state.raced }))
  process.exit(1)
} else if (args[1] === 'create') Object.assign(state, { open: true, body: body() })
else if (args[1] === 'edit') { if (state.editFails) process.exit(1); if (!state.editDropped) state.body = body() }
else if (args[1] === 'view' && args.at(-1).includes('mergeable')) console.log(JSON.stringify({ ...pr, mergeable: state.conflicting, headRefOid: require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }))
else if (args[1] === 'view') console.log(JSON.stringify({ body: state.body }))
fs.writeFileSync(at, JSON.stringify(state))
`)
  chmodSync(join(root, 'bin/gh'), 0o755)
  return git(cwd, 'rev-parse', 'HEAD')
}

const normalise = (w, text) => (w.secrets ?? []).reduce((out, secret) => out.replaceAll(secret, 'PGID'), text)
  .replaceAll(w.root, 'W')
  // V8's parse error text is Node's own; Blood says only that the JSON is invalid.
  .replace(/Expected property name or '\}' in JSON at position \d+ \(line \d+ column \d+\)/g, 'invalid JSON')
  .replace(/\bpid=\d+/g, 'pid=PID')
  .replace(/\b1[6-9]\d{11}\b/g, 'TIME')
  .replace(/^\d+ TIME( rebase)?( linux=[^\n]*)?$/gm, 'PID TIME$1')

function written(w) {
  const out = {}
  const walk = (path) => {
    const name = normalise(w, path)
    if (lstatSync(path).isDirectory()) {
      out[`${name}/`] = ''
      for (const entry of readdirSync(path).sort()) walk(join(path, entry))
    } else if (!lstatSync(path).isFile()) out[name] = 'special'
    else out[name] = normalise(w, readFileSync(path, 'utf8'))
  }
  if (existsSync(join(w.home, '.crew'))) walk(join(w.home, '.crew'))
  const ran = join(w.home, 'ran')
  if (existsSync(ran)) out.ran = normalise(w, readFileSync(ran, 'utf8'))
  if (w.head) {
    out.head = git(join(w.root, 'worktree'), 'rev-parse', 'HEAD')
    out.refs = git(join(w.root, 'origin.git'), 'for-each-ref', '--format=%(refname) %(objectname)')
    const calls = join(w.root, 'gh.json.calls')
    out.gh = existsSync(calls) ? normalise(w, readFileSync(calls, 'utf8')) : ''
  }
  return out
}

function finish(w, runtime, args, more = {}, input = 'from stdin\n') {
  args = args.map((arg) => arg === 'NOTES' ? join(w.task, 'n.txt') : arg)
  const [file, argv] = gate && args[1] === '--accept'
    ? runtime === 'node' ? [process.execPath, ['-e', UNDECIDED, '.', ...args]] : [gate, ['accept-undecided', args[0]]]
    : runtime === 'node' ? [process.execPath, [join(home, 'bin/crew.mjs'), 'finish', ...args]]
    // `raw` is Blood under a PATH and a Git redirect with a byte that is not UTF-8.
    : runtime === 'raw' ? ['/bin/sh', ['-c', 'byte="$(printf "\\377")"; PATH="$PATH:/$byte" GIT_INDEX_FILE="/$byte" exec "$0" "$@"', binary, 'finish', ...args]] : [binary, ['finish', ...args]]
  const env = { HOME: w.home, PATH: [join(w.root, 'bin'), dirname(process.execPath), process.env.PATH].join(delimiter), GIT_CONFIG_GLOBAL: '/dev/null', CREW_NO_NODE: '1', CREW_HOME: home, NODE_TEST_CONTEXT: '1', ...more }
  const out = spawnSync(file, argv, { env, input, encoding: 'utf8', timeout: 20_000 })
  return { status: out.status, stdout: normalise(w, out.stdout), stderr: normalise(w, out.stderr) }
}

let at = 0
// Each step is [args, expected status, pattern of the output]; both worlds take them in order.
function compare(name, options, steps) {
  const dir = join(scratch, `${at++}`)
  const [node, blood] = ['n', 'b'].map((side) => world(join(dir, side), options))
  for (const w of [node, blood]) w.secrets = options.setup?.(w)
  if (options.cut) writeFileSync(join(blood.task, 'journal.jsonl'), readFileSync(join(blood.task, 'journal.jsonl'), 'utf8').slice(0, -1))
  for (const [args, status, pattern] of steps) {
    const want = finish(node, 'node', args, {}, options.input)
    const got = finish(blood, 'blood', args, {}, options.input)
    assert.equal(want.status, status, `${name}: node: ${want.stderr}${want.stdout}`)
    assert.match(want.stdout + want.stderr, pattern, name)
    // A failed launch surfaces the runtime's own error text, so only the status is compared.
    if (options.loose) assert.equal(got.status, want.status, `${name}: ${got.stderr}`)
    else assert.deepEqual(got, want, name)
    if (status === 0 && ['--return', '--rebase'].includes(args[1]) && /pid=PID/.test(want.stdout)) {
      for (const w of [node, blood]) {
        for (let waited = 0; !existsSync(join(w.home, 'ran')) && waited < 5000; waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    assert.deepEqual(written(blood), written(node), `${name}: files`)
  }
  return [node, blood]
}

// Also with a journal whose last newline is missing: Blood then writes what Node does on a whole one.
function compareCut(name, options, steps) {
  compare(name, options, steps)
  compare(`${name}, last newline missing`, { ...options, cut: true }, steps)
}

// Gives a world a board and a lane of `o/r` that closes #7.
function boarded(w) {
  const record = join(w.home, '.crew/projects/github.com/o/r')
  mkdirSync(record, { recursive: true })
  writeFileSync(join(record, 'board.json'), JSON.stringify({ project: { owner: 'o', number: 3 }, columns: { review: 'In review', stopped: 'Blocked' } }))
  const at = join(w.task, 'lean.json')
  writeFileSync(at, JSON.stringify({ ...JSON.parse(readFileSync(at, 'utf8')), projectDir: record, closes: [7] }))
  if (!w.head) {
    mkdirSync(join(w.root, 'bin'))
    writeFileSync(join(w.root, 'bin/gh'), `#!${process.execPath}
const query = process.argv.find((arg) => arg.startsWith('query=')) ?? ''
console.log(query ? '{"errors":[{"type":"INSUFFICIENT_SCOPES"}]}' : process.argv.includes('user') ? '{"login":"me"}' : JSON.stringify({ state: 'open', assignees: [], node_id: 'I', number: 7, repository_url: 'https://api.github.com/repos/o/r' }))
process.exitCode = query ? 1 : 0
`, { mode: 0o755 })
  }
}

const died = { 'run.pid': `${dead}\n` }
const live = { 'run.pid': `${process.pid}\n` }

if (group === 'report') {
  const report = (status, pattern) => [[['lane9'], status, pattern]]
  compare('stopped', { rows: [started, stop('round-bound', { checkpoint: 'abc' })] }, report(0, /stop=round-bound checkpoint=abc/))
  compare('failed checkpoint', { rows: [started, stop('round-bound', { checkpoint: null })] }, report(0, /checkpoint=failed/))
  compare('escalated', { rows: [stop('seat-escalated', { observation: { envelope: { summary: 'why' }, question: 'which?' } })] }, report(0, /Summary: why\nQuestion:\nwhich\?/))
  compare('cleanup after escalation', { rows: [stop('cleanup-unproven', { observation: { stoppedFor: 'lead-escalated', observation: { lead: { summary: 'lead' } } } })] }, report(0, /Summary: lead/))
  compare('published', { rows: [started, pr] }, report(0, /published https/))
  compare('abandoned', { rows: [stop(), { event: 'finish-decision', choice: 'abandon', at: 1 }] }, report(0, /abandoned/))
  compare('ready', { rows: [started, ready] }, report(0, /stop=finish-ready/))
  compare('running', { rows: [started], files: live }, report(1, /finish-premise/))
  compare('ran again', { rows: [stop(), started], files: live }, report(1, /finish-running/))
  compare('dead run', { rows: [started], files: died }, report(0, /stop=run-died/))
  compare('unrecorded', { rows: [publish, stop()] }, report(1, /finish-published: .*record-pr/))
  compare('no worktree', { rows: [stop()], worktree: false }, report(1, /finish-worktree/))
  compare('scalar rows', { journal: `1\nnull\n\n${JSON.stringify(stop())}\n` }, report(0, /stop=round-bound/))
  compare('torn row', { journal: '{"event":\n' }, report(1, /malformed row/))
  compare('spec elsewhere', { rows: [stop()], spec: { id: 'other' } }, report(1, /does not match/))
  compare('bad name', { rows: [] }, [[['Lane_9'], 1, /is not a lane name/]])
  for (const [prior, pid] of [[false, {}], [true, {}], [true, live]]) {
    compare(`tail ${prior} ${Object.keys(pid)}`, { rows: [...(prior ? [stop()] : []), { event: 'stage-start', stage: 'review' }], files: pid }, report(1, /finish-(running|premise)/))
  }
  const turn = { role: 'planner', id: 'lane9.planner.1' }
  for (const [name, stage, middle, more] of [
    ['explicit', 'plan', [{ event: 'envelope', ...turn, parsed: null, defects: ['invalid return'] }], { stage: 'plan' }],
    ['closed', 'plan', [{ event: 'envelope', ...turn, parsed: null, defects: ['invalid return'] }], { stage: null }],
    ['missing', 'plan', [{ event: 'seat-turn', ...turn }], { stage: null }],
    ['checkpoint', 'plan', [pr], { stage: null, checkpoint: 'a'.repeat(40) }],
    ['checkpoint failed', 'plan', [], { stage: null, checkpoint: null, checkpointReason: 'index unreadable' }],
    ['baseline', 'baseline', [], { stage: 'baseline' }],
  ]) {
    const rows = [started, { event: 'stage-start', stage }, ...middle, { event: 'stage-end', stage }, stop('envelope-refused', more)]
    compare(`pre-build ${name}`, { rows, spec: { onboarded: 'old-hash' } }, report(0, /stop=envelope-refused/))
  }
  const usage = [[], ['--abandon'], ['lane9', '--nope'], ['lane9', '--return'], ['lane9', '--return', '--x'], ['lane9', '--rebase', 'x'], ['lane9', '--accept', '--notes'], ['lane9', '--abandon', 'x']]
  compare('usage', { rows: [] }, usage.map((args) => [args, 2, /usage: crew finish/]))
  // The scenarios of Node's test of the open findings a stop report lists, on both runtimes' `finish` and `show`.
  {
    const BUILDER = { role: 'builder', id: 'lane9.builder.2', status: 'done', summary: 'built', details: { summary: 'built the change' } }
    const builderRow = { event: 'envelope', role: 'builder', id: BUILDER.id, parsed: BUILDER, defects: [], error: null }
    const finding = (id, severity, extra) => ({ id, severity, location: `${id}.mjs:1`, summary: `${id} summary`, ...extra })
    const verdict = (findings, extra) => ({ event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings, ...extra })
    const line = (role, severity, id) => `  ${severity} ${role} ${id} ${id}.mjs:1 — ${id} summary`
    const attempt = (part, defects = []) => ({ event: 'envelope', role: 'reviewer', id: `lane9.reviewer.${part}`, reviewAssignment: { id: part }, parsed: { status: 'done' }, defects, error: null })
    const bound = { event: 'verdict', stage: 'review', status: 'stopped', reason: 'round-bound', observation: { role: 'reviewer', reason: 'round-bound', envelope: null } }
    const seats = [builderRow, { event: 'tier-raised', to: 'judge' },
      verdict([finding('R1', 'must-fix'), finding('R2', 'should-fix'), finding('R3', 'consider')]),
      verdict([finding('T1', 'must-fix'), finding('T2', 'should-fix'), finding('T3', 'consider')], { role: 'tech-lead' }),
      verdict([finding('R4', 'must-fix', { summary: 'R4 summary\nsecond line' }), finding('R5', 'consider')])]
    const listed = [line('reviewer', 'must-fix', 'R4'), line('tech-lead', 'must-fix', 'T1'), line('tech-lead', 'should-fix', 'T2'), line('reviewer', 'should-fix', 'R2')]
    const split = [finding('a-1', 'must-fix'), finding('seam-1', 'should-fix')]
    const bad = [finding('R1', 'must-fix'), null, { id: 'R9', severity: 'should-fix' }]
    const returned = (details, extra) => ({ event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.3', parsed: { id: 'lane9.reviewer.3', status: 'done', details }, defects: [], error: null, ...extra })
    const passed = verdict([], { verdict: 'pass' })
    const omitting = (findings_omitted, extra) => returned({ verdict: 'pass', findings: [], findings_omitted }, extra)
    const part = (id, findings_omitted, parts) => omitting(findings_omitted, { reviewAssignment: { id, parts, roundId: 'lane9.reviewer.1' } })
    const omitted = (count) => ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', `Unread findings: ${count} (${count} omitted by reviewer)`]
    const unknown = (name) => ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', `Unread records: 1 (${name}); their findings are unknown`]
    const turn = { event: 'seat-turn', stage: 'review', role: 'reviewer', id: 'lane9.reviewer.3' }
    const review = (findings, findings_omitted) => [{ event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'changes-needed', findings, findings_omitted } } } }, verdict(findings)]
    const start = { event: 'stage-start', stage: 'review' }
    const second = { event: 'stage-start', stage: 'second-review' }
    // One review whose verdict append failed: M1 and S1 are returned and accepted, but never recorded as reviewed.
    const lost = [start, turn, returned({ verdict: 'changes-needed', findings: [] }), review([finding('M1', 'must-fix'), finding('S1', 'should-fix')], 0)[0]]
    const later = [{ event: 'seat-turn', role: 'builder' }, start, ...review([finding('M1', 'must-fix')], 0)]
    const carried = (heading, ...tail) => [`${heading}: 1 must-fix, 0 should-fix, 0 consider`, line('reviewer', 'must-fix', 'M1'), ...tail]
    const lostRecords = (count, names) => carried('Readable open findings', `Unread records: ${count} (${names}); their findings are unknown`)
    const halted = { event: 'stage-end', stage: 'review', outcome: { halt: { reason: 'envelope-refused' } } }
    const advised = verdict([finding('S1', 'should-fix')], { verdict: 'pass' })
    const building = { event: 'stage-start', stage: 'build' }
    const scanning = { event: 'stage-start', stage: 'outward-review' }
    const scanned = { ...turn, stage: 'outward-review', id: 'lane9.reviewer.4', counted: false }
    const scanEnd = (status, reason) => ({ event: 'stage-end', stage: 'outward-review', outcome: { status, reason } })
    const unscanned = unknown('outward review turn lane9.reviewer.4')
    const built = { event: 'seat-turn', role: 'builder' }
    const reused = (role) => ({ event: 'review-reused', role, tree: 'a'.repeat(40), verdict: 'pass' })
    const reusedEnd = (stage) => ({ event: 'stage-end', stage, outcome: { reused: true } })
    const bothBuilt = [builderRow, { event: 'tier-raised', to: 'judge' }, advised, verdict([finding('T1', 'should-fix')], { verdict: 'pass', role: 'tech-lead' }), built]
    const bothAdvised = ['Open findings: 0 must-fix, 2 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1'), line('tech-lead', 'should-fix', 'T1')]

    const scenarios = [
      ['both seats', seats, ['Open findings: 2 must-fix, 2 should-fix, 2 consider', ...listed]],
      ['built since', [...seats, { event: 'seat-turn', role: 'builder' }],
        ['Open findings, not reviewed since the last builder turn (they may already be fixed): 2 must-fix, 2 should-fix, 2 consider', ...listed]],
      ['never reviewed', [builderRow], []],
      ['split', [builderRow, attempt('a'), attempt('seam'), ...review(split, 0)],
        ['Open findings: 1 must-fix, 1 should-fix, 0 consider', line('reviewer', 'must-fix', 'a-1'), line('reviewer', 'should-fix', 'seam-1')]],
      ['unreadable', [builderRow, ...review(bad, 2)],
        ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 4 (reviewer finding without an ID; reviewer R9; 2 omitted by reviewer)']],
      ['refused part', [builderRow, attempt('a'), attempt('b', ['bad'])],
        ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 2 (reviewer part a; reviewer part b); their findings are unknown']],
      ['one ID at two severities', [builderRow, verdict([finding('X', 'should-fix')]), verdict([finding('X', 'must-fix', { location: 'b:2' })])],
        ['Open findings: 1 must-fix, 1 should-fix, 0 consider', '  must-fix reviewer X b:2 — X summary', line('reviewer', 'should-fix', 'X')]],
      ['bad slots', [builderRow, verdict([finding('R1', 'must-fix'), { ...finding('R6', 'must-fix'), id: { toString: null } }, null, null])],
        ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 3 (reviewer finding without an ID; reviewer finding without an ID; reviewer finding without an ID)']],
      ['bad tech-lead slot', [builderRow, { event: 'tier-raised', to: 'judge' }, verdict([finding('R1', 'must-fix')]), verdict([null], { role: 'tech-lead' })],
        ['Readable open findings: 1 must-fix, 0 should-fix, 0 consider', line('reviewer', 'must-fix', 'R1'), 'Unread findings: 1 (tech-lead finding without an ID)']],
      ['closed bad advisory', [builderRow, verdict([{ id: 'S1', severity: 'should-fix' }]), ...review([], 0).map((row) => row.event === 'verdict' ? row : { ...row, outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'changes-needed', findings: [], closed: [{ id: 'S1', evidence: 'gone' }] } } } })],
        ['Open findings: 0 must-fix, 0 should-fix, 0 consider']],
      ['no findings list', [builderRow, attempt('a'), verdict(null)],
        ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer verdict); their findings are unknown']],
      ['died before the envelope', [builderRow, { event: 'seat-turn', stage: 'review', role: 'reviewer', id: 'lane9.reviewer.3' }],
        ['Readable open findings: 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer turn lane9.reviewer.3); their findings are unknown']],
      ['old outward check', [builderRow, verdict([]), { event: 'seat-turn', stage: 'outward-check', role: 'reviewer', id: 'lane9.reviewer.4', counted: false },
        { event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.4', counted: false, outwardCheck: true }, { event: 'envelope', role: 'reviewer', id: 'lane9.reviewer.5', counted: false }],
        ['Open findings: 0 must-fix, 0 should-fix, 0 consider']],
      ['lost stage-end', [builderRow, turn, omitting(2), passed], omitted(2)],
      ['refused then accepted', [builderRow, omitting(7, { defects: ['bad'] }), omitting(2, { turnError: 'late' }), passed], omitted(2)],
      ['split, lost stage-end', [builderRow, part('a', 1), part('seam', 2, [{ id: 'a' }]), passed], omitted(3)],
      ['split, lost part', [builderRow, part('seam', 0, [{ id: 'a' }]), passed], unknown('reviewer part a')],
      ['lost stage-end and envelope', [builderRow, turn, passed], unknown('reviewer')],
      ['only the stage-end', [builderRow, review([], 0)[0]], unknown('reviewer')],
      ['damaged turn', [builderRow, { ...turn, stage: { toString: null }, id: { toString: null } }], unknown('reviewer turn')],
      ['lost verdict, then a review', [builderRow, ...lost, ...later], lostRecords(1, 'reviewer')],
      ['lost split verdict', [builderRow, start, attempt('a'), attempt('seam'), review(split, 0)[0], ...later], lostRecords(2, 'reviewer part a; reviewer part seam')],
      ['two lost verdicts', [builderRow, ...lost, ...lost, ...later], lostRecords(2, 'reviewer; reviewer')],
      ['lost verdict and next stage-start', [builderRow, ...lost, turn, returned({ verdict: 'changes-needed', findings: [finding('M1', 'must-fix')] }), verdict([finding('M1', 'must-fix')])], lostRecords(1, 'reviewer')],
      ['halted, then a review', [builderRow, start, attempt('a', ['bad']), halted, ...later], carried('Open findings')],
      ['lost tech-lead verdict', [builderRow, { event: 'tier-raised', to: 'judge' }, start, ...review([finding('M1', 'must-fix')], 0),
        second, { ...turn, stage: 'second-review', role: 'tech-lead', id: 'lane9.tech-lead.1' }, second, verdict([], { verdict: 'pass', role: 'tech-lead' })],
        lostRecords(1, 'tech-lead turn lane9.tech-lead.1')],
      ['unknown stage-end count', [builderRow, start, turn, omitting(2), { event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', status: 'done', details: { verdict: 'pass', findings: [], findings_omitted: '2' } } } }, passed], omitted(2)],
      ['builder envelope after a pass', [builderRow, advised, building, { ...builderRow, parsed: { ...BUILDER, status: 'insufficient' } }],
        ['Open findings, not reviewed since the last builder turn (they may already be fixed): 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
      ['build only started', [builderRow, advised, building],
        ['Open findings: 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
      ['first verdict lost, then built', [builderRow, ...lost, building, builderRow],
        ['Readable open findings, not reviewed since the last builder turn (they may already be fixed): 0 must-fix, 0 should-fix, 0 consider', 'Unread records: 1 (reviewer); their findings are unknown']],
      ['outward envelope lost', [builderRow, passed, scanning, scanned, scanEnd('done')], unscanned],
      ['outward run died after the turn', [builderRow, passed, scanning, scanned], unscanned],
      ['only the outward stage-end', [builderRow, passed, scanning, scanEnd('done')], unknown('outward review turn')],
      ['unmeasured outward report lost', [builderRow, passed, scanning, scanned, scanEnd('unmeasured', 'turn-timeout')], unknown('outward review turn lane9.reviewer.4, turn-timeout')],
      ['outward report lost, then reviewed', [builderRow, passed, scanning, scanned, scanEnd('done'), built, passed], unscanned],
      ['outward report lost with open findings', [builderRow, verdict([finding('M1', 'must-fix')]), scanning, scanned, scanEnd('done')],
        carried('Readable open findings', 'Unread records: 1 (outward review turn lane9.reviewer.4); their findings are unknown')],
      ['tech-lead reuse row lost', [...bothBuilt, reused('reviewer'), reusedEnd('review'), reusedEnd('second-review')], bothAdvised],
      ['reviewer reuse row lost', [...bothBuilt, reusedEnd('review'), reused('tech-lead'), reusedEnd('second-review')],
        ['Open findings: 0 must-fix, 1 should-fix, 0 consider', line('reviewer', 'should-fix', 'S1')]],
    ]
    const shown = (w) => ['node', 'blood'].map((runtime) => {
      const [file, argv] = runtime === 'node' ? [process.execPath, [join(home, 'bin/crew.mjs'), 'show', 'lane9']] : [binary, ['show', 'lane9']]
      const env = { HOME: w[runtime].home, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), CREW_NO_NODE: '1', CREW_HOME: home, NODE_TEST_CONTEXT: '1' }
      const out = spawnSync(file, argv, { env, encoding: 'utf8', timeout: 20_000 })
      return { status: out.status, stdout: normalise(w[runtime], out.stdout).replace(/^Found at: .*$/m, 'Found at: NOW'), stderr: normalise(w[runtime], out.stderr) }
    })
    const roster = (w) => { writeFileSync(join(w.task, '../crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } })) }
    const sameShow = (name, [node, blood]) => {
      const [want, got] = shown({ node, blood })
      assert.deepEqual(got, want, `${name}: show`)
      return want
    }
    const exact = (lines) => new RegExp(`^${lines.join('\n').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\n$`)
    for (const [name, rows, expected] of scenarios) {
      const worlds = compare(name, { rows: [...rows, bound], setup: roster }, [[['lane9'], 0, exact(['crew finish: lane=lane9 stop=round-bound', ...expected])]])
      assert.equal(sameShow(name, worlds).stdout, [
        'Stop reason: round-bound', `see the observation in journal row ${rows.length + 1}`, ...expected, '',
        'builder  pi  unknown  unknown', '  no session file: transport unknown records none this reads', '',
      ].join('\n'), name)
    }

    // A return from the same lane imports the must-fixes the report listed.
    const guide = join(scratch, 'guide.txt')
    writeFileSync(guide, 'keep going\n')
    const planner = { role: 'planner', id: 'lane9.planner.1', status: 'done', summary: 'built it', details: { subject: 'fix(x): y', plan_path: '/tmp/plan.md', files_in_scope: ['a.txt'], tests: [] } }
    const returning = [started, { event: 'envelope', role: 'planner', id: planner.id, defects: [], parsed: planner }, { event: 'stage-start', stage: 'build' }, ...scenarios[0][1], bound]
    const worlds = compare('return', { rows: returning, files: { 'planner-1.json': JSON.stringify(planner) } }, [
      [['lane9'], 0, /Open findings.*: 2 must-fix, 2 should-fix, 2 consider/], [['lane9', '--return', guide], 0, /findings=\d/],
    ])
    const imported = JSON.parse(readFileSync(join(worlds[1].task, 'finish.json'), 'utf8')).finish
    assert.deepEqual(imported.findings.filter(({ severity }) => severity === 'must-fix').map(({ id, role }) => `${role ?? imported.findingsRole ?? 'reviewer'} ${id}`), ['reviewer R4', 'tech-lead T1'])

    // Paths Node's table does not reach; Node is the oracle.
    const item = (kind, summary) => ({ id: 'D1', kind, location: 'lib.mjs:2', other: 'README.md:3', summary, fix: 'Update it.' })
    const items = [item('docs', 'Update the example.\nsecond line'), item('reader', 'A reader is stale.')]
    const scan = { role: 'reviewer', id: 'lane9.reviewer.4', status: 'done', summary: 'Scanned', details: { items } }
    const outward = (report, parsed = scan) => ({ event: 'envelope', outwardReview: true, counted: false, role: 'reviewer', id: scan.id, parsed, defects: [], error: null, report })
    const reviewedOnce = [builderRow, verdict([finding('M1', 'must-fix'), finding('S1', 'should-fix')])]
    for (const [name, rows, options, pattern] of [
      ['outward items', [...reviewedOnce, outward({ items, reason: null, docsIds: ['outward-doc-1'] }), bound], {}, /Open outward items: 2\n {2}outward-doc-1 /],
      ['outward not measured', [...reviewedOnce, outward({ items: null, reason: 'turn-timeout', docsIds: [] }), bound], {}, /Outward review: Not measured: turn-timeout\./],
      ['outward report invalid', [...reviewedOnce, outward({}), bound], {}, /outward review: the journal has an invalid/],
      ['published rebase', [...seats, { ...bound, reason: 'published-rebase' }], {}, /stop=published-rebase[\s\S]*2 must-fix, 1 should-fix/],
      ['dead run after a review', [...reviewedOnce, started], { files: died }, /stop=run-died[\s\S]*1 must-fix, 1 should-fix/],
      ['unknown tier', [...reviewedOnce, bound], { spec: { tier: 'huge' } }, /unread \(the lane spec has no known tier\)/],
      ['previous spec torn', [...reviewedOnce, bound], { files: { 'finish.json': '{' } }, /stop=round-bound|invalid/],
      ['previous spec directory', [...reviewedOnce, bound], { setup: (w) => { roster(w); mkdirSync(join(w.task, 'finish.json')) } }, /stop=round-bound|finish\.json/],
      ['recovery beyond the stop', [...reviewedOnce, bound], { files: { 'finish.json': '{"finish":{"recoveredStopAt":99}}' } }, /invalid recovery metadata/],
    ]) {
      const node = world(join(scratch, `probe-${at}`), { rows, ...options })
      const status = finish(node, 'node', ['lane9']).status
      sameShow(name, compare(name, { rows, setup: roster, ...options }, [[['lane9'], status, pattern]]))
    }

    // `show` alone reads past a line that is no row; `finish` refuses it.
    const torn = `${reviewedOnce.map((row) => JSON.stringify(row)).join('\n')}\n{"event":\n${JSON.stringify(bound)}\n`
    const [node, blood] = ['n', 'b'].map((side) => world(join(scratch, 'torn', side), { rows: [], journal: torn }))
    for (const w of [node, blood]) roster(w)
    assert.match(sameShow('torn line', [node, blood]).stdout, /Unread records: 1 \(journal row 3\)/)
  }
} else if (group === 'accept') {
  const check = (name, more = {}) => ({ event: 'check', check: name, lane: 'lane9', timeoutMs: 1000, result: { status: 'green' }, ...more })
  const measured = { event: 'finish-ready', lane: 'lane9', head: 'HEAD_OID', subject: 'fix(x): closes #7', body: 'Fixes #7.', builderNotes: { text: 'see #8', file: 'task/builder-2.json' } }
  const spec = { closes: [7], suite: { command: 'npm', args: ['test'], timeoutMs: 1000 }, proofTimeoutMs: 1000 }
  const green = [started, check('suite'), check('proof'), measured]
  const accept = (status, pattern, ...more) => [[['lane9', '--accept', ...more], status, pattern]]
  const on = (options) => ({ rows: green, spec, git: true, ...options })
  compare('created', on({}), [...accept(0, /published https/), ...accept(1, /finish-published/), [['lane9'], 0, /published/]])
  compare('reused', on({ gh: { open: true } }), accept(0, /published/))
  compare('notes', on({ files: { 'n.txt': 'operator says #9\n' } }), accept(1, /cannot read the notes file/, '--notes', '/nonexistent'))
  compare('edit fails', on({ gh: { open: false, editFails: true } }), accept(1, /is open but could not be updated/))
  compare('reused edit fails', on({ gh: { open: true, editFails: true } }), accept(1, /did not open/))
  compareCut('wave', on({ spec: { ...spec, wave: 'w1' } }), accept(0, /published/))
  compareCut('wave fails', on({ spec: { ...spec, wave: 'w1' }, gh: { labelFails: true } }), accept(0, /published/))
  // The form `ready` measured: its body, its title and the report's comment, on a new and on an open PR.
  const prForm = { lane: 'lane9', title: 'Form title', text: 'the form' }
  const formed = (form, options = {}) => on({ rows: [started, check('suite'), check('proof'), { ...measured, prForm: form }], ...options })
  const stamped = { open: true, body: 'x\n\n<!-- crew:pr-form lane9 -->' }
  compare('form', formed(prForm), [...accept(0, /published https/), [['lane9'], 0, /published/]])
  compare('form, reused', formed(prForm, { gh: stamped }), accept(0, /published/))
  compare('form, opened by hand', formed(prForm, { gh: { open: true, body: 'by hand' } }), accept(0, /published/))
  compare('form without parts', formed({ lane: 'lane9', problem: 'No parts.' }), accept(0, /published/))
  compare('form, comment lost', formed(prForm, { gh: { commentLost: true } }), accept(0, /published/))
  compare('form, edit fails', formed(prForm, { gh: { editFails: true } }), accept(0, /published/))
  compare('form, reused edit fails', formed(prForm, { gh: { ...stamped, editFails: true } }), accept(1, /did not open/))
  const noted = { files: { 'n.txt': 'operator says #9\n' } }
  compare('form, reused with notes', formed(prForm, { gh: stamped, ...noted }), accept(0, /published/, '--notes', 'NOTES'))
  compare('form without parts, opened by hand', formed({ lane: 'lane9', problem: 'No parts.' }, { gh: { open: true, body: 'by hand' } }), accept(0, /published/))
  compare('form, oversize on its own PR', formed({ ...prForm, text: 'x'.repeat(70_000) }, { gh: stamped }), accept(0, /published/))
  compare('form, stamped create race', formed(prForm, { gh: { raced: stamped.body }, ...noted }), accept(0, /published/, '--notes', 'NOTES'))
  compare('form, edit dropped', formed(prForm, { gh: { ...stamped, editDropped: true } }), accept(1, /did not open/))
  compare('form, moved head', on({ rows: [started, { ...measured, head: '0'.repeat(40), prForm }] }), accept(1, /finish-head-moved/))
  compare('moved head', on({ rows: [started, { ...measured, head: '0'.repeat(40) }] }), accept(1, /finish-head-moved/))
  compare('unmeasured', on({ rows: [started, { event: 'finish-ready' }] }), accept(1, /carries no measured/))
  compare('not ready', on({ rows: [started, stop()] }), accept(1, /finish-not-ready/))
  for (const [name, rows] of [['no suite', [check('proof')]], ['red proof', [check('suite'), check('proof', { result: { status: 'red' } })]], ['other budget', [check('suite', { timeoutMs: 5 }), check('proof')]]]) {
    compare(name, on({ rows: [started, ...rows, measured], spec: { ...spec, onboarded: 'x', project: null } }), accept(1, /not-onboarded/))
  }
  const record = { suite: 'npm test', proof: [], suiteTimeoutMs: 1000, proofTimeoutMs: 1000 }
  const hash = projectHash(record)
  const onboarded = { ...spec, onboarded: hash, projectDir: '/tmp', project: { ...record, onboarded: { hash } } }
  const rounds = [
    ['verified', [check('suite'), check('proof')], 0, /published/],
    ['no suite', [check('proof')], 1, /saved suiteTimeoutMs/],
    ['red proof', [check('suite'), check('proof', { result: { status: 'red' } })], 1, /saved proofTimeoutMs/],
    ['other budget', [check('suite', { timeoutMs: 5 }), check('proof')], 1, /saved suiteTimeoutMs/],
    ['rebuilt', [check('suite'), check('proof'), { event: 'stage-start', stage: 'build' }], 1, /onboarding-stale/],
    ['proof retry', [check('suite'), check('proof', { result: { status: 'unmeasured', reason: 'proof-timeout', proofTimeoutMs: 1000, rows: [{ file: 'a', title: 'b' }] } }),
      check('proof', { timeoutMs: 2000, retryOfTimeoutMs: 1000, result: { status: 'green', rows: [{ file: 'a', title: 'b', proven: true }] } })], 0, /published/],
  ]
  for (const [name, rows, status, pattern] of rounds) compare(name, on({ rows: [started, ...rows, measured], spec: onboarded }), accept(status, pattern))
  compare('suite over budget', on({ rows: [started, check('suite'), check('suite', { timeoutMs: 1001 }), check('proof'), measured], spec: onboarded }), accept(1, /saved suiteTimeoutMs/))
  compare('hash only', on({ spec: { ...spec, onboarded: 'hash' } }), accept(1, /not-onboarded/))
  const bare = { ...record, suite: 'npm' }
  const bareSpec = { ...onboarded, onboarded: projectHash(bare), project: { ...bare, onboarded: { hash: projectHash(bare) } } }
  for (const [name, args, status, pattern] of [['no', undefined, 0, /published/], ['object', {}, 1, /saved suite;/], ['text', 'x', 1, /saved suite;/]]) {
    compare(`${name} suite args`, on({ spec: { ...bareSpec, suite: { command: 'npm', args, timeoutMs: 1000 } } }), accept(status, pattern))
  }
  // Blood alone: Node's own Git reads follow the variable and refuse.
  const pointed = world(join(scratch, 'pointed'), on({}))
  const elsewhere = join(pointed.root, 'elsewhere')
  mkdirSync(elsewhere)
  git(elsewhere, 'init', '-q')
  assert.match(finish(pointed, 'blood', ['lane9', '--accept'], { GIT_DIR: join(elsewhere, '.git') }).stdout, /published/)
  assert.equal(existsSync(join(pointed.root, 'gh.json.redirected')), false, 'gh works in the lane checkout, as the push does')
  compare('hash mismatch', on({ spec: { ...onboarded, onboarded: 'a'.repeat(64) } }), accept(1, /onboarding-stale/))
  for (const [field, change] of [['suite', { suite: 'npm run ci' }], ['suiteTimeoutMs', { suiteTimeoutMs: 1 }], ['proofTimeoutMs', { proofTimeoutMs: 1 }]]) {
    const revised = { ...record, ...change }
    const own = projectHash(revised)
    compare(`record ${field}`, on({ spec: { ...onboarded, onboarded: own, project: { ...revised, onboarded: { hash: own } } } }), accept(1, new RegExp(field)))
  }
  compare('runner modified', on({ spec: { ...onboarded, project: { ...onboarded.project, proof: [{ match: '*.xml', run: 'node run.mjs' }] } } }), accept(1, /onboarding-stale/))
  compare('tokens', on({ rows: [...green.slice(0, -1), { ...measured, subject: 'fix: repair #42', body: 'Fixes #42.' }], spec: { ...spec, closes: [91], refs: [92] }, files: { 'n.txt': 'see #42' } }), accept(0, /published/, '--notes', 'NOTES'))
  compare('policy fifo', on({ spec: onboarded, rows: [started, check('suite'), check('proof'), measured], setup: (w) => {
    mkdirSync(join(w.root, 'worktree/.crew'))
    assert.equal(spawnSync('mkfifo', [join(w.root, 'fifo')]).status, 0)
    symlinkSync(join(w.root, 'fifo'), join(w.root, 'worktree/.crew/project.json'))
  } }), accept(0, /published/))
  compare('new stage', on({ rows: [...green, { event: 'stage-start', stage: 'build' }] }), accept(1, /finish-running/))
  const moving = { setup: boarded, gh: { board: ['In review', 'Blocked'] } }
  compare('board review', on(moving), [...accept(0, /board: issue #7: column In review\n[\s\S]*published/), ...accept(1, /finish-published/)])
  compare('board, refused accept', on({ ...moving, rows: [started, stop()] }), accept(1, /finish-not-ready/))
  compare('dead tail', on({ rows: [...green, started], files: died }), accept(1, /finish-not-ready/))
  compare('claimed', on({ files: { [`finish-decision-3.claim`]: `${process.pid}\n` } }), accept(1, /finish-decided/))
  compare('stale budget', on({ spec: { ...onboarded, proofTimeoutMs: 2 } }), accept(1, /saved proofTimeoutMs; restart/))
} else if (group === 'undecided') {
  // The PR is recorded and the decision is not: the card still moves.
  const measured = { event: 'finish-ready', lane: 'lane9', head: 'HEAD_OID', subject: 'fix(x): y', body: 'b' }
  const check = (name) => ({ event: 'check', check: name, lane: 'lane9', timeoutMs: 1000, result: { status: 'green' } })
  const spec = { suite: { command: 'npm', args: ['test'], timeoutMs: 1000 }, proofTimeoutMs: 1000 }
  compare('board, decision append fails', { rows: [started, check('suite'), check('proof'), measured], spec, git: true, setup: boarded, gh: { board: ['In review'] }, loose: true }, [[['lane9', '--accept'], 1, /board: issue #7: column In review/]])
} else if (group === 'return') {
  const envelope = (role, details, more = {}) => ({ role, id: `lane9.${role}.1`, status: 'done', summary: 'built it', details, ...more })
  const row = (e, more = {}) => ({ event: 'envelope', role: e.role, id: e.id, defects: [], parsed: e, ...more })
  const planner = envelope('planner', { subject: 'fix(x): y', plan_path: '/tmp/plan.md', files_in_scope: ['a.txt'], tests: [] })
  const builder = envelope('builder', { summary: 'x', subject: 'fix(x): y' })
  const plan = { 'planner-1.json': JSON.stringify(planner), 'g.txt': 'keep going\n' }
  const finding = (id, severity) => ({ id, severity, location: 'a:1', summary: 's', fix: 'f' })
  const reviewed = (role, findings, verdict = 'changes-needed') => ({ event: 'verdict', status: 'reviewed', role, verdict, findings })
  const review = (role, stage, findings) => [{ event: 'stage-start', stage }, { event: 'stage-end', stage, outcome: { envelope: { status: 'done', details: { verdict: 'changes-needed', findings } } } }, reviewed(role, findings)]
  const built = [started, row(planner), { event: 'stage-start', stage: 'build' }, row(builder), { event: 'lead-rulings', rulings: ['r'] }]
  const findings = [finding('F1', 'must-fix'), finding('F2', 'should-fix'), finding('bad id', 'must-fix')]
  const history = [...built, ...review('reviewer', 'review', findings), ...review('tech-lead', 'second-review', [finding('T1', 'should-fix'), finding('T2', 'consider')])]
  const stopped = [...history, stop('round-bound')]
  const back = (status, pattern, file = 'GUIDE') => [['lane9', '--return', file], status, pattern]
  const on = (rows, more = {}) => ({ rows, files: plan, ...more })
  const guide = join(scratch, 'guide.txt')
  writeFileSync(guide, 'keep going\n')
  const go = (status, pattern) => back(status, pattern, guide)
  compareCut('stopped', on(stopped), [go(0, /stop=round-bound findings=\d/)])
  compare('finding tagged for the tech lead', on([...built, ...review('reviewer', 'review', [{ ...finding('T1', 'must-fix'), role: 'tech-lead' }]), stop('round-bound')]), [go(0, /findings=1/)])
  compareCut('ready', on([...stopped, { event: 'finish-ready', reviewRounds: 1 }], { files: { ...plan, 'finish-report.json': '{}' } }), [go(0, /stop=round-bound/)])
  compare('rounds spent', on([...stopped, { event: 'finish-ready', reviewRounds: 3 }]), [go(1, /finish-rounds-spent/)])
  compare('no guidance', on(stopped), [back(1, /cannot read the guidance file/, '/nonexistent')])
  compare('no build', on([started, row(planner), { event: 'stage-start', stage: 'build' }, stop()]), [go(1, /finish-no-build/)])
  compare('published', on([...stopped, pr]), [go(1, /finish-published/)])
  compare('running', on([started], { files: { ...plan, ...live } }), [go(1, /finish-running/)])
  compare('no worktree', on(stopped, { worktree: false }), [go(1, /finish-worktree/)])
  compareCut('dead run', on(history, { files: { ...plan, ...died } }), [go(0, /stop=run-died/)])
  compareCut('planning', { rows: [started, { event: 'stage-start', stage: 'plan' }, stop('lead-escalated', { stage: 'plan' })] }, [go(0, /stop=lead-escalated/)])
  compareCut('committed', on([...stopped.slice(0, -1), { event: 'commit', head: 'HEAD_OID' }, stop()], { git: true }), [go(0, /stop=round-bound/)])
  compare('moved commit', on([...built, { event: 'commit', head: '0'.repeat(40) }, stop()], { git: true }), [go(1, /finish-committed/)])
  const overlap = [...built, stop('lane-overlap', { observation: { pairs: [{ holder: 'pr:3', path: 'a.txt' }], question: 'merge order?' } })]
  const say = (name, text) => { const path = join(scratch, name); writeFileSync(path, text); return path }
  compareCut('overlap chain', on(overlap, { spec: { laneOverlapStop: true } }), [back(0, /stays stopped/, say('chain', 'chain\n')), back(0, /stays stopped/, say('chain', 'chain\n'))])
  compare('overlap unanswered', on(overlap), [go(1, /merge order\?/)])
  compareCut('overlap order', on(overlap), [back(0, /stop=lane-overlap/, say('order', 'merge-order: pr:3 lane:lane9\n'))])
  const second = { ...planner, id: 'lane9.planner.2', details: { ...planner.details, subject: 'fix(x): newer' } }
  const newer = { ...plan, 'planner-2.json': JSON.stringify(second) }
  compare('latest plan', on([...stopped.slice(0, -1), row(second), stop()], { files: newer }), [go(0, /stop=round-bound/)])
  compare('planner row without id', on([...built.slice(0, 1), row(planner, { id: undefined }), ...stopped.slice(2)]), [go(0, /stop=round-bound/)])
  compare('unmentioned plan', on(stopped, { files: newer }), [go(1, /finish-premise/)])
  compare('mechanical', on([started, { event: 'stage-start', stage: 'build' }, row(builder), stop()], { files: { 'g.txt': 'x\n' }, spec: { tier: 'mechanical' } }), [go(0, /stop=round-bound/)])
  compare('build without plan', on([started, { event: 'stage-start', stage: 'build' }, row(builder), stop()], { files: { 'g.txt': 'x\n' } }), [go(1, /finish-premise/)])
  compare('legacy ready', on([...stopped, { event: 'finish-ready' }]), [go(0, /stop=round-bound/)])
  compare('stdin', on(stopped), [back(0, /stop=round-bound/, '-')])
  compare('raised tier', on([...built, { event: 'tier-raised', to: 'judge' }, ...stopped.slice(built.length)]), [go(0, /stop=round-bound/)])
  compare('admitted', on(stopped, { git: true, spec: { project: { maxActiveLanes: 2 } } }), [go(0, /stop=round-bound/)])
  compare('recovered then ready', on([...built, ...Array(1).fill({ event: 'verdict', status: 'reviewed' })], { files: { ...plan, ...died } }), [go(0, /stop=run-died/)])
  const reviewedRow = { event: 'verdict', status: 'reviewed' }
  compare('rulings', on([row(planner), row(builder), { event: 'lead-rulings', rulings: ['r'] }, { event: 'lead-rulings', rulings: ['later'] }, stop()]), [go(0, /stop=round-bound/)])
  compare('refused replan', on([...stopped.slice(0, -1), row(second, { defects: ['details.tests is required'] }), stop()], { files: newer }), [go(0, /stop=round-bound/)])
  compare('unrecorded plan', on([started, { event: 'stage-start', stage: 'build' }, row(builder), stop()], { files: plan }), [go(1, /finish-premise/)])
  for (const [name, more] of [['absent', null], ['defects', { defects: ['bad'] }], ['other id', { parsed: { ...builder, id: 'other' } }], ['no summary', { parsed: { ...builder, details: {} } }], ['error', { error: 'bad' }]]) {
    compare(`builder ${name}`, on([started, ...(more ? [row(builder, more)] : []), stop('lead-escalated', { stage: 'build' })]), [go(1, /finish-no-build/)])
  }
  for (const [name, more, files] of [['builder row', [row(builder)], {}], ['builder file', [], { 'builder-2.json': JSON.stringify(builder) }]]) {
    compare(`pre-build ${name}`, { rows: [started, { event: 'stage-start', stage: 'plan' }, ...more, { event: 'stage-end', stage: 'plan' }, stop('envelope-refused', { stage: null })], files: { ...files } }, [go(1, /finish-premise/), [['lane9'], 0, /stop=envelope-refused/]])
  }
  const counted = [{ event: 'envelope', role: 'reviewer' }, reviewedRow]
  const again = { event: 'finish-decision', choice: 'return' }
  const escalated = stop('seat-escalated')
  const tech = { ...reviewedRow, role: 'tech-lead', counted: false }
  const spent = [started, row(builder), ...counted, ...counted, ...counted]
  for (const [name, history, status] of [
    ['after ready', [{ event: 'finish-ready', reviewRounds: 1 }, again, ...counted], 0],
    ['after stop', [...counted, escalated, again, ...counted], 0],
    ['uncounted', [{ event: 'envelope', role: 'reviewer' }, escalated, again, ...counted], 0],
    ['tech lead', [counted[0], { ...tech, verdict: 'changes-needed', findings: [finding('T2', 'must-fix')] }, escalated, again, counted[0], { ...tech, verdict: 'pass', findings: [] }], 0],
    ['ready spent', [{ event: 'finish-ready', reviewRounds: 2 }, again, ...counted], 1],
    ['stops spent', [...counted, escalated, again, ...counted, ...counted], 1],
  ]) {
    compare(`carried ${name}`, on([...spent, escalated, again, ...history, escalated], { files: {}, spec: { tier: 'mechanical' } }), [go(status, status ? /finish-rounds-spent/ : /stop=seat-escalated/)])
  }
  for (const [name, text] of [['corrupt', '{'], ['invalid', '{"finish":{"recoveredStopAt":-1}}']]) {
    compare(`recovery ${name}`, on([...spent, escalated], { files: { 'finish.json': text }, spec: { tier: 'mechanical' } }), [go(1, /finish-unreadable/)])
  }
  for (const [name, stops, reviews] of [['one', true, 1], ['three', true, 3], ['none', false, 0]]) {
    const original = [{ event: 'stage-start', stage: 'build' }, row(builder), reviewedRow, reviewedRow, reviewedRow]
    const rows = [...original, ...(stops ? [stop('lead-escalated'), again] : []), ...Array(reviews).fill(reviewedRow), { event: 'stage-start', stage: 'review' }]
    compare(`dead return ${name}`, on(rows, { files: died, spec: { tier: 'mechanical' } }), [go(reviews === 3 ? 1 : 0, reviews === 3 ? /finish-rounds-spent/ : /stop=/)])
  }
  const commit = { event: 'commit', head: 'a'.repeat(40) }
  const undo = { event: 'stage-end', stage: 'uncommit', outcome: { status: 'green', code: 0, reason: null } }
  for (const [name, tail, status] of [['undone', [undo], 0], ['failed undo', [{ ...undo, outcome: { status: 'red', reason: 'command-failed' } }], 1], ['thrown undo', [{ ...undo, outcome: { threw: 'error' } }], 1], ['never ended', [], 1], ['recommitted', [undo, commit], 1]]) {
    compare(name, on([...built, commit, { event: 'stage-start', stage: 'uncommit' }, ...tail, stop()]), [go(status, status ? /finish-committed/ : /stop=round-bound/)])
  }
  const committed = [...stopped.slice(0, -1), { event: 'commit', head: 'HEAD_OID' }, stop('rebase-conflict')]
  for (const [name, args] of [['pushed', ['push', '-q', 'origin', 'lane9']], ['other branch', ['checkout', '-qb', 'other']], ['detached', ['checkout', '-q', '--detach']]]) {
    compare(name, on(committed, { git: true, setup: (w) => { git(join(w.root, 'worktree'), ...args) } }), [go(1, /finish-committed/)])
  }
  const readyRows = [...stopped, { event: 'finish-ready', reviewRounds: 2 }]
  // The claim file of a recorded decision can be gone; its row still decides.
  for (const [name, rows] of [['stop', stopped], ['ready', readyRows]]) {
    compare(`decided ${name}`, on([...rows, { event: 'finish-decision', choice: 'abandon', at: 1 }]), [go(1, /finish-decided/)])
  }
  compare('run no longer dead', on([...history, stop('run-died', { stage: null, observation: { pid: process.pid } })], { files: { ...plan, ...live } }), [go(1, /no longer proven dead/)])
  // `git ls-remote` is the last thing a return of a committed build does before its claim.
  compare('journal changed under it', on(committed, { git: true, setup: (w) => {
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(w.root, 'bin/git'), `#!/bin/sh\ncase "$*" in *ls-remote*) echo '{"event":"stage-start","stage":"build"}' >> '${join(w.task, 'journal.jsonl')}';; esac\nexec '${real}' "$@"\n`)
    chmodSync(join(w.root, 'bin/git'), 0o755)
  } }), [go(1, /changed while claiming its stop/)])
  const at = readyRows.length - 1
  for (const [name, files, status] of [
    ['dead owner', { [`finish-decision-${at}.claim`]: `${dead}\n` }, 0],
    ['live owner', { [`finish-decision-${at}.claim`]: `${process.pid}\n` }, 1],
    ['invalid owner', { [`finish-decision-${at}.claim`]: 'not a pid\n' }, 1],
    ['locked owner', { [`finish-decision-${at}.claim`]: `${dead}\n`, [`finish-decision-${at}.reclaim`]: 'locked' }, 1],
    ['dead child', { [`finish-decision-${at}.claim`]: `${dead}\n`, [`finish-${at}.claim`]: `${dead} 42\n` }, 0],
    ['pending child', { [`finish-decision-${at}.claim`]: `${dead}\n`, [`finish-${at}.claim`]: 'launch pending\n' }, 1],
  ]) {
    compare(name, on(readyRows, { files: { ...plan, ...files } }), [go(status, status ? /finish-decided/ : /stop=round-bound/)])
  }
  compare('empty guidance', on(readyRows), [back(0, /stop=round-bound/, say('empty', ''))])
  compare('empty stdin', on(readyRows, { input: '' }), [[['lane9', '--return', '-'], 1, /finish-unreadable/]])
  const unlaunchable = (w) => { mkdirSync(join(w.home, '.crew/briefs/started/lane9.run.log'), { recursive: true }) }
  compare('launch fails ready', on(readyRows, { files: { ...plan, 'finish-report.json': '{"kept":1}' }, setup: unlaunchable, loose: true }), [go(1, /./)])
  compare('launch fails dead', on(history, { files: { ...plan, ...died }, setup: unlaunchable, loose: true }), [go(1, /./)])
  compare('hash only', on(stopped, { spec: { onboarded: 'hash' } }), [go(1, /not-onboarded/)])
  // Blood alone: what a launch that never starts, or a decision that cannot be recorded, leaves behind.
  const lost = world(join(scratch, 'no-loop'), on(history, { files: { ...plan, ...died } }))
  assert.match(finish(lost, 'blood', ['lane9', '--return', guide], { CREW_HOME: '/nonexistent' }).stderr, /finish-unreadable/)
  assert.equal(readFileSync(join(lost.task, 'run.pid'), 'utf8'), died['run.pid'], 'run.pid survives a loop that is not found')
  const pointed = world(join(scratch, 'pointed'), on(committed, { git: true }))
  const decoy = join(pointed.root, 'decoy')
  mkdirSync(decoy)
  git(decoy, 'init', '-q')
  const cleaned = finish(pointed, 'blood', ['lane9', '--return', guide], { GIT_DIR: join(decoy, '.git'), GIT_INDEX_FILE: join(decoy, 'index') })
  assert.equal(cleaned.status, 0, cleaned.stderr)
  for (let waited = 0; !existsSync(join(pointed.home, 'ran')) && waited < 5000; waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  assert.deepEqual(JSON.parse(readFileSync(join(pointed.home, 'ran'), 'utf8')), ['finish.json', join(pointed.root, 'worktree'), null, null, null, true], 'the run works in the checkout this verb reset, whatever repository the shell names')
  assert.equal(git(join(pointed.root, 'worktree'), 'rev-parse', 'HEAD'), git(join(pointed.root, 'worktree'), 'rev-parse', 'main'))
  const odd = world(join(scratch, 'odd-path'), on(stopped))
  assert.equal(finish(odd, 'raw', ['lane9', '--return', guide]).status, 0)
  for (let waited = 0; !existsSync(join(odd.home, 'ran')) && waited < 5000; waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  assert.deepEqual(JSON.parse(readFileSync(join(odd.home, 'ran'), 'utf8')).slice(-2), [null, true], 'the run keeps a PATH and loses a Git redirect that are not UTF-8')
  // Under the flag `finish.json` goes to this executable's `lean`, which refuses this synthetic spec before any seat.
  const flagged = world(join(scratch, 'flagged'), on(stopped))
  assert.equal(finish(flagged, 'blood', ['lane9', '--return', guide], { CREW_BLOOD_LOOP: '1' }).status, 0)
  const refusedLog = join(flagged.home, '.crew/briefs/started/lane9.run.log')
  for (let waited = 0; !readFileSync(refusedLog, 'utf8') && waited < 5000; waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  assert.match(readFileSync(refusedLog, 'utf8'), /^crew lean: invalid spec: /)
  assert.equal(existsSync(join(flagged.home, 'ran')), false, 'the Node loop is not started')
  for (const [name, rows, row] of [['ready', readyRows, at], ['stopped', stopped, stopped.length - 1]]) {
    const kept = world(join(scratch, `no-row-${name}`), on(rows))
    chmodSync(join(kept.task, 'journal.jsonl'), 0o444)
    assert.match(finish(kept, 'blood', ['lane9', '--return', guide]).stderr, /cannot record the decision|the decision/)
    assert.ok(existsSync(join(kept.task, `finish-decision-${row}.claim`)), `the claim of a started run stays: ${name}`)
  }
  const locator = (w, pid = process.pid) => {
    const peer = join(w.home, '.crew/dt-peer/peer/task')
    mkdirSync(peer, { recursive: true })
    writeFileSync(join(peer, 'journal.jsonl'), `${JSON.stringify({ event: 'start-locator', lane: 'peer', commonDir: join(w.root, 'worktree/.git'), pid, startedAt: Date.now() })}\n`)
  }
  const capped = { git: true, spec: { project: { maxActiveLanes: 1 } }, setup: (w) => { locator(w) } }
  compare('capped', on(stopped, capped), [go(1, /max-active-lanes/)])
  compare('capped ready', on(readyRows, capped), [go(1, /max-active-lanes/)])
  compare('state before capacity', on([...stopped, pr], capped), [go(1, /finish-published/)])
  const planStart = [started, row(planner), { event: 'stage-start', stage: 'plan' }]
  const newest = { ...planner, id: 'lane9.planner.2' }
  const lead = [{ event: 'stage-start', stage: 'lead' }, { event: 'stage-end', stage: 'lead' }, { event: 'stage-end', stage: 'plan' }, stop('lead-escalated', { stage: null })]
  for (const [name, rows, files] of [
    ['accepted', [row(newest)], { 'planner-2.json': JSON.stringify(newest) }],
    ['refused', [row(newest, { defects: ['refused'] })], { 'planner-2.json': JSON.stringify(newest) }],
    ['unrecorded', [], { 'planner-2.json': JSON.stringify(newest) }],
    ['missing', [row(newest)], {}],
    ['invalid', [row(newest)], { 'planner-2.json': '{invalid' }],
    ['escalated', [row({ ...newest, status: 'escalate', details: { question: 'Keep?' } })], { 'planner-2.json': JSON.stringify({ ...newest, status: 'escalate', details: { question: 'Keep?' } }) }],
  ]) {
    compare(`planning ${name}`, { rows: [...planStart, ...rows, ...lead], files }, [go(0, /stop=lead-escalated/)])
  }
  const order = 'merge-order: pr:3 lane:lane9'
  const answer = (text) => back(0, /./, say(`a${at}${text.length}`, text))
  compare('chain then order', on(overlap), [answer('chain\n'), back(1, /finish-decided/, say('later', `${order}\nUse this order.\n`))])
  compare('opted-in chain then order', on(overlap, { spec: { laneOverlapStop: true } }), [answer('chain\n'), answer(`${order}\nUse this order.\n`)])
  compare('chain then ordinary', on(overlap), [answer('chain\n'), answer('Continue with the accepted plan.\n')])
  for (const ids of ['lane:! pr:3 lane:lane9', 'lane:lane9', 'pr:3 pr:3 lane:lane9', 'pr:3 pr:99 lane:lane9']) {
    compare(`order ${ids}`, on(overlap), [back(1, /finish-unreadable/, say(`o${ids.length}${ids.slice(0, 6).replaceAll(/\W/g, '')}`, `merge-order: ${ids}\n`))])
  }
  compare('legacy paused elsewhere', on([...built, stop('paused', { observation: { continuation: 'x.bin' } })]), [[['lane9', '--accept'], 1, /finish-not-ready/]])
  // Pauses are the runtime's own, so these have no Node side to compare with.
  const paused = (name, continuation) => world(join(scratch, name), { rows: [...built, stop('paused', { observation: { continuation } })], files: plan, git: true, spec: { brief: 'b', source: 's', shape: 'standard' } })
  const node = paused('node-pause', 'continuation.bin')
  const before = written(node)
  const refused = finish(node, 'blood', ['lane9', '--return', guide])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /finish-unreadable: lane lane9 was paused by Node/)
  assert.deepEqual(written(node), before)
  const record = 'continuation-00000000-0000-0000-0000-000000000000.json'
  const own = paused('blood-pause', record)
  const cwd = join(own.root, 'worktree')
  const staged = git(cwd, 'ls-files', '-v', '--stage')
  const held = `${staged.split('\t')[0]}\n100644 ${createHash('sha256').update('b\n').digest('hex')}\n`
  const checkout = { head: `${own.head}\nrefs/heads/lane9`, paths: [{ path: 'a.txt', held }], unreadable: [] }
  const journal = join(own.task, 'journal.jsonl')
  writeFileSync(journal, readFileSync(journal, 'utf8').slice(0, -1))
  writeFileSync(join(own.task, record), JSON.stringify({ version: 1, lane: 'lane9', cwd, checkout }))
  writeFileSync(join(cwd, 'a.txt'), 'drifted\n')
  const drifted = written(own)
  const drift = finish(own, 'blood', ['lane9', '--return', guide])
  assert.match(drift.stderr, /finish-worktree: .*changed while it was paused; changed paths: \["a.txt"\]\. Restore it, on refs\/heads\/lane9 at /)
  assert.deepEqual(written(own), drifted)
  writeFileSync(join(cwd, 'a.txt'), 'b\n')
  const elsewhere = join(own.root, 'elsewhere')
  const resumed = finish(own, 'blood', ['lane9', '--return', guide], { GIT_DIR: elsewhere, GIT_WORK_TREE: elsewhere, GIT_INDEX_FILE: elsewhere })
  assert.equal(resumed.status, 0, resumed.stderr)
  // The run it started may already have written a row of its own, before or after the decision.
  const after = readFileSync(journal, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
  assert.equal(after[built.length].reason, 'paused')
  assert.equal(after.filter((one) => one.event === 'finish-decision').length, 1)
  const spec = JSON.parse(readFileSync(join(own.task, 'resume.json'), 'utf8'))
  assert.deepEqual(spec.resume, { continuation: join(own.task, record), guidance: 'keep going\n' })
  assert.equal(existsSync(join(own.task, 'finish.json')), false)
  // The Blood loop is the child, and this record has no `state` for it. `lean-world.mjs` returns a whole pause.
  const log = join(own.home, '.crew/briefs/started/lane9.run.log')
  for (let waited = 0; !readFileSync(log, 'utf8') && waited < 5000; waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  assert.match(readFileSync(log, 'utf8'), /^crew lean: /)
} else if (group === 'rebase') {
  const planner = { role: 'planner', id: 'lane9.planner.1', status: 'done', summary: 'planned', details: { subject: 'fix(x): y', plan_path: 'plan.md', files_in_scope: ['a.txt'], tests: [] } }
  const builder = { role: 'builder', id: 'lane9.builder.1', status: 'done', summary: 'built it', details: { summary: 'does x', subject: 'fix(x): y', notes: 'note' } }
  const row = (e, more = {}) => ({ event: 'envelope', role: e.role, id: e.id, defects: [], parsed: e, ...more })
  const files = { 'planner-1.json': JSON.stringify(planner), 'plan.md': 'p\n' }
  const finding = (id, severity) => ({ id, severity, location: 'a:1', summary: 's', fix: 'f' })
  const quality = [{ id: 'Q1', class: 'shape', location: 'a:1', summary: 's', better: 'b' }]
  const review = (role, stage, findings) => [{ event: 'stage-start', stage }, { event: 'stage-end', stage, outcome: { envelope: { status: 'done', details: { verdict: 'pass', findings, quality } } } }, { event: 'verdict', status: 'reviewed', role, verdict: 'pass', findings }]
  const head = { event: 'commit', head: 'HEAD_OID' }
  const rebased = { event: 'stage-end', stage: 'rebase', outcome: { status: 'green', head: 'HEAD_OID', onto: 'ONTO_OID' } }
  const published = { event: 'stage-end', stage: 'publish', outcome: { status: 'green', head: 'HEAD_OID', pr: pr.pr } }
  const made = { ...pr, stage: 'publish' }
  const done = { event: 'verdict', stage: 'publish', status: 'done' }
  const build = [started, row(planner), { event: 'stage-start', stage: 'build' }, row(builder, { stage: 'build' })]
  const reviews = review('reviewer', 'review', [finding('F1', 'should-fix'), finding('F2', 'consider'), finding('bad id', 'consider')])
  const whole = [...build, ...reviews, head, rebased, published, made]
  const on = (rows, gh = {}, more = {}) => ({ rows, files, git: true, gh: { conflicting: 'CONFLICTING', ...gh }, ...more })
  const go = (status, pattern) => [[['lane9', '--rebase'], status, pattern]]
  compareCut('published', on(whole), go(0, /rebase=https/))
  compare('unreviewed', on([...build, head, rebased, published, made]), go(0, /rebase=https/))
  compare('row says rebased', on([...build, ...reviews, { ...made, rebased: true, head: 'HEAD_OID', onto: 'ONTO_OID', buildId: 'lane9.builder.1', builderSummary: 'sum', reviewed: true }]), go(0, /rebase=https/))
  compare('awaiting CI', on([...build, ...reviews, head, rebased, published, { ...made, awaitingCi: true }, { event: 'check', check: 'ci', action: 'wait', result: { status: 'green', head: 'HEAD_OID' } }, done]), go(0, /rebase=https/))
  compareCut('hand finished', on([...build, { ...pr, actor: 'operator', stage: 'operator' }]), go(0, /rebase=https/))
  compare('dirty', on(whole, {}, { dirty: true }), go(1, /finish-head-moved/))
  compare('moved', on([...build, head, { ...rebased, outcome: { ...rebased.outcome, head: '1'.repeat(40) } }, { ...published, outcome: { ...published.outcome, head: '1'.repeat(40) } }, made]), go(1, /finish-head-moved/))
  compare('plan gone', on(whole, {}, { files: { 'planner-1.json': files['planner-1.json'] } }), go(1, /finish-premise/))
  compare('admitted', on(whole, {}, { spec: { project: { maxActiveLanes: 2 } } }), go(0, /rebase=https/))
  compare('capped', on(whole, {}, { spec: { project: { maxActiveLanes: 1 } }, setup: (w) => {
    const peer = join(w.home, '.crew/dt-peer/peer/task')
    mkdirSync(peer, { recursive: true })
    writeFileSync(join(peer, 'journal.jsonl'), `${JSON.stringify({ event: 'start-locator', lane: 'peer', commonDir: join(w.root, 'worktree/.git'), pid: process.pid, startedAt: Date.now() })}\n`)
  } }), go(1, /max-active-lanes/))
  compare('launch fails', on(whole, {}, { loose: true, setup: (w) => { mkdirSync(join(w.home, '.crew/briefs/started/lane9.run.log'), { recursive: true }) } }), go(1, /./))
  compare('hash only', on(whole, {}, { spec: { onboarded: 'hash' } }), go(1, /not-onboarded/))
  compare('hand finished, plan gone', on([...build, { ...pr, actor: 'operator', stage: 'operator' }], {}, { files: {} }), go(0, /rebase=https/))
  compare('mergeable', on(whole, { conflicting: 'MERGEABLE' }), go(1, /finish-rebase-pr: PR is not open and conflicting/))
  compare('no rebase row', on([...build, head, published, made]), go(1, /finish-rebase-evidence/))
  compare('not done', on([...whole, stop()]), go(1, /finish-not-done/))
  compare('no PR', on([...build, done]), go(1, /no measured pull request identity/))
  compare('running', on([...whole, started], {}, { files: { ...files, ...live } }), go(1, /finish-running/))
  compare('done but alive', on(whole, {}, { files: { ...files, ...live } }), go(1, /not proven quiet/))
  compare('usage', { rows: [] }, [[['lane9', '--nope'], 2, /usage: crew finish/]])
} else {
  const abandon = (status, pattern) => [[['lane9', '--abandon'], status, pattern]]
  compareCut('stopped', { rows: [started, stop()] }, [...abandon(0, /abandoned/), ...abandon(1, /finish-decided/), [['lane9'], 0, /abandoned/]])
  compareCut('ready', { rows: [started, ready] }, [...abandon(0, /abandoned/), ...abandon(1, /finish-decided/)])
  compare('no worktree', { rows: [stop()], worktree: false }, abandon(0, /abandoned/))
  compareCut('dead run', { rows: [started], files: died }, abandon(0, /abandoned/))
  compareCut('recorded dead run', { rows: [started, stop('run-died', { observation: { pid: dead } })], files: died }, abandon(0, /abandoned/))
  compare('running', { rows: [started], files: live }, abandon(1, /finish-running/))
  compare('never stopped', { rows: [] }, abandon(1, /finish-not-ready/))
  compare('published', { rows: [stop(), pr] }, abandon(1, /finish-published/))
  compare('claimed', { rows: [stop()], files: { 'finish-decision-0.claim': `${process.pid}\n` } }, abandon(1, /finish-decided/))
  compare('unrecorded pid', { rows: [stop(), started] }, abandon(1, /finish-running/))
  compare('run no longer dead', { rows: [started, stop('run-died', { observation: { pid: process.pid } })], files: live }, abandon(1, /no longer proven dead/))
  compare('reused pid', { rows: [stop()], files: { 'finish-decision-0.claim': `${process.pid} 1 linux=00000000-0000-0000-0000-000000000000:1\n` } }, abandon(0, /abandoned/))
  compare('locked claim', { rows: [stop()], files: { 'finish-decision-0.claim': `${dead}\n`, 'finish-decision-0.reclaim': `${process.pid}\n` } }, abandon(1, /finish-decided/))
  const seats = []
  const orphan = (w) => {
    const dir = join(w.task, '../seat-runtime/acp-seat-test/acp')
    const file = join(dir, 'planner/pgid')
    mkdirSync(join(dir, 'planner'), { recursive: true })
    mkdirSync(join(dir, 'reviewer'), { recursive: true })
    // Started through a parent that exits, so the group is gone as soon as it is signalled.
    const spawned = spawnSync(process.execPath, ['-e', `const child = require('node:child_process').spawn('sh', ['-c', 'sleep 60; true', 'pgid=' + process.argv[1]], { detached: true, stdio: 'ignore' }); console.log(child.pid); child.unref()`, file], { cwd: w.root, encoding: 'utf8' })
    const pgid = Number(spawned.stdout)
    assert.ok(pgid > 1, spawned.stderr)
    seats.push(pgid)
    writeFileSync(file, String(pgid))
    writeFileSync(join(dir, '.planner.active.json'), JSON.stringify({ phase: 'running', dir: join(dir, 'planner'), startedAt: Date.now(), owner: { pid: dead, startedAt: Date.now() }, at: Date.now(), pid: pgid, evidence: { kind: 'pgid', file } }))
    writeFileSync(join(dir, 'reviewer/pgid'), '999999')
    return [String(pgid)]
  }
  const tail = [{ event: 'stage-start', stage: 'build' }, { event: 'verdict', status: 'reviewed' }]
  try {
    compare('dead seats', { rows: tail, files: died, setup: orphan }, abandon(0, /stopped seat planner pgid PGID[^]*not proven stopped/))
    for (const pgid of seats) assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' })
    const before = seats.length
    compare('stopped seats', { rows: [started, stop()], setup: orphan }, abandon(0, /abandoned/))
    for (const pgid of seats.slice(before)) process.kill(-pgid, 0)
  } finally {
    // A group is signalled only while its leader is still a process of this scratch folder.
    tidy(() => {
      const live = owned(scratch).map((one) => one.pid)
      for (const pgid of seats.filter((pid) => live.includes(pid))) try { process.kill(-pgid, 'SIGKILL') } catch {}
    })
  }
  compare('hash only', { rows: [stop()], spec: { onboarded: 'hash' } }, abandon(0, /abandoned/))
  compare('after return', { rows: [started, ready, { event: 'finish-decision', choice: 'return' }, { event: 'stage-start', stage: 'triage' }, stop('lead-escalated')] }, [...abandon(0, /abandoned/), ...abandon(1, /finish-decided/)])
  compare('new stage', { rows: [stop(), { event: 'stage-start', stage: 'triage' }] }, abandon(1, /finish-running/))
  compare('dead claim', { rows: [stop()], files: { 'finish-decision-0.claim': `${dead}\n` } }, abandon(0, /abandoned/))
  compare('board stopped', { rows: [stop()], setup: boarded }, [...abandon(0, /abandoned[\s\S]*board: warning: issue #7 stopped: column: account me has no project permission/), ...abandon(1, /finish-decided/)])
}
