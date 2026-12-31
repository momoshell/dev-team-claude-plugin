// The Node side of seat_prompt_tests.blood: generates the requests and returns, runs Node's own
// functions on them and prints both as one JSON object. Argument: a scratch directory.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as protocols from '../../crew/protocols.mjs'
import { openMemory, renderSection } from '../../crew/memory.mjs'
import { loadGuidelines } from '../../skills/review-procedure/scripts/load-guidelines.mjs'

const scratch = process.argv[2]
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }

// repairPromptFor is private and the wait text is inline in runLean: both run from lean.mjs's own source.
const leanUrl = new URL('../../crew/lean.mjs', import.meta.url)
const lean = readFileSync(leanUrl, 'utf8')
const copy = join(scratch, 'lean-copy.mjs')
writeFileSync(copy, `${lean.replace(/from '(\.[^']*)'/g, (_, path) => `from '${new URL(path, leanUrl).href}'`)}\nexport { repairPromptFor }\n`)
const { promptFor, repairPromptFor } = await import(pathToFileURL(copy).href)
const from = lean.indexOf('    let prompt = request.rerun && previous')
const to = lean.indexOf('    if (request.rerun) prompts.delete(baseStem)')
if (from < 0 || to < from) throw new Error('runLean changed: the prompt lines were not found')
const attempt = new Function('request', 'spec', 'previous', 'definition', 'DEFAULT_WAIT_S', 'repairPromptFor', 'promptFor', 'source', 'charters', 'sectionText', `${lean.slice(from, to)}return prompt`)

const repo = join(scratch, 'repo')
put(join(repo, 'package.json'), '{}')
put(join(repo, 'crew/guidelines/review-do-not-flag.md'), 'repo list: é 漢 🎉\n\n  \u00a0\n')
const guidelines = loadGuidelines(repo).text

const prompts = []
const BRIEF = '# Task\n\nbody\n## Referenced issues\r\nissue text\n### nested\nmore\n## Context\n- `a`\n'
const item = { id: 'O1', kind: 'silent', location: 'a.mjs:1', other: 'b.mjs:2', summary: 's "q"', fix: 'f' }
const batch = { runner: 'Run with node --test.', items: [{ id: 'outward-1', item, candidate: '/t/c1' }, { id: 'outward-2', candidate: '/t/c2', item: { ...item, id: 'O2' } }] }
const basic = (role, extra = {}) => ({ role, id: `lane.${role}.1`, returnPath: '/t/r.json', brief: BRIEF, changedPaths: ['a.mjs', 'dir/b "c".mjs'], ...extra })
const specOf = (extra = {}) => ({ taskDir: '/t', cwd: repo, tier: 'build', shape: 'standard', ...extra })
function row(request, spec = specOf(), { section = '', agent = 'pi', wait_s, previous, charters = [], source = '/defs/agents/x.md' } = {}) {
  const definition = { agent, body: 'You are $x.\n', ...(wait_s === undefined ? {} : { wait_s }) }
  const node = attempt(request, spec, previous, definition, 2400, repairPromptFor, (input) => promptFor({ ...input, body: definition.body }), source, charters, section)
  prompts.push({ request, spec, source, charters, body: definition.body, section, guidelines, agent, wait_s: wait_s ?? null, prior: previous ?? null, node })
}

