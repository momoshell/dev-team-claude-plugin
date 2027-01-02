// The hook gate: the built Blood `crew`'s hooks against what the Node hooks answered on the same
// input (recorded/hooks.json). Started by the comparator, in `blood/`:
//
//   blood build crew.main -o <crew> && blood build crew.hook_compare.main -o <comparator>
//   <comparator> <crew>
//
// The first part replays each shell command, its options and process table, and each hook payload
// with the files it could read, that the Node tests reached. The rows below it run the Blood hooks
// on synthetic state. No command text is ever executed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { recorded } from './recorded-results.mjs'

const [binary, comparator] = process.argv.slice(2).map((path) => resolve(path))
assert.ok(comparator, 'usage: <comparator> <built crew>, run in blood/')
// One fixed mask, the one the recording was made under, so file modes can be compared as they are.
process.umask(0o022)
const checkout = fileURLToPath(new URL('../../', import.meta.url))
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'crew-hooks-')))
const trip = join(scratch, 'tripped')
const tripwire = join(scratch, 'tripwire')
mkdirSync(tripwire)
writeFileSync(join(tripwire, 'node'), `#!/bin/sh\n: > '${trip}'\n`)
chmodSync(join(tripwire, 'node'), 0o755)

const want = recorded('hooks')
let folders = 0
const folder = () => { const path = join(scratch, `f${++folders}`); mkdirSync(path); return path }

function run(name, input, env, cwd = scratch) {
  const base = { PATH: `${tripwire}${delimiter}/usr/bin${delimiter}/bin`, HOME: join(scratch, 'user') }
  const all = Object.fromEntries(Object.entries({ ...base, ...env }).filter(([, value]) => value !== undefined))
  const out = spawnSync(binary, ['hook', name], { input, env: all, cwd, encoding: 'utf8', timeout: 120_000 })
  assert.equal(out.error, undefined, String(out.error))
  return { status: out.status, stdout: out.stdout, stderr: out.stderr }
}

const refuses = (stdout) => /"permissionDecision":"deny"|"decision":"block"/.test(stdout)
// This process and its parent stand for the recording test's.
const pids = (text) => text.replace(new RegExp(`(?<![0-9])(${process.pid}|${process.ppid})(?![0-9])`, 'g'), (n) => (Number(n) === process.pid ? '<self>' : '<parent>'))

// ---- 1. every command and payload the Node tests reach --------------------------------------

const REQUIRED = ['crew/acp-permission.test.mjs', 'crew/acp-signal.test.mjs', 'crew/adapters/claude-readonly.test.mjs',
  'crew/acp/seat.test.mjs', 'crew/pi/extensions/acp-server.test.mjs', 'hooks/crew-gates.test.mjs']
// One named test of a slow file reaches the check.
const ONLY = { 'crew/loop.test.mjs': 'a green finish run' }

/** The temporary folders one recorded call could read, made again; `<tmpN>` names the Nth. */
function materialise(state) {
  const roots = state.map(() => join(folder(), 'r'))
  const fill = (text) => roots.reduce((out, root, i) => out.replaceAll(`<tmp${i}>`, root), text)
    .replaceAll('<checkout>', checkout.slice(0, -1)).replaceAll('<self>', String(process.pid))
    .replaceAll('<parent>', String(process.ppid)).replaceAll('<node>', process.execPath)
  const back = (text) => pids(roots.reduce((out, root, i) => out.replaceAll(root, `<tmp${i}>`), text).replaceAll(checkout.slice(0, -1), '<checkout>'))
  state.forEach((entries, i) => {
    if (entries === null) return
    mkdirSync(roots[i])
    const modes = []
    for (const [name, kind, mode, content] of entries) {
      const path = join(roots[i], name)
      if (kind === 'link') { symlinkSync(fill(mode), path); continue }
      if (kind === 'dir') mkdirSync(path)
      else writeFileSync(path, fill(content ?? ''))
      modes.push([path, mode])
    }
    // Children first, so a folder without write or search permission is closed last.
    for (const [path, mode] of modes.reverse()) chmodSync(path, mode)
  })
  return { fill, back, roots }
}

