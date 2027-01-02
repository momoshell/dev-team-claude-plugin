// Runs Blood's `crew start` on briefs in scratch checkouts with a local remote, a stand-in `gh` and a
// stand-in launched program, and compares exit code, output and every file written with what Node's
// `crew start` did on the same input (recorded/start.json). Only times, PIDs and the world's folder
// name are normalised.
//
//   node testdata/start-world.mjs <built crew> <empty scratch folder>
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recorded } from './recorded-results.mjs'
import { auditScratch, exitOnStop, signalOwned, tidy } from './world-processes.mjs'

const binary = resolve(process.argv[2])
const scratch = realpathSync(process.argv[3])
const repo = fileURLToPath(new URL('../../', import.meta.url))
const pids = []
const want = recorded('start')
process.on('exit', () => auditScratch(scratch))
exitOnStop()

const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const BRIEF = `---
source: issue 7
closes: 7
shape: standard
out_of_scope: the visualizer
---
## Context

- \`src/a.mjs\`
- \`src/\`
- issue 8
`
const ISSUES = {
  7: { body: 'Do the thing.\r\n\r\nTwice.\n', title: ' Do   it ', blockedBy: { nodes: [{ number: 3, title: 'done', state: 'CLOSED' }], totalCount: 1 } },
  8: { body: 'context body\n', title: 'Context issue' },
}

function world(root, { project = {}, issues = ISSUES, record = true } = {}) {
  const w = { root, home: join(root, 'home'), checkout: join(root, 'checkout'), crewHome: join(root, 'crewhome') }
  // The data a start reads; none of the Node crew's code. The seat definitions are the fixed copies the
  // recording was made with.
  cpSync(join(repo, 'crew'), join(w.crewHome, 'crew'), { recursive: true, filter: (from) => !/\.(mjs|ts)$/.test(from) && from !== join(repo, 'crew/agents') })
  cpSync(join(repo, 'blood/testdata/agents'), join(w.crewHome, 'crew/agents'), { recursive: true })
  put(join(w.crewHome, 'bin/crew.mjs'), '') // start only requires the launcher to be there
  put(join(w.crewHome, 'crew/lean.mjs'), `import { readFileSync, writeFileSync } from 'node:fs'
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'))
writeFileSync(spec.taskDir + '/launched.json', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))
console.log('fake loop')
setTimeout(() => {}, 30_000)
`)
  w.env = {
    HOME: w.home, CREW_HOME: w.crewHome,
    PATH: [join(root, 'stubs'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null',
    NODE_TEST_CONTEXT: '1', // neither starter takes a real idle-sleep assertion
  }
  put(join(root, 'issues.json'), JSON.stringify(issues))
  put(join(root, 'stubs/gh'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'issues.json'))}))