const roles = protocols.AGENT_ROLES
const continuity = (scope, previousBase = 'B0') => ({ scope, reason: 'no-record', previous: { base: previousBase, tree: 'T0' }, current: { base: 'B1', tree: 'T1' }, baseCommits: ['c1', 'c2'], paths: [{ path: 'a.mjs', hunks: [[1, 2, 3, 4]] }, { path: 'z.mjs', hunks: [] }] })
for (const role of roles) {
  for (const tier of ['mechanical', 'build', 'judge']) {
    row(basic(role), specOf({ tier }))
    row(basic(role, { tier }), specOf({ tier: 'build' }))
  }
  for (const testsRequired of [false, true]) row(basic(role, { testsRequired }))
  row(basic(role, { brief: 'no references\n', planPath: '/t/plan.md', feedback: [{ kind: 'x', n: 1.5 }], reviewBase: 'abc', importedBlockers: [{ id: 'B1' }] }), specOf(), { section: '## Team memory\n\nm', charters: ['/c/one.md', '/c/two.md'], source: 'x.md' })
  row(basic(role, { importedBlockers: [], planPath: '' }), specOf({ verificationBoundary: { policy: 'drill' }, baseGaps: { policy: 'escalate', note: 'n "q"' }, builderChecks: [] }))
  row(basic(role), specOf({ verificationBoundary: { policy: 'drill', note: 'on the PC' }, baseGaps: {}, builderChecks: ['npm run lint', 'true'] }))
  row(basic(role), specOf({ verificationBoundary: { policy: 'suite' }, builderChecks: ['lint'], suiteGate: 'ci' }))
  for (const suiteGate of [undefined, 'ci']) for (const shape of ['standard', 'finish']) for (const finish of [undefined, { planning: true }, { republish: {} }, { republish: { handFinished: true } }]) row(basic(role), specOf({ suiteGate, shape, finish }))
  for (const outwardReview of [false, true]) row(basic(role, { outwardReview, builderReport: { tests: [{ file: 'f', title: 't' }], notes: 'n' } }))
  row(basic(role, { outwardBatch: batch }))
  row(basic(role, { repair: { defects: ['details is missing', 'id is a nonempty string'] } }))
  row(basic(role, { repair: { defects: ['details.outwardAnswers answers only outward-1'] }, outwardBatch: batch, tier: 'mechanical', testsRequired: false }))
}
for (const role of ['reviewer', 'tech-lead']) {
  const assignments = [undefined, { id: 'A1', paths: ['a.mjs', "it's/*?[x]\\y", 'é.mjs'], wholeBase: 'W', base: 'W', tree: 'T1' }, { id: 'A2', paths: ['line\nbreak'], wholeBase: 'W', base: 'b', tree: 't' }, { id: 'A3', paths: ['cr\rhere'], base: 'b', tree: 't' }, { id: 'A4', paths: [], base: 'b', tree: 't', wholeBase: 'w' }, { id: 'seam', parts: [{ id: 'A1', paths: ['a.mjs'] }], wholeBase: 'W', base: 'W', tree: 'T1' }, { id: 'e', paths: ['🎉', ''], base: 'b', tree: 't' }]
  for (const reviewAssignment of assignments) {
    for (const reviewContinuity of [undefined, continuity('full'), continuity('continuity', 'B1'), continuity('continuity')]) row(basic(role, { reviewAssignment, reviewContinuity, reviewBase: 'BASE', feedback: [] }))
    row(basic(role, { reviewAssignment, recheckReview: { reviewed: 'r', onto: 'o', rebased: 'z' }, reviewBase: 'BASE' }))
  }
  for (const extra of [{ recheckReview: { oldBase: 'ob', reviewed: 'r', onto: 'o', rebased: 'z' } }, { deltaReview: { baseTree: 'D' } }, { reserveReview: { baseTree: 'R' } }, { techLeadChangeReview: { baseTree: 'C' } }, { techLeadChangeReview: { baseTree: 'C' }, recheckReview: { reviewed: 'r', onto: 'o', rebased: 'z' } }, { deltaReview: { baseTree: 'D' }, reserveReview: { baseTree: 'R' }, reviewAssignment: assignments[1] }, { outwardReview: true, reviewContinuity: continuity('continuity'), reviewAssignment: assignments[1] }]) {
    row(basic(role, extra))
    row(basic(role, extra), specOf({ shape: 'finish', finish: { republish: {} } }))
  }
}
const previous = { prompt: 'the first prompt', wait_s: 77 }
for (const agent of ['claude', 'pi']) for (const wait_s of [undefined, 900]) for (const reason of [undefined, 'acp-seat-deadline', 'acp-permission-stall', 'other']) for (const prior of [undefined, previous]) {
  row(basic('builder', reason ? { rerun: { reason } } : {}), specOf(), { agent, wait_s, previous: prior })
}