function replay() {
  const states = want('states')
  const tables = want('tables')
  const made = new Map()
  const at = (i) => {
    if (!made.has(i)) made.set(i, materialise(i === undefined ? [] : states[i]))
    return made.get(i)
  }
  const rows = want('rows')
  const counts = {}
  const excluded = {}
  const looser = []
  const other = []
  let denied = 0
  for (const row of rows) {
    const key = row.kind === 'payload' ? `payload ${row.hook}` : row.kind
    counts[row.source] ??= {}
    counts[row.source][key] = (counts[row.source][key] ?? 0) + 1
    if (row.kind === 'excluded') { excluded[row.type] = (excluded[row.type] ?? 0) + 1; continue }
    const { fill, back } = at(row.state)
    const deep = (value) => Object.fromEntries(Object.entries(value).map(([name, text]) => [name, fill(text)]))
    let blood, refused
    if (row.kind === 'payload') {
      const env = deep(row.env)
      const path = [tripwire, env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(delimiter)
      const out = spawnSync(binary, ['hook', row.hook], { input: fill(row.input), env: { ...env, PATH: path }, cwd: checkout, encoding: 'utf8', timeout: 30_000 })
      assert.equal(out.status, 0, out.stderr)
      assert.equal(out.stderr, '', row.input)
      blood = back(out.stdout)
      refused = refuses(blood)
    } else {
      const table = row.table === undefined ? {} : { table: tables[row.table] }
      const out = spawnSync(comparator, ['row'], { input: JSON.stringify({ ...deep(row.row), ...table }), encoding: 'utf8', timeout: 30_000 })
      assert.equal(out.status, 0, `no verdict: ${JSON.stringify(row)} ${out.stderr}`)
      const reason = JSON.parse(out.stdout)
      blood = reason === null ? null : back(reason)
      refused = blood !== null
    }
    if (row.refusedByNode) denied++
    if (row.refusedByNode && !refused) looser.push(row)
    if (blood !== row.answer) other.push({ ...row, blood })
  }
  for (const { roots } of made.values()) {
    for (const root of roots) if (existsSync(root)) spawnSync('chmod', ['-R', 'u+rwX', root])
  }
  for (const source of [...REQUIRED, ...Object.keys(ONLY)]) assert.ok(Object.keys(counts[source] ?? {}).some((kind) => kind !== 'excluded'), `${source} yields no rows`)
  console.log('rows per source:', JSON.stringify(counts, null, 1))
  console.log(`recorded rows ${rows.length}; refused by Node ${denied}; of those allowed by Blood ${looser.length}; other mismatches ${other.length}; non-string commands excluded by type ${JSON.stringify(excluded)}`)
  assert.deepEqual(looser.slice(0, 10), [], 'Blood allows what Node refuses')
  assert.deepEqual(other.slice(0, 10), [], 'Blood differs from the recorded answer')
}

// ---- 2. the hooks on synthetic state -------------------------------------------------------

let compared = {}
const count = (name, refused) => {
  compared[name] ??= { rows: 0, refusedByNode: 0 }
  compared[name].rows++
  if (refused) compared[name].refusedByNode++
}

function tree(dir, at = '') {
  return readdirSync(join(dir, at)).sort().flatMap((name) => {
    const path = join(at, name)
    const stat = lstatSync(join(dir, path))
    const mode = (stat.mode & 0o777).toString(8)
    if (stat.isSymbolicLink()) return [[path, 'link', readlinkSync(join(dir, path))]]
    if (stat.isDirectory()) return [[`${path}/`, mode], ...tree(dir, path)]
    return [[path, mode, readFileSync(join(dir, path), 'utf8')]]
  })
}
const normal = (value, dir) => JSON.parse(JSON.stringify(value).replaceAll(dir, '<dir>')
  .replace(/\\"at\\":\d+/g, '\\"at\\":0')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '<uuid>'))