if (args[0] === 'run') {
  const sha = args[args.indexOf('--commit') + 1]
  console.log(JSON.stringify([{ workflowName: 'ci', databaseId: 5, attempt: 1, status: 'completed', conclusion: 'failure', url: 'https://github.com/o/r/actions/runs/5', headSha: sha }]))
} else if (issues[args[2]]) console.log(JSON.stringify(issues[args[2]]))
else { console.error('no such issue'); process.exit(1) }
`)
  put(join(root, 'stubs/git'), '#!/bin/sh\ncase "$*" in *"remote get-url origin"*) echo https://github.com/o/r.git ;; *) exec /usr/bin/git "$@" ;; esac\n')
  for (const stub of ['gh', 'git']) chmodSync(join(root, 'stubs', stub), 0o755)
  const git = (at, ...args) => {
    const out = spawnSync('/usr/bin/git', ['-C', at, ...args], { env: w.env, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
  }
  mkdirSync(join(root, 'seed'), { recursive: true })
  git(join(root, 'seed'), 'init', '-q', '-b', 'main')
  put(join(root, 'seed/src/a.mjs'), 'export const a = 1\n')
  git(join(root, 'seed'), 'add', '.')
  git(join(root, 'seed'), 'commit', '-qm', 'seed')
  git(root, 'clone', '-q', '--bare', 'seed', 'origin.git')
  git(root, 'clone', '-q', 'origin.git', 'checkout')
  mkdirSync(join(w.home, '.crew'), { recursive: true })
  if (record) {
    const value = { suite: 'npm test', proof: [], ...project }
    put(join(w.home, '.crew/projects/github.com/o/r/project.json'), JSON.stringify({ ...value, onboarded: { hash: want(`project ${JSON.stringify(value)}`) } }))
  }
  return w
}

const normalise = (w, text) => text
  .replaceAll(w.root, 'W')
  .replaceAll(process.execPath, 'NODEBIN')
  .replace(/\b1[6-9]\d{11}\b/g, 'TIME')
  .replace(/pid=\d+/g, 'pid=PID')
  .replace(/"pid":\d+/g, '"pid":PID')
  .replace(/"ticks":"\d+"/g, '"ticks":"T"')
  .replace(/^\d+ TIME( linux=[^:\n]+:\d+)?$/gm, (_, linux) => `PID TIME${linux ? ' linux=BOOT:T' : ''}`)

// Everything a start can write: the crew folder, and the lane's branches and worktrees.
function written(w) {
  const out = {}
  const walk = (path) => {
    if (!existsSync(path)) return
    const name = normalise(w, path)
    if (lstatSync(path).isDirectory()) {
      out[`${name}/`] = ''
      for (const entry of readdirSync(path).sort()) if (entry !== '.git') walk(join(path, entry))
    } else out[name] = normalise(w, readFileSync(path, 'utf8'))
  }
  walk(join(w.home, '.crew'))
  for (const entry of readdirSync(w.root).sort()) if (entry.startsWith('dt-')) walk(join(w.root, entry))
  out.branches = spawnSync('/usr/bin/git', ['-C', w.checkout, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' }).stdout
  return out
}

const command = (args) => [binary, ['start', ...args]]

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function launched(w, stdout) {
  const lane = /crew start: lane=(\S+) /.exec(stdout)?.[1]
  if (!lane) return
  const task = join(w.home, '.crew', `dt-${lane}`, lane, 'task')
  pids.push(Number(readFileSync(join(task, 'run.pid'), 'utf8').split(' ')[0]))
  const log = join(w.home, '.crew/briefs/started', `${lane}.run.log`)
  for (let i = 0; i < 400 && !readFileSync(log, 'utf8').includes('fake loop'); i++) await sleep(25)
}

async function start(w, args) {
  const child = spawn(...command(args), { cwd: w.checkout, env: w.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
  const out = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (chunk) => { out[name] += chunk })
  const status = await new Promise((done, fail) => child.on('error', fail).on('close', done))
  await launched(w, out.stdout)
  return { status, stdout: normalise(w, out.stdout), stderr: normalise(w, out.stderr) }
}

const cases = []
// `steps` are [args, expected status, stderr or stdout pattern]; both worlds take them in order.
const same = (...args) => cases.push(args)

async function compare(at, name, options, steps, prepare = () => {}) {
  const w = world(join(scratch, `${at}`, 'b'), options)
  put(join(w.root, 'b1.md'), options.brief ?? BRIEF)
  put(join(w.root, 'b2.md'), options.brief ?? BRIEF)
  prepare(w)
  const node = want(name)
  assert.equal(node.length, steps.length, `${name}: recorded steps`)
  for (const [i, [args, status, pattern]] of steps.entries()) {
    const got = await start(w, args.map((a) => a.replace('W/', `${w.root}/`)))
    const { files, ...answer } = node[i]
    assert.equal(got.status, status, `${name}: ${got.stderr}`)
    assert.match(got.stdout + got.stderr, pattern, name)
    assert.deepEqual(got, answer, name)
    assert.deepEqual(written(w), files, `${name}: files`)
  }
}

const go = ['W/b1.md']
const brief = (from, to) => ({ brief: BRIEF.replace(from, to) })
try {
  same('usage', {}, [[[], 2, /usage/], [['W/b1.md', '--checkout'], 2, /usage/], [['--bogus', 'W/b1.md'], 2, /usage/]])
  same('lane name', {}, [[['W/B_1.md'], 1, /is not a lane name/]])
  same('byte order mark', { brief: `\uFEFF${BRIEF}` }, [[go, 0, /lane=b1/]])
  same('defects', brief('shape: standard', 'shape: odd'), [[go, 1, /not a P1 brief/]])
  same('finish', brief('shape: standard', 'shape: finish'), [[go, 1, /shape finish|not a P1 brief/]])
  same('not a checkout', {}, [[['W/b1.md', '--checkout', 'W/home'], 1, /./]])
  same('not onboarded', { record: false }, [[go, 1, /not-onboarded/]])
  same('stale record', {}, [[go, 1, /onboarding-stale/]], (w) => put(join(w.home, '.crew/projects/github.com/o/r/project.json'), '{"suite":"npm test","proof":[],"onboarded":{"hash":"0"}}'))
  same('launch', {}, [[go, 0, /lane=b1/], [go, 1, /already exists/]])
  same('launch with cap, setup, roster and ask', {
    project: { maxActiveLanes: 1, worktreeSetup: 'true', builderChecks: ['npm run x'] },
  }, [[go, 0, /worktree setup green[\s\S]*lane=b1/], [['W/b2.md'], 1, /max-active-lanes/]],
  (w) => put(join(w.home, '.crew/agents.json'), '{"builder":{"wait_s":11}}'))
  const asked = { brief: BRIEF.replace('source: issue 7\ncloses: 7', 'source: operator request\ncloses: null').replace('## Context', '## The ask\n\n> do it now\n\n## Context') }
  same('ask unmeasured', asked, [[go, 0, /ask provenance unmeasured[\s\S]*lane=b1/]])
  same('ask fabricated', asked, [[go, 1, /did not type/]], (w) => put(join(w.home, '.claude/projects/p/s.jsonl'),
    `${JSON.stringify({ type: 'user', promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: 'something else' } })}\n`))
  same('bad override', {}, [[go, 1, /cannot resolve roster/]], (w) => put(join(w.home, '.crew/agents.json'), '{"ghost":{}}'))
  same('dirty setup', { project: { worktreeSetup: 'touch left.txt' } }, [[go, 1, /changed or untracked/]])
  same('a refused setup frees the slot', { project: { maxActiveLanes: 1, worktreeSetup: 'touch left.txt' } }, [[go, 1, /changed or untracked/], [['W/b2.md'], 1, /changed or untracked/]])
  same('missing path', brief('src/a.mjs', 'src/gone.mjs'), [[go, 1, /could not verify/]])
  same('blocked', { issues: { ...ISSUES, 7: { ...ISSUES[7], blockedBy: { nodes: [{ number: 3, title: 'first', state: 'OPEN' }], totalCount: 1 } } } }, [[go, 1, /blocked by open issues/]])
  same('unreadable issue', { issues: {} }, [[go, 1, /cannot read the body/]])
  same('empty body', { issues: { ...ISSUES, 7: { ...ISSUES[7], body: '--' } } }, [[go, 1, /empty body/]])
  same('red base', { project: { suiteGate: 'ci' } }, [[go, 1, /base-red|suiteGate/], [['W/b1.md', '--allow-red-base'], 0, /lane=b1|suiteGate/]])
  same('settings', {}, [[go, 1, /suiteLock must be a boolean/]], (w) => put(join(w.home, '.crew/settings.json'), '{"suiteLock":1}'))

  for (const [i, raw] of ['{', '[]', '{"ghost":{}}', '{"planner":{"writes":"repo"}}', '{"planner":{"skills":[]}}', '{"planner":{"effort":"invalid"}}',
    '{"planner":{"tiers":{"build":{"writes":"repo"}}}}', '{"planner":{"tiers":{"unknown":null}}}', '{"builder":{"tiers":{"judge":null}}}',
    '{"planner":{"advisor":{"agent":"pi","model":"local/other","effort":"low"}}}'].entries()) {
    same(`override ${i}`, {}, [[go, 1, /cannot resolve roster/]], (w) => put(join(w.home, '.crew/projects/github.com/o/r/agents.json'), raw))
  }
  same('tier overrides', {}, [[go, 0, /lane=b1/]], (w) => {
    put(join(w.home, '.crew/agents.json'), '{"builder":{"wait_s":11,"tiers":{"judge":{"wait_s":19}}},"lead":{"wait_s":23}}')
    put(join(w.home, '.crew/projects/github.com/o/r/agents.json'), '{"lead":{"wait_s":29}}')
  })
  same('policies', { project: { verificationBoundary: { policy: 'drill', note: 'n' }, baseGaps: { policy: 'build' }, suiteSlots: 2, suiteTimeoutMs: 5000, protectedPaths: ['a'] } },
    [[go, 0, /lane=b1/]], (w) => put(join(w.home, '.crew/settings.json'), '{"suiteLock":true,"suiteGate":"lane"}'))
  same('bad policy', { project: { baseGaps: { policy: 'drill' } } }, [[go, 1, /baseGaps/]])
  same('mechanical', brief('shape: standard', 'mechanical: true\nshape: standard'), [[go, 0, /tier=mechanical/]])
  same('generated and wave', brief('shape: standard', 'generated: [src/a.mjs]\nregenerate: npm run gen\nwave: w1\nshape: standard'), [[go, 0, /lane=b1/]])
  same('red setup', { project: { worktreeSetup: 'false' } }, [[go, 0, /worktree setup red[\s\S]*lane=b1/]])
  same('unrunnable setup', { project: { worktreeSetup: 'no-such-program {projectDir}' } }, [[go, 0, /worktree setup unmeasured[\s\S]*lane=b1/]])

  const define = (w, role, change) => {
    const path = join(w.crewHome, 'crew/agents', `${role}.md`)
    put(path, change(readFileSync(path, 'utf8')))
  }
  same('rounds', {}, [[go, 0, /lane=b1/]], (w) => define(w, 'builder', (t) => t.replace('role: builder\n', 'role: builder\nrounds: 1\n')))
  same('empty definition', {}, [[go, 1, /cannot resolve the agent definitions/]], (w) => define(w, 'planner', () => ''))
  same('bad effort and name', {}, [[go, 1, /cannot resolve the agent definitions/]], (w) => {
    define(w, 'builder', (t) => t.replace('effort: high', 'effort: extreme'))
    define(w, 'reviewer', (t) => t.replace('name: reviewer', 'name: planner'))
  })
  same('missing definition', {}, [[go, 1, /tech-lead|agent definitions/]], (w) => rmSync(join(w.crewHome, 'crew/agents/tech-lead.md')))
  same('ask queued', asked, [[go, 0, /lane=b1/]], (w) => put(join(w.home, '.claude/projects/p/s.jsonl'),
    `${JSON.stringify({ type: 'user', promptSource: 'queued', origin: { kind: 'human' }, message: { role: 'user', content: ' do  it now ' } })}\n`))
  same('no origin HEAD', {}, [[go, 1, /cannot read origin\/HEAD/]], (w) => rmSync(join(w.checkout, '.git/refs/remotes/origin/HEAD')))
  same('fetch fails', {}, [[go, 1, /cannot fetch main from origin/]], (w) => rmSync(join(w.root, 'origin.git'), { recursive: true }))

  let next = 0
  // Every started comparison ends before a failure is raised, so none is still starting processes.
  const drained = await Promise.allSettled(Array.from({ length: 4 }, async () => { while (next < cases.length) { const at = next++; await compare(at, ...cases[at]) } }))
  const failed = drained.flatMap((one) => one.status === 'rejected' ? [one.reason] : [])
  if (failed.length) throw new AggregateError(failed, 'start comparisons failed')

  // A started lane holds the only slot against the next start.
  const held = world(join(scratch, 'held'), { project: { maxActiveLanes: 1 } })
  for (const lane of ['b1', 'b2']) put(join(held.root, `${lane}.md`), BRIEF)
  assert.equal((await start(held, [join(held.root, 'b1.md')])).status, 0)
  assert.match((await start(held, [join(held.root, 'b2.md')])).stderr, /max-active-lanes/)

  // Two starts at the same moment and one slot: the count and the reservation are one step.
  for (let i = 0; i < 3; i++) {
    const w = world(join(scratch, `race-${i}`), { project: { maxActiveLanes: 1 } })
    for (const lane of ['b1', 'b2']) put(join(w.root, `${lane}.md`), BRIEF)
    const both = await Promise.all([1, 2].map((n) => start(w, [join(w.root, `b${n}.md`)])))
    assert.deepEqual(both.map((r) => r.status).sort(), [0, 1], `race ${i}: ${both.map((r) => r.stderr)}`)
    assert.match(both.find((r) => r.status === 1).stderr, /max-active-lanes/, `race ${i}`)
  }

  // While one start is held inside the admission lock, a second waits and reserves nothing.
  const w = world(join(scratch, 'lock'), { project: { maxActiveLanes: 1 } })
  for (const lane of ['b1', 'b2']) put(join(w.root, `${lane}.md`), BRIEF)
  const inside = join(w.root, 'inside'), release = join(w.root, 'release')
  put(join(w.root, 'stubs/git'), `#!/bin/sh
