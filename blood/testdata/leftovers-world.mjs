// Writes the synthetic checkout, lane archive and `gh` stub `leftovers_tests.blood` compares on:
//   node leftovers-world.mjs <empty folder>
// Every lane is invented. The `gh` stub answers from the PR number and never reaches the network.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const home = process.argv[2]
const NOW = Date.UTC(2026, 11, 29, 12), DAY = 86400_000
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

const repo = join(home, 'repo')
mkdirSync(repo, { recursive: true })
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim()
git('init', '-q', '-b', 'main')
git('remote', 'add', 'origin', 'https://github.com/O/R.git')
write(join(repo, 'a.txt'), 'a\n'); write(join(repo, 'b.txt'), 'b\n')
git('add', '.'); git('commit', '-qm', 'one')
const head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}')
write(join(repo, 'b.txt'), 'changed\n'); git('commit', '-qam', 'two')
git('update-ref', 'refs/remotes/origin/main', 'HEAD')
git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')

write(join(home, 'bin/gh'), `#!/bin/sh
echo "$*" >> '${home}/gh.log'
case "$3" in
  */pull/90) echo '{"state":"CLOSED"}' ;;
  */pull/91) echo '{"state":"OPEN"}' ;;
  */pull/92) echo '{"state":"DRAFT"}' ;;
  */pull/93) echo 'no' >&2; exit 1 ;;
  */pull/94) echo 'oops' ;;
  */pull/95) ;;
  *) echo '{"state":"MERGED","headRefOid":"${head}"}' ;;
esac
`)
chmodSync(join(home, 'bin/gh'), 0o755)