// Returns. Raw text travels as text, so no round trip can erase a case.
const envelopes = []
const DETAILS = {
  planner: { subject: 'fix(crew): name the lane change', plan_path: '/task/plan.md', tests: [{ file: 'a', title: 't', support: ['s'] }], files_in_scope: ['lib.mjs'], validation_lane: 'node --test', judge: 'why', question: 'q?' },
  builder: { summary: 'Built.', tests: [{ file: 'a', title: 't' }], notes: 'n', question: 'q', subject: 'docs: x', gap: 'g' },
  reviewer: { verdict: 'pass', findings: [{ id: 'R1', severity: 'should-fix', location: 'a:1', summary: 's', start_line: 1, end_line: 2, uncertain: 'u', trigger: 't', disposition: 'auto-fix', patch: 'p' }], quality: [{ id: 'Q1', class: 'reuse', location: 'a:2', summary: 's', better: 'b', existing: 'x:3-8' }], requirements: [{ requirement: 'r', status: 'met', evidence: 'e' }], failure_modes: [{ breaks: 'b', where: 'w', trigger: 't', tested: true, covered: false }], coverage: { read: ['a'], complete: true }, closed: [{ id: 'P1', evidence: 'e' }], findings_omitted: 0, question: 'q' },
  lead: { decision: 'bounce', target: 'builder', instructions: 'i', question: 'q' },
}
DETAILS['tech-lead'] = DETAILS.reviewer
const LONG = `fix: ${'é🎉x'.repeat(30)}`
const VALUES = [null, true, 0, -1, 1.5, 72, '', ' ', '\u00a0\u3000', 'x', LONG, 'pass', 'changes-needed', 'bounce', 'must-fix', 'auto-fix', 'unmet', 'done', 'escalate', 'builder', 'a:1', 'a:2-1', 'fix(a): b', [], [''], ['x'], [null], [{}], {}, { a: 1 }]
const VALUES_RAW = ['1e400', '-1e400', '-0', '1E3', '9007199254740993', '"\\ud800"', '"\\ufdd0fdd0"', '"a\\u0000b"', '"fix: a\\u2028b"', `"fix: ${'🎉'.repeat(33)}x"`, `"fix: ${'🎉'.repeat(34)}"`, '{"10":1,"2":2,"b":3,"2":4,"__proto__":5}', `${'['.repeat(200)}${']'.repeat(200)}`]
const MARK = '"@@raw@@"'
function judge(role, raw, options = {}) {
  const node = JSON.stringify(protocols.validateEnvelope(role, JSON.parse(raw), options))
  envelopes.push({ role, raw, archived: options.archived ?? false, prior: options.prior ?? [], outwardReview: options.outwardReview ?? false, outwardIds: options.outwardIds ?? null, node })
}
// Every place in a value, as a path.
function* places(value, path = []) {
  if (value === null || typeof value !== 'object') return
  for (const key of Object.keys(value)) { yield [...path, key]; yield* places(value[key], [...path, key]) }
}
const edit = (value, path, change) => {
  const out = structuredClone(value)
  let at = out
  for (const key of path.slice(0, -1)) at = at[key]
  change(at, path.at(-1))
  return out
}
for (const role of roles) {
  for (const status of ['done', 'insufficient', 'escalate']) {
    const seed = { role, id: 'd1', status, summary: 'Completed.', details: DETAILS[role] }
    const options = [{ prior: ['R1', 'Z9', 'bad id', 3] }, { archived: true }]
    for (const opts of options) judge(role, JSON.stringify(seed), opts)
    for (const path of places(seed)) {
      const changes = [edit(seed, path, (at, key) => { if (Array.isArray(at)) at.splice(Number(key), 1); else delete at[key] })]
      for (const value of status === 'done' && role !== 'tech-lead' ? VALUES : ['', 7]) changes.push(edit(seed, path, (at, key) => { at[key] = value }))
      changes.push(edit(seed, path, (at, key) => { if (Array.isArray(at)) at.push(structuredClone(at[key])); else at[`${key}_extra`] = 1 }))
      for (const changed of changes) judge(role, JSON.stringify(changed), options[0])
      if (status !== 'escalate') judge(role, JSON.stringify(changes[0]), { archived: true })
      for (const raw of status === 'done' && path.length < 3 ? VALUES_RAW : status === 'done' ? ['1e400', '"\\ud800"'] : []) {
        judge(role, JSON.stringify(edit(seed, path, (at, key) => { at[key] = '@@raw@@' })).replace(MARK, () => raw), options[0])
      }
    }
    for (const extra of ['"surprise":1,"2":1,"1":2', '"__proto__":true', '"summary":""', '"details":{"5":1,"z":"","__proto__":{}}']) judge(role, JSON.stringify(seed).replace(/}$/, () => `,${extra}}`))
  }
  for (const raw of ['null', '[]', '"json"', '7', '{}']) judge(role, raw)
}
for (const role of ['scout', '__proto__', 'constructor']) judge(role, JSON.stringify({ role, id: 'd', status: 'done', summary: 's', details: {} }))
const many = (n, severity) => Array.from({ length: n }, (_, i) => ({ id: `R${i % 7}`, severity, location: 'a', summary: 's' }))
for (const role of ['reviewer', 'tech-lead']) for (const n of [5, 6, 8]) for (const severity of ['consider', 'must-fix']) for (const status of ['done', 'escalate']) for (const verdict of ['pass', 'changes-needed']) {
  judge(role, JSON.stringify({ role, id: 'd', status, summary: 's', details: { ...DETAILS.reviewer, verdict, findings: many(n, severity) } }), { prior: ['P1', 'P2', 'R0'] })
}
const answers = [{ id: 'a', result: 'fixed', file: 't/x.mjs', title: 't', input: 'i', writer: 'w:1' }, { id: 'b', result: 'untested', reason: 'r', writer: 'w:2' }, { id: 'c', result: 'left', reason: 'no-writer', citation: 'c:3' }]
const BAD = [undefined, '', ' ', 1, 'x', 'fixed', 'left', ['fixed'], '../x', '.GIT/x', '/x', 'a\\b', 'a\ufffd', 'a\0', 'w:0', 'w:1-2', ':1', 'a', 'c', 'item-wrong']
const built = (outwardAnswers) => judge('builder', JSON.stringify({ role: 'builder', id: 'd', status: 'done', summary: 's', details: { summary: 's', ...(outwardAnswers === undefined ? {} : { outwardAnswers }) } }), { outwardIds: ['a', 'b', 'c'] })
for (const list of [undefined, null, {}, [], answers, [...answers, answers[0]], answers.slice(1), [...answers, { ...answers[0], id: 'z' }], [null, 1, []]]) built(list)
answers.forEach((answer, i) => {
  for (const key of [...Object.keys(answer), 'extra']) for (const value of BAD) built(answers.with(i, { ...answer, [key]: value }))
})
const outward = (items, extra = {}, role = 'reviewer') => judge(role, JSON.stringify({ role, id: 'd', status: 'done', summary: 's', details: { items }, ...extra }), { outwardReview: true })
for (const items of [[], [item], [item, { ...item, kind: 'no' }, item], [null], [{ ...item, location: 'x' }], 'x']) outward(items)
for (const key of [...Object.keys(item), 'extra']) for (const value of [undefined, '', ' ', 1, 'x', 'docs', 'a\tb:1', 'a:2-1', 'a:10-9', 'a:9-10', 'a:99999999999999999999-100000000000000000000', ' :1', 'a:1:2']) {
  outward([{ ...item, [key]: value }]); outward([item, { ...item, [key]: value }])
}
for (const extra of [{ status: 'escalate' }, { summary: ' ' }, { summary: '' }, { id: '' }, { details: { items: [], more: 1 } }, { details: null }, { other: 1 }]) outward([item], extra)
outward([item], {}, 'builder')