// The recording holds `<scout-model>` for the model of claude-scout.json.
const { model } = JSON.parse(readFileSync(join(checkout, 'crew/adapters/claude-scout.json'), 'utf8'))
const pairs = JSON.parse(JSON.stringify(want('pairs')).replaceAll('<scout-model>', model))
const unused = new Set(Object.keys(pairs))
const seen = new Map()
const observed = (outs, dir) => JSON.parse(pids(JSON.stringify(normal({ outs, files: tree(dir) }, dir))
  .replaceAll(scratch, '<scratch>').replaceAll(checkout, '<checkout>/')))

/** `steps(dir, hook)` drives the Blood hook over its own folder. */
function pair(name, label, steps) {
  const dir = folder()
  const outs = []
  steps(dir, (input, env) => { const out = run(name, input, env, dir); outs.push(out); return out })
  let key = pids(`${name}: ${label}`)
  const again = (seen.get(key) ?? 0) + 1
  seen.set(key, again)
  if (again > 1) key = `${key} (${again})`
  assert.ok(unused.delete(key), `no recorded hooks case: ${key}`)
  const { nodeRefused, ...expected } = pairs[key]
  const got = observed(outs, dir)
  for (const refused of nodeRefused) count(name, refused)
  assert.deepEqual(got, expected, key)
}

function names() {
  for (const args of [['hook'], ['hook', ''], ['hook', 'nope'], ['hook', 'turn', 'extra'], ['hook', 'session-stop']]) {
    const out = spawnSync(binary, args, { env: { PATH: tripwire }, input: '{}', encoding: 'utf8', timeout: 30_000 })
    assert.equal(out.status, 2, args.join(' '))
    assert.equal(out.stdout, '')
    assert.match(out.stderr, /^crew hook: .*\n$/)
    count('names', false)
  }
}

const deep = (n) => '['.repeat(n) + ']'.repeat(n)
/** Payload texts around one call, where `JSON.parse` and `std.json` could part. */
function forms(call) {
  return {
    plain: `{${call}}`, loneValue: `{"a":"\\ud800",${call}}`, loneKey: `{"\\udc00":1,${call}}`,
    duplicateKey: `{"tool_name":"Read",${call}}`, duplicateOther: `{"a":1,"a":2,${call}}`, huge: `{"a":1e999,${call}}`,
    longInteger: `{"a":123456789012345678901234567890,${call}}`, tiny: `{"a":-0,"b":1E-999,${call}}`,
    deep128: `{"a":${deep(128)},${call}}`, deep300: `{"a":${deep(300)},${call}}`, deep100000: `{"a":${deep(100000)},${call}}`,
    deepBroken: `{"a":${'['.repeat(200)}${']'.repeat(199)},${call}}`, bom: `\ufeff{${call}}`, nbsp: `\u00a0{${call}}`,
    rawTab: `{"a":"\t",${call}}`, trailing: `{${call}} x`, empty: '', array: '[]', nothing: 'null',
    badUtf8: Buffer.concat([Buffer.from('{"a":"'), Buffer.from([255, 0xed, 0xa0, 0x80]), Buffer.from(`",${call}}`)]),
  }
}

function readonly() {
  const call = (command) => `"tool_name":"Bash","cwd":"/","tool_input":{"command":${JSON.stringify(command)}}`
  for (const mode of ['0', '1', '', undefined]) {
    const env = { CREW_READ_ONLY: mode, CREW_SEAT_PID: String(process.pid), CREW_READ_ONLY_ROOT: '/' }
    for (const [label, input] of Object.entries(forms(call('kill 1')))) {
      pair('readonly', `mode ${mode} ${label}`, (dir, hook) => hook(input, env))
    }
  }
  // The live process table: this harness is the seat, its parent is not.
  for (const command of ['kill 1', `kill ${process.ppid}`, `kill ${process.pid}`, 'kill %1', 'ls', 'git push']) {
    for (const pid of [String(process.pid), '', 'x', '0', '1', undefined]) {
      pair('readonly', `${command} under ${pid}`, (dir, hook) => hook(`{${call(command)}}`, { CREW_READ_ONLY: '0', CREW_SEAT_PID: pid }))
    }
  }
  pair('readonly', 'a lone surrogate in the refused command', (dir, hook) => hook(`{${call('kill 1 \ud800')}}`, { CREW_READ_ONLY: '0' }))
}