const archive = join(home, '.crew-journal-archive')
const url = (n) => `https://github.com/o/r/pull/${n}`
const pr = (n, more = {}) => ({ event: 'pr', stage: 'publish', at: NOW - DAY - n, pr: { url: url(n), number: n }, ...more })
// `receipt` is `true` for a merged receipt, or the fields that differ from one.
function lane(name, rows, { n, receipt, tier, holder = `dt-${name}`, inner = name, text } = {}) {
  const dir = join(archive, holder, inner)
  mkdirSync(join(dir, 'task'), { recursive: true })
  if (rows) write(join(dir, 'task/journal.jsonl'), rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n')
  if (text !== undefined) write(join(dir, 'task/closeout-mode.json'), text)
  else if (receipt) write(join(dir, 'task/closeout-mode.json'), JSON.stringify({ lane: name, destination: dir, mode: 'merged', pr: url(n), headRefOid: head, ...receipt }))
  if (tier) write(join(dir, 'task/lean.json'), JSON.stringify({ id: name, tier }))
  return dir
}
const merged = (name, n, rows, more = {}) => lane(name, rows, { n, receipt: true, ...more })

const finding = (id, severity, location = 'a.txt:1', summary = `point ${id}`) => ({ id, severity, location, summary })
const review = (findings, { role = 'reviewer', verdict = 'pass', closed = [] } = {}) => [
  { event: 'stage-start', stage: role === 'reviewer' ? 'review' : 'second-review' },
  { event: 'stage-end', stage: role === 'reviewer' ? 'review' : 'second-review', outcome: { envelope: { status: 'done', details: { verdict, findings, closed } } } },
  { event: 'verdict', status: 'reviewed', role, verdict, findings },
]

// A verdict row with no review.
const verdict = (status) => ({ event: 'verdict', status })

// Review findings, both severities, history of three kinds, a tied time and the terminal filter.
merged('alpha', 1, [
  { event: 'roster', tier: 'mechanical' },
  ...review([finding('one', 'should-fix'), finding('two', 'consider', './b.txt:2-3', 'tab\there\u001b[31m \u2028 é'), finding('gone', 'should-fix', 'nope.txt:1'), finding('bad', 'should-fix', '../x:1'), finding('shut', 'should-fix'), finding('must', 'must-fix')], { verdict: 'changes-needed' }),
  ...review([finding('seat', 'should-fix', 'b.txt:1:4')], { role: 'tech-lead' }),
  ...review([], { closed: [{ id: 'shut', evidence: 'done' }] }),
  { event: 'commit', openFixes: { turns: 3, boundEnded: true } },
  { event: 'stage-end', stage: 'publish', outcome: { status: 'green', head, pr: { url: url(1), number: 1 } } },
  pr(1, { at: NOW - DAY }),
])
// Published with the repository's form, which its `pr` row holds beside the report.
const formed = { at: NOW - DAY, body: 'report', prForm: { lane: 'beta', title: 'Form title', text: 'the form' }, owned: true, formShown: true, reportComment: 'confirmed' }
merged('beta', 2, [...review([finding('tie', 'should-fix')]), pr(2, formed)], { tier: 'mechanical' })

// Hand finished, with no, one, two and a lone tech-lead review.
const hand = (n) => pr(n, { actor: 'operator', handFinished: true, head })
merged('hand-none', 3, [hand(3)])
lane('hand-one', [...review([finding('h', 'must-fix')], { verdict: 'changes-needed' }), hand(4)])
merged('hand-two', 5, [...review([finding('h', 'consider')]), ...review([], { role: 'tech-lead' }), hand(5)])
merged('hand-lead', 6, [...review([], { role: 'tech-lead' }), hand(6)])
merged('hand-bad', 7, [{ event: 'verdict', status: 'reviewed', verdict: 'pass' }, hand(7)])

// Outward reviews.
const item = (id, kind = 'reader') => ({ id, kind, location: 'a.txt:1', other: 'b.txt:1', summary: `outward ${id}`, fix: 'fix it' })
function outward(name, items, { dropped, checks, rows = [] } = {}) {
  const id = `${name}.reviewer.1`
  const docsIds = items.filter(({ kind }) => kind === 'docs').map((_, i) => `outward-doc-${i + 1}`)
  const all = dropped ? [...items, { nope: 1 }] : items
  return [{ event: 'envelope', outwardReview: true, role: 'reviewer', counted: false, id, defects: [],
    parsed: { role: 'reviewer', id, status: 'done', summary: 's', details: { items: all } },
    report: { items, reason: null, docsIds, ...(dropped ? { dropped: { count: 1, reasons: ['item must have exactly six nonblank string fields'] } } : {}) } },
  ...(checks ? [{ event: 'stage-end', stage: 'build', outcome: { openFindingsFix: true, outward: { outwardId: id, checks } } }] : []), ...rows]
}
const turnId = 'x.builder.2'
const repro = { file: 't.mjs', title: 't', input: 'i', writer: 'a.txt:1' }
const kept = { ...repro, artifact: 'outward-repro-2-1.bin', sha256: 'a'.repeat(64), tree, base: head }
const red = { state: 'red', reason: null }, green = { state: 'green', reason: null }
const fixed = (more) => ({ answer: 'fixed', turnId, repro: { ...kept, ...more } })
const answers = [
  { answer: 'left', turnId, reason: 'no-writer', citation: 'a.txt:1' },
  { answer: 'untested', turnId, reason: 'too\nhard', writer: 'a.txt:1' },
  { answer: 'fixed', turnId, repro },
  fixed({ initial: green }),
  fixed({ initial: { state: null, reason: 'setup-failed', detail: 'no toolchain' } }),
  fixed({ initial: red }),
]
const rerun = [fixed({ initial: red, rerun: { ...green, tree } }), fixed({ initial: red, rerun: { state: null, reason: 'no-report' } }), fixed({ initial: red, rerun: red }), fixed({ initial: red, rerun: { ...green, tree: 'b'.repeat(40) } })]
merged('out-answers', 10, [...outward('out-answers', [1, 2, 3, 4, 5, 6].map((i) => item(`i${i}`)).concat(item('d', 'docs'), item('e', 'docs')), { checks: answers, dropped: true }),
  ...review([], { closed: [{ id: 'outward-doc-1', evidence: 'docs/x.md' }] }), pr(10)])
const batch = [1, 2, 3, 4].map((i) => item(`r${i}`))
const reran = (name, n, published) => {
  const before = rerun.map(() => fixed({ initial: red }))
  return merged(name, n, [...outward(name, batch, { checks: before, rows: [{ event: 'stage-end', stage: 'outward-rerun', outcome: { outwardId: `${name}.reviewer.1`, checks: rerun } }] }),
    ...published, pr(n, { rebased: true, head })])
}
const reading = (status) => ({ event: 'check', check: 'outward-published-tree', head, result: { status, stdout: `${tree}\n` } })
reran('tree-unread', 11, [])
reran('tree-read', 12, [reading('green')])
reran('tree-failed', 13, [reading('green'), reading('red')])
const issued = (n) => ({ turnId: `x.reviewer.${n}`, evidence: 'seen' })
merged('out-checks', 14, [...outward('out-checks', [1, 2, 3, 4].map((i) => item(`c${i}`))), { event: 'stage-end', stage: 'outward-check', outcome: { outwardId: 'out-checks.reviewer.1', checks: [
  { verdict: 'refuted', ...issued(2), citation: 'a.txt:1' },
  { verdict: 'unverified', reason: 'over-limit' },
  { verdict: 'reproduced', ...issued(3), repro: { ...repro, writer: null, artifact: 'outward-repro-3.bin', sha256: 'a'.repeat(64), initial: red } },
  { verdict: 'reproduced', ...issued(4), repro: { ...repro, artifact: 'outward-repro-4.bin', sha256: 'a'.repeat(64), initial: red } },
] } }, pr(14)])
merged('out-unanswered', 15, [...outward('out-unanswered', [item('u'), item('v', 'docs')]), pr(15)])
merged('out-unreadable', 16, [...outward('out-unreadable', [item('u')], { checks: [] }), pr(16)])
// A checker turn that is not a reviewer's makes the checks unreadable.
merged('out-checker', 21, [...outward('out-checker', [item('u')]), { event: 'stage-end', stage: 'outward-check', outcome: { outwardId: 'out-checker.reviewer.1',
  checks: [{ verdict: 'refuted', turnId: 'out-checker.builder.2', evidence: 'seen', citation: 'a.txt:1' }] } }, pr(21)])
merged('out-refused', 17, [{ event: 'envelope', outwardReview: true, role: 'reviewer', counted: false, report: { items: null, reason: 'turn-failed', docsIds: [] } }, pr(17)])
merged('out-invalid', 18, [{ event: 'envelope', outwardReview: true, role: 'reviewer', report: {} }, pr(18)])
merged('verdict-invalid', 19, [{ event: 'verdict', status: 'reviewed', findings: 'x' }, pr(19)])
merged('finding-invalid', 20, [...review([{ id: 'x', severity: 'should-fix' }]), pr(20)])

// CI repairs after the PR, as closeout's cases push them.
const ci = (name, n, tail) => merged(name, n, [...review([finding('old', 'should-fix')]), pr(n, { awaitingCi: true, head }),
  { event: 'stage-start', stage: 'ci-repair' }, ...review([finding('repair', 'should-fix')]), ...tail])
const push = (status) => ({ event: 'check', check: 'push', result: { status, head } })
ci('ci-green', 30, [push('green'), verdict('done')])
ci('ci-stopped', 31, [push('green'), verdict('stopped')])
ci('ci-failed', 32, [push('green'), ...review([finding('later', 'should-fix')]), push('red'), verdict('stopped')])
ci('ci-twice', 33, [push('green'), ...review([finding('second', 'should-fix')], { closed: [{ id: 'repair', evidence: 'e' }] }), push('green'), verdict('red')])
ci('ci-died', 34, [push('green'), { event: 'stage-start', stage: 'ci' }])
ci('ci-unpushed', 35, [push('red'), verdict('stopped')])

// A publication the operator recorded, and an accepted finish with a legacy body.
merged('repaired', 36, [...review([finding('r', 'should-fix')]), { event: 'stage-end', stage: 'publish', outcome: { status: 'green', head, pr: { url: url(36), number: 36 } } },
  pr(36, { actor: 'operator', stage: 'operator' })])
const body = '## Summary\nPurpose: x\n## Verification\nok\n## Open points\n- should-fix: point kept (a.txt:1)\n'
merged('finished', 37, [{ event: 'stage-start', stage: 'build' }, ...review([finding('imported', 'should-fix')], { role: 'tech-lead', verdict: 'changes-needed' }),
  ...review([finding('kept', 'should-fix'), finding('blocker', 'must-fix')], { verdict: 'changes-needed' }),
  // Re-reported as consider: a finish carry keeps the should-fix.
  ...review([finding('kept', 'consider')]), verdict('stopped'),
  { event: 'commit', openFixes: { turns: 1, boundEnded: false } }, ...review([], { closed: [{ id: 'imported', evidence: 'e' }] }),
  { event: 'finish-ready', head, body }, pr(37), { event: 'finish-decision', choice: 'accept' }])
// Two tech-lead imports: one stays open, one the reviewer closed, which only a body from before #2810 confirms.
merged('finished-lead', 38, [{ event: 'stage-start', stage: 'build' }, ...review([finding('held', 'should-fix'), finding('imported', 'should-fix')], { role: 'tech-lead', verdict: 'changes-needed' }),
  verdict('stopped'), { event: 'commit', openFixes: { turns: 1, boundEnded: false } }, ...review([], { closed: [{ id: 'imported', evidence: 'e' }] }),
  { event: 'finish-ready', head, body: '## Summary\nPurpose: x\n## Verification\nok\n## Open points\n- should-fix: point held (a.txt:1)\n' }, pr(38), { event: 'finish-decision', choice: 'accept' }])

// Tiers that expect an outward review, or cannot be told.
merged('tier-spec', 40, [pr(40)], { tier: 'build' })
merged('tier-roster', 41, [{ event: 'roster', tier: 'judge' }, pr(41)])
merged('tier-raised', 42, [{ event: 'roster', tier: 'mechanical' }, { event: 'tier-raised', to: 'build' }, pr(42)])
merged('tier-unknown', 43, [pr(43)], { tier: 'huge' })

// gh decides where there is no receipt; a discard is skipped unless the operator recorded a PR after it.
for (const n of [90, 91, 92, 93, 94, 95]) lane(`gh-${n}`, [pr(n)])
const discard = { mode: 'discarded', headRefOid: undefined }
lane('discard-plain', [{ event: 'x' }], { receipt: { ...discard, pr: undefined } })
lane('discard-own', [pr(44)], { n: 44, receipt: discard })
lane('discard-hand', [pr(45, { actor: 'operator' })], { receipt: { ...discard, pr: undefined } })

// The window, by the PR row.
merged('edge-low', 50, [pr(50, { at: NOW - 14 * DAY })])
merged('edge-below', 51, [pr(51, { at: NOW - 14 * DAY - 1 })])
merged('edge-now', 52, [pr(52, { at: NOW })])
merged('edge-future', 53, [pr(53, { at: NOW + 1 })])
merged('edge-iso', 54, [pr(54, { at: '2026-12-20T00:00:00' })])
merged('edge-zone', 55, [pr(55, { at: '2026-12-20T00:00:00.5+02:00' })])

// Copies that cannot be read, or belong elsewhere.
lane('none', null)
lane('receipt-only', null, { n: 60, receipt: true })
mkdirSync(join(lane('journal-dir', null), 'task/journal.jsonl'))
write(join(home, 'outside.jsonl'), JSON.stringify(pr(99, { pr: { url: url(99), number: 99 } })) + '\n')
symlinkSync(join(home, 'outside.jsonl'), join(lane('journal-link', null), 'task/journal.jsonl'))
merged('skipped', 61, ['{', pr(61)])
merged('skipped-two', 62, [pr(62), '{', '[]'])
lane('skipped-blind', ['{'])
lane('no-pr', [{ event: 'x' }])
merged('no-pr-receipt', 63, [{ event: 'x' }])
merged('bad-time', 64, [pr(64, { at: 'soon' })])
merged('bad-url', 65, [pr(65, { pr: { url: 'https://github.com/o/../pull/1' } })])
merged('elsewhere', 66, [pr(66, { pr: { url: 'https://github.com/o/other/pull/66', number: 66 } })])
lane('receipt-bad', [pr(67)], { text: '{"lane":"receipt-bad"}' })
lane('receipt-cut', [pr(68)], { text: '' })
lane('receipt-name', [pr(73)], { text: '{x}' })
lane('receipt-string', [pr(74)], { text: '{"lane":"receipt-str' })
lane('receipt-token', [pr(75)], { text: '{"lane":"receipt-token","mode":oops,"destination":"/nowhere"}' })
// The test takes away the search permission on this task folder.
merged('locked', 76, [pr(76)])
lane('receipt-moved', [pr(69)], { n: 69, receipt: { destination: '/elsewhere' } })
lane('receipt-other', [pr(70)], { n: 71, receipt: true })
mkdirSync(join(lane('receipt-dir', [pr(72)]), 'task/closeout-mode.json'))

// Numbered holders, inner siblings, a link to a copy already seen, and a live copy.
merged('many', 80, [pr(80)])
merged('many', 81, [pr(81)], { holder: 'dt-many.archive-2' })
merged('many', 82, [pr(82)], { inner: 'many.archive-1' })
symlinkSync(join(archive, 'dt-many/many'), join(archive, 'dt-many/many.archive-2'))
mkdirSync(join(home, '.crew/dt-live/live/task'), { recursive: true })
mkdirSync(join(archive, 'dt-live'), { recursive: true })
symlinkSync(join(home, '.crew/dt-live/live'), join(archive, 'dt-live/live'))