case "$*" in
  *"remote get-url origin"*) echo https://github.com/o/r.git ;;
  *symbolic-ref*) if [ -n "$HOLD" ]; then : > "${inside}"; while [ ! -e "${release}" ]; do sleep 0.05; done; fi; exec /usr/bin/git "$@" ;;
  *) exec /usr/bin/git "$@" ;;
esac
`)
  const first = start({ ...w, env: { ...w.env, HOLD: '1' } }, [join(w.root, 'b1.md')])
  let second
  try {
    for (let i = 0; i < 400 && !existsSync(inside); i++) await sleep(25)
    assert.ok(existsSync(inside), 'the first start never took the lock')
    let done = false
    second = start(w, [join(w.root, 'b2.md')]).finally(() => { done = true })
    await sleep(1500)
    assert.equal(done, false, 'the second start did not wait')
    assert.equal(existsSync(join(w.home, '.crew/dt-b2')), false, 'reserved without the lock')
  } finally {
    put(release, '')
  }
  assert.equal((await first).status, 0)
  assert.match((await second).stderr, /max-active-lanes/)

  // With the flag the lane launched is this executable's own `lean`, not Node's loop.
  const flagged = world(join(scratch, 'flagged'))
  flagged.env = { ...flagged.env, CREW_BLOOD_LOOP: '1' }
  put(join(flagged.root, 'b1.md'), BRIEF)
  const started = spawnSync(...command([join(flagged.root, 'b1.md')]), { cwd: flagged.checkout, env: flagged.env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(started.status, 0, started.stderr)
  const lane = /crew start: lane=(\S+) /.exec(started.stdout)[1]
  pids.push(Number(readFileSync(join(flagged.home, '.crew', `dt-${lane}`, lane, 'task', 'run.pid'), 'utf8').split(' ')[0]))
  const runLog = () => readFileSync(join(flagged.home, '.crew/briefs/started', `${lane}.run.log`), 'utf8')
  for (let i = 0; i < 400 && !/loop-result|crew lean:/.test(runLog()); i++) await sleep(25)
  assert.match(runLog(), /loop-result|crew lean:/)
  assert.doesNotMatch(runLog(), /fake loop/)
} finally {
  tidy(() => signalOwned(scratch, pids, 'SIGTERM'))
}