/** Every character `\s` matches beyond space, tab, line feed, form feed and return. */
const WIDE = ['\v', '\u00a0', '\u1680', ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
  '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']

/** Command forms that JavaScript strings and patterns read differently from bytes. */
function textForms() {
  const bash = (command) => JSON.stringify({ tool_name: 'Bash', cwd: '/', tool_input: { command } })
  const ask = (label, command, env) => pair('readonly', `${label} ${JSON.stringify(command)}`, (dir, hook) => hook(bash(command), env))
  const readOnly = { CREW_READ_ONLY: '1', CREW_READ_ONLY_ROOT: '/', CREW_SEAT_PID: String(process.pid) }
  const signal = { CREW_READ_ONLY: '0', CREW_SEAT_PID: String(process.pid) }
  // U+0085 is not JavaScript whitespace.
  for (const space of [...WIDE, '\u0085']) {
    for (const command of [`jq -n '$${space}ENV'`, `jq -n '${space}'`, `jq '{${space}env}' f`, `jq '{a,${space}env}' f`,
      `jq '.${space}' f`, `git push${space}`]) ask('jq and refused text', command, readOnly)
  }
  for (const end of ['\n', '\r', '\u2028', '\u2029']) {
    for (const command of [`sort '-t${end}' f`, `cut '-d${end}' -f1 f`, `cut '--delimiter=${end}' -f1 f`, `cut -d '${end}' -f1 f`]) ask('attached value', command, readOnly)
  }
  const stars = '*'.repeat(200)
  for (const pattern of ['k**********x', 'k**********l', `k${stars}x`, `k${stars}l`, `${'*?'.repeat(100)}x`, `*?*?${stars}l`,
    `${'*[a-z]'.repeat(70)}0`, `*[i]${stars}[l]*`]) ask('star run', `env A=$X echo ${pattern}`, signal)
  for (const pid of [`\u00a0${process.pid}`, `${process.pid}\u2028`, `\u0085${process.pid}`]) {
    ask(`seat pid ${JSON.stringify(pid)}`, `kill ${process.pid}`, { CREW_READ_ONLY: '0', CREW_SEAT_PID: pid })
  }
}