// Returns that are not JSON: the parse message is the defect a repair prompt carries.
const malformed = ['{', '{x', '{"a":1,}', '{"a" 1}', '{"a":[1 2]}', '{"a":"b', '{"a":\n  tru}', '{"a":01}', '{"a":-}', '{"a":1.}', '{"a":1e}', '{"a":"\\q"}', '{"a":"\t"}', '{"é🎉":}', '{} x', '{"a":1}}', `{"long":"${'x'.repeat(40)}",}`, '', 'no'].map((raw) => {
  try { JSON.parse(raw) } catch (error) { return { raw, node: error.message } }
  throw new Error(`not malformed: ${raw}`)
})

// Reports and quality items.
const reports = [], qualities = []
const hex = 'a'.repeat(64)
const run = { state: 'red', reason: null }
const repro = { file: 't/x', title: 't', input: 'i', writer: 'w:1', artifact: 'outward-repro-2.bin', sha256: hex, initial: run }
const turn = 'lane.reviewer.2'
const checks = [
  { verdict: 'refuted', turnId: turn, citation: 'a:1', evidence: 'e' },
  { verdict: 'reproduced', turnId: turn, evidence: 'e', repro },
  { verdict: 'reproduced', turnId: turn, evidence: 'e', repro: { ...repro, rerun: { state: 'green', reason: null, tree: hex } } },
  { verdict: 'unverified', reason: 'over-limit' },
  { verdict: 'unverified', turnId: turn, reason: 'setup-failed', detail: 'it broke' },
  { verdict: 'unverified', turnId: turn, reason: 'test-passed', evidence: 'e', repro: { ...repro, initial: { state: 'green', reason: null } } },
  { verdict: 'unverified', turnId: turn, reason: 'setup-failed', detail: 'd', evidence: 'e', repro: { ...repro, initial: { state: null, reason: 'setup-failed', detail: 'd' } } },
  { answer: 'left', turnId: 'l.builder.1', reason: 'no-writer', citation: 'a:1' },
  { answer: 'untested', turnId: 'l.builder.1', reason: 'r', writer: 'a:1' },
  { answer: 'fixed', turnId: 'l.builder.1', repro: { file: 't/x', title: 't', input: 'i', writer: 'w:1', artifact: 'outward-repro-1-2.bin', sha256: hex, tree: hex, base: 'b'.repeat(40), initial: run, rerun: run } },
  { answer: 'fixed', turnId: 'l.builder.1', repro: { file: 't/x', title: 't', input: 'i', writer: 'w:1', artifact: 'outward-repro-1-2.bin', sha256: hex, initial: { state: null, reason: 'pre-fix-tree-unknown' } } },
]
const whole = { items: [item, { ...item, kind: 'docs' }], reason: null, docsIds: ['outward-doc-1'], checks: [checks[0]] }
const seeds = [whole, { items: null, reason: 'turn-failed', docsIds: [] }, { items: [item], reason: null, docsIds: [], dropped: { count: 1, reasons: ['kind is not supported'] } }, { items: [item], reason: null, docsIds: [], checksUnreadable: true }, ...checks.map((check) => ({ items: [item], reason: null, docsIds: [], checks: [check] })), { items: [item, item], reason: null, docsIds: [], checks: [checks[0], checks[0]] }, { items: Array(6).fill(item), reason: null, docsIds: [], checks: Array.from({ length: 6 }, (_, i) => ({ ...checks[0], turnId: `l.reviewer.${i + 1}` })) }, { items: [item, item], reason: null, docsIds: [], checks: [checks[7], checks[3]] }, { items: [item, { ...item, kind: 'docs' }, { ...item, kind: 'docs' }], reason: null, docsIds: ['outward-doc-1', 'outward-doc-1'] }]
const report = (raw) => reports.push({ raw, node: protocols.validOutwardReport(JSON.parse(raw)) })
for (const seed of seeds) {
  report(JSON.stringify(seed))
  for (const path of places(seed)) {
    for (const value of [undefined, null, '', 'x', 'green', 'y'.repeat(161), [hex]]) report(JSON.stringify(edit(seed, path, (at, key) => { at[key] = value })) ?? 'null')
    report(JSON.stringify(edit(seed, path, (at, key) => { if (Array.isArray(at)) at.push(at[key]); else at[`${key}_extra`] = 1 })))
    report(JSON.stringify(edit(seed, path, (at, key) => { at[key] = '@@raw@@' })).replace(MARK, '1e400'))
  }
}
for (const raw of ['null', '[]', '{}']) report(raw)
// A one-item list where a string goes, a doubled role in a turn ID and U+FDD0 in a capped detail.
const checked = (check) => JSON.stringify({ items: [item], reason: null, docsIds: [], checks: [check] })
report(checked({ ...checks[2], repro: { ...repro, rerun: { state: 'green', reason: null, tree: [hex] } } }))
report(checked({ ...checks[9], repro: { ...checks[9].repro, artifact: ['outward-repro-1-2.bin'], sha256: [hex], tree: [hex], base: [hex] } }))
report(checked({ ...checks[7], turnId: 'l.builder.builder.1' }))
report(checked({ verdict: 'unverified', reason: 'setup-failed', detail: `@@${'x'.repeat(160)}` }).replace('@@', '\\ufdd0'))
for (const seed of [DETAILS.reviewer.quality[0], { id: 'Q', class: 'shape', location: 'l', summary: 's', better: 'b' }]) {
  for (const key of [...Object.keys(seed), 'existing', 'extra']) for (const value of [undefined, null, 1, '', ' ', 'shape', 'reuse', 'x', 'a:1', 'a:0']) {
    const raw = JSON.stringify({ ...seed, [key]: value })
    qualities.push({ raw, node: protocols.validQualityItem(JSON.parse(raw)) })
  }
}