function gates() {
  const setup = (dir) => {
    for (const path of ['home/.claude/projects/p', 'repo/.git', 'stale/crew']) mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, 'stale/crew/start.mjs'), '// old')
  }
  const write = (dir, cwd = join(dir, 'repo')) => `"cwd":${JSON.stringify(cwd)},"tool_name":"Write","tool_input":{"file_path":${JSON.stringify(join(dir, 'home/.claude/projects/p/s.jsonl'))}}`
  const bash = (dir, command) => `{"cwd":${JSON.stringify(join(dir, 'repo'))},"tool_name":"Bash","tool_input":{"command":${JSON.stringify(command)}}}`
  const both = (label, make) => pair('gates', label, (dir, hook) => {
    setup(dir)
    const [input, env = {}] = make(dir)
    hook(input, { HOME: join(dir, 'home'), ...env })
  })
  for (const label of Object.keys(forms(''))) both(label, (dir) => [forms(write(dir))[label]])
  both('relative cwd', (dir) => [`{${write(dir, '.')}}`])
  both('relative cwd naming the checkout', (dir) => [`{${write(dir, 'repo')}}`])
  both('stale launcher through node bin/crew.mjs', (dir) => [bash(dir, `CREW_HOME=${dir}/stale node ${dir}/bin/crew.mjs start x`)])
  for (const home of [undefined, '']) {
    both(`HOME ${home} on Write`, (dir) => [`{${write(dir)}}`, { HOME: home }])
    for (const command of ['touch ~/.claude/projects/p/s.jsonl', 'echo x > $HOME/x', 'cd ~ && ls']) both(`HOME ${home}: ${command}`, (dir) => [bash(dir, command), { HOME: home }])
    for (const command of [(d) => `CREW_HOME=${d}/stale crew start x`, (d) => `touch x && CREW_HOME=${d}/stale crew start x`,
      (d) => `CREW_HOME=${d}/stale crew start x && touch x`]) both(`HOME ${home}: stale ${command('')}`, (dir) => [bash(dir, command(dir)), { HOME: home }])
  }
  // The `crew` on PATH: one this user cannot run or resolve is passed over.
  const launcher = (dir, root, mode, source) => {
    for (const path of ['bin', 'crew']) mkdirSync(join(dir, root, path), { recursive: true })
    writeFileSync(join(dir, root, 'crew/start.mjs'), source)
    writeFileSync(join(dir, root, 'bin/crew'), '')
    chmodSync(join(dir, root, 'bin/crew'), mode)
  }
  const onPath = (label, first) => both(label, (dir) => {
    launcher(dir, 'current', 0o655, '// resolveProjectDir askProvenance')
    launcher(dir, 'old', 0o755, '// old')
    mkdirSync(join(dir, 'dangling'))
    symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling/crew'))
    return [bash(dir, 'crew start x'), { PATH: first.map((path) => join(dir, path)).join(delimiter) }]
  })
  if (process.getuid() === 0) console.log('skipped: a launcher its owner may not execute (running as root)')
  else onPath('owner may not execute the first crew', ['current/bin', 'old/bin'])
  onPath('first crew does not resolve', ['dangling', 'old/bin'])
  onPath('no usable crew', ['dangling', 'missing'])
  for (const end of ['\n', '\r', '\u2028', '\u2029']) {
    both(`script path holding ${JSON.stringify(end)}`, (dir) => {
      launcher(dir, `a${end}b`, 0o755, '// old')
      return [bash(dir, `node '${dir}/a${end}b/crew/start.mjs'`)]
    })
  }
}

function turn() {
  const env = (dir, warn = '1') => ({ CREW_CLAUDE_TURN_RETURN: join(dir, 'return.json'), CREW_CLAUDE_TURN_STATE: join(dir, 'state'),
    CREW_CLAUDE_TURN_JOURNAL: join(dir, 'journal.jsonl'), CREW_CLAUDE_TURN_WARN: warn })
  const event = (name, extra = {}) => JSON.stringify({ hook_event_name: name, ...extra })
  const scenario = (label, body) => pair('turn', label, (dir, hook) => { mkdirSync(join(dir, 'state')); body(dir, hook) })
  const ready = (dir) => writeFileSync(join(dir, 'state/warning-ready'), '')
  scenario('Stop blocks once', (dir, hook) => { hook(event('Stop'), env(dir)); hook(event('Stop'), env(dir)) })
  scenario('Stop with a return', (dir, hook) => { writeFileSync(join(dir, 'return.json'), '{}'); hook(event('Stop'), env(dir)) })
  scenario('warning once, not to a subagent', (dir, hook) => {
    hook(event('PostToolBatch'), env(dir))
    ready(dir)
    for (const extra of [{ agent_id: 'sub' }, { agent_id: '' }, {}]) hook(event('PostToolBatch', extra), env(dir))
  })
  scenario('warning off', (dir, hook) => { ready(dir); hook(event('PostToolBatch'), env(dir, '0')) })
  scenario('warning after the return', (dir, hook) => { ready(dir); writeFileSync(join(dir, 'return.json'), '{}'); hook(event('PostToolBatch'), env(dir)) })
  scenario('ready is a directory', (dir, hook) => { mkdirSync(join(dir, 'state/warning-ready')); hook(event('PostToolBatch'), env(dir)) })
  scenario('other events', (dir, hook) => { for (const input of [event('PreToolUse'), '{}', '[]', '1']) hook(input, env(dir)) })
  scenario('relative paths', (dir, hook) => hook(event('Stop'), { ...env(dir), CREW_CLAUDE_TURN_STATE: 'state' }))
  for (const label of Object.keys(forms(''))) scenario(label, (dir, hook) => hook(forms('"hook_event_name":"Stop"')[label], env(dir)))
}

function scout() {
  const env = (dir, extra = {}) => ({ CREW_SCOUT: '1', CREW_TASK_DIR: dir, CREW_SCOUT_TURN_ID: 'turn-1', CREW_ROLE: 'builder', ...extra })
  const call = (input = { subagent_type: 'scout' }, extra = {}) => JSON.stringify({ tool_name: 'Agent', tool_use_id: 'use-1', tool_input: input, ...extra })
  const scenario = (label, body) => pair('scout', label, body)
  const slots = (dir) => join(dir, 'subagent-spawns', createHash('sha256').update('turn-1').digest('hex'))
  const fill = (dir, n) => { mkdirSync(slots(dir), { recursive: true, mode: 0o700 }); for (let i = 1; i <= n; i++) writeFileSync(join(slots(dir), String(i)), '', { mode: 0o600 }) }
  scenario('allowed, then a fresh turn', (dir, hook) => { hook(call(), env(dir)); hook(call(), env(dir, { CREW_SCOUT_TURN_ID: 'turn-2', CREW_PARENT_RECORDING: 'r' })) })
  scenario('no tool_use_id and no role', (dir, hook) => hook(JSON.stringify({ toolName: 'Task', toolInput: { subagent_type: 'scout' } }), env(dir, { CREW_ROLE: undefined })))
  scenario('refusals', (dir, hook) => {
    for (const input of [{ subagent_type: 'other' }, {}, null, [], { subagent_type: 'scout', model: 'x' }, { subagent_type: 'scout', isolation: 'worktree' }]) hook(call(input), env(dir))
    hook(JSON.stringify({ tool_name: 'Read' }), env(dir))
    hook(call(), env(dir, { CREW_SCOUT: '0' }))
  })
  scenario('no scope', (dir, hook) => { hook(call(), env(dir, { CREW_SCOUT_TURN_ID: ' ' })); hook(call(), env(dir, { CREW_TASK_DIR: undefined })) })
  for (const text of ['0', '-0', '0.0', '0e5', '1e-400', '1e-3']) scenario(`payload ${text}`, (dir, hook) => hook(text, env(dir)))
  for (const space of ['\v', '\u00a0', '\u2028', '\u0085']) {
    scenario(`blank fields ${JSON.stringify(space)}`, (dir, hook) => {
      for (const input of [{ subagent_type: 'scout', model: space }, { subagent_type: 'scout', isolation: space }]) hook(call(input), env(dir))
      hook(call(), env(dir, { CREW_SCOUT_TURN_ID: space }))
    })
  }
  scenario('reservation failure', (dir, hook) => { writeFileSync(join(dir, 'subagent-spawns'), ''); hook(call(), env(dir)) })
  for (const label of Object.keys(forms(''))) scenario(label, (dir, hook) => hook(forms('"tool_name":"Agent","tool_use_id":"use-1","tool_input":{"subagent_type":"scout"}')[label], env(dir)))
  // The last slot and exhaustion: after a slot Node took, as recorded, and after one Blood takes.
  const shared = pairs['shared budget']
  unused.delete('shared budget')
  for (const first of ['node', 'blood']) {
    const dir = folder()
    fill(dir, 23)
    const outs = []
    if (first === 'node') {
      fill(dir, 24)
      writeFileSync(join(dir, 'journal.jsonl'), `${shared.files.find(([path]) => path === 'journal.jsonl')[2].split('\n')[0]}\n`, { mode: 0o644 })
      outs.push(shared.outs[0])
    } else outs.push(run('scout', call(), env(dir), dir))
    outs.push(run('scout', call(), env(dir), dir))
    assert.equal(outs[0].stdout, '', `${first} takes slot 24`)
    assert.match(outs[1].stdout, /24 of 24 spawns/, `the budget ${first} spent`)
    count('scout', false)
    count('scout', true)
    const got = observed(outs, dir)
    for (const line of got.files.find(([path]) => path === 'journal.jsonl')[2].trim().split('\n')) {
      assert.equal(JSON.parse(line).subagent_usage.model, model, 'the scout model of claude-scout.json')
    }
    // A seeded journal line keeps its recorded time; every time reads as 0.
    assert.deepEqual(got, { outs: shared.outs, files: shared.files }, `shared budget after ${first}`)
  }
}