const sections = []
const bodies = ['', '## A\nx\n## B\ny', '# A\n## A\nfirst\n## A\nsecond\n', '```\n## A\n```\n## A\r\nb\r\n~~~~\n## B\n~~~\n~~~~\n## B\nlast', '   ## A  \n### deeper\n\n', '    ## A\n#A\n## A']
for (const body of bodies) for (const heading of ['## A', '## B', '# A', '## C']) sections.push({ body, heading, node: protocols.markdownSection(body, heading) })

const merged = new Map()
const merges = []
for (const [role, items] of [['reviewer', [{ class: 'reuse', location: 'a:1', id: '1' }, { class: 'shape', location: 'a:1', id: '2' }]], ['tech-lead', [{ class: 'reuse', location: 'a:1', id: '3' }]]]) {
  protocols.mergeQuality(merged, role, items)
  merges.push({ role, items, node: JSON.stringify([...merged.values()]) })
}

// Memory: the same files on disk for Node, as observations for Blood.
const memories = []
const observe = (path) => {
  let stat
  try { stat = statSync(path) } catch { return null }
  return { path, kind: stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other', size: stat.size, text: stat.isFile() ? readFileSync(path, 'utf8') : null }
}
let count = 0
function memory(files, budgets, outside = []) {
  const dir = join(scratch, `memory-${count++}`, 'm')
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) if (text === null) mkdirSync(join(dir, name), { recursive: true }); else put(join(dir, name), text)
  const world = [dir, ...[...Object.keys(files), ...outside].map((name) => join(dir, name))].map(observe).filter(Boolean)
  for (const budgetBytes of budgets) {
    const extract = openMemory({ dir, budgetBytes }).context({})
    memories.push({ dir, world, budget: budgetBytes === Infinity ? null : budgetBytes, node: JSON.stringify(extract), section: renderSection(extract) })
  }
}
memory({}, [8000])
memory({ 'MEMORY.md': 'just prose, no markdown links\n' }, [8000, 3, 0])
memory({ 'MEMORY.md': '- [Gone](gone.md)\n- [Dir](subdir)\n- [Kept](kept.md)\n- [Kept](./kept.md)\n- [Self](MEMORY.md)\n', subdir: null, 'kept.md': 'kept body é漢🎉\n' }, [8000])
memory({ 'MEMORY.md': `[P](../secret.md) [A](${join(scratch, 'abs.md')}) [Root](.) [a](a.md) [multi\nline](sub/b.md) [sp](a b) [e]()` + ' [u](é.md)', 'a.md': 'é'.repeat(40), 'sub/b.md': 'b'.repeat(200), 'é.md': 'z' }, [Infinity, 8000, 400, 300, 250, 100, 10])
memory({ 'MEMORY.md': null }, [8000])

const loads = []
const lists = [[], ['crew/guidelines/review-do-not-flag.md'], ['crew/guidelines/review-do-not-flag.md', 'package.json'], ['crew/guidelines/review-do-not-flag.md', '.git'], ['package.json']]
lists.forEach((files, i) => {
  for (const bundled of [true, false]) {
    const root = join(scratch, `g${i}-${bundled}`)
    const cwd = join(root, 'deep', 'er')
    mkdirSync(cwd, { recursive: true })
    for (const name of files) put(join(root, name), `${name} of ${i}\n`)
    const list = join(root, 'bundled.md')
    if (bundled) put(list, 'bundled\n')
    const world = [...files, 'bundled.md'].map((name) => observe(join(root, name))).filter(Boolean)
    const got = loadGuidelines(cwd, { bundled: list })
    loads.push({ cwd, bundled: list, world, text: got.text, source: got.source })
  }
})

writeFileSync(join(scratch, 'oracle.json'), JSON.stringify({ prompts, envelopes, malformed, reports, qualities, sections, merges, memories, loads }))