function sessionStart() {
  const project = { suite: 'npm test', proof: [] }
  const hash = want('projectHash')
  const setup = (dir, record) => {
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/O/R.git']]) assert.equal(spawnSync('git', args, { cwd: repo, env: { PATH: process.env.PATH, HOME: join(dir, 'home') } }).status, 0)
    if (record !== undefined) {
      const at = join(dir, 'home/.crew/projects/github.com/o/r')
      mkdirSync(at, { recursive: true })
      writeFileSync(join(at, 'project.json'), record)
    }
    return `"cwd":${JSON.stringify(repo)}`
  }
  const both = (label, record, make, env = {}) => pair('session-start', label, (dir, hook) => {
    const call = setup(dir, record)
    const out = hook(make(call, dir), { HOME: join(dir, 'home'), ...env })
    // The rows that must speak do, so two silent hooks are not taken for agreement.
    if (label === 'a stale record' || label === 'plain') assert.match(out.stdout, /this checkout is/)
    if (label === 'a valid record') assert.equal(out.stdout, '')
  })
  const plain = (call) => `{${call}}`
  for (const label of Object.keys(forms(''))) both(label, undefined, (call) => forms(call)[label])
  both('a stale record', JSON.stringify({ ...project, onboarded: { hash: 'wrong' } }), plain)
  both('a valid record', JSON.stringify({ ...project, onboarded: { hash } }), plain)
  both('outside git', undefined, (call, dir) => JSON.stringify({ cwd: dir }))
  for (const role of ['builder', '']) both(`CREW_ROLE ${role}`, undefined, plain, { CREW_ROLE: role })
}

function timing() {
  const command = `cat ${'some/file.txt '.repeat(20_000)}&& kill 1`
  const input = JSON.stringify({ tool_name: 'Bash', cwd: scratch, tool_input: { command } })
  // Node's times for the same command, measured once when the answers were recorded.
  for (const [mode, node] of [['0', 76], ['1', 49]]) {
    const start = process.hrtime.bigint()
    const out = run('readonly', input, { CREW_READ_ONLY: mode, CREW_SEAT_PID: String(process.pid), CREW_READ_ONLY_ROOT: scratch })
    assert.ok(refuses(out.stdout), 'large command')
    console.log(`${command.length}-byte command, CREW_READ_ONLY=${mode}: node ${node} ms when recorded, blood ${Number((process.hrtime.bigint() - start) / 1_000_000n)} ms`)
  }
}

try {
  replay()
  names()
  readonly()
  textForms()
  gates()
  turn()
  scout()
  sessionStart()
  timing()
  assert.equal(existsSync(trip), false, 'a Blood hook started node')
  // The one row a root user skips.
  if (process.getuid() === 0) unused.delete('gates: owner may not execute the first crew')
  assert.deepEqual([...unused], [], 'recorded cases no row asked for')
  console.log('rows on synthetic state:', JSON.stringify(compared))
  console.log('hook comparison: ok')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
