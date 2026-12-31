import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { deserialize, serialize } from 'node:v8'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { projectHash } from './onboard.mjs'
import { admitLane } from './active-lanes.mjs'
import { readOnlyCommandResult } from './acp-permission.mjs'
import { git as repoGit, gitResult, scratchDir, treeDigest } from '../test/helpers.mjs'
import { decideFinish, FinishRefusal, finishLane, main as finishMain, publishedOpenFindings } from './finish.mjs'
import { recordPr } from './record-pr.mjs'
import { LOOP_REASONS, runLoop } from './loop.mjs'
import { promptFor } from './lean.mjs'
import { mergeReviewFindings, passedRerun } from './lane-core.mjs'
import { main as lanes } from './lanes.mjs'
import { showLane } from './show.mjs'
import { resolveAgents } from './agents.mjs'
import { composeLanePrBody, DIRTY_PATHS_MAX, openPullRequest, runSuite, updateRepublishedBody } from './checks.mjs'
import { prepareBaseProof, proveTests } from './proof.mjs'

const PR = { number: 73, url: 'https://example.test/pr/73', state: 'OPEN', headRefName: 'lane', baseRefName: 'main' }
const finding = { id: 'R1', severity: 'must-fix', location: 'lib.mjs:1', summary: 'Fix the defect', trigger: 'bad input' }
const green = () => ({ status: 'green', reason: null, code: 0, signal: null, stdout: '', stderr: '', timedOut: false })
const MUTATION = { check: 'A1', file: 'lib.mjs', find: 'old', replace: 'new' }
const fakeCheckpoint = { checkpoint: null, checkpointReason: 'virtual worktree' }

test('non-green proof checks name their full captured output artifact (#2410)', async () => {
  const taskDir = scratchDir('loop-proof-output-')
  const proofTimeoutMs = 5_000
  for (const mode of ['repair', 'rebase', 'unmeasured', 'all-timeout']) {
    const allTimeout = mode === 'all-timeout'
    const rows = allTimeout ? [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'timeout',
      base: { state: null, reason: 'timeout' }, build: { state: null, reason: 'not-run' } }] : []
    const failed = { status: mode === 'unmeasured' ? 'unmeasured' : 'red', reason: mode === 'unmeasured' ? 'timeout' : 'proof-unproven', rows,
      stdout: `proof first stdout ${mode}\n${'x'.repeat(5000)}`, stderr: `proof first stderr ${mode}\n${'e'.repeat(5000)}` }
    const proven = { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }
    const options = { spec: { taskDir, ...(allTimeout ? { proofTimeoutMs } : {}), ...(mode === 'rebase' ? { tier: 'mechanical' } : {}) }, proof: mode === 'repair' ? answers(failed, failed, proven) : mode === 'rebase' ? answers(proven, failed) : failed,
      deps: { writeFile: async (...args) => writeFileSync(...args) } }
    const f = mode === 'rebase' ? moved(options) : fakes(options)
    const outcome = await f.go()
    if (allTimeout) assert.deepEqual(outcome, stopped('proof-timeout'))
    const checks = f.rows.filter((r) => r.event === 'check' && r.check === 'proof' && r.result.status !== 'green')
    assert.equal(checks.length, mode === 'repair' || allTimeout ? 2 : 1)
    for (const row of checks) {
      assert.equal(typeof row.outputFile, 'string')
      assert.deepEqual(JSON.parse(readFileSync(join(taskDir, row.outputFile), 'utf8')), { stdout: failed.stdout, stderr: failed.stderr })
    }
    assert.equal(new Set(checks.map((r) => r.outputFile)).size, checks.length)
    if (mode !== 'repair') {
      const stopped = f.rows.findLast((r) => r.event === 'verdict' && r.status === 'stopped')
      assert.equal(stopped.reason, allTimeout ? 'proof-timeout' : failed.reason)
      assert.deepEqual(stopped.observation, checks.at(-1).result)
      if (allTimeout) {
        assert.equal(stopped.observation.status, 'unmeasured')
        assert.deepEqual(stopped.observation.rows, rows)
        assert.equal(checks[0].result.proofTimeoutMs, proofTimeoutMs)
        assert.equal(stopped.observation.proofTimeoutMs, 2 * proofTimeoutMs)
        assert.equal(f.seen.proof.timeoutMs, 2 * proofTimeoutMs)
        assert.deepEqual(f.calls.slice(f.calls.indexOf('proof') + 1).filter((call) => call === 'seat:builder' || call === 'seat:lead'), [])
      }
      for (const stream of ['stdout', 'stderr']) {
        assert.equal(stopped.observation[stream], failed[stream].slice(-4096))
        assert.equal(stopped.observation[`${stream}Bytes`], Buffer.byteLength(failed[stream]))
      }
    }
  }
})

test('failed output writes are reported without changing suite or proof routing (#2410)', async () => {
  for (const check of ['suite', 'proof']) for (const status of ['red', 'unmeasured']) for (const failure of ['sync', 'reject']) {
    const make = () => {
      const failed = { ...green(), status, reason: status === 'unmeasured' ? 'timeout' : check === 'suite' ? 'exit-nonzero' : 'proof-unproven', code: 1, rows: [], stdout: 'diagnostic' }
      return check === 'suite' ? sequenced([failed, green()]) : fakes({ proof: answers(failed, { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }) })
    }
    const baseline = make(), f = make(), write = f.deps.writeFile
    f.deps.writeFile = (path, ...args) => {
      if (!path.includes(`check-${check}-`)) return write(path, ...args)
      const error = Object.assign(new Error('output denied'), { code: 'EACCES' })
      if (failure === 'sync') throw error
      return Promise.reject(error)
    }
    assert.deepEqual(await f.go(), await baseline.go())
    assert.deepEqual(f.calls, baseline.calls)
    assert.deepEqual(f.requests, baseline.requests)
    const row = f.rows.find((r) => r.event === 'check' && r.check === check)
    assert.equal(row.outputFile, null)
    assert.deepEqual(row.outputError, { code: 'EACCES', message: 'output denied' })
    assert.deepEqual(row.result, baseline.rows.find((r) => r.event === 'check' && r.check === check).result)
  }
})

test('suite and proof check rows measure elapsed seconds without failing on bad clocks (#2410)', async () => {
  for (const check of ['suite', 'proof']) for (const status of ['green', 'red', 'unmeasured', 'throw']) for (const clock of ['good', 'throw', 'nan', 'infinite', 'backwards']) {
    let time = 10_000
    const result = { ...green(), status, reason: status === 'green' ? null : status === 'red' ? check === 'suite' ? 'exit-nonzero' : 'proof-unproven' : 'timeout', rows: [] }
    const f = fakes({ [check]: result, ...(status === 'throw' ? { throwCheck: check } : {}), deps: { now: () => {
      if (clock === 'throw') throw new Error('bad clock')
      return clock === 'nan' ? NaN : clock === 'infinite' ? Infinity : time
    } } })
    const key = check === 'suite' ? 'runSuite' : 'proveTests', run = f.deps[key], write = f.deps.writeFile
    f.deps[key] = async (input) => { try { return await run(input) } finally { time += clock === 'backwards' ? -2500 : 2500 } }
    f.deps.writeFile = async (...args) => { time += 50_000; return write(...args) }
    await f.go()
    const row = f.rows.find((r) => r.event === 'check' && r.check === check)
    assert.ok(row, `${check} ${status} ${clock}`)
    assert.equal(row.seconds, clock === 'good' ? 2.5 : null)
    if (clock === 'good') assert.equal(Object.hasOwn(row, 'secondsReason'), false)
    else assert.equal(row.secondsReason, 'clock-unmeasured')
    assert.equal(row.result.status, status === 'throw' ? 'unmeasured' : status)
  }
})

// MUTATION: stop instead of bouncing an accept with no envelope.
test('a lead accept on a spent bound with nothing to accept is a bounce to that seat (b1487)', async () => {
  const A = 'a'.repeat(40), C = 'c'.repeat(40)
  const f = sequenced([green(), redRun(), green()], { bounds: { reviewer: 1 }, lead: 'accept',
    checkedTree: () => ({ ...green(), stdout: String(f.calls.filter((c) => c === 'seat:builder' || c === 'uncommit').length).repeat(40) }),
    rebase: answers({ ...MOVED, head: A }, { ...MOVED, onto: O }, { ...MOVED, head: C }),
    commit: answers({ status: 'green', reason: null, head: A, files: ['lib.mjs'] }, { status: 'green', reason: null, head: C, files: ['lib.mjs'] }) })
  assert.equal((await f.go()).status, 'done')
  assert.deepEqual(f.requests.map((r) => r.role), ['planner', 'builder', 'reviewer', 'reviewer', 'builder', 'lead', 'reviewer'])
  assert.deepEqual(f.requests.find((r) => r.role === 'lead').feedback[0].reason, 'round-bound')
  assert.ok(f.seen.publish)
})

// Every effect is a recorded call; nothing touches a model, git, gh, the network or the disk.
// A seat "returns" by writing its envelope into a virtual file the loop then reads back.
function fakes(options = {}) {
  const calls = [], rows = [], requests = [], tiers = [], seen = {}, returns = new Map(), writes = new Map()
  let reviewTurns = 0, secondTurns = 0, reviewReads = 0, outwardHeadPending = false, baseOid = 'c'.repeat(40)
  let checkoutHead = 'a'.repeat(40), commitParent
  const discardArgs = []
  const spec = {
    id: 'lane', cwd: '/virtual/checkout', taskDir: '/virtual/task', tier: 'build', shape: 'standard', brief: '## The ask\nBuild the lane.',
    source: 'issue 12', branch: 'lane', base: 'main', closes: [12],
    suite: { command: 'node', args: ['--test', 'lane.test.mjs'] }, ...options.spec,
  }
  const envelope = (request) => ({
    role: request.role, id: request.id, status: 'done', summary: 'fixture',
    details: request.role === 'planner' ? { subject: 'fix(crew): planned lane', plan_path: join(spec.taskDir, 'plan.md'), tests: [{ file: 'lib.test.mjs', title: 'works' }], files_in_scope: ['lib.mjs'] }
      : request.role === 'builder' ? { summary: 'built', tests: [{ file: 'lib.test.mjs', title: 'works' }] }
      : request.role === 'lead' ? { decision: options.lead ?? 'escalate', ...((options.lead ?? 'escalate') === 'escalate' ? { question: 'Which way should the lane go?' } : options.lead === 'bounce' ? { target: options.target ?? 'builder' } : {}) }
      : (() => {
          const second = request.role === 'tech-lead'
          const turns = second ? ++secondTurns : ++reviewTurns
          const changes = turns <= (second ? options.secondReview ?? 0 : options.review ?? 0)
          const current = second ? { ...finding, id: 'T1' } : finding
          return { verdict: changes ? 'changes-needed' : 'pass', findings: changes ? [current] : [], quality: [], requirements: [{ requirement: 'build', status: 'met', evidence: 'read' }], failure_modes: [], coverage: { read: ['lib.mjs'], complete: true }, closed: request.feedback.filter((f) => f.id && !(changes && f.id === current.id)).map((f) => ({ id: f.id, evidence: 'fixed' })) }
        })(),
  })
  const measured = (name, result) => async (input) => {
    calls.push(name); seen[name] = structuredClone(input)
    if (options.throwCheck === name) throw Object.assign(new Error('denied'), { code: 'EPERM' })
    return typeof result === 'function' ? result(input) : structuredClone(result)
  }
  const resetOrClean = async (name, result, input) => {
    discardArgs.push(input.args)
    const outcome = await measured(name, result)(input)
    if (outcome.status === 'green' && input.args[0] === 'reset') {
      const target = input.args.at(-1)
      checkoutHead = target.endsWith('^') ? commitParent : target
    }
    return outcome
  }
  const deps = {
    resolveAgents: (tier) => { tiers.push(tier); if (tier === 'judge' && options.throwJudge) throw new Error('judge unavailable'); const roles = ['planner', 'builder', 'reviewer', 'lead', ...(tier === 'judge' ? ['tech-lead'] : [])].filter((role) => !(spec.tier === 'mechanical' && tier !== 'mechanical' ? [] : options.unseated ?? []).includes(role)); return { seats: Object.fromEntries(roles.map((role) => [role, { agent: 'pi', provider: 'test', id: role, effort: tier === 'judge' ? 'xhigh' : 'high', ...(options.bounds?.[role] ? { rounds: options.bounds[role] } : {}) }])), advisor: null } },
    mkdir: async (path, opts) => { calls.push('mkdir'); seen.mkdir = [path, opts] },
    readFile: async (path) => {
      if (options.readError) throw Object.assign(new Error('denied'), { code: options.readError })
      return path === join(spec.taskDir, 'plan.md') ? options.plan ?? '' : returns.get(path) ?? ''
    },
    // the planner's two artifacts exist as virtual regular files inside the virtual task dir
    stat: async (path) => {
      if (path !== join(spec.taskDir, 'plan.md')) throw Object.assign(new Error(`no ${path}`), { code: 'ENOENT' })
      return { isFile: () => true }
    },
    lstat: async () => ({ isSymbolicLink: () => false }),
    realpath: async (path) => path,
    writeFile: async (path, content) => { if (options.writeError) throw Object.assign(new Error('denied'), { code: options.writeError }); writes.set(path, String(content)) },
    journal: options.journal ?? (async (row) => { rows.push(structuredClone(row)) }),
    captureCheckpoint: () => fakeCheckpoint,
    now: () => 0,
    runSeat: async (request) => {
      if (request.outwardReview) {
        (seen.outward ??= []).push(structuredClone(request))
        outwardHeadPending = true
        const value = { role: request.role, id: request.id, status: 'done', summary: 'fixture', details: { items: options.outwardItems ?? [] } }
        returns.set(request.returnPath, JSON.stringify(options.outwardReturn?.(value) ?? value))
        return
      }
      calls.push(`seat:${request.role}`); requests.push(structuredClone(request))
      if (requests.length > 24) throw new Error('fixture turn safety bound')
      if (options.seatThrows === request.role) throw new Error('seat crashed')
      if (options.seatRejects === request.role) return Promise.reject(new Error('seat rejected'))
      let value = envelope(request)
      if (options.edit) value = options.edit(value, request) ?? value
      returns.set(request.returnPath, typeof value === 'string' ? value : JSON.stringify(value))
      const recorded = options.recording?.(request)
      if (!recorded) return undefined
      return { definition: recorded.definition, recorded: recorded.rows ? recorded.rows.map((r) => JSON.stringify(r)).join('\n') : null }
    },
    prepareBaseProof: ({ base, tests }) => ({ base, filtered: tests !== undefined, dispose: () => null }),
    proveTests: measured('proof', options.proof ?? { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }),
    runSuite: measured('suite', options.suite ?? green()),
    commitChanges: async (input) => {
      const result = await (['wip: crew finish base', 'wip: crew pre-check base'].includes(input.subject)
        ? measured('base-commit', { status: 'green', reason: null, head: 'a'.repeat(40), files: input.files })(input)
        : measured('commit', options.commit ?? { status: 'green', reason: null, head: 'a'.repeat(40), files: ['lib.mjs'] })(input))
      if (result.status === 'green') { commitParent = checkoutHead; checkoutHead = result.head }
      return result
    },
    // Prediction fetches the explicit base ref, not the refresh or publishing sequence's next answer.
    run: (input) => input.args[0] === 'fetch' && input.args[1] === '--refmap=' ? green()
      : input.args[0] === 'check-ref-format' ? green()
      : input.args.includes('ls-tree') && input.args.at(-1) === '.github/pull_request_template.md' ? { ...green(), stdout: options.template ? `100644 blob ${'1'.repeat(40)}\t.github/pull_request_template.md\n` : '' }
      : input.args.includes('cat-file') && input.args.at(-1) === '1'.repeat(40) ? { ...green(), stdout: options.template }
      : input.args.at(-1) === `refs/remotes/origin/${spec.base}^{commit}` ? { ...green(), stdout: `${baseOid}\n` }
      : input.args[0] === 'commit-tree' ? { ...green(), stdout: `${checkoutHead}\n` }
      : input.args[0] === 'merge-tree' ? { ...green(), stdout: `${'e'.repeat(40)}\0` }
      : input.args.includes('reset') && input.args.includes('--soft') ? resetOrClean(spec.shape === 'finish' && !calls.includes('seat:builder') ? 'base-restore' : 'uncommit', green(), input)
      : input.args.includes('reset') || input.args.includes('clean') ? resetOrClean('discard', options.discard ?? green(), input)
      : input.args[0] === 'worktree' || (input.args[0] === '--no-replace-objects' && input.args[1] === 'worktree') ? measured(`worktree-${input.args[input.args.indexOf('worktree') + 1]}`, green())(input)
      : input.args.includes('add') ? measured('suite-stage', options.stageResult ?? green())(input)
      : input.args.includes('write-tree') ? measured('checked-tree', options.checkedTree ?? { ...green(), stdout: `${'e'.repeat(40)}\n` })(input)
      : input.args.includes('--no-ext-diff') ? Promise.resolve({ ...green(), stdout: 'lib.mjs\0' })
      : input.args.includes('diff') ? measured('published-paths', options.publishedPaths ?? { ...green(), stdout: 'lib.mjs\0' })(input)
      : input.args.includes('rev-parse') && input.args.at(-1) === `refs/remotes/origin/${spec.base}` ? measured('check-base', options.checkBase ?? { ...green(), stdout: `${baseOid}\n` })(input)
      : input.args.includes('rev-parse') && outwardHeadPending ? (outwardHeadPending = false, { ...green(), stdout: `${checkoutHead}\n` })
      : input.args.includes('rev-parse') && ['seat:builder', 'base-paths'].includes(calls.at(-1)) ? measured('build-head', { ...green(), stdout: `${checkoutHead}\n` })(input)
      : input.args.includes('rev-parse') ? measured('post-rebase-head', { ...green(), stdout: options.cleanHead ?? `${checkoutHead}\n` })(input)
      : input.args.includes('status') && spec.shape === 'finish' && !calls.includes('rebase') ? measured('base-paths', { ...green(), stdout: ' M lib.mjs\0' })(input)
      : input.args.includes('status') && ['seat:builder', 'build-head'].includes(calls.at(-1)) ? measured('build-paths', { ...green(), stdout: ' M lib.mjs\0' })(input)
      : input.args.includes('status') && calls.at(-1) === 'fetch' && calls.lastIndexOf('commit') > calls.lastIndexOf('rebase') ? measured('publish-paths', options.publishPaths ?? green())(input)
      : input.args.includes('status') && calls.includes('commit') && calls.lastIndexOf('rebase') > calls.lastIndexOf('uncommit') ? measured('post-rebase-clean', () => ({ ...green(), stdout: options.cleanStatus ?? '' }))(input)
      : input.args.includes('status')
      ? (['suite', 'seat:reviewer', 'seat:tech-lead', 'checked-tree'].includes(calls.at(-1))
        ? measured('paths', options.pathsResult ?? (() => ({ ...green(), stdout: options.paths ?? 'M  lib.mjs\0' })))
        : measured('review-paths', options.reviewResult ?? (() => ({ ...green(), stdout: [options.reviewPaths].flat()[Math.min(reviewReads++, [options.reviewPaths].flat().length - 1)] ?? ' M lib.mjs\0' }))))(input)
      : input.args.includes('rm') ? measured('base-unstage', green())(input)
      : input.args[0] === 'fetch' ? measured('fetch', options.fetch ?? green())(input)
      : input.args[0] === 'rebase' && input.args[1] === '--abort' ? measured('conflict-undo', green())(input)
      : Promise.reject(new Error(`unexpected git command: ${input.args}`)),
    rebaseBranch: async (input) => {
      const result = await measured('rebase', options.rebase ?? { status: 'green', reason: null, head: 'a'.repeat(40), onto: 'c'.repeat(40) })(input)
      if (result.status === 'green') { baseOid = result.onto; checkoutHead = result.head }
      return result
    },
    openPullRequest: measured('publish', options.publish ?? { status: 'green', reason: null, pr: PR }),
    ...options.deps,
  }
  return { spec, deps, calls, rows, requests, tiers, seen, writes, discardArgs, go: () => runLoop(spec, deps) }
}
test('proof checks retain base build outcomes across cold fallback', async () => {
  const cwd = scratchDir('proof-build-records-'), timeoutMs = 5000
  const projectDir = scratchDir('proof-build-scripts-'), prebuild = join(projectDir, 'prebuild')
  repoGit(cwd, 'init', '-q')
  const run = 'node runner.mjs {report}'
  const project = { proof: [
    { match: 'other.test.mjs', build: '{projectDir}/prebuild other', run },
    { match: 'lib.test.mjs', build: '{projectDir}/prebuild lib', run },
  ] }
  writeFileSync(join(cwd, 'runner.mjs'), `import { readFileSync, writeFileSync } from 'node:fs'
const result = readFileSync('side', 'utf8') === 'base' ? '<failure/>' : ''
writeFileSync(process.argv[2], '<testsuite><testcase name="works">' + result + '</testcase></testsuite>')
`)
  writeFileSync(join(cwd, 'side'), 'base')
  repoGit(cwd, 'add', '.'); repoGit(cwd, 'commit', '-qm', 'base')
  const base = repoGit(cwd, 'rev-parse', 'HEAD').trim()
  writeFileSync(join(cwd, 'side'), 'build')
  for (const file of ['lib.test.mjs', 'other.test.mjs']) writeFileSync(join(cwd, file), '')
  for (const [status, reason] of [['red', 'exit-nonzero'], ['green', null], ['unmeasured', 'timeout'], ['unmeasured', 'missing-prebuilt-index']]) {
    const missing = reason === 'missing-prebuilt-index'
    const adding = Promise.withResolvers(), consumed = Promise.withResolvers()
    let proof, builds = 0, budget, otherRoot
    const discovery = [], buildSignals = [], commandFailures = [], roots = []
    const run = async (spec) => {
      if (spec.command === 'git' && ['rev-parse', 'ls-tree', 'cat-file'].includes(spec.args[1])) discovery.push(spec)
      if (spec.command !== prebuild) {
        const add = spec.command === 'git' && spec.args[1] === 'worktree' && spec.args[2] === 'add'
        if (add) roots.push(spec.args.at(-2))
        let result
        if (missing && !otherRoot && add) {
          otherRoot = spec.args.at(-2)
          adding.resolve()
          await consumed.promise
          result = await runSuite({ ...spec, signal: undefined })
          if (spec.signal?.aborted && result.status === 'green') {
            // Model a killed add: Git recorded the checkout, but its .git link was not written.
            writeFileSync(join(otherRoot, '.git'), '')
            result = { ...result, status: 'cancelled', reason: 'cancelled' }
          }
        } else result = await runSuite(spec)
        if (result.status !== 'green') commandFailures.push({ command: spec.command, args: spec.args, result })
        return result
      }
      buildSignals.push(spec.signal)
      builds++; budget = spec.timeoutMs
      return { ...green(), status, reason }
    }
    const f = fakes({ deps: { proveTests: async (input, deps) => {
      const tests = missing ? [{ file: 'other.test.mjs', title: 'works' }] : input.tests
      const preparedBase = status === 'green' ? deps.preparedBase
        : prepareBaseProof({ cwd, base, project, projectDir, timeoutMs, tests }, { runSuite: run })
      if (missing) {
        const consume = preparedBase.consume
        preparedBase.consume = (selected, named, work) => consume(selected, named, (...args) => {
          consumed.resolve()
          return work(...args)
        })
        await adding.promise
      }
      try { return proof = await proveTests({ ...input, cwd, base: 'HEAD', project, projectDir, timeoutMs }, { ...deps, preparedBase, runSuite: run }) }
      finally { if (status !== 'green') await preparedBase.dispose() }
    } } })
    if (status === 'green') f.deps.prepareBaseProof = () => prepareBaseProof({ cwd, base, project, projectDir, timeoutMs, tests: [{ file: 'lib.test.mjs', title: 'works' }] }, { runSuite: run })
    const outcome = await f.go()
    if (outcome.status !== 'done') assert.fail(JSON.stringify({ reason, outcome, verdict: f.rows.findLast((row) => row.event === 'verdict'), proof, commandFailures }, null, 2))
    assert.equal(proof.rows[0].base.state, 'red')
    assert.equal(proof.rows[0].build.state, 'green')
    assert.equal(proof.rows[0].proven, true)
    const build = [{ entry: 1, status, reason }]
    assert.deepEqual(proof.build, build)
    const check = f.rows.find((r) => r.event === 'check' && r.check === 'proof')
    assert.equal(check.result.status, 'green')
    assert.deepEqual(check.result.build, build)
    assert.equal(builds, missing ? 0 : 1)
    if (status === 'green') {
      assert.equal(roots.length, 1, 'only the prepared checkout should be added')
      assert.equal(existsSync(roots[0]), false)
      assert.deepEqual(f.rows.filter((r) => r.event === 'base-proof-discard'), [])
    }
    if (missing) {
      assert.equal(existsSync(otherRoot), false)
      assert.equal(repoGit(cwd, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1)
    }
    if (builds) assert.equal(budget, timeoutMs)
    assert.deepEqual(discovery.map(({ args }) => args.slice(1)), [['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']])
    assert.ok(buildSignals.every((signal) => signal instanceof AbortSignal))
  }
})

test('every seat turn journals one seat-turn row whose unmeasured values are null with one closed reason (#2287)', async () => {
  for (const reject of [false, true]) {
    let state = 0
    const issued = [], rows = []
    const f = fakes({ deps: { repoState: () => String(state++), journal: async (row) => {
      if (reject && row.event === 'seat-turn') throw new Error('journal denied')
      rows.push(row)
    } } })
    const run = f.deps.runSeat
    f.deps.runSeat = async (request) => {
      issued.push(request)
      if (request.role === 'planner' && !request.rerun) throw new Error('turn failed')
      await run(request)
      if (request.role === 'builder') return { definition: { agent: 'pi', model: 'local/model', effort: 'high', writes: 'repo' }, recorded: null, toolCalls: 3, stopReason: 'end_turn', usage: { inputTokens: 12 } }
      if (request.role === 'reviewer') return { definition: { agent: 7 }, toolCalls: -1, usage: 'x' }
    }
    assert.equal((await f.go()).status, 'done')
    if (reject) continue
    const turns = rows.filter((row) => row.event === 'seat-turn')
    assert.deepEqual(turns.map(({ role, id }) => ({ role, id })), issued.map(({ role, id }) => ({ role, id })))
    for (const turn of turns) {
      const index = rows.indexOf(turn)
      assert.equal(rows.slice(index + 1).find((row) => row.event === 'envelope' && row.id === turn.id)?.role, turn.role)
    }
    const [failed, planner, builder, reviewer] = turns
    assert.deepEqual(Object.fromEntries(['agent', 'model', 'effort', 'tool_calls', 'stop_reason', 'usage', 'cost', 'seconds', 'status', 'worktree_changed', 'unmeasured'].map((key) => [key, builder[key]])), {
      agent: 'pi', model: 'local/model', effort: 'high', tool_calls: 3, stop_reason: 'end_turn', usage: { inputTokens: 12 }, cost: null, seconds: 0, status: 'done', worktree_changed: true, unmeasured: { cost: 'not-reported' },
    })
    for (const [row, reason] of [[failed, 'turn-failed'], [planner, 'not-reported'], [reviewer, 'not-reported']]) {
      for (const field of ['agent', 'model', 'effort', 'tool_calls', 'stop_reason', 'usage']) {
        assert.equal(row[field], null, field)
        assert.equal(row.unmeasured[field], reason, field)
      }
      assert.equal(row.worktree_changed, null)
      assert.equal(row.unmeasured.worktree_changed, 'not-repo-seat')
    }
    assert.equal(failed.status, null)
    assert.equal(failed.unmeasured.status, 'no-return')
    assert.equal(planner.status, 'done')
  }
  for (const mode of ['throws', 'nonfinite']) {
    const f = fakes({ deps: { repoState: () => null, now: () => { if (mode === 'throws') throw new Error('clock'); return Infinity } } })
    assert.equal((await f.go()).status, 'done')
    const row = f.rows.find((item) => item.event === 'seat-turn' && item.role === 'builder')
    assert.equal(row.seconds, null)
    assert.equal(row.unmeasured.seconds, 'clock-unmeasured')
    assert.equal(row.worktree_changed, null)
    assert.equal(row.unmeasured.worktree_changed, 'worktree-unmeasured')
  }
  let state = 0, clock = 0
  const repaired = fakes({ deps: { repoState: () => String(state++), now: () => clock++ }, edit: (value, request) => request.role === 'builder' && !request.repair ? { ...value, status: 'invalid' } : value })
  assert.equal((await repaired.go()).status, 'done')
  const builderRows = repaired.rows.filter((row) => row.event === 'seat-turn' && row.role === 'builder')
  assert.equal(builderRows.length, 2)
  assert.deepEqual(builderRows.map((row) => [row.status, row.worktree_changed, row.seconds]), [[null, true, 0.001], ['done', true, 0.001]])
  assert.equal(builderRows[0].unmeasured.status, 'no-return')
  const getter = fakes()
  const run = getter.deps.runSeat
  getter.deps.runSeat = async (request) => { await run(request); return { get toolCalls() { throw new Error('bad recording') } } }
  assert.equal((await getter.go()).status, 'done')
})

test('a tier raise and a finish run seat the roster recorded at start', async () => {
  const path = join(scratchDir('roster-loop-'), 'agents.json')
  writeFileSync(path, JSON.stringify({ builder: { model: 'local/recorded' } }))
  const roster = { overrides: { builder: { model: 'local/recorded', tiers: { judge: { model: 'local/raised' } } } }, files: [{ layer: 'project', path, sha256: 'a'.repeat(64) }] }
  writeFileSync(path, JSON.stringify({ builder: { model: 'local/changed' } }))
  for (const finish of [false, true]) {
    const f = fakes({ spec: { ...(finish ? finishSpec({ filesInScope: ['crew/loop.mjs'] }) : {}), protectedPaths: ['crew/loop.mjs'], roster }, edit: (v) => { if (v.role === 'planner') v.details.files_in_scope = ['crew/loop.mjs']; return v } })
    f.deps.resolveAgents = resolveAgents
    await f.go()
    assert.equal(f.requests.find((r) => r.role === 'builder').seat.id, 'raised')
    assert.ok(f.rows.some((row) => row.event === 'tier-raised'))
    assert.equal(f.rows.filter((row) => row.event === 'roster').length, finish ? 0 : 1)
  }
  const dir = scratchDir('roster-plugin-')
  cpSync(fileURLToPath(new URL('./agents/', import.meta.url)), dir, { recursive: true })
  const tiers = ['mechanical', 'build', 'judge']
  const original = Object.fromEntries(tiers.map((tier) => [tier, resolveAgents(tier, dir)]))
  const snapshot = Object.fromEntries(['lead', 'planner', 'builder', 'reviewer', 'tech-lead'].map((role) => {
    const cell = (tier) => {
      const seat = original[tier].seats[role]
      return seat ? { agent: seat.agent, model: `${seat.provider}/${seat.id}`, effort: seat.effort, advisor: role === 'builder' && original[tier].advisor ? { agent: original[tier].advisor.agent, model: `${original[tier].advisor.provider}/${original[tier].advisor.id}`, effort: original[tier].advisor.effort } : null } : null
    }
    return [role, { ...(cell('build') ?? cell('judge')), tiers: Object.fromEntries(tiers.map((tier) => [tier, cell(tier)])) }]
  }))
  const builder = join(dir, 'builder.md')
  writeFileSync(builder, readFileSync(builder, 'utf8').replace('model: openai/gpt-6.1-terra', 'model: local/changed').replace('"judge":{"effort":"xhigh"}', '"judge":null'))
  for (const finish of [false, true]) {
    const f = fakes({ spec: { ...(finish ? finishSpec({ filesInScope: ['crew/loop.mjs'] }) : {}), protectedPaths: ['crew/loop.mjs'], roster: { overrides: {}, files: [], snapshot } }, edit: (v) => { if (v.role === 'planner') v.details.files_in_scope = ['crew/loop.mjs']; return v } })
    f.deps.resolveAgents = (tier, _, overrides) => resolveAgents(tier, dir, overrides)
    await f.go()
    assert.equal(f.requests.find((r) => r.role === 'builder').seat.id, original.judge.seats.builder.id)
    assert.equal(f.rows.find((r) => r.event === 'tier-raised').seats.builder.effort, original.judge.seats.builder.effort)
  }
  for (const roster of [null, {}, { overrides: { ghost: {} }, files: [] }, { overrides: {}, files: [{}] }, { overrides: {}, files: [], snapshot: {} }]) {
    const f = fakes({ spec: { roster } })
    assert.equal((await f.go()).reason, 'invalid-input')
  }
})

test('every rebase the loop runs carries the spec generated declaration, none when the spec has none, and a malformed declaration is refused', async () => {
  const generated = { paths: ['dist/'], command: 'npm', args: ['run', 'generate'], timeoutMs: 1800000 }
  for (const shape of ['standard', 'finish', 'mechanical']) for (const declared of [true, false]) {
    const inputs = []
    const f = fakes({ spec: { ...(shape === 'finish' ? finishSpec() : shape === 'mechanical' ? { tier: 'mechanical' } : {}), ...(declared ? { generated } : {}) }, edit: (v) => { if (shape === 'mechanical' && v.role === 'builder') v.details.subject = 'fix: generated'; return v } })
    const rebase = f.deps.rebaseBranch
    f.deps.rebaseBranch = (input) => { inputs.push(input); return rebase(input) }
    assert.equal((await f.go()).status, 'done')
    assert.equal(inputs.length, 2)
    for (const input of inputs) {
      assert.equal(Object.hasOwn(input, 'generated'), declared)
      if (declared) assert.deepEqual(input.generated, generated)
    }
  }
  for (const bad of [null, {}, { ...generated, paths: ['../bad'] }, { ...generated, args: [1] }]) {
    const f = fakes({ spec: { generated: bad } })
    assert.equal((await f.go()).reason, 'invalid-input')
    assert.deepEqual(f.calls, [])
  }
})

test('a mechanical lane discards its build and restarts from planning: as judge on a protected path, as build on a builder insufficient', async () => {
  for (const mode of ['path', 'project-path', 'insufficient', 'discard-reset', 'discard-clean']) {
    let builds = 0
    const project = mode === 'project-path'
    const paths = project ? ['migrations/0007.sql', 'config/billing.toml'] : mode === 'insufficient' ? null : ['crew/loop.mjs']
    const f = fakes({ spec: { tier: 'mechanical', ...(paths ? { protectedPaths: project ? ['migrations/', 'config/billing.toml'] : ['crew/loop.mjs'] } : {}) }, unseated: ['planner', 'reviewer', 'lead'], bounds: { builder: 1 },
      reviewPaths: paths ? [paths.map((path) => ` M ${path}\0`).join('') + (project ? ' M config/billing.toml.bak\0' : ''), ' M lib.mjs\0'] : undefined,
      discard: mode.startsWith('discard-') ? (input) => input.args.includes(mode.slice(8)) ? { ...green(), status: 'red', reason: 'exit-nonzero', code: 1 } : green() : undefined,
      edit: (v) => {
        if (v.role === 'builder') { builds++; if (builds === 1 && mode === 'insufficient') v.status = 'insufficient'; else if (builds === 1) v.details.subject = 'docs(crew): fix typo' }
        return v
      },
    })
    const result = await f.go()
    if (mode.startsWith('discard-')) { assert.equal(result.reason, 'exit-nonzero'); assert.equal(f.requests.some((r) => r.role === 'planner'), false); continue }
    const row = f.rows.find((r) => r.event === 'tier-raised')
    assert.ok(row, `${mode}: expected mechanical restart`)
    assert.equal(result.status, 'done', mode)
    assert.deepEqual(f.discardArgs, [['reset', '--hard', 'a'.repeat(40)], ['clean', '-f', '-d']])
    assert.ok(f.calls.lastIndexOf('discard') < f.calls.indexOf('seat:planner'))
    assert.deepEqual(f.requests.map((r) => r.role), paths ? ['builder', 'planner', 'builder', 'reviewer', 'tech-lead'] : ['builder', 'planner', 'builder', 'reviewer'])
    assert.deepEqual([row.from, row.to, row.reason], ['mechanical', paths ? 'judge' : 'build', paths ? 'protected-path' : 'builder-insufficient'])
    const planner = f.requests.find((r) => r.role === 'planner')
    assert.equal(planner.feedback[0].id, 'mechanical-restart')
    assert.equal(planner.feedback[0].reason, row.reason)
    if (paths) {
      assert.deepEqual(row.paths, paths)
      assert.deepEqual(planner.feedback[0].paths, paths)
    } else assert.equal(planner.feedback[0].envelope.status, 'insufficient')
    assert.deepEqual(f.requests.filter((r) => r.role === 'builder')[1].feedback, [])
    assert.equal(f.requests.filter((r) => r.role === 'builder')[1].tier, row.to)
  }
  let builds = 0
  const repair = sequenced([redRun(), green()], { spec: { tier: 'mechanical' }, lead: 'bounce', target: 'planner', edit: (v) => {
    if (v.role === 'builder') {
      builds++
      if (builds === 1) v.details.subject = 'docs(crew): fix typo'
      if (builds === 2 || builds === 3) { v.status = 'insufficient'; v.details.summary = `gap ${builds}` }
    }
    return v
  } })
  assert.equal((await repair.go()).status, 'done')
  assert.deepEqual(repair.requests.map((r) => r.role), ['builder', 'builder', 'planner', 'builder', 'lead', 'planner', 'builder', 'reviewer'])
  const next = repair.requests.filter((r) => r.role === 'builder')
  assert.deepEqual(next[2].feedback, [])
  assert.deepEqual(next[3].feedback.map((item) => item.id), ['plan-revised'])
})

test('judge halts drain the sibling review and retain seat bounds (#2425)', async () => {
  for (const [role, mode] of [['reviewer', 'escalate'], ['tech-lead', 'escalate'], ['reviewer', 'escalate-red'], ['reviewer', 'unmeasured'], ['tech-lead', 'unmeasured'], ['tech-lead', 'bound'], ['reviewer', 'sibling-bound']]) {
    const sibling = role === 'reviewer' ? 'tech-lead' : 'reviewer'
    const bounded = mode === 'bound' || mode === 'sibling-bound'
    const f = fakes({ spec: { tier: 'judge' }, ...(bounded ? { review: 1, secondReview: 1, bounds: { 'tech-lead': 1 } } : role === 'tech-lead' ? { review: 1 } : mode === 'escalate-red' ? { secondReview: 1 } : {}),
      checkedTree: () => ({ ...green(), stdout: String(count(f, 'builder')).repeat(40) }),
      edit: (v) => {
        if (v.role !== role || mode === 'bound' || (mode === 'sibling-bound' && count(f, 'builder') === 1)) return v
        return mode === 'unmeasured' ? '' : { ...v, status: 'escalate', details: { question: 'Which contract applies?' } }
      } })
    const gate = Promise.withResolvers(), seat = f.deps.runSeat
    let siblingPending = false, settled = false
    f.deps.runSeat = async (request) => {
      const result = await seat(request)
      const gatedRole = mode === 'sibling-bound' ? role : sibling
      if (request.role === gatedRole && (!bounded || count(f, gatedRole) === 2)) { siblingPending = true; await gate.promise }
      return result
    }
    const pending = f.go().then((result) => { settled = true; return result })
    try {
      await new Promise(setImmediate)
      assert.equal(siblingPending, true, `${role}/${mode}`)
      assert.equal(settled, false, `${role}/${mode}`)
      assert.equal(f.rows.some((r) => r.event === 'verdict' && r.status === 'stopped'), false)
      if (mode === 'sibling-bound') assert.equal(count(f, 'lead'), 0)
      assert.equal(f.calls.includes('publish'), false)
    } finally {
      gate.resolve()
      await pending
    }
    const reason = mode === 'bound' ? 'lead-escalated' : mode === 'unmeasured' ? 'seat-unmeasured' : 'seat-escalated'
    assert.deepEqual(await pending, stopped(reason))
    const tail = f.rows.at(-1)
    assert.equal(tail.event, 'verdict')
    assert.equal(tail.status, 'stopped')
    assert.equal(tail.reason, reason)
    if (reason === 'seat-escalated') assert.equal(tail.observation.question, 'Which contract applies?')
    const start = f.rows.findLastIndex((r) => r.event === 'stage-start' && r.stage === 'review')
    const reviewed = f.rows.slice(start, -1).filter((r) => r.event === 'verdict' && r.status === 'reviewed')
    const findings = mode === 'escalate-red' ? [{ ...finding, id: 'T1' }] : role === 'tech-lead' && !bounded ? [finding] : []
    assert.deepEqual(reviewed.map(({ role, verdict, findings }) => ({ role, verdict, findings })), mode === 'sibling-bound' ? [] : [
      { role: sibling === 'tech-lead' ? sibling : undefined, verdict: findings.length ? 'changes-needed' : 'pass', findings },
    ], `${role}/${mode}`)
    if (mode === 'escalate-red') {
      const returned = f.rows.findLast((r) => r.event === 'envelope' && r.role === sibling)
      assert.equal(returned.parsed.details.verdict, 'changes-needed')
      assert.ok(f.rows.indexOf(returned) < f.rows.indexOf(tail))
    }
    for (const seatRole of ['reviewer', 'tech-lead']) {
      const stage = seatRole === 'reviewer' ? 'review' : 'second-review'
      assert.equal(f.rows.filter((r) => r.event === 'envelope' && r.role === seatRole).length, count(f, seatRole))
      assert.equal(f.rows.filter((r) => r.event === 'stage-end' && r.stage === stage).length, bounded ? 2 : 1)
    }
    assert.equal(f.calls.includes('commit'), false)
    if (bounded) {
      assert.equal(count(f, 'tech-lead'), 1)
      assert.equal(count(f, 'reviewer'), 2)
      if (mode === 'bound') {
        const held = f.requests.find((r) => r.role === 'lead').feedback[0]
        assert.deepEqual([held.role, held.reason], ['tech-lead', 'round-bound'])
      }
    }
    if (mode !== 'bound') assert.equal(count(f, 'lead'), 0)
  }
})

test('a judge lane with no tech-lead seat stops seat-unmeasured at the start and on a raise', async () => {
  for (const tier of ['judge', 'build']) {
    const f = fakes({ spec: { tier }, unseated: ['tech-lead'], edit: (v) => { if (v.role === 'planner') v.details.judge = 'needs review'; return v } })
    assert.deepEqual(await f.go(), stopped('seat-unmeasured'))
    if (tier === 'judge') { assert.deepEqual(f.calls, []); assert.deepEqual(f.rows, [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason: 'seat-unmeasured', ...fakeCheckpoint, at: 0 }]) }
    else assert.equal(count(f, 'builder'), 0)
  }
})

test('the tech-lead turn is bounded like any seat, and a lead bounce past the builder bound gives that build its review and second review (b1487)', async () => {
  const bounded = fakes({ spec: { tier: 'judge' }, bounds: { 'tech-lead': 1, builder: 3 }, secondReview: 10, lead: 'escalate' })
  assert.deepEqual(await bounded.go(), stopped('lead-escalated'))
  assert.equal(count(bounded, 'tech-lead'), 1)
  assert.equal(bounded.requests.find((r) => r.role === 'lead').feedback[0].role, 'tech-lead')
  for (const tier of ['build', 'judge']) {
    const f = fakes({ spec: { tier }, review: tier === 'build' ? 2 : 0, secondReview: tier === 'judge' ? 2 : 0, lead: 'bounce',
      checkedTree: () => ({ ...green(), stdout: String(count(f, 'builder')).repeat(40) }), edit: (v) => { if (v.role === 'lead' && count(f, 'lead') > 1) v.details = { decision: 'accept' }; return v } })
    assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: PR }, tier)
    if (tier === 'build') assert.deepEqual(f.requests.map((r) => r.role), ['planner', 'builder', 'reviewer', 'builder', 'reviewer', 'lead', 'builder', 'reviewer'])
    else { assert.equal(count(f, 'reviewer'), 3); assert.equal(count(f, 'tech-lead'), 3); assert.equal(count(f, 'lead'), 1) }
  }
})

const BODY = ['Source: "issue 12"', '', '## Measurements', '- proof: lib.test.mjs "works": red on the old source, green on the build', '- Suite: green; exit 0; node --test lane.test.mjs.'].join('\n')
test('non-done decision seats escalate with their question or summary without repair', async () => {
  for (const role of ['planner', 'reviewer', 'tech-lead', 'lead']) for (const status of ['insufficient', 'escalate']) for (const question of [undefined, '', 'Which rule applies?']) {
    const f = fakes({ spec: { tier: role === 'tech-lead' ? 'judge' : 'build' }, edit: (v) => {
      if (role === 'lead' && v.role === 'builder') return { ...v, status: 'escalate', details: { ...v.details, question: 'Ask the lead?' } }
      if (v.role !== role) return v
      return { ...v, status, summary: 'Which constraint takes precedence?', details: {
        ...(role === 'lead' ? { decision: 'escalate', section: 'rules', notes: 'blocked' } : { gap: 'Missing rules' }),
        ...(role === 'planner' ? { plan_path: '/virtual/task/nonexistent.md', tests: [], files_in_scope: [], validation_lane: '' } : {}),
        ...(question === undefined ? {} : { question }),
      } }
    } })
    assert.deepEqual(await f.go(), stopped(role === 'lead' ? 'lead-escalated' : 'seat-escalated'), `${role}/${status}/${question}`)
    assert.equal(count(f, role), 1)
    assert.equal(f.requests.some((r) => r.repair || r.feedback.some((item) => item.id === 'escalate-no-question')), false)
    const observation = f.rows.findLast((r) => r.event === 'verdict').observation
    assert.equal(observation.question, question || 'Which constraint takes precedence?')
    const returned = role === 'lead' ? observation.lead : observation.envelope
    assert.equal(returned.status, status)
    assert.equal(Object.hasOwn(returned.details, role === 'lead' ? 'notes' : 'gap'), false)
    assert.equal(Object.hasOwn(returned.details, 'question'), Boolean(question))
  }
})

test('a builder escalate or done lead decision without details.question retries the same seat', async () => {
  for (const role of ['builder', 'lead']) {
    let returned = false
    const f = fakes({ edit: (v) => {
      if (role === 'lead' && v.role === 'builder') return { ...v, status: 'escalate', details: { ...v.details, question: 'Builder question?' } }
      if (v.role === role && !returned) { returned = true; return role === 'lead' ? { ...v, details: { decision: 'escalate' } } : { ...v, status: 'escalate' } }
      return v
    } })
    const result = await f.go()
    const expected = role === 'builder' ? ['planner', 'builder', 'builder', 'reviewer'] : ['planner', 'builder', 'lead', 'lead']
    assert.deepEqual(f.requests.map((r) => r.role), expected)
    const retry = f.requests.filter((r) => r.role === role)[1]
    assert.equal(retry.feedback[0].id, 'escalate-no-question')
    if (role === 'lead') {
      assert.equal(result.reason, 'lead-escalated')
      assert.equal(f.rows.findLast((r) => r.event === 'verdict').observation.question, 'Which way should the lane go?')
    } else assert.equal(result.status, 'done')
  }
})

// MUTATION: restore direct replan for builder insufficiency on build lanes.
test('a builder insufficient on build and judge goes to the lead with its envelope, and the lead routes it to the builder, the planner or the operator', async () => {
  for (const tier of ['build', 'judge']) for (const route of ['builder', 'planner', 'escalate', 'cleanup']) {
    let builds = 0, plans = 0
    const cleanup = route === 'cleanup' ? { status: 'unmeasured', reason: 'cleanup-unproven', kept: '/scratch/base' } : null
    const escalate = route === 'escalate' || cleanup !== null
    const f = fakes({ spec: { tier }, ...(cleanup ? { deps: { prepareBaseProof: () => ({ dispose: () => cleanup }) } } : {}), lead: escalate ? 'escalate' : 'bounce', target: route, edit: (v) => {
      if (v.role === 'planner' && ++plans === 2 && tier === 'judge') Object.assign(v.details, { files_in_scope: ['crew/loop.mjs'], subject: 'fix(crew): revised plan', tests: [] })
      if (v.role === 'builder' && ++builds === 1) return { ...v, status: 'insufficient', summary: 'gap' }
      if (v.role === 'builder' && route === 'planner' && tier === 'judge') v.details.tests = []
      return v
    } })
    const result = await f.go()
    const roles = escalate ? ['planner', 'builder', 'lead'] : ['planner', 'builder', 'lead', ...(route === 'planner' ? ['planner'] : []), 'builder', 'reviewer', ...(tier === 'judge' ? ['tech-lead'] : [])]
    assert.deepEqual(f.requests.map((r) => r.role), roles, `${tier} ${route}`)
    const held = f.requests.find((r) => r.role === 'lead').feedback[0]
    assert.equal(held.role, 'builder'); assert.equal(held.reason, 'insufficient')
    assert.equal(held.envelope.status, 'insufficient'); assert.equal(held.envelope.summary, 'gap')
    if (escalate) {
      const question = 'Which way should the lane go?'
      const verdict = f.rows.findLast(({ event }) => event === 'verdict')
      assert.deepEqual(result, stopped(cleanup ? 'cleanup-unproven' : 'lead-escalated'))
      if (!cleanup) assert.equal(verdict.observation.question, question)
      else {
        const lead = f.rows.find(({ event, role }) => event === 'envelope' && role === 'lead').parsed
        const observation = { ...cleanup, stoppedFor: 'lead-escalated', observation: { role: 'builder', reason: 'insufficient', envelope: held.envelope, lead, question } }
        assert.deepEqual(verdict.observation, observation)
        const resumed = fakes({ spec: finishSpec({ stop: { reason: verdict.reason, observation: verdict.observation } }) })
        assert.equal((await resumed.go()).status, 'done')
        assert.deepEqual(builderTurns(resumed)[0].feedback[0].observation, observation)

        const root = scratchDir('finish-cleanup-'), taskDir = join(root, 'dt-lane', 'lane', 'task')
        mkdirSync(taskDir, { recursive: true })
        writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...f.spec, taskDir, cwd: root }))
        writeFileSync(join(taskDir, 'journal.jsonl'), f.rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
        const logs = []
        assert.equal(await finishMain(['lane'], { crewRoot: root, platform: 'linux', log: (line) => logs.push(line) }), 0)
        assert.deepEqual(logs, ['crew finish: lane=lane stop=cleanup-unproven checkpoint=failed (virtual worktree)', `Summary: ${lead.summary}`, `Question:\n${question}`])
      }
    } else {
      assert.equal(result.status, 'done')
      const planners = f.requests.filter((r) => r.role === 'planner')
      const builders = f.requests.filter((r) => r.role === 'builder')
      if (route === 'builder') {
        assert.equal(planners.length, 1)
        assert.equal(builders[1].planPath, builders[0].planPath)
        assert.deepEqual(builders[1].feedback[0], { id: 'lead-bounce', summary: 'fixture' })
      } else {
        assert.deepEqual(planners[1].feedback[0], { id: 'plan-gap', role: 'builder', envelope: held.envelope, lead: 'fixture' })
        assert.deepEqual(builders[1].feedback[0], { id: 'plan-revised', summary: 'The planner revised the plan at plan_path: continue on the revised plan.', plan_path: builders[1].planPath })
        if (tier === 'judge') {
          assert.deepEqual(builders[1].filesInScope, ['crew/loop.mjs'])
          assert.equal(builders[1].tier, 'judge')
          assert.equal(f.seen.publish.title, 'fix(crew): revised plan')
          assert.ok(f.seen.publish.body.includes('Proof: no criterion is machine-checked.'))
        }
      }
    }
  }
  for (const tier of ['build', 'judge']) for (const next of ['builder', 'planner', 'accept']) {
    let builds = 0, leads = 0
    const f = fakes({ spec: { tier }, lead: 'bounce', target: next, edit: (v) => {
      if (v.role === 'builder' && ++builds === 1) return { ...v, status: 'insufficient', summary: 'gap' }
      if (v.role === 'lead' && (++leads === 1 || next === 'accept')) v.details = { decision: 'accept' }
      return v
    } })
    const result = await f.go()
    const roles = f.requests.map((r) => r.role)
    assert.deepEqual(roles.slice(0, 4), ['planner', 'builder', 'lead', 'lead'], `${tier} ${next}`)
    const retry = f.requests.filter((r) => r.role === 'lead')[1].feedback[0]
    assert.equal(retry.envelope.status, 'insufficient')
    assert.equal(retry.feedback[0].id, 'accept-insufficient')
    if (next === 'accept') {
      assert.deepEqual(result, stopped('lead-escalated'))
      assert.match(f.rows.findLast((r) => r.event === 'verdict').observation.question, /accept/)
      assert.ok(!f.calls.includes('proof'))
    } else {
      assert.equal(roles[4], next)
      assert.equal(result.status, 'done')
    }
  }
})

test('a builder insufficient that names no gap and changed the worktree continues on the same plan without a lead turn or a round (#2279)', async () => {
  for (const mode of ['changed', 'gap', 'unchanged', 'unmeasured', 'throws']) {
    let builds = 0, state = 0
    const f = fakes({ bounds: { builder: 1 }, deps: { repoState: () => {
      if (mode === 'throws') throw new Error('unmeasured')
      return mode === 'unmeasured' ? null : mode === 'unchanged' ? 'same' : String(state++)
    } }, edit: (v) => {
      if (v.role === 'builder' && ++builds === 1) return { ...v, status: 'insufficient', details: { ...v.details, ...(mode === 'gap' ? { gap: 'Missing criterion' } : {}) } }
      return v
    } })
    const result = await f.go()
    const builders = f.requests.filter((r) => r.role === 'builder')
    if (mode === 'changed') {
      assert.equal(result.status, 'done')
      assert.equal(builders.length, 2)
      assert.equal(builders[1].planPath, builders[0].planPath)
      assert.equal(builders[1].feedback[0].id, 'builder-continue')
      assert.equal(f.requests.filter((r) => r.role === 'lead').length, 0)
      assert.equal(f.rows.filter((r) => r.event === 'builder-continue').length, 1)
    } else {
      assert.equal(result.reason, 'lead-escalated', mode)
      const lead = f.requests.find((r) => r.role === 'lead')
      assert.equal(lead.feedback[0].held.status, 'insufficient', mode)
      if (mode === 'gap') assert.equal(lead.feedback[0].held.details.gap, 'Missing criterion')
    }
  }
})

test('a replan whose tier raise stops leaves no lead rulings for finish (#2347)', async () => {
  let builds = 0, leads = 0, plans = 0
  const f = fakes({ lead: 'bounce', throwJudge: true, deps: { repoState: () => 'same' }, edit: (v) => {
    if (v.role === 'builder' && ++builds <= 2) return { ...v, status: 'insufficient', details: { ...v.details, gap: `gap ${builds}` } }
    if (v.role === 'lead') { v.summary = `ruling ${++leads}`; v.details.target = leads === 1 ? 'builder' : 'planner' }
    if (v.role === 'planner' && ++plans === 2) v.details.judge = 'needs review'
    return v
  } })
  const result = await f.go()
  assert.equal(result.reason, 'seat-unmeasured')
  assert.equal(plans, 2)
  assert.deepEqual(f.rows.filter((r) => r.event === 'lead-rulings').at(-1).rulings, [])
})

test('a mechanical restart whose tier raise stops leaves no lead rulings for finish (#2351)', async () => {
  let builds = 0
  const f = fakes({ spec: { tier: 'mechanical' }, lead: 'bounce', edit: (v) => {
    if (v.role === 'builder') {
      builds++
      if (builds === 1) return { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } }
      if (builds === 2) return { ...v, status: 'insufficient' }
    }
    return v
  } })
  const resolve = f.deps.resolveAgents
  f.deps.resolveAgents = (...args) => {
    if (args[0] === 'build') throw new Error('build unavailable')
    return resolve(...args)
  }
  const result = await f.go()
  assert.equal(result.reason, 'seat-unmeasured')
  const rows = f.rows.filter((r) => r.event === 'lead-rulings')
  assert.ok(rows.some((r) => r.rulings.length > 0))
  assert.deepEqual(rows.at(-1).rulings, [])
})

test('round-bound lead refunds share the per-lane progress cap with builder continuations (#2375)', async () => {
  let state = 0, reviews = 0, builds = 0
  const f = fakes({ review: 4, bounds: { builder: 1, reviewer: 10 }, lead: 'bounce', deps: { repoState: () => String(state++) }, edit: (v, request) => {
    if (v.role === 'builder' && ++builds <= 5) v.status = 'insufficient'
    if (v.role === 'reviewer' && v.details.verdict === 'changes-needed') {
      v.details.findings = [{ ...finding, id: `R${++reviews}` }]
      v.details.closed = request.feedback.map((item) => ({ id: item.id, evidence: 'fixed' }))
    }
    return v
  } })
  assert.equal((await f.go()).reason, 'lead-escalated')
  assert.deepEqual(f.rows.filter((r) => r.event === 'builder-continue').map((r) => r.progressTurns), [1, 2, 3, 4, 5])
  assert.deepEqual(f.rows.filter((r) => r.event === 'lead-bound-refund').map((r) => r.progressTurns), [6])
  assert.equal(f.requests.filter((r) => r.role === 'lead').length, 3)
})

test('a lead bounce to the planner for a builder held at its round bound spends the lead bound (#2375)', async () => {
  let state = 0, reviews = 0
  const f = fakes({ review: 3, bounds: { builder: 1, reviewer: 10 }, lead: 'bounce', target: 'planner', deps: { repoState: () => String(state++) }, edit: (v, request) => {
    if (v.role === 'reviewer' && v.details.verdict === 'changes-needed') {
      v.details.findings = [{ ...finding, id: `R${++reviews}` }]
      v.details.closed = request.feedback.map((item) => ({ id: item.id, evidence: 'fixed' }))
    }
    return v
  } })
  await f.go()
  assert.equal(f.rows.filter((r) => r.event === 'lead-bound-refund').length, 0)
  assert.equal(f.requests.filter((r) => r.role === 'lead').length, 2)
})

test('the same failure with the same evidence twice stops the lane no-progress and no seat decides it', async () => {
  for (const mode of ['envelope', 'insufficient', 'insufficient-reordered', 'lead', 'proof-no-tests', 'proof-unproven']) {
    let turns = 0
    const f = fakes({ lead: 'bounce', proof: { status: 'red', reason: 'exit-nonzero', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'base-green' }] }, edit: (v) => {
      if (v.role === 'builder' && mode === 'envelope') return { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } }
      if (v.role === 'builder' && mode === 'insufficient') return { ...v, status: 'insufficient', summary: `gap ${++turns}` }
      if (v.role === 'builder' && mode === 'insufficient-reordered') return { ...v, status: 'insufficient', details: ++turns === 1
        ? { summary: 'gap', tests: [{ file: 'lib.test.mjs', title: 'works' }] }
        : { tests: [{ title: 'works', file: 'lib.test.mjs' }], summary: 'gap' } }
      if (v.role === 'builder' && mode === 'lead') return { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } }
      if (v.role === 'lead' && mode === 'lead') return { ...v, details: { decision: 'escalate' }, summary: `gap ${++turns}` }
      if (v.role === 'builder' && mode === 'proof-no-tests') v.details.tests = []
      return v
    } })
    const result = await f.go()
    const expected = mode === 'envelope' ? ['planner', 'builder', 'lead', 'builder'] : mode.startsWith('insufficient') ? ['planner', 'builder', 'lead', 'builder'] : mode === 'lead' ? ['planner', 'builder', 'lead', 'lead'] : ['planner', 'builder', 'builder']
    assert.deepEqual(f.requests.map((r) => r.role), expected)
    assert.equal(result.reason, 'no-progress')
    const observation = f.rows.findLast((r) => r.event === 'verdict').observation
    assert.equal(['envelope', 'insufficient', 'insufficient-reordered', 'lead'].includes(mode) ? observation.role : observation.failure, mode === 'lead' ? 'lead' : mode === 'envelope' || mode.startsWith('insufficient') ? 'builder' : mode)
  }
  let builds = 0
  const revised = fakes({ bounds: { planner: 3 }, lead: 'bounce', target: 'planner', edit: (v) => {
    if (v.role === 'builder' && ++builds <= 2) return { ...v, status: 'insufficient', details: { ...v.details, summary: `gap ${builds}` } }
    return v
  } })
  assert.equal((await revised.go()).status, 'done')
  assert.deepEqual(revised.requests.map((r) => r.role), ['planner', 'builder', 'lead', 'planner', 'builder', 'lead', 'planner', 'builder', 'reviewer'])
})

test('a proof failure keeps the open review findings behind the proof item (#2296)', async () => {
  for (const mode of ['proof-no-tests', 'proof-unproven', 'both']) {
    let builds = 0, proofs = 0
    const f = fakes({ review: 1, bounds: { builder: 4 }, proof: () => ++proofs === 2 && mode !== 'proof-no-tests'
      ? { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false }] }
      : { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }, edit: (v) => {
      if (v.role === 'builder' && ++builds === 2 && mode !== 'proof-unproven') v.details.tests = []
      return v
    } })
    assert.equal((await f.go()).status, 'done', mode)
    const turns = f.requests.filter((r) => r.role === 'builder')
    assert.deepEqual(turns[2].feedback.map((item) => item.id), [mode === 'proof-unproven' ? mode : 'proof-no-tests', 'R1'], mode)
    if (mode === 'both') assert.deepEqual(turns[3].feedback.map((item) => item.id), ['proof-unproven', 'R1'])
  }
})

test('plan-revised, mechanical-restart, finish-stop and finish-return feedback carry a summary (#2296)', async () => {
  const result = (lines) => ({ ...redRun(), stderr: `FAIL lib.test.mjs > works\n${'passing output\n'.repeat(lines)}final diagnostic\n` })
  for (const [mode, stop] of [
    ['plan-revised'], ['mechanical-restart'],
    ['finish', { reason: 'exit-nonzero', observation: result(1000) }],
    ['finish', { reason: 'red-after-sleep-rerun', observation: { stage: 'suite', result: result(250) } }],
  ]) {
    let builds = 0
    const f = fakes({ spec: mode === 'finish' ? finishSpec({ guidance: 'Fix it', stop }) : { tier: mode === 'mechanical-restart' ? 'mechanical' : 'build' }, lead: 'bounce', target: 'planner', edit: (v) => {
      if (mode !== 'finish' && v.role === 'builder' && ++builds === 1) return { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } }
      return v
    } })
    assert.equal((await f.go()).status, 'done', mode)
    const ids = mode === 'finish' ? ['finish-stop', 'finish-return'] : [mode]
    for (const id of ids) {
      const item = f.requests.flatMap((r) => r.feedback).find((entry) => entry.id === id)
      assert.equal(typeof item?.summary, 'string', id)
      assert.match(item.summary, /^[^\r\n]*\S[^\r\n]*$/, id)
    }
    if (mode === 'finish') {
      const { observation } = builderTurns(f)[0].feedback.find((item) => item.id === 'finish-stop')
      const rerun = stop.reason === 'red-after-sleep-rerun'
      if (rerun) assert.equal(observation.stage, 'suite')
      const diagnostics = rerun ? observation.result : observation
      assert.ok(!Object.hasOwn(diagnostics, 'stdout') && !Object.hasOwn(diagnostics, 'stderr'), 'raw streams must not reach the builder')
      assert.deepEqual(diagnostics.failingTests, ['works'])
      assert.deepEqual(diagnostics.failingFiles, ['lib.test.mjs'])
      assert.equal(diagnostics.outputTail.length, 1)
      assert.ok(diagnostics.outputTail[0].length <= 2000)
      assert.ok(diagnostics.outputTail[0].endsWith('final diagnostic\n'))
    }
  }
})

const count = (f, role) => f.requests.filter((r) => r.role === role).length
const stopped = (reason) => ({ status: 'stopped', reason, pr: null })

test('a suite timeoutMs above 2147483647 is refused as invalid-input before any effect and 2147483647 reaches the suite', async () => {
  for (const timeoutMs of [2147483648, Number.MAX_SAFE_INTEGER]) {
    const f = fakes({ spec: { suite: { command: 'node', timeoutMs } } })
    assert.deepEqual(await f.go(), stopped('invalid-input'))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.rows, [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason: 'invalid-input', ...fakeCheckpoint, at: 0 }])
  }
  const f = fakes({ spec: { suite: { command: 'node', timeoutMs: 2147483647 } } })
  assert.equal((await f.go()).status, 'done')
  assert.equal(f.seen.suite.timeoutMs, 2147483647)
})


const nth = (role, turn, edit) => (v, r) => (r.role === role && Number(r.id.split('.').at(-1)) === turn ? edit(v) : v)

// MUTATION: treat every envelope as valid and a refused return advances the loop.
test('a refused, unreadable, empty or stale envelope stops the lane and a lead accept never launders it', async () => {
  const cases = {
    'unknown field': [{ edit: (v) => ({ ...v, forbidden: true }) }, 'envelope-refused'],
    'wrong id': [{ edit: (v) => ({ ...v, id: 'stale-return' }) }, 'envelope-refused'],
    'wrong role': [{ edit: (v) => ({ ...v, role: 'builder', details: { summary: 'x' } }) }, 'envelope-refused'],
    'null': [{ edit: () => 'null' }, 'envelope-refused'],
    'array': [{ edit: () => '[]' }, 'envelope-refused'],
    'malformed json': [{ edit: () => '{' }, 'envelope-refused'],
    'incomplete details': [{ edit: (v) => ({ ...v, details: { plan_path: 'p' } }) }, 'envelope-refused'],
    'empty file': [{ edit: () => '' }, 'seat-unmeasured'],
    'EPERM': [{ readError: 'EPERM' }, 'seat-unmeasured'],
    'ENOENT': [{ readError: 'ENOENT' }, 'seat-unmeasured'],
    'seat throws': [{ seatThrows: 'planner' }, 'seat-unmeasured'],
    'seat rejects': [{ seatRejects: 'planner' }, 'seat-unmeasured'],
  }
  for (const [name, [options, reason]] of Object.entries(cases)) {
    const f = fakes({ lead: 'accept', ...options })
    assert.deepEqual(await f.go(), stopped(reason), name)
    assert.equal(count(f, 'lead'), 0, name)
    assert.equal(f.calls.includes('fetch'), false, name)
    assert.equal(count(f, 'builder'), 0, name)
  }
  const stale = fakes({ edit: (v, r) => r.role === 'builder' ? { ...v, id: 'lane.planner.1' } : v })
  assert.deepEqual(await stale.go(), stopped('envelope-refused'))
  assert.equal(stale.calls.includes('proof'), false)
  // An outward batch return that leaves an item out, or leaves one without its citation, goes to ordinary repair.
  const six = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `R${n}`, kind: 'reader', location: `lib.mjs:${n}`, other: `lib.mjs:${n}`, summary: `Wrong value ${n}`, fix: 'Write it' }))
  const left = (request) => request.outwardBatch.items.map(({ id }) => ({ id, result: 'left', reason: 'item-wrong', citation: 'lib.mjs:1' }))
  for (const [name, refused] of [['omitted', (all) => all.slice(1)], ['uncited', ([{ citation: _, ...first }, ...rest]) => [first, ...rest]]]) {
    const run = fakes({ outwardItems: six, edit: (v, r) => r.outwardBatch
      ? { ...v, details: { ...v.details, outwardAnswers: r.repair ? left(r) : refused(left(r)) } } : v })
    assert.equal((await run.go()).status, 'done', name)
    const asked = run.requests.filter(({ outwardBatch }) => outwardBatch)
    assert.deepEqual(asked.map(({ repair }) => Boolean(repair)), [false, true], name)
    assert.equal(asked[0].outwardBatch.items.length, 6, name)
    assert.equal(run.seen.publish.body.match(/\(reader, left: item-wrong\): lib\.mjs:1: /g)?.length, 6, name)
  }
})

// MUTATION: drop the changes-needed branch and the findings never reach a second build.
test('from round 2 the reviewer hears the earlier findings, and a return that drops one is refused', async () => {
  for (const cleanup of ['proven', 'delayed', 'unknown']) {
    const cwd = scratchDir('loop-cancel-suite-'), ready = join(cwd, 'ready.json')
    // Start the detached child's pipe-close delay at cancellation, not at startup.
    // Publish readiness atomically so the review never reads a partially written JSON file.
    const descendant = `process.on('SIGUSR2', () => setTimeout(() => process.exit(0), 3000)); console.log('suite ready'); const { writeFileSync, renameSync } = require('node:fs'), ready = ${JSON.stringify(ready)}; writeFileSync(ready + '.tmp', JSON.stringify({ pgid: process.ppid, pid: process.pid })); renameSync(ready + '.tmp', ready); setTimeout(() => process.exit(0), 10_000)`
    const source = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit', detached: ${cleanup === 'delayed'} }); process.on('SIGTERM', () => ${cleanup === 'delayed' ? "{ child.kill('SIGUSR2'); process.exit(0) }" : "child.kill('SIGTERM')"}); child.on('exit', () => process.exit(0))`
    const f = fakes({ review: 1, deps: { now: Date.now } })
    const suite = f.deps.runSuite, seat = f.deps.runSeat
    let first = true, group, running, cancelled = false
    const probes = []
    f.deps.runSuite = async (input) => {
      if (!first) return suite(input)
      first = false
      input.signal?.addEventListener('abort', () => { cancelled = true }, { once: true })
      running = runSuite({ ...input, cwd, command: process.execPath, args: ['-e', source], timeoutMs: 7000 }, cleanup === 'unknown' ? {
        probeKill: () => {
          probes.push(count(f, 'builder'))
          throw Object.assign(new Error('unknown group'), { code: 'EIO' })
        },
      } : {})
      return running
    }
    f.deps.runSeat = async (request) => {
      if (request.role === 'reviewer' && !group) {
        const deadline = Date.now() + 5000
        while (!group && Date.now() < deadline) {
          try { group = JSON.parse(readFileSync(ready, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
          if (!group) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.ok(group, 'review waits for the suite process to be ready')
      }
      if (request.role === 'builder' && count(f, 'builder') === 1) {
        assert.notEqual(cleanup, 'unknown', 'unknown cleanup cannot release another builder')
        assert.throws(() => process.kill(-group.pgid, 0), { code: 'ESRCH' })
        assert.deepEqual(request.feedback, [finding])
      }
      return seat(request)
    }
    try {
      const result = await f.go()
      const check = f.rows.find((row) => row.event === 'check' && row.check === 'suite')
      assert.equal(check.result.status, cleanup === 'unknown' ? 'unmeasured' : 'cancelled', cleanup)
      assert.equal(cancelled, true, 'review requests cancellation while the suite is running')
      assert.equal(typeof check.seconds, 'number')
      assert.ok(check.seconds > 0)
      assert.match(JSON.parse(f.writes.get(join(f.spec.taskDir, check.outputFile))).stdout, /suite ready/)
      assert.equal(f.requests.some((request) => request.feedback.some((item) => item.id === 'suite-repair')), false)
      if (cleanup !== 'unknown') {
        assert.equal(check.result.reason, 'cancelled')
        assert.equal(check.result.cleanup, 'proven')
        assert.equal(result.status, 'done', `${cleanup}: ${JSON.stringify(result)}`)
        assert.equal(f.rows.filter((row) => row.event === 'check' && row.check === 'suite').at(-1).result.status, 'green')
        assert.match(f.seen.publish.body, /- Suite: green; exit 0;/)
        assert.doesNotMatch(f.seen.publish.body, /Suite: cancelled/)
      } else {
        assert.deepEqual(result, stopped('cleanup-unproven'))
        assert.equal(count(f, 'builder'), 1)
        assert.ok(probes.length > 1 && probes.every((turns) => turns === 1))
        assert.equal(f.seen.publish, undefined)
      }
    } finally {
      if (group) {
        try { process.kill(-group.pgid, 'SIGKILL') } catch {}
        if (cleanup === 'delayed') { try { process.kill(group.pid, 'SIGKILL') } catch {} }
      }
      await running
    }
  }
  const normal = fakes({ review: 1 })
  assert.equal((await normal.go()).status, 'done')
  assert.deepEqual(normal.requests.filter((r) => r.role === 'reviewer').map((r) => r.feedback), [[], [finding]])
  assert.deepEqual(normal.requests.find((r) => r.role === 'reviewer').builderReport, { tests: [{ file: 'lib.test.mjs', title: 'works' }], notes: null })
  for (const mode of ['drop', 'carry', 'bad-closed']) {
    const f = fakes({ review: 1, edit: (v, req) => {
      if (req.role === 'reviewer' && req.feedback.length) {
        v.details.closed = mode === 'bad-closed' ? [{ id: 'R1' }] : []
        if (mode === 'carry') v.details.findings = [{ ...finding, severity: 'should-fix' }]
      }
      return v
    } })
    const result = await f.go()
    assert.equal(result.status, mode === 'carry' ? 'done' : 'stopped')
    if (mode !== 'carry') {
      assert.equal(result.reason, 'envelope-refused')
      assert.ok(f.requests.some((r) => r.role === 'reviewer' && r.repair && r.repair.defects.some((d) => d.includes(mode === 'drop' ? 'R1' : 'details.closed'))))
    }
  }
  const finish = fakes({ spec: finishSpec(), unseated: ['planner'] })
  assert.equal((await finish.go()).status, 'done')
  assert.deepEqual(finish.requests.find((r) => r.role === 'reviewer').feedback, [finding])
  const malformed = fakes({ spec: finishSpec({ findings: [{ ...finding, id: '../bad' }] }), unseated: ['planner'], edit: (v) => { if (v.role === 'reviewer') v.details.closed = []; return v } })
  assert.equal((await malformed.go()).status, 'done')
})

test('a reserve re-review that still asks for changes or returns insufficient stops with no further build or lead consult', async () => {
  for (const mode of ['changes-needed', 'insufficient']) {
    let reviews = 0
    const f = fakes({ review: 10, bounds: { builder: 10, reviewer: 2 }, lead: 'bounce', edit: (v) => {
      if (v.role === 'reviewer' && ++reviews === 3 && mode === 'insufficient') v.status = 'insufficient'
      return v
    } })
    assert.deepEqual(await f.go(), stopped(mode === 'insufficient' ? 'seat-escalated' : 'round-bound'), mode)
    assert.equal(count(f, 'reviewer'), 3, mode)
    assert.equal(count(f, 'builder'), 3, mode)
    assert.equal(count(f, 'lead'), 0, mode)
    assert.equal(f.calls.filter((call) => call === 'proof').length, 3, mode)
    assert.equal(f.calls.includes('commit'), false, mode)
    assert.equal(f.calls.includes('publish'), false, mode)
    if (mode === 'changes-needed') assert.deepEqual(f.rows.findLast((row) => row.status === 'stopped').observation.findings, [finding])
  }
})

test('a passing reserve re-review attributes a blocked retry to the failing step', async () => {
  const red = { ...redRun(), stdout: 'not ok 1 - failing test' }
  const point = { ...finding, id: 'open-point', severity: 'should-fix' }
  const proofRow = { file: 'lib.test.mjs', title: 'works', base: { state: 'green' }, build: { state: 'green' }, reason: 'proof-not-red-on-base' }
  for (const mode of ['suite-repair', 'fast-check', 'proof-unproven', 'proof-no-tests', 'worktree-symlink']) {
    const suite = mode === 'suite-repair', fast = mode === 'fast-check'
    let reviews = 0, builds = 0
    const f = sequenced([green(), green(), suite ? red : green()], {
      review: 2, bounds: { builder: 10, reviewer: 2 },
      ...(fast ? { spec: { fastChecks: ['{projectDir}/verify quick'], projectDir: '/external/project' } } : {}),
      edit: (v) => {
        if (v.role === 'reviewer' && ++reviews === 3 && !suite) v.details.findings = [point]
        if (v.role === 'builder' && ++builds === 4 && mode === 'proof-no-tests') v.details.tests = []
      },
      proof: () => mode === 'proof-unproven' && count(f, 'builder') === 4
        ? { status: 'red', reason: mode, rows: [{ ...proofRow, proven: false }] }
        : { status: 'green', reason: null, rows: [{ file: proofRow.file, title: proofRow.title, proven: true }] },
    })
    if (fast) {
      const run = f.deps.run
      f.deps.run = (input) => input.command !== '/external/project/verify' ? run(input)
        : input.cwd === f.spec.cwd && count(f, 'builder') === 4 ? red : green()
    }
    if (mode === 'worktree-symlink') {
      const run = f.deps.run
      f.deps.run = (input) => input.args.includes('status') && builds === 4 ? { ...green(), stdout: '?? link\0' } : run(input)
      f.deps.lstat = async (path) => ({ isSymbolicLink: () => path === join(f.spec.cwd, 'link') })
    }
    assert.deepEqual(await f.go(), stopped('round-bound'), mode)
    assert.equal(count(f, 'reviewer'), 3, mode)
    assert.equal(count(f, 'builder'), suite ? 3 : 4, mode)
    assert.equal(count(f, 'lead'), 0, mode)
    assert.equal(f.calls.filter((call) => call === 'proof').length, mode === 'proof-unproven' ? 4 : 3, mode)
    assert.equal(f.calls.includes('commit'), false, mode)
    assert.equal(f.calls.includes('publish'), false, mode)
    const observation = f.rows.findLast((row) => row.status === 'stopped').observation
    assert.deepEqual(observation.findings, suite ? [] : [point], mode)
    assert.equal(observation.feedback[0].id, mode)
    if (mode === 'proof-unproven') assert.deepEqual(observation.feedback[0].tests, [proofRow])
    if (suite || fast) assert.deepEqual(observation.feedback[0].failingTests, ['failing test'])
    if (mode === 'worktree-symlink') assert.deepEqual(observation.feedback[0].paths, ['link'])
    if (fast) assert.equal(f.rows.find(({ check }) => check === 'base-fast-check')?.result.status, 'green')
    assert.equal(observation.role, suite ? 'reviewer' : 'builder', mode)
    assert.equal(observation.cause, suite ? undefined : 'open-findings-fix', mode)
  }
})

// MUTATION: let accept pass with no valid envelope and a bound or lead decision stands in for a measurement.
test('a lead accept releases only a valid non-done envelope and never an exhausted bound', async () => {
  const escalated = fakes({ lead: 'accept', edit: (v) => v.id === 'lane.builder.2' ? { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } } : v })
  assert.equal((await escalated.go()).status, 'done')
  assert.equal(count(escalated, 'lead'), 1)
  assert.deepEqual(escalated.requests.find((r) => r.role === 'lead').feedback.map((x) => [x.role, x.reason, x.envelope.status]), [['builder', 'escalate', 'escalate']])

  const point = { ...finding, severity: 'should-fix' }
  const openFix = fakes({ lead: 'accept', edit: (v, request) => {
    if (v.role === 'planner' || v.role === 'builder') v.details.tests = []
    if (v.role === 'reviewer') v.details.findings = [point]
    if (v.role === 'builder' && request.feedback.some(({ id }) => id === point.id)) {
      v.status = 'escalate'
      v.details.question = 'Can this point stay open?'
    }
  } })
  assert.equal((await openFix.go()).status, 'done')
  assert.equal(count(openFix, 'builder'), 2)
  assert.equal(count(openFix, 'lead'), 1)
  assert.ok(openFix.seen.publish.body.includes(`- should-fix: ${point.summary} (${point.location})`))

  // Stop before commit so only the build outcome can prove the batch complete.
  const end = openFix.rows.findLastIndex((row) => row.event === 'stage-end' && row.stage === 'build')
  const root = scratchDir(), taskDir = join(root, 'dt-lane', 'lane', 'task')
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...openFix.spec, cwd: root, taskDir }))
  const plan = openFix.rows.find((row) => row.event === 'envelope' && row.role === 'planner').parsed
  writeFileSync(join(taskDir, 'planner-1.json'), JSON.stringify(plan))
  const journal = [...openFix.rows.slice(0, end + 1), { event: 'verdict', status: 'stopped', reason: 'runner-threw' }]
  writeFileSync(join(taskDir, 'journal.jsonl'), `${journal.map((row) => JSON.stringify(row)).join('\n')}\n`)
  finishLane({ lane: 'lane', root, deps: { platform: 'linux', log: () => {}, spawnDetached: () => 4242 } })
  const { finish } = JSON.parse(readFileSync(join(taskDir, 'finish.json'), 'utf8'))
  assert.equal(finish.outwardSeed.batchPending, false)
  assert.deepEqual(finish.openFixes, { turns: 1, boundEnded: false })

  // A held return never answers its batch's outward items: the accept is refused and the builder is asked again.
  const item = { id: 'R1', kind: 'reader', location: 'lib.mjs:1', other: 'lib.mjs:1', summary: 'Wrong value', fix: 'Write it' }
  const outwardSeed = { id: 'lane.reviewer.1', closedDocs: [], batchPending: true, report: { items: [item], docsIds: [], reason: null } }
  for (const [status, start] of [['escalate', { outwardItems: [item] }], ['insufficient', { spec: finishSpec({ outwardSeed }), unseated: ['planner'], reviewPaths: [' M lib.mjs\0', 'M  lib.mjs\0'] }]]) {
    let leads = 0
    const owing = fakes({ ...start, lead: 'accept', edit: (v, request) => {
      if (v.role === 'lead' && ++leads === 2) v.details = { decision: 'bounce', target: 'builder' }
      if (!request.outwardBatch) return
      if (!leads) Object.assign(v, { status, details: { ...v.details, ...(status === 'escalate' ? { question: 'What next?' } : {}) } })
      else v.details.outwardAnswers = request.outwardBatch.items.map(({ id }) => ({ id, result: 'left', reason: 'item-wrong', citation: 'lib.mjs:1' }))
    } })
    assert.equal((await owing.go()).status, 'done', status)
    assert.deepEqual(owing.requests.filter(({ role }) => role === 'lead').map(({ feedback }) => feedback[0].feedback.some(({ id }) => id === 'accept-owes-answers')), [false, true], status)
    assert.deepEqual(owing.requests.filter(({ outwardBatch }) => outwardBatch).map(({ outwardBatch }) => outwardBatch.items.length), [1, 1], status)
    assert.match(owing.rows.findLast(({ event }) => event === 'pr' || event === 'finish-ready').body ?? owing.seen.publish.body, /R1 \(reader, left: item-wrong\)/, status)
  }

  const exhausted = fakes({ lead: 'accept', review: 10, bounds: { builder: 1, reviewer: 10 } })
  assert.deepEqual(await exhausted.go(), stopped('lead-escalated'))
  assert.equal(count(exhausted, 'lead'), 2)
  assert.equal(exhausted.calls.includes('commit'), false)
  const changes = fakes({ lead: 'accept', review: 10, edit: (v) => v.role === 'reviewer' ? { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } } : v })
  assert.notEqual((await changes.go()).status, 'done')
  assert.equal(changes.calls.includes('suite'), true)

})

// MUTATION: consult a missing lead anyway, or let a bad lead envelope decide.
test('an unseated, refusing or insufficient lead stops without recursion', async () => {
  const none = fakes({ unseated: ['lead'], edit: (v) => v.role === 'builder' ? { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } } : v })
  assert.deepEqual(await none.go(), stopped('lead-unavailable'))
  assert.equal(count(none, 'lead'), 0)
  const bad = fakes({ edit: (v) => v.role === 'builder' ? { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } } : v.role === 'lead' ? { ...v, extra: 1 } : v })
  assert.deepEqual(await bad.go(), stopped('lead-refused'))
  assert.equal(count(bad, 'lead'), 2)
  const insufficient = fakes({ edit: (v) => v.role === 'builder' || v.role === 'lead' ? { ...v, status: 'insufficient' } : v })
  assert.deepEqual(await insufficient.go(), stopped('lead-escalated'))
  assert.equal(count(insufficient, 'lead'), 1)
  const undecided = fakes({ edit: (v) => v.role === 'builder' ? { ...v, status: 'insufficient' } : v.role === 'lead' ? { ...v, status: 'insufficient', details: {} } : v })
  assert.deepEqual(await undecided.go(), stopped('lead-refused'))
  const crashed = fakes({ seatThrows: 'lead', edit: (v) => v.role === 'builder' ? { ...v, status: 'escalate', details: { ...v.details, question: 'What next?' } } : v })
  assert.deepEqual(await crashed.go(), stopped('lead-refused'))
})

const redRun = (code = 1, reason = 'exit-nonzero') => ({ ...green(), status: 'red', code, reason })
const timeoutRun = () => ({ ...green(), status: 'unmeasured', code: null, reason: 'timeout', timedOut: true })

test('a fast-check timeout retries once before proof and warns in lanes and show', async () => {
  const configuredCommand = 'verify quick', first = 'a'.repeat(40), second = 'b'.repeat(40)
  const later = [['cleanup', 'cleanup-unproven'], ['spawn', 'spawn-error'], ['throw', 'runner-threw'], ['last', null]]
  const root = scratchDir('loop-fast-check-'), laneDir = join(root, 'dt-lane', 'lane'), taskDir = join(laneDir, 'task')
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(laneDir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
  for (const mode of ['recovered', 'unchanged', 'changed', 'unknown']) {
    const recovered = mode === 'recovered', changed = mode === 'changed', unknown = mode === 'unknown', timeoutMs = 1
    const f = fakes({ review: recovered ? 0 : 1, spec: { fastChecks: [configuredCommand, ...later.map(([command]) => command)], fastChecksTimeoutMs: timeoutMs } })
    const inputs = [], run = f.deps.run
    // In the recovery case the first attempt itself changes the tree.
    f.deps.measureWorktreeTree = () => {
      if (unknown) {
        if (!inputs.length) throw Object.assign(new Error('git add timed out'), { code: 'ETIMEDOUT' })
        if (builderTurns(f).length === 1 || inputs.length === 2) return 'not an OID'
        return second
      }
      return (recovered && inputs.length > 0) || (changed && builderTurns(f).length > 1) ? second : first
    }
    f.deps.run = (input) => {
      if (input.command === 'verify') return inputs.push(input) <= (recovered ? 1 : unknown ? 3 : 2) ? timeoutRun() : green()
      const next = later.find(([command]) => command === input.command)
      if (!next) return run(input)
      const [, reason] = next
      if (reason === 'runner-threw') throw new Error('fast-check runner failed')
      return reason ? { ...green(), status: 'unmeasured', reason } : green()
    }
    assert.equal((await f.go()).status, 'done', mode)
    assert.equal(builderTurns(f).length, recovered ? 1 : 2, mode)
    const attempts = f.rows.filter((row) => row.event === 'check' && row.check === 'fast-check')
    assert.deepEqual(attempts.filter(({ command }) => command === configuredCommand).map(({ command, tree, treeReason, result, retry }) => [command, tree, treeReason, result.status, result.reason, retry]), [
      [configuredCommand, unknown ? null : first, unknown ? 'ETIMEDOUT' : undefined, 'unmeasured', 'timeout', undefined],
      [configuredCommand, unknown ? null : recovered ? second : first, unknown ? 'invalid-tree' : undefined, recovered ? 'green' : 'unmeasured', recovered ? null : 'timeout', true],
      ...(changed ? [[configuredCommand, second, undefined, 'green', null, undefined]] : []),
      ...(unknown ? [[configuredCommand, null, 'invalid-tree', 'unmeasured', 'timeout', undefined], [configuredCommand, second, undefined, 'green', null, true]] : []),
    ], mode)
    const proof = f.rows.findIndex((row) => row.event === 'stage-start' && row.stage === 'proof')
    assert.ok(proof > 0, mode)
    assert.deepEqual(f.rows.slice(0, proof).filter((row) => attempts.includes(row)).map(({ command, result }) => [command, result.reason]), [
      [configuredCommand, 'timeout'], [configuredCommand, recovered ? null : 'timeout'], ...later,
    ], mode)
    assert.deepEqual(inputs, Array(unknown ? 4 : changed ? 3 : 2).fill({ cwd: f.spec.cwd, command: 'verify', args: ['quick'], lane: f.spec.id, timeoutMs }), mode)
    const verification = f.seen.publish.body.split('## Verification\n')[1].split('\n## ')[0]
    assert.deepEqual(verification.split('\n').filter((line) => line.startsWith('- Fast check:')), [
      ...(mode === 'unchanged' ? [`- Fast check: unmeasured (timeout), ${configuredCommand}`] : []),
      ...later.filter(([, reason]) => reason).map(([command, reason]) => `- Fast check: unmeasured (${reason}), ${command}`),
    ], mode)

    writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(f.spec))
    writeFileSync(join(taskDir, 'journal.jsonl'), f.rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    for (const argv of [[], ['--json']]) {
      let out = ''
      lanes(argv, { root, stdout: (line) => { out += line } })
      if (argv.length === 0) assert.match(out, /^lane \| done \| .* \| Warning: fast-check timeout$/m)
      else {
        const [row] = JSON.parse(out)
        assert.deepEqual([row.status, row.reason, row.warning], ['done', null, 'fast-check timeout'])
      }
    }
    const overview = showLane({ lane: 'lane', deps: { crewRoot: root } })
    assert.equal(overview.match(/^Warning: fast-check timeout$/gm)?.length, 1)
  }
})

// A suite seam that answers from a sequence and counts every invocation; an exhausted sequence throws.
function sequenced(sequence, options = {}) {
  const inputs = []
  const f = fakes(options)
  f.deps.runSuite = async (input) => {
    f.calls.push('suite'); inputs.push(structuredClone(input))
    const next = sequence[inputs.length - 1]
    if (next instanceof Error) throw next
    if (next === undefined) throw new Error('unexpected extra suite run')
    return structuredClone(next)
  }
  return Object.assign(f, { inputs })
}
test('a judge reuses each roles pass on an unchanged recheck tree (#2412)', async () => {
  const A = 'a'.repeat(40), C = 'c'.repeat(40)
  const f = sequenced([green(), green(), redRun(), green()], { spec: { tier: 'judge' },
    rebase: answers({ ...MOVED, head: A }, { ...MOVED, onto: O }, { ...MOVED, head: C }),
    commit: answers({ status: 'green', reason: null, head: A }, { status: 'green', reason: null, head: C }),
    edit: (v) => {
      if (['reviewer', 'tech-lead'].includes(v.role)) v.details.findings = [{ ...finding, id: v.role === 'reviewer' ? 'R1' : 'T1', severity: 'should-fix', summary: `${v.role} note` }]
      return v
    },
  })
  assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: PR })
  assert.equal(count(f, 'reviewer'), 1)
  assert.equal(count(f, 'tech-lead'), 1)
  assert.equal(builderTurns(f).length, 3)
  assert.equal(f.calls.filter((c) => c === 'proof').length, 4)
  assert.equal(f.inputs.length, 4)
  assert.deepEqual(f.rows.filter((r) => r.event === 'review-reused').map(({ role, tree, verdict }) => ({ role, tree, verdict })), ['reviewer', 'tech-lead', 'reviewer', 'tech-lead'].map((role) => ({ role, tree: 'e'.repeat(40), verdict: 'pass' })))
  assert.equal(f.rows.filter((r) => r.event === 'verdict' && r.status === 'reviewed').length, 2)
  assert.match(f.seen.publish.body, /## Open points\n- should-fix R1: reviewer note \(lib.mjs:1\)\n  also raised as T1 \(should-fix\): tech-lead note/)
})

const EFFECTS = ['paths', 'commit', 'fetch', 'publish-paths', 'rebase', 'publish']
const PUBLISH_EFFECTS = EFFECTS.filter((effect) => effect !== 'fetch')

test('a finish pass journals saved budgets and retries proof once without reading current policy', async () => {
  const timedOut = { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'timeout',
    base: { state: null, reason: 'timeout' }, build: { state: null, reason: 'not-run' } }] }
  const proven = { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }
  for (const [name, onboarded, proofTimeoutMs, retry] of [
    ['retry at twice the original budget', true, 120_000, 240_000],
    ['retry at the cap', true, 1_500_000_000, 2_147_483_647],
    ['legacy lane', false, 120_000], ['standard lane', 'standard', 120_000], ['hash-only lane', 'hash-only', 120_000],
  ]) {
    const cwd = scratchDir('finish-timeouts-'), projectDir = scratchDir('finish-project-'), suiteTimeoutMs = 600_000
    const record = { suite: 'node {projectDir}/suite.mjs', proof: [], proofTimeoutMs, suiteTimeoutMs }
    const hash = projectHash(record), project = { ...record, onboarded: { hash } }
    const policy = onboarded && onboarded !== 'hash-only' ? { project, projectDir, onboarded: hash } : onboarded ? { onboarded: hash } : {}
    const f = fakes({ proof: retry ? answers(timedOut, proven) : undefined,
      spec: { ...(onboarded === 'standard' ? {} : finishSpec()), cwd, ...policy, proofTimeoutMs, suite: { command: 'node', args: [join(projectDir, 'suite.mjs')], timeoutMs: suiteTimeoutMs } } })
    const proofInputs = [], starts = [], handles = [], prove = f.deps.proveTests
    let disposed = 0
    const base = onboarded === 'standard' ? 'a'.repeat(40) : MOVED.onto
    const handle = { base, dispose: () => { disposed++ } }
    f.deps.prepareBaseProof = (input, deps) => {
      starts.push(input)
      assert.equal(deps.runSuite, f.deps.run)
      return handle
    }
    f.deps.proveTests = (input, deps) => { proofInputs.push(input); handles.push(deps.preparedBase); return prove(input) }
    const run = f.deps.run
    f.deps.run = (input) => {
      assert.ok(input.args.every((arg) => !arg.includes('.crew/project.json')), name)
      return run(input)
    }
    const rebase = f.deps.rebaseBranch
    f.deps.rebaseBranch = (input) => {
      writeFileSync(join(projectDir, 'project.json'), JSON.stringify({ ...project, proofTimeoutMs: 900_000, suiteTimeoutMs: 1_800_000 }))
      return rebase(input)
    }
    const outcome = await f.go()
    if (onboarded === 'hash-only') {
      assert.equal(outcome.reason, 'not-onboarded')
      assert.match(outcome.error.message, /restart the lane from its brief/)
      assert.deepEqual(f.rows.at(-1).observation, outcome.error)
      assert.deepEqual([starts, proofInputs, f.requests], [[], [], []])
      continue
    }
    assert.equal(outcome.status, 'done', `${name}: ${outcome.reason ?? 'no stop'}`)
    assert.deepEqual(starts, [{ cwd, base, timeoutMs: proofTimeoutMs, lane: f.spec.id, tests: undefined, ...policy }], name)
    assert.deepEqual(proofInputs.map(({ project, projectDir, onboarded }) => onboarded ? { project, projectDir, onboarded } : {}), proofInputs.map(() => policy), name)
    assert.equal(handles[0], handle, name)
    if (retry) assert.equal(handles[1], undefined, name)
    assert.equal(disposed, 1, name)
    assert.deepEqual(proofInputs.map((input) => input.timeoutMs), retry ? [proofTimeoutMs, retry] : [proofTimeoutMs], name)
    assert.equal(f.seen.suite.timeoutMs, suiteTimeoutMs, name)
    assert.deepEqual(f.seen.suite.args, [join(projectDir, 'suite.mjs')], name)
    const checks = f.rows.filter((r) => r.event === 'check' && (r.check === 'proof' || r.check === 'suite'))
    assert.deepEqual(checks.map((r) => [r.check, r.timeoutMs]),
      !onboarded || onboarded === 'standard' ? [['proof', undefined], ['suite', undefined]]
        : [['proof', proofTimeoutMs], ...(retry ? [['proof', retry]] : []), ['suite', suiteTimeoutMs]], name)
    if (!retry) continue
    assert.deepEqual(proofInputs[1], { ...proofInputs[0], timeoutMs: retry }, name)
    assert.deepEqual(checks.slice(0, 2).map(({ result, retryOfTimeoutMs }) => [result.status, result.reason, result.proofTimeoutMs, retryOfTimeoutMs]),
      [['unmeasured', 'proof-timeout', proofTimeoutMs, undefined], ['green', null, undefined, proofTimeoutMs]], name)

    const ready = f.rows.findLast((row) => row.event === 'finish-ready')
    assert.equal(ready?.proofChecked, true, name)
    const root = scratchDir(), taskDir = join(root, 'dt-lane', 'lane', 'task')
    mkdirSync(taskDir, { recursive: true })
    writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...f.spec, taskDir }))
    const first = f.rows.indexOf(checks[0]), second = f.rows.indexOf(checks[1])
    for (const mode of [...(retry === 240_000 ? ['unpaired', 'prior round', 'suite row', 'unrelated test', 'different original budget'] : []), 'paired']) {
      const journal = structuredClone(f.rows)
      if (mode === 'unpaired') journal.splice(first, 1)
      if (mode === 'prior round') journal.splice(second - 1, 0, { event: 'stage-start', stage: 'suite-repair' })
      if (mode === 'suite row') journal[first].check = 'suite'
      if (mode === 'unrelated test') journal[first].result.rows[0].title = 'another test'
      writeFileSync(join(taskDir, 'journal.jsonl'), journal.map((row) => JSON.stringify(row)).join('\n') + '\n')
      if (mode === 'different original budget') {
        const changed = { ...project, proofTimeoutMs: proofTimeoutMs - 1 }
        writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...f.spec, taskDir, project: changed, proofTimeoutMs: changed.proofTimeoutMs }))
      } else writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...f.spec, taskDir }))
      let published = 0
      const decision = decideFinish({ lane: 'lane', root, choice: 'accept', deps: {
        git: () => assert.fail('accept must not read project policy from Git'),
        run: async () => ({ ...green(), stdout: `${ready.head}\n` }),
        openPullRequest: async () => { published++; return { status: 'green', reason: null, pr: PR } },
        log: () => {},
      } })
      if (mode === 'paired') assert.deepEqual((await decision).pr, PR, name)
      else await assert.rejects(decision, { reason: 'onboarding-stale' }, mode)
      assert.equal(published, mode === 'paired' ? 1 : 0, mode)
    }
  }
})

// MUTATION: invert which finish red gets an unchanged-tree re-run.
test('a finish first red repairs immediately unless a sleep-credited re-run passes', async () => {
  const spec = { ...finishSpec(), suite: { command: 'node', args: ['--test', 'lane.test.mjs'], timeoutMs: 1800000 } }
  const f = sequenced([{ ...redRun(7), stdout: SPEC_OUT, stderr: TAP_OUT, sleep_credited_s: 5.05 }, green()], { spec, checkedTree: () => ({ ...green(), stdout: String(count(f, 'builder')).repeat(40) }) })
  assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: null })
  assert.equal(builderTurns(f).length, 2)
  assert.deepEqual(f.calls.slice(f.calls.indexOf('suite'), f.calls.lastIndexOf('suite') + 1), ['suite', 'seat:builder', 'build-paths', 'proof', 'review-paths', 'suite-stage', 'checked-tree', 'seat:reviewer', 'suite'])
  const feedback = builderTurns(f)[1].feedback.find((item) => item.id === 'suite-repair')
  assert.equal(feedback.summary, 'The project suite is red after your change: node --test lane.test.mjs. Fix the failing tests. This is your only repair turn.')
  assert.equal(feedback.checkout, f.spec.cwd)
  assert.deepEqual(feedback.failingTests, ['anchor spans remain current', 'exhibit census remains current'])
  assert.deepEqual(feedback.failingFiles, ['skills/qa-test-writing/exhibits.test.mjs:42:1', '/virtual/checkout/skills/ux/exhibits.test.mjs:73:1'])
  assert.deepEqual(feedback.outputTail, [`${SPEC_OUT}\n${TAP_OUT}`])
  assert.ok(feedback.outputTail[0].length <= 2000)
  assert.equal(f.inputs.length, 2)
  assert.deepEqual(f.inputs[1], f.inputs[0])
  assert.deepEqual(f.inputs[0], { cwd: '/virtual/checkout', command: 'node', args: ['--test', 'lane.test.mjs'], timeoutMs: 1800000, suiteLock: undefined, lane: f.spec.id })
  assert.equal(f.calls.filter((c) => c === 'proof').length, 2)
  assert.equal(count(f, 'reviewer'), 2)
  assert.deepEqual(f.rows.filter((r) => r.event === 'check' && r.check === 'suite').map((r) => [r.result.status, r.result.sleep_credited_s]), [['red', 5.05], ['green', undefined]])
  assert.match(f.seen.commit.body, /- Suite: green; exit 0; node --test lane\.test\.mjs\.\n?$/)
  const report = JSON.parse(f.writes.get('/virtual/task/finish-report.json'))
  assert.ok(report.measurements.includes('- Suite: green; exit 0; node --test lane.test.mjs.'))
  assert.match(report.body, /- Suite: green; exit 0; node --test lane\.test\.mjs\./)
  assert.doesNotMatch(f.seen.commit.body + JSON.stringify(report), /redCode|re-run after red|re-run after a red/)
  assert.equal(f.calls.includes('publish'), false)

  const slept = sequenced([{ ...redRun(), sleep_credited_s: 30 }, green()], { spec: { ...spec, suiteLock: true } })
  assert.deepEqual(await slept.go(), { status: 'done', reason: null, pr: null })
  assert.deepEqual(slept.calls.slice(slept.calls.indexOf('suite'), slept.calls.lastIndexOf('suite') + 1), ['suite', 'suite'])
  const input = { ...f.inputs[0], suiteLock: true }
  assert.deepEqual(slept.inputs, [input, input])
  assert.equal(builderTurns(slept).length, 1)
  assert.equal(count(slept, 'reviewer'), 1)
  const attempts = slept.rows.filter((r) => r.stage === 'suite')
  assert.deepEqual(attempts.map(({ event, result, outcome }) => [event, (result ?? outcome)?.status]), [
    ['stage-start', undefined], ['check', 'red'], ['stage-end', 'red'],
    ['stage-start', undefined], ['check', 'green'], ['stage-end', 'green'],
  ])
  assert.equal(attempts[1].result.reason, 'exit-nonzero')
  assert.equal(attempts[2].outcome.sleep_credited_s, 30)
  assert.ok(slept.rows.some((r) => r.event === 'finish-ready' && r.status === 'ready-for-operator'))

  // #2520: a red that prints a declared environment signature is re-run once, with no builder turn.
  const envSpec = { ...spec, environmentSignatures: ['PoolTimedOut'] }
  const envRed = { ...redRun(), stderr: 'open test store: Database(PoolTimedOut)' }
  const env = sequenced([envRed, green()], { spec: envSpec })
  assert.deepEqual(await env.go(), { status: 'done', reason: null, pr: null })
  assert.deepEqual(env.calls.slice(env.calls.indexOf('suite'), env.calls.lastIndexOf('suite') + 1), ['suite', 'suite'])
  assert.equal(builderTurns(env).length, 1)
  assert.equal(env.rows.filter((r) => r.event === 'check' && r.check === 'suite').at(-1).environmentSignature, 'PoolTimedOut')
  const broken = sequenced([envRed, envRed], { spec: envSpec })
  assert.equal((await broken.go()).reason, 'red-after-environment-rerun')
  assert.equal(builderTurns(broken).length, 1)
  // A red without the signature, first or after a matching red, is an ordinary red: the builder repairs it.
  const otherRed = { ...redRun(), stderr: 'AssertionError: stale' }
  for (const sequence of [[otherRed, green()], [envRed, otherRed, green()]]) {
    const repaired = sequenced(sequence, { spec: envSpec, checkedTree: () => ({ ...green(), stdout: String(count(repaired, 'builder')).repeat(40) }) })
    assert.deepEqual(await repaired.go(), { status: 'done', reason: null, pr: null })
    assert.equal(builderTurns(repaired).length, 2)
    assert.ok(builderTurns(repaired)[1].feedback.some((item) => item.id === 'suite-repair'))
    assert.equal(repaired.calls.filter((c) => c === 'suite').length, sequence.length)
  }
})

const SPEC_OUT = ['ℹ failing tests:', 'test at skills/qa-test-writing/exhibits.test.mjs:42:1', '✖ anchor spans remain current (2ms)', '  AssertionError: stale'].join('\n')
const TAP_OUT = ['not ok 1 - exhibit census remains current', '  ---', "  location: '/virtual/checkout/skills/ux/exhibits.test.mjs:73:1'", '  ...'].join('\n')
const redOut = (stdout) => ({ ...redRun(1), stdout })
const builderTurns = (f) => f.requests.filter((r) => r.role === 'builder')

// MUTATION: drop the omitted count from suite-repair feedback.
test('suite-repair feedback counts the failing tests past the list bound', async () => {
  const many = sequenced([redOut(Array.from({ length: 45 }, (_, i) => `not ok ${i + 1} - failure ${i + 1}`).join('\n')), green()])
  await many.go()
  const feedback = builderTurns(many)[1].feedback.find((item) => item.id === 'suite-repair')
  assert.equal(feedback.failingTests.length, 40)
  assert.equal(feedback.failingTestsOmitted, 5)
  const few = sequenced([redOut('not ok 1 - only failure'), green()])
  await few.go()
  assert.ok(!Object.hasOwn(builderTurns(few)[1].feedback.find((item) => item.id === 'suite-repair'), 'failingTestsOmitted'))
})

test('a red suite tail keeps the failing line past the tail bound', async () => {
  for (const line of ['FAIL [ 0.123s] crate::module test_name', 'test path::name ... FAILED', ' FAIL  src/widget.test.ts > widget > renders', '  × handles input 12ms', '✖ node failure (2ms)', 'not ok 1 - tap failure']) {
    const f = sequenced([redOut(`${line}\n${'trailing output\n'.repeat(200)}`), green()])
    await f.go()
    const tail = builderTurns(f)[1].feedback.find((item) => item.id === 'suite-repair').outputTail[0]
    assert.ok(tail.includes(line), line)
    assert.ok(tail.length <= 2000, `tail length: ${tail.length}`)
    assert.ok(tail.endsWith('trailing output\n'))
  }
  const early = `✖ ${'early'.repeat(30)}`
  const displaced = '✖ displaced failure (2ms)'
  const displacedRun = sequenced([redOut(`${early}\n${'padding\n'.repeat(40)}${displaced}\n${'z'.repeat(1950)}`), green()])
  await displacedRun.go()
  const displacedTail = builderTurns(displacedRun)[1].feedback.find((item) => item.id === 'suite-repair').outputTail[0]
  assert.ok(displacedTail.includes(early))
  assert.ok(displacedTail.includes(displaced))
  assert.ok(displacedTail.length <= 2000)

  const longLines = [`✖ ${'a'.repeat(598)}`, `✖ ${'b'.repeat(598)}`]
  const longRun = sequenced([redOut(`${longLines.join('\n')}\n${'z'.repeat(2000)}`), green()])
  await longRun.go()
  const longTail = builderTurns(longRun)[1].feedback.find((item) => item.id === 'suite-repair').outputTail[0]
  for (const line of longLines) assert.ok(longTail.includes(line))
  assert.ok(longTail.length <= 2000)

  const summary = Array.from({ length: 21 }, (_, i) => `✖ failure ${i} with a long test name (2ms)\ntest at /virtual/checkout/long/path/test-${i}.test.mjs:42:1\n  AssertionError: diagnostic ${i}`).join('\n')
  const nodeRun = sequenced([redOut(`${'earlier output\n'.repeat(200)}failing tests:\n${summary}`), green()])
  await nodeRun.go()
  const nodeTail = builderTurns(nodeRun)[1].feedback.find((item) => item.id === 'suite-repair').outputTail[0]
  assert.ok(nodeTail.includes('AssertionError: diagnostic 20'))
  assert.ok(nodeTail.length <= 2000)

  for (const count of [10, 20]) {
    const blocks = Array.from({ length: count }, (_, i) => [
      `✖ failure ${i} ${'long test name '.repeat(4)}(2ms)`,
      `test at /virtual/checkout/${'long-path/'.repeat(4)}test-${i}.test.mjs:42:1`,
      `  AssertionError: diagnostic ${i} ${'details '.repeat(8)}`,
      ...Array.from({ length: 7 }, (_, frame) => `    at frame${frame} (/virtual/checkout/${'stack-path/'.repeat(5)}file.mjs:42:1)`),
    ].join('\n')).join('\n')
    const f = sequenced([redOut(`failing tests:\n${blocks}`), green()])
    await f.go()
    const tail = builderTurns(f)[1].feedback.find((item) => item.id === 'suite-repair').outputTail[0]
    assert.ok(tail.includes('AssertionError:'), `${count} failures lost diagnostics`)
    assert.ok(tail.length <= 2000, `${count} failures: tail length ${tail.length}`)
  }
})
// MUTATION: retry a repaired red or let it reach commit and publication.
test('a finish red after repair stops without an unchanged-tree retry', async () => {
  const after = { ...redRun(2), stderr: TAP_OUT }
  const f = sequenced([redOut(SPEC_OUT), after, green()], { spec: finishSpec(), checkedTree: () => ({ ...green(), stdout: String(count(f, 'builder')).repeat(40) }) })
  assert.deepEqual(await f.go(), stopped('exit-nonzero'))
  assert.equal(builderTurns(f).length, 2)
  assert.equal(f.inputs.length, 2)
  assert.deepEqual(f.calls.slice(f.calls.indexOf('suite')), ['suite', 'seat:builder', 'build-paths', 'proof', 'review-paths', 'suite-stage', 'checked-tree', 'seat:reviewer', 'suite'])
  assert.equal(f.calls.filter((c) => c === 'proof').length, 2)
  assert.equal(count(f, 'reviewer'), 2)
  assert.deepEqual(f.rows.findLast((r) => r.status === 'stopped').observation, after)
  assert.deepEqual(f.rows.filter((r) => r.event === 'check' && r.check === 'suite').map((r) => r.result.status), ['red', 'red'])
  for (const effect of PUBLISH_EFFECTS) assert.equal(f.calls.slice(f.calls.indexOf('seat:builder')).includes(effect), false, effect)
  assert.equal(f.writes.has('/virtual/task/finish-report.json'), false)
})

// MUTATION: let an unmeasured check or non-done repair bounce into more builders.
test('an unmeasured post-repair suite or non-done finish repair stops without publication', async () => {
  for (const post of [timeoutRun(), new Error('crashed'), { ...green(), code: 4 }]) {
    const r = sequenced([redRun(), post, green()], { spec: finishSpec() })
    assert.equal((await r.go()).status, 'stopped')
    assert.equal(builderTurns(r).length, 2)
    assert.equal(r.inputs.length, 2)
    for (const effect of PUBLISH_EFFECTS) assert.equal(r.calls.slice(r.calls.indexOf('seat:builder')).includes(effect), false, effect)
  }
  for (const status of ['insufficient', 'escalate']) {
    const r = sequenced([redRun(), green()], { spec: finishSpec(), lead: 'bounce', edit: (v, req) => req.role === 'builder' && req.feedback.some((item) => item.id === 'suite-repair') ? { ...v, status } : v })
    assert.equal((await r.go()).status, 'stopped')
    assert.equal(builderTurns(r).length, 2)
    assert.equal(count(r, 'lead'), 0)
    for (const effect of PUBLISH_EFFECTS) assert.equal(r.calls.slice(r.calls.indexOf('seat:builder')).includes(effect), false, effect)
  }
})

test('three ref-lock fetch failures stop with the last attempt (#2400)', async () => {
  for (const finish of [false, true]) for (const afterCommit of [false, true]) {
    const failures = [1, 2, 3].map((n) => ({ ...redRun(128), stderr: `cannot lock ref: attempt ${n}` }))
    const results = [...(afterCommit ? [green(), green()] : []), ...failures]
    const waits = [], next = answers(...results)
    const f = fakes({ spec: finish ? finishSpec() : {}, fetch: next,
      deps: { sleep: async (ms) => { waits.push(ms); f.calls.push(`sleep:${ms}`) } } })
    assert.deepEqual(await f.go(), stopped('exit-nonzero'))
    assert.deepEqual(waits, [1000, 2000])
    const start = afterCommit ? f.calls.indexOf('commit') + 1 : f.calls.indexOf('fetch')
    assert.deepEqual(f.calls.slice(start), ['fetch', 'sleep:1000', 'fetch', 'sleep:2000', 'fetch'])
    assert.deepEqual(f.rows.filter((r) => r.event === 'check' && r.check === 'fetch').map((r) => r.result),
      results.map((r) => ({ ...r, stdoutBytes: 0, stderrBytes: Buffer.byteLength(r.stderr) })))
    assert.deepEqual(f.rows.find((r) => r.event === 'verdict' && r.status === 'stopped').observation, failures[2])
  }
})

// MUTATION: continue past a failed publication effect and a later effect runs on an unproven state.
test('a failed commit, fetch, rebase or publish stops every later effect and returns one enum reason', async () => {
  const bad = (reason) => ({ status: 'red', reason })
  const cases = [
    [{ commit: bad('nothing-to-commit') }, 'nothing-to-commit', 'commit'],
    [{ commit: { status: 'green', reason: null } }, 'runner-threw', 'commit'],
    [{ fetch: { ...green(), status: 'unmeasured', code: null, reason: 'timeout' } }, 'timeout', 'fetch'],
    [{ fetch: { ...green(), code: 128 } }, 'runner-threw', 'fetch'],
    [{ rebase: { status: 'red', reason: 'rebase-conflict', conflicts: ['x'] } }, 'rebase-conflict', 'rebase'],
    [{ rebase: { status: 'green', reason: null } }, 'runner-threw', 'rebase'],
    [{ publish: { status: 'unmeasured', reason: 'pr-unmeasured' } }, 'pr-unmeasured', 'publish'],
    [{ publish: { status: 'green', reason: null, pr: null } }, 'runner-threw', 'publish'],
    [{ publish: { status: 'green', reason: null } }, 'runner-threw', 'publish'],
    [{ publish: { status: 'red', reason: 'invented' } }, 'runner-threw', 'publish'],
  ]
  for (const [options, reason, failedAt] of cases) {
    const f = fakes(options)
    assert.deepEqual(await f.go(), stopped(reason), failedAt)
    const order = ['commit', 'fetch', 'rebase', 'publish']
    assert.deepEqual(f.calls.filter((c) => order.includes(c)), ['fetch', ...(failedAt === 'fetch' ? [] : ['rebase']), ...(failedAt === 'fetch' || failedAt === 'rebase' ? [] : ['fetch', ...order.slice(0, order.indexOf(failedAt) + 1)])])
    assert.ok(LOOP_REASONS.includes(reason))
  }
  const thrown = fakes({ throwCheck: 'rebase' })
  assert.deepEqual(await thrown.go(), stopped('runner-threw'))
  assert.equal(thrown.calls.includes('publish'), false)
})

// MUTATION: close a stage only after its work succeeds and a stage that throws is left open in the journal.
test('a stage whose work throws still ends in the journal and the lane stops runner-threw', async () => {
  // a rejection with no string form makes describe() throw inside the seat turn, so the exception reaches the stage
  const f = fakes({ deps: { runSeat: async () => { throw Object.create(null) } } })
  assert.deepEqual(await f.go(), stopped('runner-threw'))
  const ends = f.rows.filter((r) => r.event === 'stage-start' || r.event === 'stage-end')
  assert.deepEqual(ends.map((r) => [r.event, r.stage]), [['stage-start', 'plan'], ['stage-end', 'plan']])
  assert.equal(typeof ends[1].outcome.threw.message, 'string')
})

test('a failing journal append leaves the lane outcome unchanged and the result carries the unwritten count and the described error', async () => {
  for (const mode of ['sync', 'async', 'reject']) for (const stoppedRun of [false, true]) {
    let count = 0
    const error = Object.assign(new Error('first failure'), { code: 'EPERM' })
    const next = () => ++count === 1 ? error : new Error('later failure')
    const journal = mode === 'sync' ? () => { throw next() } : mode === 'async' ? async () => { throw next() } : () => Promise.reject(next())
    const options = stoppedRun ? { proof: { status: 'unmeasured', reason: 'timeout', rows: [] } } : {}
    const expected = await fakes(options).go()
    const result = await fakes({ ...options, journal }).go()
    assert.deepEqual({ status: result.status, reason: result.reason, pr: result.pr }, expected)
    assert.deepEqual(result.journal, { unwritten: count, error: { code: 'EPERM', message: 'first failure' } })
    assert.ok(count > 0)
  }
  const result = await fakes({ journal: () => { throw Object.create(null) } }).go()
  assert.deepEqual(result.journal.error, { code: null, message: 'unprintable error' })
})

// MUTATION: skip input validation and an unsupported or malformed lane starts effects.
test('an unsupported shape, invalid input or unsound seam is refused before dependency effects', async () => {
  const cases = [
    [{ shape: 'stepped' }, 'unsupported-shape'], [{ shape: 'finish' }, 'invalid-input'], [{ shape: undefined }, 'unsupported-shape'],
    [{ tier: 'rigorous' }, 'invalid-input'], [{ id: '' }, 'invalid-input'], [{ cwd: 3 }, 'invalid-input'], [{ taskDir: undefined }, 'invalid-input'],
    [{ brief: '' }, 'invalid-input'],
    [{ suite: null }, 'invalid-input'], [{ suite: { command: '' } }, 'invalid-input'],
    [{ source: '' }, 'invalid-input'], [{ source: undefined }, 'invalid-input'], [{ source: 7 }, 'invalid-input'], [{ branch: undefined }, 'invalid-input'], [{ base: undefined }, 'invalid-input'],
    [{ closes: 12 }, 'invalid-input'],
  ]
  for (const [spec, reason] of cases) {
    const f = fakes({ spec })
    assert.deepEqual(await f.go(), stopped(reason), JSON.stringify(spec))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.rows, spec.id === '' || Object.hasOwn(spec, 'taskDir') && spec.taskDir === undefined ? [] : [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason, ...fakeCheckpoint, at: 0 }])
  }
  for (const name of ['runSeat', 'journal', 'readFile', 'proveTests', 'openPullRequest', 'run']) {
    const f = fakes({ deps: { [name]: undefined } })
    assert.deepEqual(await f.go(), stopped('invalid-input'), name)
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.rows, name === 'journal' ? [] : [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason: 'invalid-input', ...fakeCheckpoint, at: 0 }])
  }
  assert.deepEqual(await runLoop(null, {}), stopped('invalid-input'))
  const { status, reason, pr } = await runLoop(fakes().spec)
  assert.deepEqual({ status, reason, pr }, stopped('invalid-input'))
})

// MUTATION: let a mkdir failure continue and the seats write into a task directory that does not exist.
test('a task directory that cannot be made stops the lane before any seat', async () => {
  const f = fakes({ deps: { mkdir: async () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) } } })
  assert.deepEqual(await f.go(), stopped('runner-threw'))
  assert.equal(count(f, 'planner'), 0)
})

test('a protected path the suite writes after the review-time path check stops the lane before the commit', async () => {
  for (const spec of [{ tier: 'mechanical' }, {}]) {
    const f = fakes({ spec: { ...spec, protectedPaths: ['crew/loop.mjs'] }, unseated: spec.tier ? ['planner', 'reviewer', 'lead'] : [], paths: ' M lib.mjs\0 M crew/loop.mjs\0',
      edit: (v) => { if (v.role === 'builder') v.details.subject = 'docs(crew): fix typo'; return v } })
    assert.deepEqual(await f.go(), stopped('dirty-worktree'), spec.tier ?? 'build')
    assert.equal(f.calls.includes('commit'), false)
    assert.equal(f.rows.some((r) => r.event === 'tier-raised'), false)
  }
  const raised = fakes({ spec: { protectedPaths: ['crew/loop.mjs'] }, reviewPaths: ' M crew/loop.mjs\0', paths: 'M  crew/loop.mjs\0' })
  assert.equal((await raised.go()).status, 'done')
})

// MUTATION: commit anyway when the status read is unusable and unmeasured paths are committed as an empty list.
test('a changed-path read that is denied, interrupted, non-green or malformed stops before the commit', async () => {
  const bad = (fields) => ({ pathsResult: { ...green(), stdout: ' M a.mjs\0', ...fields } })
  const cases = {
    'EPERM': { throwCheck: 'paths' },
    'ENOENT': bad({ status: 'unmeasured', reason: 'spawn-failed', code: null, stdout: '' }),
    'EINTR': bad({ status: 'unmeasured', reason: 'interrupted', code: null, signal: 'SIGINT' }),
    'red': bad({ status: 'red', reason: 'exit-nonzero', code: 128 }),
    'signal': bad({ signal: 'SIGKILL' }),
    'timeout': bad({ timedOut: true }),
    'nonzero green': bad({ code: 1 }),
    'no stdout': bad({ stdout: undefined }),
    'truncated': { paths: ' M a.mjs' },
    'dangling rename': { paths: 'R  new.mjs\0' },
    'empty source': { paths: 'R  new.mjs\0\0' },
    'short record': { paths: ' M\0' },
    'bad status': { paths: 'xx a.mjs\0' },
    'quoted line': { paths: ' M "a b.mjs"\n' },
    'absolute': { paths: ' M /etc/passwd\0' },
    'parent': { paths: ' M ../a.mjs\0' },
    'git dir': { paths: ' M .git/config\0' },
    'directory': { paths: '?? dir/\0' },
  }
  for (const [name, options] of Object.entries(cases)) {
    const f = fakes(options)
    assert.deepEqual(await f.go(), stopped('paths-unmeasured'), name)
    assert.equal(f.calls.includes('commit'), false, name)
    assert.equal(f.calls.filter((c) => c === 'fetch').length, 2, name)
    assert.equal(f.rows.find((r) => r.event === 'verdict' && r.status === 'stopped').reason, 'paths-unmeasured', name)
  }
})

// MUTATION: import an old runtime module, or wire the loop into one, and the isolated lane is no longer isolated.
test('the loop imports only its pinned modules and only the lean bridge imports it', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const source = readFileSync(join(dir, 'loop.mjs'), 'utf8')
  const specifiers = [...source.matchAll(/^(?:import|} from|export [^\n]* from)[^'\n]*'([^']+)'/gm)].map((m) => m[1]).sort()
  assert.deepEqual(specifiers, ['./agents.mjs', './base-ci.mjs', './board.mjs', './checkpoint.mjs', './checks.mjs', './ci-learning.mjs', './lane-core.mjs', './lane-overlap.mjs', './loop-continuation.mjs', './onboard.mjs', './outward-check.mjs', './pause-state.mjs', './pr-template.mjs', './proof.mjs', './protocols.mjs', './review-continuity.mjs', 'node:async_hooks', 'node:crypto', 'node:fs/promises', 'node:path', 'node:util'])
  for (const [file, expected] of [
    ['board.mjs', ['./checks.mjs', './lane-core.mjs', './protocols.mjs', 'node:crypto', 'node:fs', 'node:path', 'node:timers/promises']],
    ['lane-overlap.mjs', ['./lane-core.mjs', './lean-source.mjs', './protocols.mjs', 'node:fs', 'node:path', 'node:util']],
    ['lean-source.mjs', ['./checks.mjs', './lane-core.mjs', './lean-journal-order.mjs', './protocols.mjs', './run-pid.mjs', 'node:fs', 'node:path']],
    ['lean-journal-order.mjs', []],
    ['loop-continuation.mjs', ['./checkpoint.mjs', './lane-core.mjs', 'node:async_hooks', 'node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:v8']],
    ['pause-state.mjs', ['./run-pid.mjs', 'node:crypto', 'node:fs', 'node:path']],
    ['outward-check.mjs', ['./lane-core.mjs', './proof.mjs', './protocols.mjs', 'node:crypto', 'node:fs', 'node:fs/promises', 'node:path', 'node:timers/promises', 'node:util']],
    ['pr-template.mjs', ['./checks.mjs']],
    ['review-continuity.mjs', ['./lane-core.mjs']],
    ['run-pid.mjs', ['./lean-journal-order.mjs', 'node:child_process', 'node:fs', 'node:path']],
  ]) {
    const imports = [...readFileSync(join(dir, file), 'utf8').matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).sort()
    assert.deepEqual(imports, expected, file)
  }
  const checkpointImports = [...readFileSync(join(dir, 'checkpoint.mjs'), 'utf8').matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).sort()
  assert.deepEqual(checkpointImports, ['./lane-core.mjs', 'node:child_process', 'node:crypto', 'node:fs', 'node:path'])
  const baseCi = readFileSync(join(dir, 'base-ci.mjs'), 'utf8')
  const baseCiImports = [...baseCi.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).sort()
  assert.deepEqual(baseCiImports, ['./checks.mjs', './lane-core.mjs', 'node:child_process', 'node:util'])
  const laneCore = readFileSync(join(dir, 'lane-core.mjs'), 'utf8')
  const laneCoreImports = [...laneCore.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1])
  assert.ok(laneCoreImports.length > 0 && laneCoreImports.every((name) => name.startsWith('node:')))
  const importers = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs') && e.name !== 'loop.mjs')
    .map((e) => join(e.parentPath, e.name))
    .filter((path) => /['"][^'"]*\/loop\.mjs['"]/.test(readFileSync(path, 'utf8')))
  assert.deepEqual(importers, [join(dir, 'lean.mjs')])
})

// MUTATION: interpolate the source raw and an embedded newline forges a measurement row.
test('the PR body carries no ## Acceptance block, even for an archived spec with acceptance ids (PD6)', async () => {
  const forged = 'x\n- Suite: green; exit 0.'
  const f = fakes({
    spec: { source: forged, acceptance: ['A1', 'A2'], brief: '## Acceptance\n- (A1) old\n- (A2) old' }, review: 1,
  })
  assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: PR })
  assert.ok(f.seen.publish.body.includes('Source: x - Suite: green; exit 0.'))
  assert.ok(!f.seen.publish.body.includes('## Acceptance'))
  assert.equal(f.seen.publish.body.split('\n').filter((line) => line.startsWith('- Suite:')).length, 1)
})

// MUTATION: omit the pre-suite staging, or stage more than the measured paths, and the suite misses a new file or the commit grows.
test('the suite runs after exactly the measured changed paths are staged, again after a repair, and an unusable staging stops before the suite (SB1)', async () => {
  const f = fakes({ reviewPaths: ' M lib.mjs\0?? new.test.mjs\0R  b.mjs\0a.mjs\0' })
  assert.equal((await f.go()).status, 'done')
  assert.deepEqual(f.seen['suite-stage'], { cwd: '/virtual/checkout', command: 'git', args: ['--literal-pathspecs', 'add', '--', 'lib.mjs', 'new.test.mjs'] })
  assert.deepEqual(f.calls.slice(f.calls.indexOf('suite-stage')), ['suite-stage', 'checked-tree', 'suite', 'seat:reviewer', 'paths', 'checked-tree', ...EFFECTS.slice(1)])
  const r = sequenced([redRun(1), green()], { checkedTree: () => ({ ...green(), stdout: String(count(r, 'builder')).repeat(40) }) })
  assert.equal((await r.go()).status, 'done')
  assert.equal(r.calls.filter((c) => c === 'suite-stage').length, 2)
  const at = r.calls.lastIndexOf('seat:builder')
  assert.deepEqual(r.calls.slice(at), ['seat:builder', 'build-paths', 'proof', 'review-paths', 'suite-stage', 'checked-tree', 'suite', 'seat:reviewer', 'paths', 'checked-tree', ...EFFECTS.slice(1)])
  for (const stageResult of [{ ...green(), status: 'red', code: 1, reason: 'exit-nonzero' }, { ...green(), code: 3 }, { status: 'unmeasured', reason: 'timeout' }]) {
    const g = fakes({ stageResult })
    assert.equal((await g.go()).status, 'stopped')
    for (const later of ['suite', 'commit', 'publish']) assert.equal(g.calls.includes(later), false, later)
  }
})

// MUTATION: stage every changed path (a staged deletion or a rename source has no pathspec) and the stage stops the lane before the suite.
test('with real git the suite sees a new file and staging survives a staged deletion, a staged rename and a deletion through suite repair (SB1)', async () => {
  const dir = scratchDir('lean-stage-')
  {
    const g = (...args) => repoGit(dir, ...args)
    g('init', '-q')
    for (const name of ['lib.mjs', 'gone.txt', 'moved.txt', 'later.txt']) writeFileSync(join(dir, name), `${name}\n`)
    g('add', '.'); g('commit', '-qm', 'base')
    g('rm', '-q', 'gone.txt'); g('mv', 'moved.txt', 'renamed.txt')
    writeFileSync(join(dir, 'lib.mjs'), 'changed\n'); writeFileSync(join(dir, 'new.test.mjs'), 'new\n'); unlinkSync(join(dir, 'later.txt'))
    const real = (input) => {
      try { return { ...green(), stdout: execFileSync(input.command, input.args, { cwd: dir, encoding: 'utf8' }) } } catch (error) { return { ...green(), status: 'red', code: error.status ?? 1, reason: 'exit-nonzero', stderr: String(error.stderr) } }
    }
    const f = sequenced([redRun(1), green()], { spec: { cwd: dir } })
    const listed = []
    const fallback = f.deps.run
    f.deps.run = async (input) => (input.command === 'git' && (input.args.includes('add') || input.args.includes('status'))) ? real(input) : fallback(input)
    const suite = f.deps.runSuite
    f.deps.runSuite = async (input) => { listed.push(g('ls-files').split('\n')); return suite(input) }
    assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: PR })
    assert.equal(listed.length, 2)
    for (const files of listed) {
      assert.ok(files.includes('new.test.mjs'))
      assert.ok(files.includes('renamed.txt'))
      assert.equal(files.includes('later.txt') || files.includes('gone.txt') || files.includes('moved.txt'), false)
    }
    assert.equal(f.calls.filter((c) => c === 'seat:builder').length, 2)
  }
})

// ---- finish shape (lean plan 3.5): a stopped lane re-entered by its builder ----
const STOP = { reason: 'mutations-survived', observation: { stage: 'mutations', detail: 'A1 survived' } }
const finishSpec = (over = {}) => ({
  shape: 'finish',
  finish: { planPath: '/virtual/task/plan.md', subject: 'fix(crew): planned lane', mutations: [MUTATION], stop: STOP, findings: [finding], turnOffset: 3, ...over },
})
test('a stopped review round preserves findings and checkpoints only after the suite ends (#2655)', async () => {
  const red = { ...redRun(), stderr: 'open test store: Database(PoolTimedOut)' }
  for (const [reason, suite] of [
    ['red-after-environment-rerun', [red, red]],
    ['timeout', [timeoutRun()]],
    ['signal', [{ ...green(), status: 'unmeasured', reason: 'signal', code: null, signal: 'SIGKILL' }]],
    ['suite-lock-timeout', [{ ...green(), status: 'unmeasured', reason: 'suite-lock-timeout', code: null }]],
  ]) {
    const root = scratchDir(), taskDir = join(root, 'dt-lane', 'lane', 'task')
    mkdirSync(taskDir, { recursive: true })
    const plan = 'Preserve the review finding.\n'
    const f = sequenced(suite, { review: 1, plan, spec: { cwd: root, taskDir, environmentSignatures: ['PoolTimedOut'], suiteLock: reason === 'suite-lock-timeout' } })
    assert.deepEqual(await f.go(), stopped(reason))

    const verdicts = f.rows.filter((row) => row.event === 'verdict')
    assert.deepEqual(verdicts.map((row) => row.status), ['reviewed', 'stopped'], reason)
    assert.equal(verdicts[0].role, undefined)
    assert.equal(verdicts[0].verdict, 'changes-needed')
    assert.deepEqual(verdicts[0].findings, [finding])
    assert.equal(verdicts[1].reason, reason)
    assert.equal(f.rows.at(-1), verdicts[1])

    writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(f.spec))
    writeFileSync(join(taskDir, 'plan.md'), plan)
    writeFileSync(join(taskDir, 'planner-1.json'), await f.deps.readFile(f.requests[0].returnPath))
    writeFileSync(join(taskDir, 'journal.jsonl'), f.rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const guidance = join(root, 'guidance.txt')
    writeFileSync(guidance, 'Fix the review finding.')
    const launched = await decideFinish({ lane: 'lane', root, choice: 'return', file: guidance, deps: {
      spawnDetached: () => 4242, holdIdleSleep: () => {}, log: () => {},
    } })
    const returned = fakes({ spec: JSON.parse(readFileSync(launched.specPath, 'utf8')) })
    assert.deepEqual(await returned.go(), { status: 'done', reason: null, pr: null })
    assert.deepEqual(builderTurns(returned)[0].feedback.filter((item) => item.id === finding.id), [finding])
  }

  const f = fakes({ seatThrows: 'reviewer' })
  const gate = Promise.withResolvers(), events = []
  let aborted = false
  f.deps.runSuite = async ({ signal }) => {
    signal?.addEventListener('abort', () => { aborted = true }, { once: true })
    await gate.promise
    events.push('suite ended')
    return timeoutRun()
  }
  f.deps.captureCheckpoint = () => { events.push('checkpoint'); return fakeCheckpoint }
  const journal = f.deps.journal
  f.deps.journal = async (row) => {
    await journal(row)
    if (row.event === 'check' && row.check === 'suite') events.push('suite check')
    if (row.event === 'stage-end' && ['review', 'suite'].includes(row.stage)) events.push(`${row.stage} stage-end`)
    if (row.event === 'verdict' && row.status === 'stopped') events.push('stop')
  }
  const pending = f.go()
  try {
    await new Promise(setImmediate)
    assert.deepEqual(events, ['review stage-end'], 'no capture or stop while the suite is held')
    assert.equal(aborted, true, 'the failed review aborts the suite')
  } finally {
    gate.resolve()
    await pending
  }
  assert.deepEqual(await pending, stopped('seat-unmeasured'))
  assert.deepEqual(events, ['review stage-end', 'suite ended', 'suite check', 'suite stage-end', 'checkpoint', 'stop'])
  const verdicts = f.rows.filter((row) => row.event === 'verdict')
  assert.deepEqual(verdicts.map(({ status, reason, stage }) => ({ status, reason, stage })), [{ status: 'stopped', reason: 'seat-unmeasured', stage: 'review' }])
  assert.equal(f.rows.at(-1), verdicts[0])
})

test('a finish consult distinguishes imported tech-lead findings from reviewer findings with the same id (#2375)', async () => {
  const checkedTree = 'e'.repeat(40)
  const shouldFix = { id: 'T1', severity: 'should-fix', location: 'lib.mjs:1', summary: 'Tech-lead fix' }
  const consider = { ...shouldFix, id: 'T2', severity: 'consider', summary: 'Tech-lead note' }
  const closed = { ...shouldFix, id: 'T3', summary: 'Closed tech-lead fix' }
  const reviewerFix = { ...shouldFix, summary: 'Reviewer fix' }
  const reviewerClosed = { ...closed, summary: 'Closed reviewer fix' }
  const passFix = { ...shouldFix, id: 'T4', summary: 'Tech-lead pass fix' }
  const techMust = { ...finding, summary: 'Tech-lead blocker' }
  const hiddenFix = { ...reviewerFix, id: techMust.id, summary: 'Hidden reviewer fix' }
  const newTechMust = { ...techMust, id: 'T5', summary: 'New tech-lead blocker' }
  const secondBlock = { verdict: 'changes-needed', findings: [newTechMust] }
  for (const [role, priorTree, secondTurns] of [
    ['reviewer'], ['tech-lead'], ['mixed'],
    ['missing', null, 1], ['stale', 'd'.repeat(40), 1], ['matching', checkedTree, 0], ['blocking', null, 1], ['blocking-carry', null, 1],
    ['blocking-collision', null, 1], ['unseated', null, 0], ['unseated', 'd'.repeat(40), 0], ['failed', null, 1], ['changes-needed', null, 2],
  ]) {
    const consult = secondTurns === undefined
    const unseatedPass = role === 'unseated' && priorTree != null
    const collision = role === 'blocking-collision'
    const matching = role === 'matching', blocking = role === 'blocking' || collision, stale = role === 'stale', blockingCarry = role === 'blocking-carry'
    const reviewerHistory = matching || blocking
    const reviewerPass = { verdict: 'pass', findings: collision ? [hiddenFix] : [] }
    const pass = { verdict: 'pass', findings: [passFix, consider] }
    if (matching) pass.findings.push({ ...passFix, id: 23 }, { severity: 'consider', location: consider.location, summary: 'Pass consider without an ID' })
    const root = scratchDir(), task = join(root, 'dt-lane', 'lane', 'task')
    mkdirSync(task, { recursive: true })
    const planner = { role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'planned', details: { subject: 'fix(crew): planned lane', plan_path: '/virtual/task/plan.md', tests: [{ file: 'lib.test.mjs', title: 'works' }], files_in_scope: ['lib.mjs'] } }
    const builder = { role: 'builder', id: 'lane.builder.2', status: 'done', summary: 'built', details: { summary: 'built', tests: [{ file: 'lib.test.mjs', title: 'works' }] } }
    const rows = [
      { event: 'envelope', role: 'planner', id: planner.id, parsed: planner, defects: [], error: null },
      { event: 'envelope', role: 'builder', id: builder.id, parsed: builder, defects: [], error: null },
      ...(consult ? [
        ...(role === 'mixed' ? [{ event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings: [{ ...finding, id: 'R2' }] }] : []),
        { event: 'verdict', status: 'reviewed', role: role === 'mixed' ? 'tech-lead' : role, verdict: 'changes-needed', findings: [{ ...finding, id: 'T1' }] },
        { event: 'verdict', status: 'stopped', stage: 'build', reason: 'round-bound' },
      ] : [
        ...(reviewerHistory ? [{ event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings: [finding, reviewerFix, reviewerClosed] }] : []),
        ...(priorTree != null ? [
          { event: 'stage-start', stage: 'checked-tree' },
          { event: 'check', check: 'checked-tree', result: { ...green(), stdout: `${'f'.repeat(40)}\n` } },
          { event: 'stage-start', stage: 'second-review' },
          { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'changes-needed', findings: [techMust, shouldFix, closed] },
        ] : []),
        { event: 'stage-start', stage: 'checked-tree' },
        { event: 'check', check: 'checked-tree', stage: 'checked-tree', result: { ...green(), stdout: `${priorTree ?? checkedTree}\n` } },
        ...(reviewerHistory ? [{ event: 'stage-end', stage: 'review', outcome: { envelope: { status: 'done', details: {
          ...reviewerPass, closed: [finding, reviewerClosed].map(({ id }) => ({ id, evidence: 'fixed' })),
        } } } }] : []),
        { event: 'verdict', status: 'reviewed', ...reviewerPass },
        { event: 'stage-start', stage: 'second-review' },
        ...(priorTree === null ? [] : [
          { event: 'stage-end', stage: 'second-review', outcome: { envelope: { status: 'done', details: {
            ...pass, closed: [techMust, closed].map(({ id }) => ({ id, evidence: 'fixed' })),
          } } } },
          { event: 'verdict', status: 'reviewed', role: 'tech-lead', ...pass },
        ]),
        ...(matching ? [{ event: 'review-reused', role: 'tech-lead', verdict: 'pass', tree: checkedTree }] : []),
        ...(blocking || blockingCarry ? [
          { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'changes-needed', findings: blocking ? [techMust, shouldFix] : [techMust, shouldFix, closed] },
          ...(blockingCarry ? [
            { event: 'stage-start', stage: 'second-review' },
            { event: 'stage-end', stage: 'second-review', outcome: { envelope: { status: 'done', details: {
              ...secondBlock, closed: [techMust, closed].map(({ id }) => ({ id, evidence: 'fixed' })),
            } } } },
            { event: 'verdict', status: 'reviewed', role: 'tech-lead', ...secondBlock },
          ] : []),
          { event: 'verdict', status: 'stopped', stage: 'build', reason: 'round-bound' },
        ] : [{ event: 'verdict', status: 'stopped', stage: 'second-review', reason: 'seat-unmeasured', observation: { role: 'tech-lead' } }]),
      ]),
    ]
    writeFileSync(join(task, 'lean.json'), JSON.stringify({ ...fakes().spec, cwd: root, taskDir: task, tier: consult || blocking || blockingCarry ? 'judge' : 'build' }))
    writeFileSync(join(task, 'planner-1.json'), JSON.stringify(planner))
    writeFileSync(join(task, 'journal.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)
    finishLane({ lane: 'lane', root, deps: { platform: 'linux', log: () => {}, spawnDetached: () => 4242 } })
    const { shape, tier, finish } = JSON.parse(readFileSync(join(task, 'finish.json'), 'utf8'))
    if (matching) assert.deepEqual(finish.techLeadPassFindings, [shouldFix, passFix, consider])
    let state = 0, builds = 0
    const f = fakes({ spec: { shape, tier, finish }, review: consult ? 1 : 0, lead: 'bounce', secondReview: role === 'changes-needed' ? 1 : 0,
      seatThrows: role === 'failed' ? 'tech-lead' : undefined, deps: { repoState: () => String(state++) }, edit: (v) => {
        if (consult && v.role === 'builder' && ++builds === 1) return { ...v, status: 'insufficient', details: { ...v.details, gap: 'gap' } }
        if (v.role === 'reviewer' && v.details.verdict === 'changes-needed') {
          v.details.findings = [{ ...finding, id: 'T1' }]
          v.details.closed = role === 'mixed' ? [{ id: 'R2', evidence: 'fixed' }] : []
        } else if ((reviewerHistory && v.role === 'reviewer') || ((blocking || stale || blockingCarry) && v.role === 'tech-lead')) {
          v.details.closed = v.details.closed.filter(({ id }) => id !== shouldFix.id)
        }
        return v
      },
    })
    if (!consult && role !== 'unseated') {
      const resolveAgents = f.deps.resolveAgents
      f.deps.resolveAgents = (tier) => {
        const roster = resolveAgents(tier)
        roster.seats['tech-lead'] = { ...roster.seats.reviewer }
        return roster
      }
    }
    const result = await f.go()
    if (consult) {
      assert.equal(result.status, 'done', role)
      assert.equal(f.requests.filter((r) => r.role === 'lead').length, 2, role)
      assert.equal(f.rows.filter((r) => r.event === 'lead-bound-refund').length, role === 'reviewer' ? 1 : 2, role)
      continue
    }
    const reviews = f.requests.filter((r) => r.role === 'reviewer')
    assert.equal(reviews.length, 1, role)
    // The reviewer sees the blocker, not its own open should-fix under the same ID, and closing the blocker leaves that point open.
    if (collision) assert.deepEqual(reviews[0].feedback.filter(({ id }) => id === techMust.id), [techMust])
    assert.equal(new Set(f.requests.filter((r) => r.role === 'tech-lead').map((r) => r.id)).size, secondTurns, role)
    const ready = f.rows.findIndex((r) => r.event === 'finish-ready')
    if (role === 'failed') {
      assert.deepEqual(result, stopped('seat-unmeasured'))
      assert.equal(ready, -1)
      const stop = f.rows.findLast((r) => r.event === 'verdict' && r.status === 'stopped')
      assert.equal(stop.stage, 'second-review')
      assert.equal(stop.observation.role, 'tech-lead')
      continue
    }
    assert.equal(result.status, 'done', role)
    assert.ok(ready >= 0, role)
    assert.equal(f.rows[ready].reviewRounds, 1, role)
    const secondRows = f.rows.slice(0, ready).filter((r) => r.role === 'tech-lead')
    assert.equal(secondRows.filter((r) => r.event === 'verdict' && r.status === 'reviewed' && r.verdict === 'pass').length, secondTurns > 0 ? 1 : 0, role)
    if (matching) assert.ok(secondRows.some((r) => r.event === 'review-reused' && r.tree === checkedTree))
    if (unseatedPass) assert.ok(secondRows.every((r) => r.event !== 'review-reused'), role)
    if (reviewerHistory || stale || blockingCarry || unseatedPass) {
      const expected = unseatedPass ? [shouldFix, passFix] : matching ? [reviewerFix, shouldFix, passFix] : stale || blockingCarry ? [shouldFix] : [shouldFix, reviewerFix, ...(collision ? [hiddenFix] : [])]
      if (blocking) assert.deepEqual(builderTurns(f)[0].feedback.filter(({ severity }) => severity), [techMust, shouldFix])
      if (blockingCarry) {
        assert.deepEqual(builderTurns(f)[0].feedback.filter(({ severity }) => severity), [newTechMust])
        assert.deepEqual(f.requests.find((r) => r.role === 'tech-lead').feedback, [shouldFix])
        const techTurns = f.requests.filter((r) => r.role === 'tech-lead')
        assert.deepEqual(techTurns[0].importedBlockers, [newTechMust])
        assert.ok(techTurns.slice(1).every((r) => r.importedBlockers === undefined))
      }
      if (stale) {
        assert.deepEqual(f.requests.find((r) => r.role === 'tech-lead').feedback, [shouldFix, passFix])
        assert.ok(secondRows.filter((r) => r.event === 'review-reused').every((r) => r.tree === checkedTree), 'only reuse the fresh pass')
      }
      assert.deepEqual(builderTurns(f).slice(1).map((turn) => turn.feedback), [expected.map((point) => ({ ...point, role: point === reviewerFix || point === hiddenFix ? 'reviewer' : 'tech-lead' }))], role)
      const open = f.rows[ready].body.split('## Open points\n')[1]?.split('\n\n')[0]
      const [first, ...repeats] = [...expected, ...(matching ? [consider] : [])]
      assert.equal(open, [`- ${first.severity}${repeats.length ? ` ${first.id}` : ''}: ${first.summary} (${first.location})`,
        ...repeats.map(({ id, severity, summary }) => `  also raised as ${id} (${severity}): ${summary}`)].join('\n'), role)
      assert.deepEqual(publishedOpenFindings([...rows, ...f.rows, { event: 'pr', stage: 'publish', pr: PR },
        { event: 'finish-decision', choice: 'accept' }], tier), expected, role)
    }
    if (role === 'changes-needed') assert.deepEqual(builderTurns(f)[1].feedback, [{ ...finding, id: 'T1' }])
  }
})

test('a finish run builder receives the lead rulings from its finish spec (#2341)', async () => {
  const rulings = [{ id: 'lead-bounce', summary: 'ruling 0' }]
  const f = fakes({ spec: finishSpec({ rulings }), unseated: ['planner'] })
  assert.equal((await f.go()).status, 'done')
  assert.ok(builderTurns(f)[0].feedback.some((item) => item.id === rulings[0].id && item.summary === rulings[0].summary))
  for (const bad of [null, {}, [null], [{}], [{ summary: '' }]]) {
    assert.equal((await fakes({ spec: finishSpec({ rulings: bad }), unseated: ['planner'] }).go()).reason, 'invalid-input')
  }
})

test('a pre-build planning return resumes planning and publishes without accept', async () => {
  const plan = { role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'Held plan', details: {
    subject: 'fix(crew): held plan', plan_path: '/virtual/task/plan.md', tests: [], files_in_scope: ['held.mjs'],
  } }
  for (const [decision, archived] of [['plan', false], ['accept', false], ['accept', true], ['bounce', false], ['escalate', false]]) {
    const plannerEntry = decision === 'plan'
    const held = plannerEntry ? { role: 'planner', id: plan.id, status: 'escalate', summary: 'Baseline unresolved', details: { question: 'Approve the baseline?' } } : structuredClone(plan)
    if (archived) delete held.details.tests
    const guidance = 'The baseline is approved.'
    const testsRequired = decision !== 'accept' || archived
    const retryProof = testsRequired && !plannerEntry
    let builds = 0
    const observation = { question: 'Approve the baseline?', stderr: `${'x'.repeat(5000)}final diagnostic\n` }
    const f = fakes({ spec: finishSpec({ subject: null, planPath: null, findings: [], turnOffset: 80, guidance,
      stop: { reason: plannerEntry ? 'seat-escalated' : STOP.reason, observation },
      planning: { entry: plannerEntry ? 'planner' : 'lead', plan: plannerEntry ? null : held, planner: { returnPath: '/virtual/task/planner-1.json', parsed: held, defects: [], error: null }, observation } }),
      lead: decision, target: 'planner', edit: (v) => {
        if (v.role === 'builder' && (!testsRequired || (retryProof && ++builds === 1))) v.details.tests = []
        if (v.role === 'lead') {
          if (decision === 'bounce') v.details.instructions = 'Revise the plan with the approved baseline.'
          if (decision === 'escalate') v.details.question = 'Which new checklist should I use?'
        }
        return v
      } })
    const result = await f.go()
    const entry = plannerEntry ? 'planner' : 'lead'
    assert.deepEqual(f.requests.map((r) => r.role), [entry, ...(decision === 'escalate' ? [] : [...(decision === 'bounce' ? ['planner'] : []), 'builder', ...(retryProof ? ['builder'] : []), 'reviewer'])], decision)
    assert.equal(f.requests[0].id, `lane.${entry}.81`)
    if (!plannerEntry) assert.deepEqual(f.requests[0].feedback[0].envelope, held)
    for (const r of f.requests.filter((r) => ['lead', 'planner'].includes(r.role))) {
      assert.equal(r.feedback.find((item) => item.id === 'finish-return').guidance, guidance)
      const { observation: resumed } = r.feedback.find((item) => item.id === 'planning-resume')
      assert.equal(resumed.question, observation.question)
      assert.ok(!Object.hasOwn(resumed, 'stderr'), 'raw stderr must not reach the planning seat')
      assert.equal(resumed.outputTail.length, 1)
      assert.ok(resumed.outputTail[0].length <= 2000)
      assert.ok(resumed.outputTail[0].endsWith('final diagnostic\n'))
    }
    if (decision === 'escalate') {
      assert.equal(result.reason, 'lead-escalated')
      assert.equal(f.rows.at(-1).observation.question, 'Which new checklist should I use?')
      assert.equal(f.rows.some((r) => r.event === 'finish-ready'), false)
      assert.equal(f.calls.includes('fetch'), false)
      assert.equal(f.calls.includes('publish'), false)
    } else {
      assert.deepEqual(result, { status: 'done', reason: null, pr: PR }, decision)
      assert.deepEqual(f.rows.find((r) => r.event === 'pr')?.pr, PR)
      assert.equal(f.rows.some((r) => r.event === 'finish-ready'), false)
      const builder = f.requests.find((r) => r.role === 'builder')
      assert.equal(builder.planPath, plan.details.plan_path)
      // The first builder turn after a planning return still gets the stop, clipped, and the operator guidance.
      const stopItem = builder.feedback.find((item) => item.id === 'finish-stop')
      assert.ok(stopItem, decision)
      if (plannerEntry) assert.ok(stopItem.observation.stderr === undefined && Array.isArray(stopItem.observation.outputTail))
      assert.equal(builder.feedback.find((item) => item.id === 'finish-return')?.guidance, guidance)
      assert.deepEqual(builder.filesInScope, decision === 'accept' ? ['held.mjs'] : ['lib.mjs'])
      assert.equal(builder.testsRequired, testsRequired)
      if (retryProof) assert.equal(builderTurns(f)[1].feedback[0].id, 'proof-no-tests')
      assert.equal(f.calls.includes('proof'), testsRequired)
      if (!testsRequired) {
        assert.match(f.seen.commit.body, /proof: none, no criterion is machine-checked/)
        assert.match(f.seen.publish.body, /Proof: no criterion is machine-checked\./)
      }
      assert.equal(f.seen.publish.title, f.seen.commit.subject)
      assert.equal(f.seen.commit.subject, decision === 'accept' ? plan.details.subject : 'fix(crew): planned lane')
      if (decision === 'bounce') assert.ok(f.requests[1].feedback.some((item) => item.id === 'lead-bounce' && item.summary === 'Revise the plan with the approved baseline.'))
    }
    assert.ok(!f.discardArgs.some((args) => args.includes('--hard') || args.includes('clean')))
  }
})

test('a committed finish-ready return after conflict resolution proves against the rebase base and ends with one commit (#2399)', async () => {
  await committedReadyReturn(true)
  await committedReadyReturn(true, { commitDuringBuild: true })
})

test('a published rebase replaces only the journal-leased PR head', { timeout: 120_000 }, async (t) => {
  for (const diagnosis of ['pending', 'flaky', 'repeated', 'same', 'different', 'unavailable', 'dirty']) {
    await committedReadyReturn(true, { republish: 'hand-ci', diagnosis })
  }
  await committedReadyReturn(true, { republish: 'hand-lane', capped: true, mock: t.mock })
  for (const unavailable of ['invalid', 'missing', 'outside']) await committedReadyReturn(true, { republish: 'hand-lane', unavailable })
  await committedReadyReturn(true, { republish: 'hand-ci', refusals: ['mismatch', 'dirty', 'mergeable', 'closed', 'merged', 'unknown', 'hash-only'], mock: t.mock })
  // unknown: GitHub recomputes mergeability after admission; the detached run must not re-require CONFLICTING.
  for (const republish of ['clean', 'legacy', 'legacy-scanned', 'modern']) await committedReadyReturn(false, { republish })
  for (const republish of ['matched', 'stale', 'unknown']) await committedReadyReturn(true, { republish, capped: republish === 'matched', mock: t.mock })
  await committedReadyReturn(false, { republish: 'ci-repaired' })
  await committedReadyReturn(false, { republish: 'ci-repair', diagnosis: 'different' })
  for (const republish of ['questionless', 'lead-bounce']) await committedReadyReturn(false, { republish })
})

async function committedReadyReturn(conflict, { stop = false, commitDuringBuild = false, republish, refusals, mock, diagnosis = 'pending', capped, unavailable, adopted } = {}) {
  const hand = republish?.startsWith('hand-'), repairCi = republish === 'ci-repair', ci = republish === 'hand-ci' || repairCi
  const mechanical = adopted === 'mechanical', repaired = republish === 'ci-repaired'
  const continuity = republish === 'continuity', cleanRecheck = republish === 'clean-recheck'
  const fixRetry = ['questionless', 'lead-bounce'].includes(republish), matched = republish === 'matched'
  const finishHistory = ['legacy', 'legacy-scanned', 'modern'].includes(republish), modern = republish === 'modern', legacyScanned = republish === 'legacy-scanned'
  const dirtyPaths = diagnosis === 'dirty' ? Array.from({ length: DIRTY_PATHS_MAX + 3 }, (_, i) => `gone-${String(i).padStart(2, '0')}`) : []
  const flake = ['flaky', 'repeated'].includes(diagnosis), signature = 'test environment offline'
  const ciStop = diagnosis === 'repeated' ? 'red-after-environment-rerun' : diagnosis === 'same' ? 'ci-base-red'
    : ['different', 'unavailable'].includes(diagnosis) ? 'ci-red' : null
  const root = scratchDir('finish-return-'), cwd = join(root, 'checkout'), remote = join(root, 'origin.git')
  const taskDir = join(root, 'dt-lane', 'lane', 'task')
  mkdirSync(cwd); mkdirSync(taskDir, { recursive: true })
  const g = (...args) => repoGit(cwd, ...args)
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 'Crew Test'); g('config', 'user.email', 'crew@example.invalid')
  repoGit(root, 'init', '--bare', '-q', remote)
  g('remote', 'add', 'origin', remote)
  const shared = cleanRecheck ? '\n// Leave context between the lane and upstream edits.\n\nexport const other = 0\n' : ''
  writeFileSync(join(cwd, 'lib.mjs'), "export const value = 'old'\n" + shared)
  g('add', '.'); g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD').trim()
  g('checkout', '-qb', 'lane')
  const named = { file: 'new.test.mjs', title: 'the returned build works' }
  writeFileSync(join(cwd, 'lib.mjs'), "export const value = 'new'\n" + shared)
  writeFileSync(join(cwd, 'build.txt'), 'original build\n')
  writeFileSync(join(cwd, named.file), `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from './lib.mjs'\ntest('${named.title}', () => assert.equal(value, 'new'))\n`)
  g('add', '.'); g('commit', '-qm', 'committed build')
  if (hand) {
    writeFileSync(join(cwd, 'build.txt'), 'operator follow-up\n')
    g('commit', '-qam', 'operator follow-up')
  }
  const buildHead = g('rev-parse', 'HEAD').trim()
  if (mechanical || repaired) {
    writeFileSync(join(cwd, 'build.txt'), 'follow-up build\n')
    g('commit', '-qam', 'follow-up build')
  }
  const head = g('rev-parse', 'HEAD').trim()
  if (conflict || republish) {
    g('checkout', '-q', 'main')
    if (conflict) writeFileSync(join(cwd, 'lib.mjs'), "export const value = 'upstream'\n")
    else if (cleanRecheck) writeFileSync(join(cwd, 'lib.mjs'), "export const value = 'old'\n" + shared.replace('other = 0', 'other = 1'))
    else writeFileSync(join(cwd, 'upstream.txt'), 'disjoint base change\n')
    g('add', '.'); g('commit', '-qm', 'advance base')
    g('checkout', '-q', 'lane')
  }
  g('push', '-q', 'origin', 'main', ...(republish ? ['lane'] : []))
  const onto = g('rev-parse', 'refs/remotes/origin/main').trim()
  const planPath = join(taskDir, 'plan.md')
  const planner = { role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'planned', details: {
    subject: 'fix(crew): returned build', plan_path: planPath, tests: [named], files_in_scope: ['lib.mjs', 'build.txt', named.file, 'return.txt'],
  } }
  const spec = { ...fakes().spec, cwd, taskDir, suite: { command: process.execPath, args: ['--test', named.file] },
    ...(continuity ? { reviewPartLines: 3 } : {}),
    ...(hand ? { fastChecks: ['node --check lib.mjs'], tier: 'judge' } : mechanical ? { tier: 'mechanical' } : modern || legacyScanned ? { tier: 'judge' } : {}),
    ...(ci || repaired ? { suiteGate: 'ci', ciTimeoutMs: 90_000, environmentSignatures: [signature] } : {}),
  }
  const history = [
    { event: 'run-start', run_id: 'lane' },
    { event: 'envelope', role: 'planner', id: planner.id, parsed: planner, defects: [], error: null },
    { event: 'envelope', role: 'builder', id: 'lane.builder.2', parsed: { role: 'builder', id: 'lane.builder.2', status: 'done', summary: 'built', details: { summary: 'built', tests: [named] } }, defects: [], error: null },
    { event: 'verdict', stage: 'review', status: 'stopped', ...STOP },
    { event: 'commit', stage: 'commit', head },
    { event: 'finish-ready', status: 'ready-for-operator', head, subject: planner.details.subject, body: 'measured', reviewRounds: 1 },
  ]
  if (unavailable === 'invalid') planner.details.plan_path = null
  if (unavailable === 'outside') {
    planner.details.plan_path = join(root, 'outside.md')
    writeFileSync(planner.details.plan_path, 'Not in the task directory.\n')
  }
  if ((!ci || repairCi) && !mechanical && unavailable !== 'missing') {
    writeFileSync(planPath, 'Return the committed build.\n')
    writeFileSync(join(taskDir, 'planner-1.json'), JSON.stringify(planner))
  }
  if (capped) {
    const project = { suite: `${process.execPath} --test ${named.file}`, proof: [], maxActiveLanes: 1 }
    const onboarded = projectHash(project)
    Object.assign(spec, { project: { ...project, onboarded: { hash: onboarded } }, projectDir: join(root, 'projects/github.com/o/r'), onboarded, proofTimeoutMs: 120_000 })
    spec.suite.timeoutMs = 1_800_000
  }
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(spec))
  const journal = join(taskDir, 'journal.jsonl')
  const pr = { number: 12, url: 'https://github.com/o/r/pull/12', state: 'OPEN', headRefName: 'lane', baseRefName: 'main' }
  const ref = 'refs/heads/lane'
  const originalBody = hand ? 'Operator PR description.' : undefined
  const fast = [], commands = [], ciHeads = []
  let body = originalBody, competing, pushArgs, clock = 0, refusal, reruns = 0
  let mergeable = 'CONFLICTING'
  const publishRun = async (input) => {
    const { args, command } = input
    commands.push([command, ...(args[0] === '--no-optional-locks' ? args.slice(1) : args)])
    if (command === 'node' && args[0] === '--check') fast.push([g('rev-parse', 'HEAD').trim(), repoGit(remote, 'rev-parse', ref).trim()])
    if (command === 'gh') {
      const json = (record) => ({ ...green(), stdout: JSON.stringify(record) })
      const state = ['closed', 'merged'].includes(refusal) ? refusal.toUpperCase() : pr.state
      if (ci && args[0] === 'api' && args[1] === 'graphql') {
        const oid = repoGit(remote, 'rev-parse', ref).trim()
        ciHeads.push(oid)
        const node = diagnosis === 'pending'
          ? { __typename: 'StatusContext', context: 'test', isRequired: true, state: ciHeads.length === 1 ? 'PENDING' : 'SUCCESS', targetUrl: 'https://example.test/runs/1', createdAt: '2026-11-28T00:00:00Z' }
          : { __typename: 'CheckRun', name: 'test', isRequired: true, status: 'COMPLETED', conclusion: (diagnosis === 'flaky' && reruns) || (repairCi && new Set(ciHeads).size > 1) ? 'SUCCESS' : 'FAILURE',
            detailsUrl: `https://github.com/o/r/actions/runs/123/job/${456 + reruns}`, startedAt: `2026-11-28T00:0${reruns}:00Z`, completedAt: `2026-11-28T00:0${reruns}:01Z`,
            checkSuite: { app: { slug: 'github-actions' }, workflowRun: { resourcePath: '/o/r/actions/runs/123', event: 'pull_request', workflow: { name: 'CI' } } },
          }
        const statusCheckRollup = { contexts: { pageInfo: { hasNextPage: false }, nodes: [node] } }
        return json({ data: { repository: { pullRequest: { headRefOid: oid, baseRefName: pr.baseRefName, state, mergeable: 'MERGEABLE',
          commits: { nodes: [{ commit: { oid, statusCheckRollup } }] },
        } } } })
      }
      if (ci && args[0] === 'run') {
        if (args[1] === 'rerun') {
          assert.deepEqual(args.slice(0, 4), ['run', 'rerun', '123', '--failed'])
          reruns++
          return green()
        }
        if (args[1] === 'list') {
          assert.deepEqual(args.slice(2, 8), ['--workflow', '99', '--branch', 'main', '--event', 'push'])
          return json(diagnosis === 'unavailable' ? [] : [{ databaseId: 124, attempt: 1, headBranch: 'main', event: 'push', status: 'completed', conclusion: 'failure' }])
        }
        if (args[2] === '123') {
          if (args.includes('--log-failed')) return { ...green(), stdout: flake ? signature : 'not ok 1 - a test failed' }
          return json({ attempt: 1 + reruns, status: 'completed', workflowDatabaseId: 99, jobs: [{ databaseId: 456 + reruns }] })
        }
        assert.deepEqual(args.slice(2, 6), ['124', '--log-failed', '--attempt', '1'])
        return { ...green(), stdout: `not ok 1 - ${diagnosis === 'same' ? 'a test failed' : 'a different test failed'}` }
      }
      if (args.includes('headRefOid,baseRefName,state')) return json({ headRefOid: repoGit(remote, 'rev-parse', ref).trim(), baseRefName: pr.baseRefName, state })
      if (args[1] === 'edit') { assert.equal(args[2], String(pr.number)); body = args.at(-1); return green() }
      assert.equal(args[1], 'view')
      assert.equal(args[2], String(pr.number))
      return json(args.at(-1) === 'body' ? { body } : { ...pr, state, mergeable, headRefOid: refusal === 'mismatch' ? base : repairCi ? repoGit(remote, 'rev-parse', ref).trim() : head, isCrossRepository: false })
    }
    if (args.includes('get-url')) return { ...green(), stdout: 'https://github.com/o/r.git\n' }
    if (command === 'git' && args.join(' ') === 'fetch origin' && dirtyPaths.length) {
      for (const path of dirtyPaths) writeFileSync(join(cwd, path), 'staged then deleted\n')
      g('add', '--', ...dirtyPaths)
      for (const path of dirtyPaths) unlinkSync(join(cwd, path))
    }
    if (input.command === 'git' && args[0] === 'push') {
      pushArgs = args
      if (republish === 'stale') {
        // Move the remote after the live PR validation, immediately before the actual push.
        competing = g('commit-tree', `${head}^{tree}`, '-p', head, '-m', 'other publisher').trim()
        g('push', '-q', 'origin', `${competing}:${ref}`)
      }
    }
    return runSuite(input)
  }
  const surviving = { ...finding, severity: 'should-fix', id: 'carry', summary: 'Keep the historical open point' }
  const closed = { ...surviving, id: 'closed', summary: 'Already closed before republish' }
  const resolved = { ...surviving, id: 'resolved', summary: 'Resolved last open point during republish' }
  const added = { ...surviving, id: 'added', summary: 'New open point from republish' }
  const oldNotes = 'Historical builder notes', newNotes = 'Notes from resolving the conflict'
  const techPoint = { ...closed, summary: 'Imported tech-lead point' }
  const techOnly = { ...techPoint, id: 'tech-only', summary: 'Tech-lead point with no reviewer counterpart' }
  const techFix = { ...surviving, id: 'T3', summary: 'Open fix from a tech-lead pass' }
  const techConsider = { ...techFix, id: 'T4', severity: 'consider', summary: 'Consider from a tech-lead pass' }
  const reviewerCarry = { ...surviving, id: 'reviewer-carry', summary: 'Reviewer point not listed by the legacy finish' }
  const readyPoints = [
    ...(modern ? [techPoint, techOnly].map((finding) => ({ role: 'tech-lead', finding })) : []),
    ...[surviving, resolved].map((finding) => ({ role: 'reviewer', finding })),
  ]
  const finishPoints = legacyScanned ? [{ role: 'reviewer', finding: reviewerCarry }, { role: 'tech-lead', finding: techOnly }, ...readyPoints] : readyPoints
  if (hand) {
    writeFileSync(join(taskDir, '..', 'crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } }))
    history.splice(ci ? 1 : 2, history.length, { event: 'verdict', status: 'stopped', ...STOP })
  } else if (republish) {
    history[2].stage = 'build'
    history[2].parsed.details.notes = oldNotes
    if (repaired) history[2].parsed.details.summary = 'Build the published change'
    if (mechanical) history[2].parsed.details.subject = planner.details.subject
    const closureFindings = matched ? [{ ...surviving, id: '' }] : []
    history.splice(3, 3,
      ...(mechanical ? [] : [
        { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: [
          surviving, ...(matched ? [undefined, 23].map((id) => ({ ...surviving, id })) : []), closed, resolved,
        ] },
        { event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', id: 'lane.reviewer.4', status: 'done', summary: 'Reviewed',
          details: { verdict: 'pass', findings: closureFindings, closed: [{ id: closed.id, evidence: 'Rechecked the change' }] } } } },
        { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: closureFindings },
      ]),
      ...(matched ? [
        { event: 'check', check: 'checked-tree', result: { ...green(), stdout: g('rev-parse', `${buildHead}^{tree}`) } },
        { event: 'stage-start', stage: 'second-review' },
        { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'pass', findings: [
          techFix, ...['T 1', 'T.1', 'x'.repeat(65)].map((id) => ({ ...techFix, id })), techConsider,
        ] },
      ] : []), { ...history[4], head: buildHead },
      { event: 'stage-end', stage: 'rebase', outcome: { status: 'green', head: repaired ? buildHead : head, onto: base } },
      { event: 'stage-end', stage: 'publish', outcome: { status: 'green', pr } },
      // The recorded field counts only on a row that also proves crew opened the PR.
      { event: 'pr', pr, ...(repaired ? { awaitingCi: true, owned: true, formShown: true } : {}), ...(republish === 'questionless' ? { formShown: true } : {}) })
    if (continuity || cleanRecheck) history.findLast((row) => row.status === 'reviewed').reviewerSnapshot = { base, tree: g('rev-parse', `${head}^{tree}`).trim() }
    if (finishHistory) {
      const finishBuild = { ...history[2], id: 'lane.builder.5', parsed: { ...history[2].parsed, id: 'lane.builder.5' } }
      const reviewerBlocker = { ...finding, id: 'R2' }
      const closure = ({ id }) => ({ id, evidence: 'Rechecked the change' })
      const review = { verdict: 'pass', findings: [surviving, resolved], closed: (modern ? [reviewerBlocker, closed, techOnly] : [finding, techPoint]).map(closure) }
      const techReview = { verdict: 'pass', findings: [], closed: [closure(finding)] }
      const scan = { role: 'reviewer', id: 'lane.reviewer.8', status: 'done', summary: 'Scanned', details: { items: [] } }
      history.splice(3, 3,
        ...(legacyScanned ? [
          { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: [reviewerCarry] },
          { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'changes-needed', findings: [{ ...finding, id: 'T2' }, techOnly] },
        ] : []),
        ...(modern ? [{ event: 'verdict', status: 'reviewed', verdict: 'changes-needed', findings: [reviewerBlocker, closed] }] : []),
        { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'changes-needed', findings: modern ? [finding, techPoint, techOnly] : [finding, techPoint] },
        { event: 'verdict', status: 'stopped', stage: 'second-review', ...STOP },
        { event: 'stage-start', stage: 'base-paths' }, { event: 'stage-start', stage: 'build' }, finishBuild,
        { event: 'stage-start', stage: 'review' },
        { event: 'stage-end', stage: 'review', outcome: { envelope: { role: 'reviewer', id: 'lane.reviewer.6', status: 'done', summary: 'Reviewed', details: review } } },
        { event: 'verdict', status: 'reviewed', verdict: 'pass', findings: review.findings },
        ...(modern ? [
          { event: 'stage-start', stage: 'second-review' },
          { event: 'stage-end', stage: 'second-review', outcome: { envelope: { role: 'tech-lead', id: 'lane.tech-lead.7', status: 'done', summary: 'Reviewed', details: techReview } } },
          { event: 'verdict', status: 'reviewed', role: 'tech-lead', verdict: 'pass', findings: [] },
        ] : []),
        ...(republish !== 'legacy' ? [
          { event: 'stage-start', stage: 'outward-review' },
          { event: 'envelope', stage: 'outward-review', outwardReview: true, counted: false, role: 'reviewer', id: scan.id, parsed: scan,
            defects: [], error: null, report: { items: [], reason: null, docsIds: [] } },
          { event: 'stage-end', stage: 'outward-review', outcome: { status: 'done', reason: null } },
        ] : []))
      const readyBody = ['## Summary', 'Purpose: Check the published change.', 'How: Built the change.', '', '## Verification', 'Proof: green.',
        ...(republish === 'legacy' ? [] : ['', '## Outward review', 'No items.']), '', '## Open points',
        ...readyPoints.map(({ finding }) => `- should-fix: ${finding.summary} (${finding.location})`)].join('\n')
      history.splice(-2, 2,
        { event: 'finish-ready', status: 'ready-for-operator', head, subject: planner.details.subject, body: readyBody, reviewRounds: 1 },
        { event: 'pr', stage: 'publish', pr }, { event: 'finish-decision', choice: 'accept' })
      assert.deepEqual(publishedOpenFindings(history, spec.tier), finishPoints.map(({ finding }) => finding), republish)
      if (republish === 'legacy') {
        const closeoutHistory = [...history]
        closeoutHistory.splice(history.findIndex((row) => row.status === 'stopped'), 0, {
          event: 'review-reused', role: 'tech-lead', verdict: 'pass', tree: g('rev-parse', `${head}^{tree}`).trim(),
          findings: [techFix, { ...techFix, id: 23, summary: 'Invalid numeric-ID pass fix' }],
        })
        assert.deepEqual(publishedOpenFindings(closeoutHistory, spec.tier), [techFix, ...finishPoints.map(({ finding }) => finding)])
      }
      if (legacyScanned) {
        const readyWithTech = history.map((row) => row.event === 'finish-ready'
          ? { ...row, body: `${readyBody}\n- should-fix: ${techPoint.summary} (${techPoint.location})` } : row)
        assert.deepEqual(publishedOpenFindings(readyWithTech, spec.tier), [techPoint, ...finishPoints.map(({ finding }) => finding)])
      }
    }
  }
  const outwardSection = (text) => text.split('## Outward review\n')[1]?.split('\n\n')[0]
  const docs = republish === 'clean' ? [1, 2, 3].map((n) => ({ id: `D${n}`, kind: 'docs', location: `lib.mjs:${n}`, other: `README.md:${n}`, summary: `Update example ${n}`, fix: `Describe result ${n}` })) : []
  let outwardReport, liveOutward
  if (docs.length) {
    const bad = { ...docs[0], id: 'bad', other: 'git ls-files crew: …' }
    const f = fakes({ outwardItems: [docs[0], bad, ...docs.slice(1)] })
    assert.deepEqual(await f.go(), { status: 'done', reason: null, pr: PR })
    assert.equal(f.seen.outward.length, 1)
    const rows = f.rows.filter((row) => row.event === 'envelope' && row.outwardReview)
    assert.equal(rows.length, 1)
    const [outward] = rows
    assert.equal(outward.counted, false)
    assert.deepEqual(outward.parsed.details.items, [docs[0], bad, ...docs.slice(1)])
    const docsIds = docs.map((_, i) => `outward-doc-${i + 1}`)
    outwardReport = { items: docs, reason: null, docsIds, dropped: { count: 1, reasons: ['other is not path:line'] } }
    assert.deepEqual(outward.report, outwardReport)
    assert.deepEqual(builderTurns(f).slice(1).map(({ feedback }) => feedback.map(({ id, outwardId, location }) => [id, outwardId, location])),
      [docs.map(({ id, other }, i) => [docsIds[i], id, other])])
    liveOutward = outwardSection(f.seen.publish.body)
    assert.equal(liveOutward, [...docs.map((doc) => `- ${doc.id} (docs): ${doc.location} <> ${doc.other}: ${doc.summary} Fix: ${doc.fix}`),
      '1 item dropped: other is not path:line.'].join('\n'))
    history.splice(history.findIndex((row) => row.event === 'commit'), 0, outward)

    for (const [label, outwardItems, outwardReturn] of [
      ['empty', []], ['all-invalid', [bad]], ['role', docs, (v) => ({ ...v, role: 'builder' })],
      ['id', docs, (v) => ({ ...v, id: 'not-issued' })], ['status', docs, (v) => ({ ...v, status: 'insufficient' })],
      ['summary', docs, (v) => ({ ...v, summary: ' ' })], ['extra field', docs, (v) => ({ ...v, extra: true })],
      ['extra detail', docs, (v) => ({ ...v, details: { ...v.details, verdict: 'pass' } })],
      ['non-list', {}, undefined],
    ]) {
      const run = fakes({ outwardItems, outwardReturn })
      assert.equal((await run.go()).status, 'done', label)
      assert.equal(run.seen.outward.length, 1, label)
      assert.equal(builderTurns(run).length, 1, label)
      const empty = label === 'empty'
      assert.deepEqual(run.rows.find((row) => row.event === 'envelope' && row.outwardReview).report,
        { items: empty ? [] : null, reason: empty ? null : 'report-refused', docsIds: [] }, label)
      assert.equal(outwardSection(run.seen.publish.body), empty ? 'No items.' : 'Not measured: report-refused.', label)
    }
  }
  const initialHow = 'Build the published change', fixHow = 'Touch up the open point'
  const fixNotes = republish === 'lead-bounce' ? 'Notes from the open-findings fix' : undefined
  let fixedBuild, liveBody, fixTurns, fixReturns, fixOutcome
  if (fixRetry) {
    let builds = 0, reviewed = false
    const f = fakes({ lead: 'bounce', proof: ({ tests }) => ({ status: 'green', reason: null, rows: tests.map((test) => ({ ...test, proven: true })) }), edit: (v) => {
      if (v.role === 'reviewer' && !reviewed) {
        reviewed = true
        v.details.findings = [surviving]
      }
      if (v.role !== 'builder') return
      if (++builds === 1) Object.assign(v.details, { summary: initialHow, notes: oldNotes })
      else if (builds === 2) {
        v.status = 'escalate'
        v.details.notes = 'Intermediate notes should not appear'
        if (republish === 'lead-bounce') v.details.question = 'Which fix should I make?'
      } else Object.assign(v.details, { summary: fixHow, tests: [named], ...(fixNotes ? { notes: fixNotes } : {}) })
    } })
    assert.equal((await f.go()).status, 'done', republish)
    assert.equal(count(f, 'lead'), republish === 'lead-bounce' ? 1 : 0)
    if (republish === 'lead-bounce') {
      assert.deepEqual(builderTurns(f).at(-1).feedback.map(({ id, summary }) => [id, summary]), [
        ['open-findings-incomplete', 'Resolve the blocker from the unfinished builder return; do not take a second pass over the open findings.'],
        ['lead-bounce', 'fixture'],
      ])
    }
    const buildRows = f.rows.filter((row) => row.stage === 'build')
    fixTurns = buildRows.filter((row) => row.event === 'seat-turn').slice(1)
    fixReturns = buildRows.filter((row) => row.event === 'envelope').slice(1)
    fixOutcome = buildRows.findLast((row) => row.event === 'stage-end').outcome
    fixedBuild = fixReturns.at(-1).parsed
    liveBody = composeLanePrBody({ ...f.seen.publish, refs: [] })
    history.splice(2, 1, ...buildRows)
  }
  const adoptedBuild = { id: 'lane.builder.5', role: 'builder', status: 'done', summary: 'Finished conflict work', details: { summary: 'Completed the rebased build', tests: [named] } }
  if (adopted) {
    const followUp = { event: 'envelope', stage: 'conflict', id: adoptedBuild.id, role: 'builder', parsed: adoptedBuild, defects: [], error: null, conflictFollowUp: true }
    if (mechanical) {
      history.splice(1, 1) // No planner on a mechanical publication.
      Object.assign(adoptedBuild.details, { subject: planner.details.subject, tests: [{ ...named, title: 'the adopted build works' }] })
    }
    history.splice(history.findIndex((row) => row.event === 'commit') + Number(mechanical), 0, followUp)
    if (adopted === 'explicit') history.push({ event: 'pr', pr, rebased: true, head, onto: base, buildId: adoptedBuild.id, reviewed: true })
  }
  const repairTests = [{ ...named, title: 'the repaired build works' }]
  const repairId = 'lane.builder.6'
  if (repaired) history.push(
    { event: 'check', check: 'ci', action: 'wait', result: { status: 'red', reason: 'ci-red', head: buildHead } },
    { event: 'envelope', stage: 'ci-repair', role: 'builder', id: repairId, defects: [], error: null,
      parsed: { id: repairId, role: 'builder', status: 'done', summary: 'Repaired', details: { summary: 'Repair the required check', tests: repairTests } } },
    { event: 'commit', stage: 'commit', head },
    { event: 'check', check: 'push', result: { status: 'green', head } },
    { event: 'check', check: 'ci', action: 'wait', result: { status: 'green', head } },
    { event: 'verdict', status: 'done', reason: null },
  )
  writeFileSync(journal, history.map((row) => JSON.stringify(row)).join('\n') + '\n')
  if (hand) recordPr({ lane: 'lane', url: pr.url, root })
  const guidance = join(root, 'guidance.txt')
  writeFileSync(guidance, 'Add the return edit and keep the original build.')
  assert.equal(g('status', '--porcelain'), '')
  let spawned = 0
  const logs = []
  const launchDeps = { platform: 'linux', spawnDetached: () => { spawned++; return 4242 }, log: (line) => logs.push(line) }
  let launched
  if (republish) {
    const go = (overrides) => finishMain(['lane', '--rebase'], { ...launchDeps, crewRoot: root, run: publishRun, ...overrides })
    if (refusals) {
      // The digest verifies that each refusal leaves the fixture safe for the next case.
      const dirty = join(cwd, 'dirty.txt')
      for (refusal of refusals) {
        commands.length = 0
        mergeable = ['mergeable', 'unknown'].includes(refusal) ? refusal.toUpperCase() : 'CONFLICTING'
        if (refusal === 'dirty') writeFileSync(dirty, 'do not touch\n')
        if (refusal === 'hash-only') writeFileSync(join(taskDir, 'lean.json'), JSON.stringify({ ...spec, onboarded: 'old-hash' }))
        const before = treeDigest(root)
        let stderr = ''
        const write = mock.method(process.stderr, 'write', (line) => { stderr += line; return true })
        try { assert.equal(await go(), 1, refusal) } finally { write.mock.restore() }
        assert.match(stderr, refusal === 'hash-only' ? /not-onboarded: .*restart the lane from its brief/ : refusal === 'dirty' ? /finish-head-moved: checkout is not clean/ : refusal === 'mismatch'
          ? /finish-rebase-pr: .*head does not match/ : /finish-rebase-pr: PR is not open and conflicting/)
        assert.equal(spawned, 0)
        if (refusal === 'hash-only') assert.deepEqual(commands, [])
        assert.ok(commands.every(([command, first, second]) => command === 'git'
          ? ['check-ref-format', 'rev-parse', 'status', 'ls-files'].includes(first) || first === 'remote' && second === 'get-url'
          : command === 'gh' && first === 'pr' && second === 'view'), JSON.stringify(commands))
        assert.equal(treeDigest(root), before, `${refusal}: task files, checkout and remote must not change`)
        if (refusal === 'dirty') unlinkSync(dirty)
      }
      return
    }
    let admit
    if (capped) {
      const commonDir = realpathSync(join(cwd, '.git'))
      launchDeps.alive = (pid) => pid === 4242 || pid === 123
      if (!hand) writeFileSync(join(taskDir, '..', 'crew.json'), JSON.stringify({ members: { builder: { agent: 'pi' } } }))
      const peer = join(root, 'dt-peer', 'peer', 'task', 'journal.jsonl')
      mkdirSync(join(peer, '..'), { recursive: true })
      writeFileSync(peer, `${JSON.stringify({ event: 'start-locator', lane: 'peer', commonDir, pid: 123, startedAt: 1 })}\n`)
      const refuse = (reason, message) => Object.assign(new Error(message), { reason })
      const releaseCheck = () => assert.fail('project lock was not released')
      admit = (overrides) => admitLane({ crewRoot: root, commonDir, limit: 1 }, { ...launchDeps, realpathSync, spawnSync, admissionDelay: releaseCheck, ...overrides }, refuse)
      const refusalOf = async (pattern, overrides) => {
        const before = treeDigest(root)
        let stderr = ''
        const write = mock.method(process.stderr, 'write', (line) => { stderr += line; return true })
        try { assert.equal(await go(overrides), 1, republish) } finally { write.mock.restore() }
        assert.match(stderr, pattern)
        assert.equal(spawned, 0)
        return before
      }
      const blocked = await refusalOf(/max-active-lanes: 1 active lanes hold slots/)
      assert.equal(treeDigest(root), blocked, 'a capacity refusal does not touch the lane or Git')
      unlinkSync(peer)
      if (!hand) {
        // Closeout claims the last state row when the lane published without stopping.
        const claim = join(taskDir, `finish-${history.length - 1}.claim`)
        writeFileSync(claim, '123 1\n')
        try { (await admit())() } finally { unlinkSync(claim) }
        const savedPlan = readFileSync(planPath)
        unlinkSync(planPath)
        const unchanged = await refusalOf(/finish-premise: .*accepted plan is not an accessible file/)
        assert.equal(treeDigest(root), unchanged)
        writeFileSync(planPath, savedPlan)
      }
      const saved = readFileSync(journal, 'utf8')
      const release = await admit()
      let elapsed = 0, held = true
      try {
        const unchanged = await refusalOf(/lane-admission-busy: another lane admission/, {
          admissionNow: () => elapsed, admissionDelay: async (ms) => { elapsed += ms },
        })
        assert.equal(elapsed, 30_000)
        assert.equal(treeDigest(root), unchanged)
        await refusalOf(/finish-running: lane lane changed while admitting its rebase/, {
          admissionDelay: async () => {
            appendFileSync(journal, '{"event":"ci-progress"}\n')
            release(); held = false
          },
        })
      } finally { if (held) release() }
      assert.equal(readFileSync(journal, 'utf8'), `${saved}{"event":"ci-progress"}\n`)
      assert.equal(existsSync(join(taskDir, 'finish.json')), false)
      writeFileSync(journal, saved)
      launchDeps.admissionDelay = releaseCheck
    } else launchDeps.admissionNow = () => assert.fail('an unset cap must not attempt admission')
    assert.equal(await go(), 0, republish)
    launched = { specPath: join(taskDir, 'finish.json') }
    if (capped) {
      await assert.rejects(admit(), { reason: 'max-active-lanes' }, 'the child has not journaled activity yet')
      const pidFile = join(taskDir, 'run.pid'), recorded = readFileSync(pidFile)
      unlinkSync(pidFile)
      try {
        await assert.rejects(admit(), { reason: 'max-active-lanes' }, 'the rebase claim counts even without run.pid')
      } finally { writeFileSync(pidFile, recorded) }
      const release = await admit({ alive: () => false })
      release()
    }
    const warnings = logs.filter((line) => line.includes('plan unavailable:'))
    const { finish } = JSON.parse(readFileSync(launched.specPath, 'utf8'))
    if (finishHistory) assert.deepEqual(finish.republish.bodySeed.findings, finishPoints, republish)
    if (docs.length) assert.deepEqual(finish.republish.bodySeed.outward, outwardReport)
    if (adopted) {
      assert.equal(finish.republish.buildId, adoptedBuild.id)
      assert.equal(finish.republish.builderSummary, adoptedBuild.details.summary)
      assert.deepEqual(finish.republish.tests, adoptedBuild.details.tests)
      return
    }
    if (fixRetry) {
      const how = `${initialHow} — ${fixHow}`
      const expectedNotes = [oldNotes, fixNotes].filter(Boolean)
      assert.ok(liveBody.split('\n').includes(`How: ${how}`), republish)
      assert.equal(liveBody.split('## Builder notes\n\n')[1]?.split('\n\nCloses:')[0], expectedNotes.join('\n\n'), republish)
      assert.deepEqual(fixTurns.map(({ openFindingsFix }) => openFindingsFix), [true, true], republish)
      assert.deepEqual(fixReturns.map(({ counted }) => counted), [false, false], republish)
      assert.equal(fixOutcome.openFindingsFix, true, republish)
      assert.equal(finish.republish.builderSummary, how, republish)
      assert.deepEqual(finish.republish.bodySeed.notes.map(({ text }) => text), expectedNotes, republish)
      assert.equal(finish.republish.buildId, fixedBuild.id, republish)
      assert.deepEqual([finish.republish.owned, finish.republish.formShown], [undefined, undefined], republish)
      assert.deepEqual(finish.republish.tests, [named], republish)
      return
    }
    if (repaired) {
      assert.equal(spawned, 1)
      assert.equal(finish.republish.expectedHead, head)
      assert.equal(finish.republish.buildId, repairId)
      assert.deepEqual(finish.republish.tests, repairTests)
      assert.equal(finish.republish.builderSummary, 'Build the published change')
      assert.deepEqual([finish.republish.owned, finish.republish.formShown], [true, true])
      return
    }
    assert.equal(finish.planPath, (ci && !repairCi) || unavailable ? null : planPath)
    if (unavailable) {
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], unavailable === 'invalid' ? /invalid accepted planner return .*plan_path/ : /accepted plan is not an accessible file/)
      assert.match(warnings[0], /conflict builder gets the brief only$/)
      assert.equal(spawned, 1)
      return
    }
    assert.deepEqual(warnings, [])
    if (republish === 'unknown') mergeable = 'UNKNOWN'
  } else launched = await decideFinish({ lane: 'lane', root, choice: 'return', file: guidance, deps: launchDeps })
  assert.equal(spawned, 1)
  const finish = JSON.parse(readFileSync(launched.specPath, 'utf8'))
  if (matched) {
    assert.deepEqual(finish.finish.republish.bodySeed.findings, [...readyPoints, ...[techFix, techConsider].map((finding) => ({ role: 'tech-lead', finding }))])
    assert.deepEqual(publishedOpenFindings(history, spec.tier), [surviving, resolved, techFix])
    for (const tier of ['mechanical', 'judge']) {
      const f = fakes({ spec: { ...finish, tier }, deps: { run: publishRun }, rebase: answers(
        { status: 'red', reason: 'rebase-conflict', onto, conflicts: ['lib.mjs'] },
        { status: 'unmeasured', reason: 'cleanup-unproven' },
      ) })
      assert.deepEqual(await f.go(), stopped('cleanup-unproven'), tier)
      assert.deepEqual(f.requests.map(({ role }) => role), ['builder'], tier)
      assert.deepEqual(f.requests[0].feedback.map(({ id }) => id), ['rebase-conflict', surviving.id, resolved.id, ...(tier === 'judge' ? [techFix.id] : [])], tier)
    }
  }
  const seats = fakes({ review: continuity ? 1 : 0, edit: (value) => {
    if (value.role === 'builder') {
      value.details.tests = [named]
      if (repairCi) value.details.summary = 'Repair the required check'
      if (matched) value.details.notes = newNotes
      if (stop) {
        value.status = 'escalate'
        value.details.question = 'Which return edit should be kept?'
      }
    } else if (republish && value.role === 'reviewer' && !cleanRecheck) {
      value.details.findings.push(added)
      value.details.closed = value.details.closed.filter(({ id }) => id === resolved.id || continuity && id === finding.id)
    } else if (cleanRecheck && value.role === 'reviewer') value.details.closed = []
    return value
  } })
  const triageHeads = [], resolutions = []
  let builderHead = null
  const result = await runLoop(finish, {
    ...(republish ? { run: publishRun } : {}),
    ...(ci ? { now: () => clock, sleep: (ms) => { clock += Math.min(ms, 1_000) }, baseCiCommand: (file, args) => {
      if (file === 'git' && args.slice(-3).join(' ') === 'remote get-url origin') return { status: 0, stdout: 'https://github.com/o/r.git\n' }
      if (file === 'gh' && args[args.indexOf('--commit') + 1] === onto) return { status: 0, stdout: JSON.stringify([{
        headSha: onto, workflowName: 'CI', databaseId: 124, attempt: 1, status: 'completed', conclusion: 'success', url: 'https://github.com/o/r/actions/runs/124',
      }]) }
      return { status: 1 }
    } } : {}),
    resolveAgents: seats.deps.resolveAgents,
    runSeat: async (request) => {
      if (request.role === 'builder') {
        if (request.feedback.some((item) => item.id === 'rebase-conflict')) {
          resolutions.push(gitResult(cwd, 'rebase', 'origin/main').status)
          writeFileSync(join(cwd, 'lib.mjs'), "export const value = 'new'\nexport const resolved = true\n")
          g('add', 'lib.mjs'); g('-c', 'core.editor=true', 'rebase', '--continue')
        } else {
          triageHeads.push(g('rev-parse', 'HEAD').trim())
          writeFileSync(join(cwd, 'return.txt'), 'return edit\n')
          if (commitDuringBuild && builderHead === null) {
            g('add', 'return.txt'); g('commit', '-qm', 'builder committed the lane')
            builderHead = g('rev-parse', 'HEAD').trim()
          }
        }
      }
      await seats.deps.runSeat(request)
      writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath))
    },
  })
  const rows = readFileSync(journal, 'utf8').trim().split('\n').map((row) => JSON.parse(row)).slice(history.length + (hand ? 1 : 0))
  if (repairCi) {
    assert.equal(result.status, 'done', JSON.stringify(rows.at(-1)))
    assert.ok(rows.some((row) => row.event === 'seat-turn' && row.stage === 'ci-repair'))
    assert.ok(body.split('\n').includes('How: built'), body)
    mergeable = 'CONFLICTING'
    assert.equal(await finishMain(['lane', '--rebase'], { ...launchDeps, crewRoot: root, run: publishRun }), 0)
    const again = JSON.parse(readFileSync(launched.specPath, 'utf8')).finish.republish
    assert.equal(again.buildId, rows.at(-1).buildId)
    assert.equal(again.builderSummary, 'built', 'a later rebase keeps the summary too')
    return
  }
  if (republish) {
    const checked = g('rev-parse', 'HEAD').trim()
    if (dirtyPaths.length) {
      assert.deepEqual(result, stopped('dirty-worktree'))
      assert.deepEqual(rows.at(-1).observation.paths, dirtyPaths.slice(0, DIRTY_PATHS_MAX))
      assert.equal(g('status', '--porcelain'), dirtyPaths.map((path) => `AD ${path}\n`).join(''))
      assert.ok(!commands.some(([, verb]) => verb === 'rm' || verb === 'push'))
      assert.equal(repoGit(remote, 'rev-parse', ref).trim(), head)
      assert.deepEqual(seats.requests, [])
      return
    }
    assert.deepEqual(pushArgs, ['push', '--porcelain', `--force-with-lease=${ref}:${head}`, 'origin', `${checked}:${ref}`], JSON.stringify(rows.at(-1)))
    assert.notEqual(checked, head)
    assert.equal(repoGit(remote, 'rev-parse', ref).trim(), republish === 'stale' ? competing : checked)
    if (republish === 'stale') {
      assert.equal(result.reason, 'push-unmeasured')
      assert.equal(body, undefined)
      assert.ok(!rows.some((row) => row.event === 'pr' || (row.event === 'verdict' && row.status === 'done')))
    } else if (hand) {
      assert.deepEqual(result, ciStop ? stopped(ciStop) : { status: 'done', reason: null, pr, head: checked }, `${diagnosis}: ${JSON.stringify(rows.at(-1))}`)
      assert.deepEqual(resolutions, [1])
      assert.equal(g('status', '--porcelain'), '')
      assert.equal(g('rev-parse', 'HEAD~2').trim(), onto)
      assert.match(readFileSync(join(cwd, 'lib.mjs'), 'utf8'), /export const resolved = true/)
      assert.deepEqual(seats.requests.map(({ role }) => role), ['builder'])
      const [request] = seats.requests
      assert.equal(request.brief, spec.brief)
      assert.equal(request.planPath, ci ? null : planPath)
      assert.equal(request.testsRequired, false)
      assert.deepEqual(request.feedback.filter(({ id }) => id === 'rebase-conflict').map(({ onto, conflicts }) => ({ onto, conflicts })), [{ onto, conflicts: ['lib.mjs'] }])
      assert.deepEqual(fast, [[checked, head]])
      assert.equal(rows.some(({ check }) => check === 'proof' || check === 'pr-body'), false)
      assert.equal(body, originalBody)
      assert.deepEqual(rows.filter(({ check }) => check === 'suite').map(({ result }) => result.status), ci ? [] : ['green'])
      const baseCi = rows.filter(({ check }) => check === 'base-ci')
      assert.deepEqual(baseCi.map(({ baseCommit, state }) => [baseCommit, state]), ci ? [[onto, 'green']] : [])
      const ending = rows.filter((r) => r.event === 'pr' || r.check === 'ci' || r.event === 'verdict')
      const actions = flake ? ['wait', 'rerun', 'wait'] : diagnosis === 'pending' ? ['wait'] : ['wait', 'base-comparison']
      assert.deepEqual(ending.map(({ event, action }) => action ?? event), ci ? ['pr', ...actions, 'verdict'] : ['pr'])
      const [publication, firstWait] = ending
      const wait = ending.findLast(({ action }) => action === 'wait'), verdict = ending.at(-1)
      assert.deepEqual(publication.pr, pr)
      assert.equal(publication.head, checked)
      assert.equal(publication.onto, onto)
      assert.equal(publication.handFinished, true)
      assert.equal(Object.hasOwn(publication, 'buildId') || Object.hasOwn(publication, 'reviewed'), false)
      if (ci) {
        assert.equal(publication.awaitingCi, true)
        assert.deepEqual(ciHeads, Array(flake || diagnosis === 'pending' ? 2 : 1).fill(checked))
        assert.equal(wait.seconds, diagnosis === 'pending' ? 30 : 0)
        assert.equal(wait.result.status, ciStop ? 'red' : 'green')
        assert.equal(wait.result.head, checked)
        assert.equal(verdict.reason, ciStop)
        if (ciStop) assert.equal(verdict.observation.head, checked)
        else assert.equal(verdict.head, checked)
        if (flake) {
          const dispatch = ending.find(({ action }) => action === 'rerun')
          assert.equal(reruns, 1)
          assert.equal(firstWait.result.checks[0].job, '456')
          assert.equal(wait.result.checks[0].job, '457')
          assert.equal(dispatch.result.previousAttempt, 1)
          assert.equal(wait.environmentSignature, signature)
          if (ciStop) assert.equal(verdict.observation.environmentSignature, signature)
        } else if (ciStop) {
          assert.equal(reruns, 0)
          const compared = ending.find(({ action }) => action === 'base-comparison').result
          assert.equal(compared.comparison, { same: 'same', different: 'different', unavailable: 'unmeasured' }[diagnosis])
          if (diagnosis === 'same') assert.equal(verdict.observation.baseLink, 'https://github.com/o/r/actions/runs/124')
        }
      }
    } else {
      assert.equal(result.status, 'done')
      assert.equal(result.pr.url, pr.url)
      assert.equal(rows.at(-1).head, checked)
      assert.ok(body.includes(checked))
      const expectedPoints = finishHistory ? finishPoints.map(({ finding }) => finding) : matched ? [surviving, techFix, added] : conflict ? [surviving, added] : [surviving, resolved]
      const [first, ...repeats] = expectedPoints
      const points = [docs.length ? `- should-fix ${first.id} (also outward D1, ${first.location}): ${first.summary}`
        : `- should-fix${repeats.length ? ` ${first.id}` : ''}: ${first.summary} (${first.location})`,
        ...repeats.map(({ id, summary }) => `  also raised as ${id} (should-fix): ${summary}`)]
      if (matched) points.push(`  also raised as ${techConsider.id} (consider): ${techConsider.summary}`)
      points.push(...docs.map(({ summary, other }) => `- outward docs: ${summary} (${other})`))
      assert.equal(body.split('## Open points\n')[1]?.trimEnd().split('\n\n')[0], points.join('\n'))
      if (docs.length) assert.equal(outwardSection(body), liveOutward)
      assert.equal(seats.seen.outward, undefined, 'republish does not scan again')
      assert.equal(body.split('## Builder notes\n\n').length, 2)
      assert.ok(body.includes(`## Builder notes\n\n${oldNotes}${matched ? `\n\n${newNotes}` : ''}\n\nCloses: #12`))
      assert.deepEqual(seats.requests.map(({ role }) => role), continuity ? ['builder', 'reviewer', 'builder', 'reviewer']
        : conflict ? ['builder', 'reviewer'] : cleanRecheck ? ['reviewer'] : [])
      if (matched) assert.deepEqual(seats.requests[0].feedback.map(({ id }) => id), ['rebase-conflict', surviving.id, resolved.id])
      if (continuity) {
        const [, review, , followUp] = seats.requests
        const verdicts = rows.filter(({ status }) => status === 'reviewed')
        assert.deepEqual(finish.finish.reviewerSnapshot, { base, tree: g('rev-parse', `${head}^{tree}`).trim() })
        assert.equal(review.reviewContinuity.scope, 'continuity')
        assert.equal(rows.find(({ event }) => event === 'recheck-scope').review, 'fresh')
        assert.deepEqual(review.reviewContinuity.paths.map(({ path, added, deleted }) => [path, added, deleted]), [['lib.mjs', 1, 2]])
        assert.deepEqual(verdicts.map(({ verdict, reviewerSnapshot }) => [verdict, reviewerSnapshot]), [
          ['changes-needed', { base: onto, tree: rows.find(({ check }) => check === 'checked-tree').result.stdout.trim() }],
          ['pass', { base: onto, tree: g('rev-parse', 'HEAD^{tree}').trim() }],
        ])
        assert.ok(g('diff', '--numstat', onto, checked).trim().split('\n').reduce((total, line) => {
          const [added, deleted, path] = line.split('\t')
          return total + (path === named.file ? 0 : Number(added) + Number(deleted))
        }, 0) > finish.reviewPartLines)
        assert.equal(followUp.reviewAssignment, undefined)
        assert.equal(followUp.reviewContinuity.scope, 'continuity')
        assert.deepEqual(followUp.reviewContinuity.previous, verdicts[0].reviewerSnapshot)
        assert.deepEqual(followUp.reviewContinuity.paths, [{ path: 'return.txt', added: 1, deleted: 0 }])
        assert.equal(followUp.deltaReview, undefined)
        assert.equal(followUp.recheckReview, undefined)
        assert.deepEqual(rows.find(({ event, id }) => event === 'envelope' && id === followUp.id).reviewContinuity, { scope: 'continuity' })
      }
      if (cleanRecheck) {
        const [review] = seats.requests
        assert.deepEqual(review.recheckReview, { reviewed: head, onto, rebased: checked, oldBase: base })
        assert.equal(review.reviewContinuity, undefined)
      }
    }
    return
  }
  if (stop) {
    assert.equal(result.reason, 'lead-escalated')
    assert.equal(g('rev-parse', 'HEAD').trim(), onto)
    assert.equal(readFileSync(join(cwd, 'build.txt'), 'utf8'), 'original build\n')
    assert.equal(readFileSync(join(cwd, 'return.txt'), 'utf8'), 'return edit\n')
    writeFileSync(guidance, 'Keep both edits and resume.')
    await decideFinish({ lane: 'lane', root, choice: 'return', file: guidance, deps: {
      platform: 'linux', spawnDetached: () => { spawned++; return 4243 }, log: () => {},
    } })
    assert.equal(spawned, 2)
    assert.equal(JSON.parse(readFileSync(launched.specPath, 'utf8')).finish.guidance, 'Keep both edits and resume.')
    return
  }
  if (commitDuringBuild) {
    assert.deepEqual(result, stopped('head-moved'))
    const verdict = rows.find((row) => row.event === 'verdict' && row.status === 'stopped')
    assert.equal(verdict.stage, 'build')
    assert.deepEqual(verdict.observation, { base: onto, head: builderHead })
    assert.equal(rows.some((row) => row.event === 'check' && row.check === 'proof'), false)
    return
  }
  const proof = rows.find((row) => row.event === 'check' && row.check === 'proof')?.result
  assert.deepEqual(proof?.rows.map((row) => [row.base.state, row.build.state, row.proven]), [['red', 'green', true]])
  assert.deepEqual(result, { status: 'done', reason: null, pr: null })
  const rebases = rows.filter((row) => row.event === 'stage-end' && row.stage === 'rebase')
  assert.deepEqual(rebases.map((row) => row.outcome.status), conflict ? ['red', 'green', 'green'] : ['green', 'green'])
  if (conflict) assert.equal(rebases[0].outcome.reason, 'rebase-conflict')
  const initial = rebases.find((row) => row.outcome.status === 'green')
  assert.equal(initial.outcome.onto, onto)
  assert.deepEqual(triageHeads, [initial.outcome.onto])
  assert.deepEqual(resolutions, conflict ? [1] : [])
  assert.equal(rows.filter((row) => row.event === 'stage-end' && row.stage === 'conflict').length, conflict ? 1 : 0)
  assert.ok(rows.indexOf(initial) < rows.findIndex((row) => row.event === 'stage-start' && row.stage === 'build'))
  assert.equal(readFileSync(join(cwd, 'lib.mjs'), 'utf8'), "export const value = 'new'\n" + (conflict ? 'export const resolved = true\n' : ''))
  assert.equal(readFileSync(join(cwd, 'build.txt'), 'utf8'), 'original build\n')
  assert.equal(readFileSync(join(cwd, 'return.txt'), 'utf8'), 'return edit\n')
  assert.ok(g('ls-tree', '--name-only', 'HEAD').split('\n').includes(named.file))
  assert.equal(g('status', '--porcelain'), '')
  assert.equal(rows.at(-1).event, 'finish-ready')
  assert.equal(rows.at(-1).head, g('rev-parse', 'HEAD').trim())
  assert.equal(g('rev-list', '--count', `${initial.outcome.onto}..HEAD`).trim(), '1')
}

// MUTATION: drop base-restore on a failed rebase and the build remains committed.
test('a finish run whose base rebase conflicts stops, names the conflicting paths and leaves the build uncommitted', async () => {
  for (const [rebase, reason, restore] of [
    [{ status: 'red', reason: 'rebase-conflict', conflicts: ['lib.mjs'] }, 'rebase-conflict', true],
    [{ status: 'unmeasured', reason: 'cleanup-unproven' }, 'cleanup-unproven', false],
    [{ status: 'green', reason: null, head: 'a'.repeat(40), onto: 'invalid' }, 'runner-threw', true],
  ]) {
    const f = fakes({ spec: finishSpec(), rebase })
    assert.deepEqual(await f.go(), stopped(reason))
    assert.equal(f.requests.length, reason === 'rebase-conflict' ? 1 : 0)
    if (reason !== 'rebase-conflict') assert.equal(f.calls.includes('base-restore'), restore)
    if (restore) {
      assert.deepEqual(f.discardArgs, [...(reason === 'rebase-conflict' ? [['reset', '--hard', 'a'.repeat(40)], ['clean', '-f', '-d']] : []), ['reset', '--soft', `${'a'.repeat(40)}^`]])
      if (reason === 'rebase-conflict') assert.deepEqual(f.rows.findLast((row) => row.status === 'stopped').observation.conflicts, ['lib.mjs'])
    }
  }
})

test('an uncounted finish review that asks for changes with the cap spent stops round-bound with its findings and no builder turn (#2374)', async () => {
  const A = 'a'.repeat(40), C = 'c'.repeat(40)
  for (const kind of ['repair', 'recheck']) {
    let reviews = 0
    const options = { spec: finishSpec({ priorReviewRounds: 2 }), unseated: ['planner'],
      checkedTree: () => ({ ...green(), stdout: String(f.calls.filter((c) => c === 'seat:builder' || c === 'uncommit').length).repeat(40) }), edit: (v) => {
      if (v.role === 'reviewer' && ++reviews === 2) v.details = { ...v.details, verdict: 'changes-needed', findings: [finding] }
      return v
    } }
    const f = kind === 'repair' ? sequenced([redRun(), green()], options) : fakes({ ...options,
      rebase: answers({ ...MOVED, head: A }, { ...MOVED, onto: O }, { ...MOVED, head: C, onto: O }),
      commit: answers({ status: 'green', reason: null, head: A, files: ['lib.mjs'] }, { status: 'green', reason: null, head: C, files: ['lib.mjs'] }) })
    assert.deepEqual(await f.go(), stopped('round-bound'), kind)
    const observation = f.rows.findLast((row) => row.status === 'stopped').observation
    assert.equal(observation.role, 'reviewer', kind)
    assert.equal(observation.envelope?.details.verdict, 'changes-needed', kind)
    assert.deepEqual(observation.findings, [finding], kind)
    assert.equal(count(f, 'builder'), kind === 'repair' ? 2 : 1, kind)
    assert.equal(count(f, 'lead'), 0, kind)
    assert.equal(f.requests.at(-1).role, 'reviewer', kind)
  }
})

// MUTATION: raise a planless finish and its next builder boots judge seats that refuse without a plan.
test('a mechanical finish whose diff reaches a protected path stops raise-needs-plan before the raise or the review', async () => {
  const f = fakes({ spec: { ...finishSpec({ planPath: null }), tier: 'mechanical', protectedPaths: ['crew/loop.mjs'] }, reviewPaths: ' M crew/loop.mjs\0' })
  assert.deepEqual(await f.go(), stopped('raise-needs-plan'))
  assert.deepEqual(f.requests.map((r) => r.role), ['builder'])
  assert.equal(f.rows.some((r) => r.event === 'tier-raised'), false)
  assert.deepEqual(f.rows.findLast((r) => r.status === 'stopped').observation, { reason: 'protected-path', paths: ['crew/loop.mjs'] })
  assert.equal(f.writes.size, 0)
  const planned = fakes({ spec: { ...finishSpec(), tier: 'build', protectedPaths: ['crew/loop.mjs'] }, reviewPaths: ' M crew/loop.mjs\0' })
  assert.equal((await planned.go()).status, 'done')
})

// MUTATION: change the unmeasured proof line.
test('finish without named tests reports unmeasured proof and standard reports each test', async () => {
  const f = fakes({ spec: finishSpec(), unseated: ['planner'], edit: (v) => { if (v.role === 'builder') delete v.details.tests; return v } })
  assert.equal((await f.go()).status, 'done')
  assert.equal(f.calls.includes('proof'), false)
  assert.ok(f.seen.commit.body.includes('- proof: unmeasured'))
  assert.ok(JSON.parse(f.writes.get('/virtual/task/finish-report.json')).body.includes('Proof: unmeasured.'))
  const standard = fakes()
  assert.equal((await standard.go()).status, 'done')
  assert.equal(standard.seen.commit.body.split('\n').filter((line) => line.startsWith('- proof:')).length, 1)
  assert.doesNotMatch(standard.seen.commit.body, /kill/i)
})

// MUTATION: flip isFinish && in the guard for a planner bounce from a finish builder.
test('a finish lead bounce to the planner is asked again with no planner to route to, and a last consult stops for the operator without another builder turn', async () => {
  for (const mode of ['finish', 'last', 'build', 'judge']) {
    let builds = 0, leads = 0
    const finish = mode === 'finish' || mode === 'last'
    const f = fakes({
      spec: finish ? finishSpec() : { tier: mode },
      ...(finish ? { unseated: ['planner'] } : {}),
      ...(mode === 'last' ? { bounds: { lead: 1 } } : {}),
      lead: 'bounce',
      edit: (v) => {
        if (v.role === 'builder' && ++builds === 1) return { ...v, status: 'insufficient', summary: 'gap' }
        if (v.role === 'lead') v.details.target = ++leads === 1 || mode === 'last' ? 'planner' : 'builder'
        return v
      },
    })
    const result = await f.go()
    const roles = f.requests.map((r) => r.role)
    const consults = f.requests.filter((r) => r.role === 'lead')
    for (const request of consults) assert.deepEqual(request.feedback[0].targets, finish ? ['builder'] : ['builder', 'planner'], mode)
    if (mode === 'last') {
      assert.deepEqual(result, stopped('lead-escalated'))
      assert.deepEqual(roles, ['builder', 'lead'])
      assert.match(f.rows.findLast((r) => r.event === 'verdict').observation.question, /gap/)
    } else if (finish) {
      assert.equal(result.status, 'done')
      assert.deepEqual(roles.slice(0, 4), ['builder', 'lead', 'lead', 'builder'])
      assert.ok(!roles.includes('planner'))
      const feedback = consults[1].feedback[0].feedback[0]
      assert.equal(feedback.id, 'finish-no-planner')
      assert.match(feedback.summary, /finish run has no planner.*bounce to builder.*escalate naming the plan gap/i)
    } else {
      assert.equal(result.status, 'done')
      assert.deepEqual(roles.slice(0, 5), ['planner', 'builder', 'lead', 'planner', 'builder'])
    }
  }
})

// MUTATION: drop the report write, the guidance entry or the prior-rounds deduction and the matching assertion fails.
test('a green finish run writes a fused report and a finish-ready row with the measured subject and body; a return pass keeps the cap (FD1, FD2, FD7)', async () => {
  const f = fakes({ spec: finishSpec(), unseated: ['planner'], review: 1, bounds: { builder: 3 } })
  assert.equal((await f.go()).status, 'done')
  const report = JSON.parse(f.writes.get('/virtual/task/finish-report.json'))
  assert.equal(report.stop.reason, STOP.reason)
  assert.deepEqual(report.reviews, [{ verdict: 'changes-needed', findings: [finding] }, { verdict: 'pass', findings: [] }])
  assert.equal(report.measurements.some((m) => m.startsWith('- Suite')), true)
  const ready = f.rows.at(-1)
  assert.deepEqual([ready.subject, ready.reviewRounds, ready.body.includes('## Verification')], ['fix(crew): planned lane', 2, true])
  assert.equal(ready.body, report.body)
  // An archived check-seat report renders its own states.
  const items = ['a', 'b', 'c'].map((id) => ({ id, kind: 'reader', location: 'lib.mjs:1', other: 'lib.mjs:2', summary: `old ${id}`, fix: 'write it' }))
  const checks = [{ verdict: 'refuted', citation: 'lib.mjs:7', evidence: 'read', turnId: 'lane.reviewer.2' },
    { verdict: 'reproduced', turnId: 'lane.reviewer.3', evidence: 'read', repro: { artifact: 'outward-repro-3.bin', sha256: 'a'.repeat(64), file: 'repro.test.mjs', title: 'reads it', input: 'staged', writer: null, initial: { state: 'red', reason: null } } },
    { verdict: 'unverified', reason: 'setup-failed', detail: 'no lockfile' }]
  const outwardSeed = { id: 'lane.reviewer.1', closedDocs: [], batchPending: false, report: { items, docsIds: [], reason: null, checks } }
  const old = fakes({ spec: finishSpec({ outwardSeed }), unseated: ['planner'] })
  assert.equal((await old.go()).status, 'done')
  const lines = ['refuted (not run)): lib.mjs:7: lib.mjs:1 <> lib.mjs:2: old a Fix: write it', 'reproduced, no writer named): lib.mjs:1 <> lib.mjs:2: old b Fix: write it',
    'unverified: setup-failed: no lockfile): lib.mjs:1 <> lib.mjs:2: old c Fix: write it']
  assert.equal(old.rows.at(-1).body.split('## Outward review\n')[1].split('\n\n')[0], lines.map((line, at) => `- ${items[at].id} (reader, ${line}`).join('\n'))
  assert.ok(report.body.includes('The lane stopped with reason mutations-survived. This report covers only this finish run.\n2 reviews in this finish run; final verdict: pass.'))
  assert.equal(BODY.includes('## Finish'), false)
  assert.equal(Object.hasOwn(ready, 'mutations'), false)

  const root = scratchDir(), task = join(root, 'dt-lane', 'lane', 'task'), file = join(root, 'return.md'), cwd = join(root, 'checkout')
  mkdirSync(cwd)
  const git = (...args) => repoGit(cwd, ...args).trim()
  git('init', '-qb', 'main'); git('config', 'core.filemode', 'true')
  const a = 'lib/a.mjs', b = 'cli/b.mjs', binary = 'cli/bytes.bin', modeOnly = 'lib/tool.sh', deleted = 'lib/deleted.test.mjs'
  mkdirSync(join(cwd, 'lib')); mkdirSync(join(cwd, 'cli'))
  const write = (path, content) => writeFileSync(join(cwd, path), content)
  const commit = (subject) => { git('add', '.'); git('commit', '-qm', subject); return git('rev-parse', 'HEAD') }
  write(a, 'header\nold\nspacer\nlast\n'); write(b, 'old\n'); write(binary, '\0old'); write(modeOnly, '#!/bin/sh\n'); write(deleted, 'obsolete\n')
  const base = commit('base')
  git('switch', '-qc', 'old-lane')
  write(a, 'header\nkept\nspacer\nlast\n'); write(b, 'the\nlarge\nlane\npatch\n'); unlinkSync(join(cwd, deleted))
  const oldHead = commit('reviewed'), oldTree = git('rev-parse', 'HEAD^{tree}')
  git('switch', '-q', 'main')
  write(a, 'upstream\nheader\nold\nspacer\nlast\n'); write('upstream.txt', 'base only\n'); unlinkSync(join(cwd, deleted))
  const onto = commit('new base')
  git('switch', '-qc', 'new-lane')
  write(a, 'upstream\nheader\nkept\nspacer\nresolved\n'); write(b, 'the\nlarge\nlane\npatch\nextra\n')
  write(binary, '\0new'); chmodSync(join(cwd, modeOnly), 0o755)
  const head = commit('resolved lane'), tree = git('rev-parse', 'HEAD^{tree}')
  const snapshot = { base, tree: oldTree }
  const outcome = (base, head) => ({ status: 'green', reason: null, onto: base, head })
  const gitReply = ({ args }) => {
    const { status, stdout, stderr } = gitResult(cwd, ...args)
    return { ...(status === 0 ? green() : redRun()), stdout, stderr }
  }
  const compare = ({ args }) => ['cat-file', 'log'].includes(args[0]) || args.includes('--numstat') || args.includes('--patch')
  const splitOptions = { spec: { ...finishSpec(), reviewPartLines: 4 }, unseated: ['planner'],
    reviewPaths: ' M lib/a.mjs\0 M cli/b.mjs\0', paths: 'M  lib/a.mjs\0M  cli/b.mjs\0' }
  const splitStat = '2\t1\tlib/a.mjs\0' + '3\t1\tcli/b.mjs\0'
  const split = fakes({ ...splitOptions, rebase: outcome(base, oldHead), checkedTree: { ...green(), stdout: oldTree }, commit: outcome(base, oldHead), suite: answers(redRun(), green()) })
  const run = split.deps.run
  split.deps.run = (input) => input.args.includes('--numstat') ? { ...green(), stdout: splitStat } : run(input)
  assert.equal((await split.go()).status, 'done')
  const envelopes = split.rows.filter((row) => row.event === 'envelope' && row.role === 'reviewer' && !row.outwardReview)
    .sort((a, b) => Number(a.id.split('.').at(-1)) - Number(b.id.split('.').at(-1)))
  const assignments = envelopes.map((row) => row.reviewAssignment)
  const parts = [{ id: 'part-1', paths: ['cli/b.mjs'] }, { id: 'part-2', paths: ['lib/a.mjs'] }]
  const splitAssignments = [...parts, { id: 'seam', parts }]
  assert.deepEqual(assignments.map((a) => a && (a.paths ? { id: a.id, paths: a.paths } : { id: a.id, parts: a.parts })), splitAssignments)
  assert.equal(new Set(envelopes.map((row) => row.id)).size, 3)
  assert.deepEqual([...new Set(assignments.map((a) => a.roundId))], [envelopes[0].id])
  const splitReport = JSON.parse(split.writes.get('/virtual/task/finish-report.json'))
  assert.deepEqual(splitReport.reviews, [{ verdict: 'pass', findings: [] }])
  assert.deepEqual(split.rows.filter((row) => row.status === 'reviewed').map(({ verdict, findings }) => ({ verdict, findings })), splitReport.reviews)
  assert.equal(splitReport.reviewRounds, 1)
  assert.equal(split.rows.at(-1).reviewRounds, 1)
  assert.deepEqual(split.rows.find((row) => row.status === 'reviewed').reviewerSnapshot, snapshot)
  const notFresh = split.rows.filter((row) => row.event === 'review-reused' || row.event === 'envelope' && row.outwardReview)
  assert.deepEqual(notFresh.map(({ event, reviewerSnapshot }) => [event, reviewerSnapshot]), [['review-reused', undefined], ['envelope', undefined]])
  assert.deepEqual(f.rows.filter((row) => row.status === 'reviewed').map(({ verdict, reviewerSnapshot }) => [verdict, reviewerSnapshot]),
    ['changes-needed', 'pass'].map((verdict) => [verdict, { base: 'c'.repeat(40), tree: 'e'.repeat(40) }]))

  const byPart = {
    'part-1': [
      { ...finding, id: 'typed', severity: 'should-fix', location: 'cli/b.mjs', start_line: 10, end_line: 12, summary: 'First bound is unchecked' },
      { ...finding, id: 'point', location: 'cli/b.mjs:3:13', summary: 'Column is not an end line' },
      { ...finding, id: 'same-a', location: 'cli/b.mjs:40', summary: 'Same-part first' },
      { ...finding, id: 'same-b', location: 'cli/b.mjs:40', summary: 'Same-part second' },
    ],
    'part-2': [
      { ...finding, location: 'cli/b.mjs:12-14', summary: 'Other caller misses the bound' },
      { ...finding, id: 'other-file', location: 'lib/a.mjs:12', summary: 'Different file' },
    ],
    seam: [
      { ...finding, location: 'cli/b.mjs:14:2', summary: 'Seam reads past the bound' },
      { ...finding, id: 'adjacent', location: 'cli/b.mjs:15', summary: 'Adjacent, not overlapping' },
    ],
  }
  let firstRound
  const grouped = fakes({ ...splitOptions, edit: (v, request) => {
    if (!request.reviewAssignment) return v
    const { id, roundId } = request.reviewAssignment
    firstRound ??= roundId
    if (roundId === firstRound) Object.assign(v.details, { verdict: 'changes-needed', findings: byPart[id] })
    return v
  } })
  const groupedRun = grouped.deps.run
  grouped.deps.run = (input) => input.args.includes('--numstat') ? { ...green(), stdout: splitStat } : groupedRun(input)
  assert.equal((await grouped.go()).status, 'done')
  const raw = grouped.rows.find((row) => row.status === 'reviewed').findings
  assert.deepEqual(raw.map(({ summary }) => summary), Object.values(byPart).flat().map(({ summary }) => summary))
  assert.equal(new Set(raw.map(({ id }) => id)).size, raw.length)
  const [, nextBuild] = grouped.requests.filter(({ role }) => role === 'builder')
  const [item, ...separate] = nextBuild.feedback
  assert.deepEqual(item.findings, [raw[0], raw[4], raw[6]])
  assert.equal(item.severity, 'must-fix')
  assert.ok(item.findings.every(({ summary }) => item.summary.includes(summary)))
  assert.deepEqual(separate, [raw[1], raw[2], raw[3], raw[5], raw[7]])
  const nextReview = grouped.requests.filter(({ reviewAssignment }) => reviewAssignment && reviewAssignment.roundId !== firstRound)
  assert.deepEqual(nextReview.flatMap(({ feedback }) => feedback.map(({ id }) => id)).sort(), raw.map(({ id }) => id).sort())

  const planner = { role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'planned', details: { subject: ready.subject, plan_path: '/virtual/task/plan.md' } }
  mkdirSync(task, { recursive: true })
  writeFileSync(join(task, 'lean.json'), JSON.stringify({ ...fakes().spec, cwd, taskDir: task, reviewPartLines: 4 }))
  writeFileSync(join(task, 'planner-1.json'), JSON.stringify(planner))
  writeFileSync(join(task, 'plan.md'), 'Keep the review scope.\n')
  const journal = join(task, 'journal.jsonl')
  const history = [{ event: 'envelope', role: 'planner', id: planner.id, parsed: planner, defects: [], error: null },
    { event: 'verdict', status: 'stopped', ...STOP }, ...split.rows]
  writeFileSync(journal, history.map((row) => `${JSON.stringify(row)}\n`).join(''))
  writeFileSync(file, 'Keep the cap')
  const returned = await decideFinish({ lane: 'lane', root, choice: 'return', file,
    deps: { platform: 'linux', log: () => {}, spawnDetached: () => 4242 } })
  const resumed = JSON.parse(readFileSync(returned.specPath, 'utf8'))
  assert.equal(resumed.finish.priorReviewRounds, splitReport.reviewRounds)
  assert.equal(resumed.reviewPartLines, 4)
  assert.deepEqual(resumed.finish.reviewerSnapshot, snapshot)

  const render = (f, request) => promptFor({ request, spec: { ...f.spec, cwd }, source: 'reviewer.md', charters: [], body: '', section: '' })
  const pathspecs = (paths) => paths.map((path) => `':(top,glob)\\${path}'`).join(' ')
  const assertPartDiffs = (prompt, paths, ranges) => {
    assert.doesNotMatch(prompt, /Whole diff for context:|Review the full lane diff|review the whole diff|Other paths and the whole diff are context/)
    assert.equal(prompt.match(/\bgit (?:diff|log) /g)?.length, ranges.length)
    for (const range of ranges) {
      const commandEnd = ` ${range} -- ${paths}`
      const at = prompt.indexOf(commandEnd)
      assert.ok(at >= 0 && /^(?:\n|[).]| \(| to | with )/.test(prompt.slice(at + commandEnd.length)), `Expected ${range} limited to ${paths}`)
    }
  }
  const requestRows = (f) => f.rows.filter((row) => row.event === 'envelope' && row.role === 'reviewer' && !row.outwardReview)
  for (const [route, limit] of [['return'], ['precheck', 3], ['prediction', 2], ['return', 4]]) {
    const initial = outcome(base, oldHead), moved = outcome(onto, head)
    const next = fakes({ ...splitOptions, spec: { ...resumed, reviewPartLines: limit },
      rebase: route === 'return' ? moved : answers(initial, moved),
      checkedTree: route === 'prediction' ? answers({ ...green(), stdout: oldTree }, { ...green(), stdout: oldTree }, { ...green(), stdout: tree }) : { ...green(), stdout: tree },
      commit: moved, ...(route === 'precheck' ? { checkBase: { ...green(), stdout: onto } } : {}),
      reviewPaths: 'M  lib/a.mjs\0M  cli/b.mjs\0',
    })
    const run = next.deps.run
    next.deps.run = (input) => compare(input) ? gitReply(input)
      : route === 'prediction' && input.args.at(-1) === 'refs/remotes/origin/main^{commit}' ? { ...green(), stdout: onto }
      : route === 'prediction' && input.args[0] === 'merge-tree' ? { ...redRun(), stdout: `${oldTree}\0${a}\0` }
      : run(input)
    const result = await next.go()
    assert.equal(result.status, 'done', `${route}: ${result.reason}`)
    const turns = next.requests.filter(({ role }) => role === 'reviewer')
    assert.deepEqual(turns.map(({ reviewAssignment }) => reviewAssignment?.id), limit === 2 ? ['part-1', 'part-2', 'seam'] : [undefined], route)
    if (limit === 2) assert.deepEqual(turns.slice(0, 2).map(({ reviewAssignment }) => reviewAssignment.paths), [[b, binary], [a, deleted, modeOnly]])
    for (const request of turns) {
      const scope = request.reviewContinuity
      assert.deepEqual([scope.scope, scope.previous, scope.current, scope.baseCommits], ['continuity', snapshot, { base: onto, tree }, [onto]])
      assert.deepEqual(scope.paths.map(({ path, added, deleted }) => [path, added, deleted]), [[b, 1, 0], [a, 1, 1], [deleted, 0, 1], [binary, 0, 0], [modeOnly, 0, 0]])
      const assignment = request.reviewAssignment, paths = assignment?.paths
      const prompt = render(next, request)
      assert.equal(prompt.match(/Hunk ranges are/g)?.length, 1)
      if (paths?.includes(deleted)) {
        assert.ok(prompt.includes(`current base ${onto}, the earlier checked tree ${oldTree}, or the earlier base ${base}, in that order`))
      }
      assert.match(prompt, /A must-fix may be anywhere in the lane diff/)
      if (paths) assertPartDiffs(prompt, pathspecs(paths), [`${base} ${oldTree}`, `${onto} ${tree}`, `${base}..${onto}`, `${base} ${onto}`])
      else assert.match(prompt, new RegExp(`Whole diff for context: git diff .* ${onto} ${tree} --`))
      assert.ok(prompt.includes(`git log ${base}..${onto} --`))
      assert.match(prompt, /where the new base commits meet the lane change/)
      assert.doesNotMatch(prompt, new RegExp(`Assignment range:.*${oldTree} ${tree}`))

      if (route !== 'prediction' && route !== 'precheck') continue
      const first = { ...request, reviewContinuity: undefined }
      const standard = { spec: { ...next.spec, shape: 'standard' } }
      const firstPrompt = render(standard, first)
      if (paths) assertPartDiffs(firstPrompt, pathspecs(paths), [`${assignment.base} ${assignment.tree}`])
      else if (assignment) assert.match(firstPrompt, new RegExp(`Whole diff for context: git diff .* ${onto} ${tree} --\\n`))
      else assert.match(firstPrompt, /No earlier reviewed tree is given: review the whole diff\./)

      if (assignment?.id !== 'part-1') continue
      for (const [mode, ranges] of [
        [{ deltaReview: { baseTree: oldTree } }, [oldTree]],
        [{ reserveReview: { baseTree: oldTree } }, [oldTree]],
        [{ recheckReview: { reviewed: oldHead, onto, rebased: head } }, [`${oldHead}^ ${oldHead}`, `${onto} ${head}`, `${oldHead}^ ${onto}`]],
        [{ reviewBase: base }, [base]],
      ]) assertPartDiffs(render(standard, { ...first, ...mode }), pathspecs(paths), [...ranges, `${assignment.base} ${assignment.tree}`])
    }
    assert.deepEqual(requestRows(next).map((row) => row.reviewContinuity), turns.map(() => ({ scope: 'continuity' })))
    const move = next.rows.find((row) => route === 'precheck' ? row.event === 'pre-check-base-move' : row.event === 'conflict-prediction' && row.result === 'conflict')
    if (route !== 'return') {
      assert.ok(move, route)
      assert.ok(next.rows.indexOf(move) < next.rows.findLastIndex((row) => row.check === 'proof'))
    }
    assert.deepEqual(next.rows.find((row) => row.status === 'reviewed').reviewerSnapshot, { base: onto, tree })
  }

  const moved = outcome(onto, head)
  const nextOptions = { ...splitOptions, spec: { ...resumed, reviewPartLines: 2 }, rebase: moved, commit: moved, checkedTree: { ...green(), stdout: tree } }
  for (const incomplete of ['part-1', 'seam', 'refusal']) {
    let builds = 0
    const partial = fakes({ ...nextOptions, edit: (value, request) => {
      if (value.role === 'builder' && ++builds === 2) return { ...value, status: 'escalate', details: { ...value.details, question: 'Keep this change?' } }
      if (request.reviewAssignment?.id === (incomplete === 'refusal' ? 'seam' : incomplete)) {
        if (incomplete === 'refusal') return 'not JSON'
        Object.assign(value.details, { verdict: 'changes-needed', findings: [finding], coverage: { read: [a], complete: false } })
      }
      return value
    } })
    const run = partial.deps.run
    partial.deps.run = (input) => compare(input) ? gitReply(input) : run(input)
    assert.equal((await partial.go()).status, 'stopped', incomplete)
    assert.deepEqual(requestRows(partial).map((row) => row.reviewContinuity), Array(3).fill({ scope: 'continuity' }))
    const verdicts = partial.rows.filter((row) => row.status === 'reviewed')
    assert.deepEqual(verdicts.map(({ verdict, reviewerSnapshot }) => [verdict, reviewerSnapshot]), incomplete === 'refusal' ? [] : [['changes-needed', undefined]])
    if (incomplete !== 'seam') continue
    // Replay a real stopped return after the incomplete seam. Its checked tree is not the baseline.
    writeFileSync(journal, [...history, ...partial.rows].map((row) => `${JSON.stringify(row)}\n`).join(''))
    const stoppedReturn = await decideFinish({ lane: 'lane', root, choice: 'return', file,
      deps: { platform: 'linux', log: () => {}, spawnDetached: () => 4243 } })
    const spec = JSON.parse(readFileSync(stoppedReturn.specPath, 'utf8'))
    assert.deepEqual(spec.finish.reviewerSnapshot, snapshot)
    const retry = fakes({ ...nextOptions, spec })
    const retryRun = retry.deps.run
    retry.deps.run = (input) => compare(input) ? gitReply(input) : retryRun(input)
    assert.equal((await retry.go()).status, 'done')
    assert.deepEqual(retry.requests.find(({ role }) => role === 'reviewer').reviewContinuity.previous, snapshot)
  }

  for (const mode of ['malformed snapshot', 'unreadable', 'timeout', 'failed', 'truncated', 'unsized']) {
    const spec = mode === 'malformed snapshot' ? { ...nextOptions.spec, finish: { ...resumed.finish, reviewerSnapshot: { base, tree: 'bad' } } } : nextOptions.spec
    const fallback = fakes({ ...nextOptions, spec: { ...spec, reviewPartLines: 4 } }), run = fallback.deps.run
    fallback.deps.run = (input) => {
      if (input.args[0] === 'cat-file' && input.args.at(-1) === oldTree) {
        if (mode === 'unreadable') return { ...redRun(128), stderr: 'fatal: git cat-file: could not get object info\n' }
        if (mode === 'timeout') return { ...green(), status: 'unmeasured', reason: 'timeout', code: null, timedOut: true, stderr: 'git is stuck' }
      }
      if (input.args.includes('--raw')) return mode === 'failed' ? redRun() : { ...green(), stdout: '1\t1\tlib/a.mjs' }
      if (mode === 'unsized' && input.args.includes('--numstat')) return redRun()
      return compare(input) ? gitReply(input) : run(input)
    }
    assert.equal((await fallback.go()).status, 'done', mode)
    const reviews = fallback.requests.filter(({ role }) => role === 'reviewer')
    const reason = mode === 'malformed snapshot' ? 'no-snapshot' : mode === 'unreadable' ? 'object-unreadable' : 'comparison-unmeasured'
    assert.deepEqual(reviews.map(({ reviewAssignment }) => reviewAssignment?.id), mode === 'unsized' ? [undefined] : ['part-1', 'part-2', 'seam'])
    assert.deepEqual(requestRows(fallback).map((row) => row.reviewContinuity), reviews.map(() => ({ scope: 'full', reason })))
    if (mode === 'timeout') {
      const timeout = fallback.rows.find(({ check }) => check === 'review-continuity-git')
      assert.deepEqual(timeout?.args, ['cat-file', '-t', oldTree])
      assert.equal(timeout.result.reason, 'timeout')
      assert.equal(timeout.result.stderr, 'git is stuck')
    }
    for (const request of reviews) {
      const prompt = render(fallback, request)
      assert.match(prompt, /## Full review/)
      assert.match(prompt, /A must-fix may be anywhere in the lane diff/)
      const assignment = request.reviewAssignment
      if (assignment?.paths) assertPartDiffs(prompt, pathspecs(assignment.paths), [`${assignment.base} ${assignment.tree}`])
      else assert.match(prompt, new RegExp(`Whole diff for context: git diff .* ${onto} ${tree} --`))
    }
  }
  assert.deepEqual(requestRows(split).map((row) => row.reviewContinuity), Array(3).fill({ scope: 'full', reason: 'no-snapshot' }))

  for (const followUp of [false, true]) {
    const conflict = { status: 'red', reason: 'rebase-conflict', onto, conflicts: [a] }
    let state = 'before'
    const rebased = fakes({ spec: { tier: 'judge' }, bounds: { reviewer: 1 }, deps: { repoState: () => state },
      rebase: answers(outcome(base, base), conflict, moved, moved),
      commit: answers(outcome(base, oldHead), moved),
      checkedTree: () => ({ ...green(), stdout: followUp && state === 'resolved' ? tree : oldTree }),
      edit: (value, request) => {
        if (followUp && request.feedback[0]?.id === 'rebase-conflict') { state = 'resolved'; return { ...value, status: 'insufficient' } }
        return value
      },
    })
    const run = rebased.deps.run
    rebased.deps.run = (input) => compare(input) ? gitReply(input) : run(input)
    assert.equal((await rebased.go()).status, 'done')
    const reviews = rebased.requests.filter(({ role }) => role === 'reviewer')
    assert.equal(reviews.length, 2)
    assert.deepEqual(reviews[1].reviewContinuity.previous, snapshot)
    assert.deepEqual(reviews[1].reviewContinuity.current, { base: onto, tree: followUp ? tree : oldTree })
    assert.equal(reviews[1].recheckReview, undefined)
    assert.equal(rebased.rows.filter((r) => r.event === 'review-reused' && r.role === 'reviewer').length, 0)
    assert.equal(rebased.rows.filter((r) => r.event === 'review-reused' && r.role === 'tech-lead').length, followUp ? 0 : 1)
    assert.ok(rebased.calls.lastIndexOf('proof') < rebased.calls.lastIndexOf('seat:reviewer'))
    assert.equal(rebased.rows.filter((row) => row.conflictFollowUp).length, followUp ? 1 : 0)
    if (followUp) assert.deepEqual(reviews[1].reviewContinuity.paths.find(({ path }) => path === a).after.at(-1), [4, 1, 4, 1])
    else {
      const row = rebased.rows.find(({ event }) => event === 'recheck-scope')
      assert.equal(row.review, 'fresh')
      assert.equal(row.techLeadReview, 'scoped')
    }
  }
  await committedReadyReturn(true, { republish: 'continuity' })
  await committedReadyReturn(false, { republish: 'clean-recheck' })

  const g = fakes({ spec: finishSpec({ guidance: 'Fix it first', priorReviewRounds: 2 }), unseated: ['planner'], review: 2, bounds: { builder: 3 } })
  assert.deepEqual(await g.go(), stopped('round-bound'))
  assert.deepEqual(g.requests[0].feedback.slice(0, 2), [{ id: 'finish-stop', summary: 'The previous lane stopped with the given reason and observation.', reason: STOP.reason, observation: STOP.observation }, { id: 'finish-return', summary: 'The operator supplied guidance for this finish run. It stands for the whole finish run and outranks the plan and a lead ruling where they differ.', guidance: 'Fix it first' }])
  assert.equal(count(g, 'reviewer'), 1)
  for (const bad of [{ guidance: 5 }, { priorReviewRounds: -1 }, { priorReviewRounds: 1.5 }]) {
    assert.deepEqual(await fakes({ spec: finishSpec(bad), unseated: ['planner'] }).go(), stopped('invalid-input'))
  }

  const smallStat = '1\t1\tlib/a.mjs\0'
  const wholeBase = 'c'.repeat(40), firstTree = 'e'.repeat(40), repairedTree = 'f'.repeat(40)
  for (const [stat, expected] of [[smallStat, []], ['5\t0\tlib/a.mjs\0', []], [splitStat, splitAssignments]]) {
    const repair = fakes({ ...splitOptions, review: 1,
      checkedTree: answers({ ...green(), stdout: firstTree }, { ...green(), stdout: repairedTree }) })
    const numstat = [], run = repair.deps.run
    repair.deps.run = (input) => {
      if (input.args[0] === 'cat-file') return { ...green(), stdout: input.args.at(-1) === wholeBase ? 'commit\n' : 'tree\n' }
      if (!input.args.includes('--numstat')) return run(input)
      numstat.push(input.args.slice(-3, -1))
      return { ...green(), stdout: numstat.length === 1 ? smallStat : stat }
    }
    assert.equal((await repair.go()).status, 'done')
    assert.deepEqual(numstat, [[wholeBase, firstTree], [firstTree, repairedTree]])
    const rereviews = repair.requests.filter((request) => request.role === 'reviewer').slice(1)
    assert.deepEqual(rereviews.map((request) => request.reviewAssignment), expected.length ? expected.map((assignment) => ({
      ...assignment, base: firstTree, tree: repairedTree, wholeBase, roundId: rereviews[0]?.id,
    })) : [undefined])
    for (const request of rereviews) {
      assert.equal(Object.hasOwn(request, 'deltaReview'), false)
      const prompt = render(repair, request), paths = request.reviewAssignment?.paths
      assert.match(prompt, new RegExp(`Lane change: git diff .* ${firstTree} ${repairedTree} --`))
      if (paths) assertPartDiffs(prompt, pathspecs(paths), [`${firstTree} ${repairedTree}`])
      else assert.match(prompt, new RegExp(`Whole diff for context: git diff .* ${wholeBase} ${repairedTree} --`))
    }
  }

  const parent = "cli/it's [x]*.mjs", child = `${parent}/new.mjs`, sibling = `${parent}/other.mjs`
  write(parent, 'file\n')
  const before = commit('file entry')
  unlinkSync(join(cwd, parent))
  mkdirSync(join(cwd, parent))
  write(child, 'assigned child\n'); write(sibling, 'unassigned child\n'); write("cli/it's xyz.mjs", 'glob neighbor\n')
  const after = commit('directory entries')
  git('rm', '-qr', '--', parent)
  mkdirSync(join(cwd, parent))
  const [linkBefore, linkAfter] = [before, after].map((oid) => {
    git('update-index', '--add', '--cacheinfo', `160000,${oid},${parent}`)
    return commit('submodule pointer')
  })
  const part = split.requests.find(({ reviewAssignment }) => reviewAssignment?.id === 'part-1')
  const renderRange = (base, tree, paths) => render(split, { ...part, reviewContinuity: undefined,
    reviewAssignment: { ...part.reviewAssignment, base, tree, paths } })
  for (const [base, tree, assignments = [[parent], [child], [parent, child]]] of [
    [before, after], [after, before], [linkBefore, linkAfter, [[parent]]], [linkAfter, after], [after, linkAfter],
  ]) {
    for (const paths of assignments) {
      const command = /^Assignment range: (git diff .+)$/m.exec(renderRange(base, tree, paths))?.[1]
      const permission = readOnlyCommandResult(command, { seatRoot: cwd })
      assert.equal(permission.allowed, true, permission.reason)
      const names = execFileSync('/bin/sh', ['-c', command.replace('git diff ', 'git diff --name-only -z ')], { cwd, encoding: 'utf8' })
      assert.deepEqual(names.split('\0').filter(Boolean).sort(), paths)
    }
  }
  const oddPaths = [parent, 'cli/line\nbreak.mjs', 'cli/carriage\rreturn.mjs']
  const oddPrompt = renderRange(before, after, oddPaths)
  assert.doesNotMatch(oddPrompt, /\bgit (?:diff|log) /)
  assert.ok(oddPrompt.includes(`Assignment range: assigned file entries at ${before} and ${after}`))
  assert.ok(oddPrompt.includes(`Assigned paths: ${JSON.stringify(oddPaths)}`))
})

// MUTATION: drop the seat-escalated branch and the question stops round-bound.
test('a finish review or finish suite-repair escalate with a question stops seat-escalated with that question and no lead consult (S1-4)', async () => {
  const question = 'Keep or drop the public API?'
  for (const mode of ['review', 'repair', 'insufficient', 'questionless']) {
    let builds = 0
    const edit = (v) => {
      if (v.role === 'builder') builds++
      if ((mode === 'repair' && v.role === 'builder' && builds === 2) || (mode !== 'repair' && v.role === 'reviewer')) {
        v.status = mode === 'insufficient' ? 'insufficient' : 'escalate'
        if (mode !== 'insufficient' && mode !== 'questionless') v.details.question = question
      }
      return v
    }
    const options = { spec: finishSpec(), unseated: ['planner'], edit }
    const f = mode === 'repair' ? sequenced([redRun()], options) : fakes(options)
    assert.deepEqual(await f.go(), stopped('seat-escalated'), mode)
    assert.equal(count(f, 'lead'), 0)
    if (!['insufficient', 'questionless'].includes(mode)) {
      const observation = f.rows.findLast((r) => r.status === 'stopped').observation
      assert.equal(observation.question, question)
      assert.equal(observation.role, mode === 'repair' ? 'builder' : 'reviewer')
      assert.equal(observation.reason, 'escalate')
      assert.equal(observation.envelope.details.question, question)
    }
    assert.equal(f.calls.includes('commit'), false)
    assert.equal(f.rows.some((r) => r.event === 'finish-ready'), false)
  }
})

// MUTATION: restore the mechanical skip on the dropped-commit check.
test('a mechanical lane whose publishing rebase drops its commit as already upstream stops nothing-to-commit without reproving or publishing (S1-5)', async () => {
  for (const invalid of [false, true]) {
    const f = moved({ rebase: answers({ ...MOVED, head: 'a'.repeat(40) }, invalid ? { ...MOVED, onto: undefined } : { ...MOVED, head: O, onto: O }), cleanHead: `${invalid ? MOVED.head : O}\n` })
    assert.deepEqual(await f.go(), stopped(invalid ? 'runner-threw' : 'nothing-to-commit'))
    assert.equal(f.calls.filter((c) => c === 'proof').length, 1)
    assert.equal(f.calls.filter((c) => c === 'suite').length, 1)
    assert.equal(f.calls.includes('uncommit'), false)
    assert.equal(f.calls.includes('publish'), false)
    if (!invalid) assert.deepEqual(f.rows.findLast((r) => r.status === 'stopped').observation, { head: O, onto: O, committed: 'a'.repeat(40) })
  }
})

// MUTATION: drop the early journal write.
test('an early refusal journals one stopped verdict row with its reason, and none when the spec names no lane or task dir (D5)', async () => {
  for (const [options, reason] of [
    [{ spec: { shape: 'stepped' } }, 'unsupported-shape'],
    [{ spec: { brief: '' } }, 'invalid-input'],
    [{ spec: finishSpec({ turnOffset: -1 }) }, 'invalid-input'],
    [{ deps: { runSeat: undefined } }, 'invalid-input'],
    [{ unseated: ['builder'] }, 'seat-unmeasured'],
    [{ deps: { resolveAgents: () => { throw new Error('unavailable') } } }, 'seat-unmeasured'],
    [{ deps: { resolveAgents: () => ({ seats: { planner: { rounds: 0 }, builder: {}, reviewer: {} } }) } }, 'invalid-input'],
  ]) {
    const f = fakes(options)
    assert.deepEqual(await f.go(), stopped(reason))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.rows, [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason, ...fakeCheckpoint, at: 0 }])
  }
  for (const options of [{ spec: { id: '' } }, { spec: { taskDir: undefined } }, { deps: { journal: undefined } }]) {
    const f = fakes(options)
    assert.deepEqual(await f.go(), stopped('invalid-input'))
    assert.deepEqual(f.rows, [])
  }
  for (const journal of [() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }, async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }]) {
    const f = fakes({ spec: { brief: '' }, deps: { journal } })
    assert.deepEqual(await f.go(), { ...stopped('invalid-input'), journal: { unwritten: 1, error: { code: 'ENOSPC', message: 'full' } } })
  }
  const taskDir = scratchDir('early-journal-')
  const f = fakes({ spec: { taskDir, brief: '' } })
  delete f.deps.journal
  assert.deepEqual(await f.go(), stopped('invalid-input'))
  assert.deepEqual(JSON.parse(readFileSync(join(taskDir, 'journal.jsonl'), 'utf8')), { event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason: 'invalid-input', ...fakeCheckpoint, at: 0 })
  for (const now of [() => NaN, () => { throw new Error('clock') }]) {
    const f = fakes({ spec: { brief: '' }, deps: { now } })
    assert.deepEqual(await f.go(), stopped('invalid-input'))
    assert.deepEqual(f.rows, [{ event: 'verdict', lane: 'lane', stage: null, status: 'stopped', reason: 'invalid-input', ...fakeCheckpoint }])
  }
})

test('a lead accept of a mechanical builder escalate stops seat-escalated with the builder question and never commits (S1-4)', async () => {
  const root = scratchDir('loop-checkpoint-'), cwd = join(root, 'dt-lane'), taskDir = join(root, 'task')
  mkdirSync(taskDir)
  repoGit(root, 'init', '-qb', 'main')
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\nstaged.txt\n')
  writeFileSync(join(root, 'lib.mjs'), 'base\n')
  writeFileSync(join(root, 'deleted.txt'), 'delete me\n')
  repoGit(root, 'add', '.gitignore', 'lib.mjs', 'deleted.txt')
  repoGit(root, 'commit', '-qm', 'base')
  repoGit(root, 'worktree', 'add', '-qb', 'lane', cwd)

  const g = (...args) => repoGit(cwd, ...args).trim()
  writeFileSync(join(cwd, 'lib.mjs'), 'staged\n')
  writeFileSync(join(cwd, 'staged.txt'), 'staged addition\n')
  g('add', '-f', 'lib.mjs', 'staged.txt')
  writeFileSync(join(cwd, 'lib.mjs'), 'on disk\n')
  writeFileSync(join(cwd, 'staged.txt'), 'addition on disk\n')
  unlinkSync(join(cwd, 'deleted.txt'))
  mkdirSync(join(cwd, 'tests'))
  writeFileSync(join(cwd, 'tests', 'unplanned.txt'), 'new file\n')
  writeFileSync(join(cwd, 'ignored.txt'), 'not in checkpoint\n')
  const head = g('rev-parse', 'HEAD'), indexPath = g('rev-parse', '--path-format=absolute', '--git-path', 'index')
  const index = readFileSync(indexPath), worktree = treeDigest(cwd)

  const f = fakes({ spec: { tier: 'mechanical', cwd, taskDir }, deps: { repoState: () => '' }, lead: 'accept', edit: (v) => {
    if (v.role === 'builder') { v.status = 'escalate'; v.details.question = 'Which file?' }
    return v
  } })
  delete f.deps.captureCheckpoint
  assert.deepEqual(await f.go(), stopped('seat-escalated'))
  const verdict = f.rows.find((r) => r.event === 'verdict' && r.reason === 'seat-escalated')
  assert.equal(verdict.observation.question, 'Which file?')
  assert.equal(f.calls.some((c) => c === 'commit' || c === 'publish'), false)
  const { checkpoint } = verdict
  assert.match(checkpoint ?? '', /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, `missing checkpoint: ${verdict.checkpointReason}`)
  assert.equal(g('rev-parse', 'refs/crew/lane/checkpoint'), checkpoint)
  assert.equal(g('rev-list', '--parents', '-1', checkpoint), `${checkpoint} ${head}`)
  assert.equal(g('ls-tree', '-r', '--name-only', checkpoint), '.gitignore\nlib.mjs\nstaged.txt\ntests/unplanned.txt')
  assert.equal(g('show', `${checkpoint}:lib.mjs`), 'on disk')
  assert.equal(g('show', `${checkpoint}:staged.txt`), 'addition on disk')
  assert.equal(g('show', `${checkpoint}:tests/unplanned.txt`), 'new file')
  assert.equal(g('symbolic-ref', 'HEAD'), 'refs/heads/lane')
  assert.equal(g('rev-parse', 'HEAD'), head)
  assert.deepEqual(readFileSync(indexPath), index)
  assert.equal(treeDigest(cwd), worktree)
})

test('a test proven as base-package-absent says so in the commit and PR body, never red on the old source', async () => {
  const f = fakes({ proof: { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true, base: { state: null, reason: 'base-package-absent' }, build: { state: 'green', reason: null } }] } })
  assert.equal((await f.go()).status, 'done')
  assert.ok(f.seen.commit.body.includes('- proof: lib.test.mjs "works": package absent on the old source (base-package-absent), green on the build'))
  assert.ok(f.seen.publish.body.includes('- lib.test.mjs: works had its package absent on the old source (base-package-absent), green on the build.'))
  assert.doesNotMatch(f.seen.commit.body, /works.*red on the old source/)
  assert.doesNotMatch(f.seen.publish.body, /works.*red on the old source/)
})

test('a test proven as base-test-absent says so in the commit and PR body, never red on the old source', async () => {
  const f = fakes({ proof: { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true, base: { state: null, reason: 'base-test-absent' }, build: { state: 'green', reason: null } }] } })
  assert.equal((await f.go()).status, 'done')
  assert.ok(f.seen.commit.body.includes('- proof: lib.test.mjs "works": test file absent on the old source (base-test-absent), green on the build'))
  assert.ok(f.seen.publish.body.includes('- lib.test.mjs: works had its test file absent on the old source (base-test-absent), green on the build.'))
  assert.doesNotMatch(f.seen.commit.body, /works.*red on the old source/)
  assert.doesNotMatch(f.seen.publish.body, /works.*red on the old source/)
})

test('Verification marks a test the last build turn did not name as proved on an earlier turn (#2320)', async () => {
  const fitting = '  Fixes #42\nSecond line  \n'
  const oversized = `Fixes #42\n${'😀'.repeat(2_000)}\nEnd of notes.`
  const trailers = 'Closes: #12\nRefs: #13'
  for (const notes of [undefined, fitting, oversized]) {
    let builds = 0
    const f = fakes({ review: 1, proof: (input) => ({ status: 'green', reason: null, rows: input.tests.map((t) => ({ ...t, proven: true })) }), edit: (v) => {
      if (v.role === 'builder') {
        const first = ++builds === 1
        v.details.tests = [{ file: 'lib.test.mjs', title: first ? 'first' : 'second' }]
        if (first || notes !== undefined) v.details.notes = first ? 'Stale notes' : notes
      }
      return v
    } })
    assert.equal((await f.go()).status, 'done')
    const publish = { ...f.seen.publish, refs: [13] }
    if (notes === oversized) publish.body += `\n${'x'.repeat(64_000)}`
    assert.ok(publish.body.split('\n').includes('- lib.test.mjs: first was red on the old source, green on an earlier build turn; the last build turn did not name it.'))
    assert.ok(publish.body.split('\n').includes('- lib.test.mjs: second was red on the old source, green on the build.'))
    assert.doesNotMatch(publish.body, /first was red on the old source, green on the build\./)
    const composed = composeLanePrBody(publish)
    if (notes === undefined) {
      assert.equal(composed, `${publish.body}\n\n${trailers}`)
      // Null and empty notes are invalid in a seat envelope but also mean no section to the composer.
      for (const text of [null, '']) assert.equal(composeLanePrBody({ ...publish, builderNotes: { text } }), composed)
      continue
    }
    const heading = `${publish.body}\n\n## Builder notes\n\n`
    const last = f.requests.filter((r) => r.role === 'builder').at(-1)
    assert.equal(JSON.parse(await f.deps.readFile(last.returnPath)).details.notes, notes)
    if (notes === fitting) {
      assert.equal(composed, `${heading}  Fixes issue 42\nSecond line  \n\n\n${trailers}`)
    } else {
      const cut = `\n\nBuilder notes were cut. Full notes: \`task/${last.returnPath.split('/').at(-1)}\`.\n\n${trailers}`
      assert.equal([...composed].length, 65_536)
      assert.ok(composed.startsWith(heading))
      assert.ok(composed.endsWith(cut))
      const prefix = composed.slice(heading.length, -cut.length)
      assert.ok(prefix.startsWith('Fixes issue 42\n'))
      assert.ok(prefix.isWellFormed())
      assert.ok(oversized.replace('#42', 'issue 42').startsWith(prefix))
    }
  }
})

test('a reviewer findings_omitted count reaches the builder fix turn (S6-12)', async () => {
  for (const [mode, role, count] of [['build', 'reviewer', 3], ['judge', 'tech-lead', 2], ['finish', 'reviewer', 4]]) {
    const f = fakes({ spec: mode === 'finish' ? finishSpec() : { tier: mode }, unseated: mode === 'finish' ? ['planner'] : [], review: mode === 'judge' ? 0 : 1, secondReview: mode === 'judge' ? 1 : 0, edit: (v) => {
      if (v.role === role && v.details.verdict === 'changes-needed') v.details.findings_omitted = count
      return v
    } })
    assert.equal((await f.go()).status, 'done', mode)
    const item = f.requests.filter((r) => r.role === 'builder')[1].feedback.find((x) => x.id === 'findings-omitted')
    assert.equal(item?.role, role, mode)
    assert.equal(item?.count, count, mode)
    assert.match(item.summary, new RegExp(`omitted ${count} more should-fix or consider findings, none a must-fix`))
  }

  const f = fakes({ spec: { ...finishSpec(), tier: 'judge' }, review: 1, secondReview: 1, edit: (v) => {
    if (v.details.verdict === 'changes-needed') v.details.findings_omitted = v.role === 'reviewer' ? 4 : 2
    return v
  } })
  const gate = Promise.withResolvers(), seat = f.deps.runSeat
  f.deps.runSeat = async (request) => {
    const result = await seat(request)
    if (request.role === 'reviewer' && !request.outwardReview && count(f, 'reviewer') === 1) await gate.promise
    return result
  }
  const pending = f.go()
  try {
    await new Promise(setImmediate)
    assert.equal(count(f, 'reviewer'), 1)
    assert.equal(count(f, 'tech-lead'), 1, 'the tech-lead starts while the reviewer is pending')
    assert.equal(count(f, 'builder'), 1)
    assert.equal(f.calls.includes('suite'), false)
  } finally {
    gate.resolve()
    await pending
  }
  assert.equal((await pending).status, 'done')
  assert.deepEqual(builderTurns(f)[1].feedback.map(({ id, role, count }) => [id, role, count]), [
    ['R1', undefined, undefined], ['findings-omitted', 'reviewer', 4],
    ['T1', undefined, undefined], ['findings-omitted', 'tech-lead', 2],
  ])
  const suite = f.rows.findIndex((row) => row.event === 'stage-start' && row.stage === 'suite')
  assert.ok(suite >= 0)
  assert.deepEqual(f.rows.slice(0, suite).filter((row) => row.status === 'reviewed').map(({ role, verdict }) => [role ?? 'reviewer', verdict]), [
    ['reviewer', 'changes-needed'], ['tech-lead', 'changes-needed'], ['reviewer', 'pass'], ['tech-lead', 'pass'],
  ])
  assert.equal(f.rows.at(-1).event, 'finish-ready')
  assert.equal(f.rows.at(-1).reviewRounds, 2)
})

for (const shape of ['build', 'finish']) for (const move of ['none', 'precheck', 'postproof-conflict', 'publishing']) {
  if (shape === 'build' && move === 'publishing' || shape === 'finish' && move === 'postproof-conflict') continue
  test(`suite sees the uncommitted lane change at the base on first and moved-base checks (#2426) [${shape}/${move}]`, async () => {
    await uncommittedLaneAtBase(shape, move)
    if (move === 'postproof-conflict') await uncommittedLaneAtBase(shape, move, 'ci')
  })
}

test('a clean disjoint publishing rebase publishes after proof without repeating the suite or reviews (#2532)', async () => {
  for (const tier of ['build', 'judge']) await uncommittedLaneAtBase(tier, 'publishing')
})

async function uncommittedLaneAtBase(shape, move, suiteGate = 'lane') {
  const finish = shape === 'finish'
  const skip = !finish && move === 'publishing'
  const root = scratchDir('precheck-tree-'), cwd = join(root, 'lane'), upstream = join(root, 'upstream'), remote = join(root, 'origin.git'), taskDir = join(root, 'task')
  mkdirSync(cwd); mkdirSync(taskDir)
  const g = (...args) => repoGit(cwd, ...args)
  g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'lib.mjs'), 'old\n'); writeFileSync(join(cwd, 'deleted.txt'), 'delete me\n')
  const started = join(taskDir, 'compile-started'), release = join(taskDir, 'compile-release'), tracePath = join(taskDir, 'proof.jsonl')
  const otherStarted = join(taskDir, 'other-started'), otherRelease = join(taskDir, 'other-release')
  let overlapped = false, otherOverlapped = false, project
  if (skip) {
    const run = 'node proof-fixture.mjs run {file} {report}'
    project = { proof: [
      { match: 'lib.test.mjs', build: 'node proof-fixture.mjs build', run },
      { match: 'other.test.mjs', build: 'node proof-fixture.mjs other', run },
    ] }
    writeFileSync(join(cwd, 'lib.test.mjs'), 'lane\n')
    writeFileSync(join(cwd, 'proof-fixture.mjs'), `import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
const record = (kind, artifact) => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ kind, artifact, cwd: process.cwd(), oid: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }) + '\\n')
if (process.argv[2] === 'build') {
  const artifact = randomUUID()
  record('compile', artifact)
  if (!existsSync(${JSON.stringify(started)})) {
    writeFileSync(${JSON.stringify(started)}, '')
    const deadline = Date.now() + 10000
    while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await delay(20)
    if (!existsSync(${JSON.stringify(release)})) process.exit(1)
  }
  writeFileSync('artifact', artifact)
} else if (process.argv[2] === 'other') {
  writeFileSync('artifact', 'other')
  record('other', 'other')
  writeFileSync(${JSON.stringify(otherStarted)}, '')
  const deadline = Date.now() + 15000
  while (!existsSync(${JSON.stringify(otherRelease)}) && Date.now() < deadline) await delay(20)
  if (!existsSync(${JSON.stringify(otherRelease)})) writeFileSync(${JSON.stringify(otherRelease)}, 'watchdog')
} else {
  if (statSync('.git').isFile()) {
    if (!existsSync(${JSON.stringify(otherRelease)})) writeFileSync(${JSON.stringify(otherRelease)}, 'proof')
    record('base-run', existsSync('artifact') ? readFileSync('artifact', 'utf8') : 'missing')
  }
  const pass = readFileSync('lib.mjs', 'utf8') === readFileSync(process.argv[3], 'utf8')
  writeFileSync(process.argv[4], '<testsuite><testcase name="works">' + (pass ? '' : '<failure/>') + '</testcase></testsuite>')
}
`)
  }
  const linkPaths = !finish && move === 'precheck' ? ['fixtures', 'tracked.txt'] : []
  if (linkPaths.length) {
    g('config', 'core.symlinks', 'true')
    mkdirSync(join(cwd, 'fixtures')); writeFileSync(join(cwd, 'fixtures', 'README.md'), 'fixture\n')
    writeFileSync(join(cwd, 'tracked.txt'), 'tracked\n')
    symlinkSync('lib.mjs', join(cwd, 'existing-link'))
  }
  g('add', '.'); g('commit', '-qm', 'base')
  repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main')
  repoGit(root, 'clone', '-qb', 'main', remote, upstream)
  repoGit(upstream, 'config', 'user.name', 'Test'); repoGit(upstream, 'config', 'user.email', 'test@example.invalid')
  g('checkout', '-qb', 'lane')
  const seats = fakes({ spec: finish ? finishSpec() : { tier: shape }, edit: (v) => { if (v.role === 'planner') v.details.plan_path = join(taskDir, 'plan.md'); return v } })
  writeFileSync(join(taskDir, 'plan.md'), 'Build the lane.')
  const oldBase = g('rev-parse', 'HEAD').trim()
  const proofs = [], reviews = []
  const postproof = move === 'postproof-conflict'
  const lib = join(cwd, 'lib.mjs'), contents = () => readFileSync(lib, 'utf8')
  const resolved = 'upstream\nlane\n'
  let suites = 0, publication, linkFeedback, onto, firstReview, conflictRequest
  const checkTree = () => {
    assert.equal(g('rev-parse', 'HEAD').trim(), g('rev-parse', 'origin/main').trim())
    assert.equal(g('rev-list', '--count', 'origin/main..HEAD').trim(), '0')
    assert.equal(contents(), postproof ? resolved : 'lane\n')
    assert.equal(readFileSync(join(cwd, 'new.txt'), 'utf8'), 'new\n')
    const paths = g('diff', '--name-only', '-z', 'HEAD') + g('ls-files', '--others', '--exclude-standard', '-z')
    assert.deepEqual([...new Set(paths.split('\0').filter(Boolean))].sort(), ['deleted.txt', 'lib.mjs', 'new.txt'])
    assert.match(g('diff', '--name-status', 'HEAD'), /D\s+deleted.txt/)
    assert.doesNotMatch(g('ls-files'), /scratch.txt/)
  }
  const result = await runLoop({ ...seats.spec, cwd, taskDir, suiteGate, ...(project ? { project } : {}), ...(finish ? { finish: { ...seats.spec.finish, planPath: join(taskDir, 'plan.md') } } : {}) }, {
    resolveAgents: seats.deps.resolveAgents,
    journal: seats.deps.journal,
    ...(suiteGate === 'ci' ? {
      baseCiCommand: () => ({ status: 1 }), // The move must be recorded even if base CI is unavailable.
      run: (input) => {
        if (input.command === 'git') return runSuite(input)
        assert.deepEqual(input.args.slice(0, 2), ['api', 'graphql'])
        const oid = publication.head
        const contexts = { pageInfo: { hasNextPage: false }, nodes: [{ __typename: 'StatusContext', context: 'test', isRequired: true, state: 'SUCCESS' }] }
        const pullRequest = { ...PR, headRefOid: oid, mergeable: 'MERGEABLE', commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts } } }] } }
        return { ...green(), stdout: JSON.stringify({ data: { repository: { pullRequest } } }) }
      },
    } : {}),
    runSeat: async (request) => {
      const conflict = request.feedback.find((item) => item.id === 'rebase-conflict')
      if (postproof && request.role === 'builder' && conflict) {
        conflictRequest = conflict
        assert.equal(gitResult(cwd, 'rebase', conflict.onto).status, 1)
        writeFileSync(lib, resolved); g('add', 'lib.mjs'); g('-c', 'core.editor=true', 'rebase', '--continue')
      } else if (request.role === 'builder' && seats.requests.some((r) => r.role === 'builder')) {
        linkFeedback = request.feedback.find((item) => item.id === 'worktree-symlink')
        if (skip && linkFeedback) unlinkSync(join(cwd, 'proof-link'))
        for (const path of linkPaths) {
          unlinkSync(join(cwd, path)); renameSync(join(taskDir, path), join(cwd, path))
        }
        if (linkPaths.length) g('restore', '--staged', '--worktree', '--', 'tracked.txt', 'existing-link')
      } else if (request.role === 'builder') {
        if (skip) {
          const deadline = Date.now() + 5000
          while (!existsSync(started) && Date.now() < deadline) await delay(20)
          overlapped = existsSync(started)
          writeFileSync(release, '')
          const otherDeadline = Date.now() + 5000
          while (!existsSync(otherStarted) && Date.now() < otherDeadline) await delay(20)
          symlinkSync('lib.mjs', join(cwd, 'proof-link'))
        }
        for (const path of linkPaths) {
          renameSync(join(cwd, path), join(taskDir, path)); symlinkSync(join(taskDir, path), join(cwd, path))
        }
        if (linkPaths.length) {
          g('add', '--', 'tracked.txt')
          unlinkSync(join(cwd, 'existing-link')); symlinkSync('new.txt', join(cwd, 'existing-link'))
        }
        writeFileSync(join(cwd, 'lib.mjs'), 'lane\n'); unlinkSync(join(cwd, 'deleted.txt'))
        writeFileSync(join(cwd, 'new.txt'), 'new\n')
        if (move === 'precheck') {
          writeFileSync(join(cwd, 'scratch.txt'), 'scratch\n'); g('add', 'scratch.txt'); unlinkSync(join(cwd, 'scratch.txt'))
          writeFileSync(join(upstream, 'base.txt'), 'advanced\n'); repoGit(upstream, 'add', '.'); repoGit(upstream, 'commit', '-qm', 'advance'); repoGit(upstream, 'push', '-q', 'origin', 'main')
        }
      }
      if (!request.outwardReview && ['reviewer', 'tech-lead'].includes(request.role)) {
        if (postproof) firstReview ??= contents()
        else if (!skip || !reviews.includes(request.role)) checkTree()
        reviews.push(request.role)
      }
      await seats.deps.runSeat(request); writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath))
    },
    proveTests: async (input, deps) => {
      if (!postproof && (!skip || !proofs.length)) { checkTree(); assert.equal(input.base, 'HEAD') }
      proofs.push({ base: input.base, baseOid: g('rev-parse', input.base).trim(), head: g('rev-parse', 'HEAD').trim(), ...(postproof ? { contents: contents() } : {}) })
      if (postproof && proofs.length === 1) {
        writeFileSync(join(upstream, 'lib.mjs'), 'upstream\n')
        repoGit(upstream, 'add', '.'); repoGit(upstream, 'commit', '-qm', 'advance'); repoGit(upstream, 'push', '-q', 'origin', 'main')
        onto = repoGit(upstream, 'rev-parse', 'HEAD').trim()
      }
      if (!skip) return { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }
      if (proofs.length !== 1) return proveTests(input, deps)
      otherOverlapped = existsSync(otherStarted) && !existsSync(otherRelease)
      // On the old source proof waits for B; release it normally so the test fails at an assertion.
      const watchdog = setTimeout(() => {
        if (!existsSync(otherRelease)) writeFileSync(otherRelease, 'watchdog')
      }, 5000)
      try { return await proveTests(input, deps) } finally { clearTimeout(watchdog) }
    },
    runSuite: async () => {
      if ((++suites === 1 || !skip) && (!postproof || g('rev-parse', 'HEAD').trim() === onto)) {
        checkTree()
        assert.deepEqual(g('diff', '--name-only', 'HEAD').trim().split('\n').sort(), ['deleted.txt', 'lib.mjs', 'new.txt'])
      }
      if (move === 'publishing' && suites === 1) {
        writeFileSync(join(upstream, 'base\nlib.mjs'), 'advanced\n'); repoGit(upstream, 'add', '.'); repoGit(upstream, 'commit', '-qm', 'advance'); repoGit(upstream, 'push', '-q', 'origin', 'main')
      }
      return green()
    },
    openPullRequest: async (input) => {
      publication = { ...input, head: g('rev-parse', 'HEAD').trim() }
      return suiteGate === 'ci'
        ? { status: 'green', reason: null, pr: { ...PR, url: `https://github.com/o/r/pull/${PR.number}` }, head: publication.head, ciGraceMs: 0 }
        : { status: 'green', reason: null, pr: PR }
    },
  })
  if (linkPaths.length) {
    assert.equal(linkFeedback?.id, 'worktree-symlink', 'the next builder request must name the symlink reason')
    assert.equal(linkFeedback.severity, 'must-fix')
    assert.deepEqual(linkFeedback.paths, linkPaths)
    for (const path of linkPaths) assert.ok(linkFeedback.summary.includes(path))
    const repair = seats.rows.findLastIndex((r) => r.event === 'envelope' && r.role === 'builder')
    for (const check of ['check-base', 'base-commit', 'proof']) assert.ok(seats.rows.findIndex((r) => r.event === 'check' && r.check === check) > repair, check)
    assert.equal(readFileSync(join(cwd, 'base.txt'), 'utf8'), 'advanced\n')
  }
  if (postproof) {
    assert.equal(firstReview, resolved, 'the first review must see both sides of the resolved conflict')
    const predictions = seats.rows.filter((r) => r.event === 'conflict-prediction')
    assert.deepEqual(predictions.map(({ onto, result, conflicts }) => ({ onto, result, conflicts })), [{ onto, result: 'conflict', conflicts: ['lib.mjs'] }])
    assert.equal(conflictRequest?.onto, onto)
    assert.deepEqual(proofs, [
      { base: 'HEAD', baseOid: oldBase, head: oldBase, contents: 'lane\n' },
      { base: 'HEAD', baseOid: onto, head: onto, contents: resolved },
    ])
    const trace = seats.rows.flatMap((r) => r.event === 'conflict-prediction' ? [r.event]
      : r.event === 'stage-start' && ['build', 'proof', 'conflict', 'review', 'publish'].includes(r.stage) ? [r.stage] : [])
    assert.deepEqual(trace, ['build', 'proof', 'conflict-prediction', 'conflict', 'proof', 'review', 'publish'])
    if (suiteGate === 'ci') {
      const observations = seats.rows.filter((r) => r.event === 'check' && r.check === 'base-ci')
      assert.deepEqual(observations.map(({ baseCommit, state }) => [baseCommit, state]), [[onto, 'unmeasured']])
      assert.ok(seats.rows.indexOf(observations[0]) < seats.rows.findIndex((r) => r.event === 'stage-start' && r.stage === 'review'))
    }
    assert.equal(publication?.head, g('rev-parse', 'HEAD').trim())
    assert.equal(g('rev-parse', 'HEAD^').trim(), onto)
    assert.equal(g('show', 'HEAD:lib.mjs'), resolved)
    assert.equal(g('show', 'HEAD:new.txt'), 'new\n')
    assert.equal(g('ls-tree', 'HEAD', '--', 'deleted.txt'), '')
  }
  assert.equal(result.status, 'done', JSON.stringify(result))
  const rounds = move === 'publishing' && !skip ? 2 : 1
  assert.equal(suites, suiteGate === 'ci' ? 0 : rounds, shape)
  assert.equal(reviews.filter((role) => role === 'reviewer').length, rounds, shape)
  assert.equal(reviews.filter((role) => role === 'tech-lead').length, shape === 'judge' ? 1 : 0)
  assert.equal(proofs.length, move === 'publishing' || postproof ? 2 : 1)
  assert.equal(Boolean(publication), !finish)
  const scopeRows = seats.rows.filter((r) => r.event === 'recheck-scope')
  if (skip) {
    const onto = g('rev-parse', 'origin/main').trim(), rebased = g('rev-parse', 'HEAD').trim()
    const reviewed = seats.rows.find((r) => r.event === 'commit').head
    assert.notEqual(oldBase, onto)
    assert.notEqual(reviewed, rebased)
    assert.deepEqual(proofs, [{ base: 'HEAD', baseOid: oldBase, head: oldBase }, { base: `${rebased}^`, baseOid: onto, head: rebased }])
    assert.ok(overlapped, 'the builder entered before the base compile was released')
    assert.deepEqual(linkFeedback?.paths, ['proof-link'])
    assert.ok(otherOverlapped, 'the unrelated compile was outstanding at proof entry')
    assert.equal(readFileSync(otherRelease, 'utf8'), 'proof', 'proof did not wait for the unrelated compile to finish normally')
    const trace = readFileSync(tracePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const compiles = trace.filter(({ kind }) => kind === 'compile')
    const others = trace.filter(({ kind }) => kind === 'other')
    assert.deepEqual(others.map(({ oid }) => oid), [oldBase])
    assert.notEqual(others[0].cwd, compiles[0].cwd)
    assert.deepEqual(compiles.map(({ oid }) => oid), [oldBase, onto])
    assert.ok(compiles.every((row) => row.cwd !== realpathSync(cwd)))
    assert.notEqual(compiles[0].artifact, compiles[1].artifact)
    assert.deepEqual(trace.filter(({ kind }) => kind === 'base-run'), compiles.map((row) => ({ ...row, kind: 'base-run' })))
    const afterRebase = seats.rows.slice(seats.rows.findLastIndex((r) => r.event === 'stage-end' && r.stage === 'rebase') + 1)
    assert.deepEqual(afterRebase.filter((r) => r.event === 'stage-start').map((r) => r.stage), ['proof', 'post-rebase-clean', 'post-rebase-clean', 'publish'])
    assert.equal(scopeRows.length, 1)
    const { scope, review, reason, oldBase: from, reviewed: checked, onto: to, rebased: head } = scopeRows[0]
    assert.deepEqual({ scope, review, reason, from, checked, to, head }, { scope: 'measured', review: 'skipped', reason: 'clean-disjoint', from: oldBase, checked: reviewed, to: onto, head: rebased })
    assert.equal(publication.head, rebased)
    const verification = publication.body.split('## Verification\n')[1]
    assert.match(verification, new RegExp(`suite and reviews checked pre-rebase commit ${reviewed} on old base ${oldBase}.*rebased commit ${rebased} on new base ${onto} because the rebase was clean and shared no path`, 'is'))
    assert.match(verification, new RegExp(`green on rebased commit ${rebased} \\(proof repeated against the new base\\)`))
    assert.match(verification, new RegExp(`Suite on pre-rebase commit ${reviewed}: green; exit 0; node --test lane.test.mjs`))
    assert.doesNotMatch(verification, /Suite: green/)
  } else {
    assert.deepEqual(scopeRows, [])
    assert.equal(seats.rows.some((r) => r.check === 'recheck-scope-diff'), false)
  }
  assert.equal(g('rev-list', '--count', 'origin/main..HEAD').trim(), '1')
  assert.equal(g('status', '--porcelain'), '')
}

test('pre-check moves do not spend publishing rechecks (#2403)', async () => {
  for (const tier of ['build', 'judge', 'mechanical']) for (const mode of ['three', 'bound', 'skip-at-bound', 'sleep-disjoint', 'sleep-lockfile', 'proof-red', 'proof-unmeasured', 'base-red', 'timeout-disjoint', 'timeout-lockfile']) {
    const mechanical = tier === 'mechanical', baseRed = mode === 'base-red', proofRed = mode === 'proof-red'
    const timeout = mode.startsWith('timeout-'), sleepRed = mode.startsWith('sleep-'), lockfile = mode.endsWith('-lockfile'), proofTimeoutMs = 5_000
    if (mechanical && !['three', 'bound'].includes(mode) || (timeout || proofRed) && tier !== 'build') continue
    const A = 'a'.repeat(40), moves = proofRed ? 1 : mode === 'three' ? 3 : 4
    const f = fakes({ spec: { tier, ...(timeout ? { proofTimeoutMs } : {}),
      ...(baseRed || lockfile ? { fastChecks: ['catalogue --check'], fastChecksTimeoutMs: 5000, suiteGate: tier === 'judge' ? 'ci' : 'lane' } : {}) },
      checkBase: { ...green(), stdout: O }, cleanHead: `${MOVED.head}\n`,
      rebase: answers({ ...MOVED, head: A }, { ...MOVED, onto: O }, ...Array(moves).fill({ ...MOVED, onto: O }), { ...MOVED, head: A, onto: O }),
      ...(proofRed ? { checkedTree: () => ({ ...green(), stdout: (f.discardArgs.length > 1 ? 'f' : 'e').repeat(40) }) } : {}),
      edit: (v) => { if (v.role === 'builder') v.details.subject = 'fix: lane'; return v },
    })
    const unmeasuredReproof = mode === 'proof-unmeasured'
    if (mode === 'skip-at-bound' || sleepRed || proofRed || unmeasuredReproof || timeout) {
      const run = f.deps.run, prove = f.deps.proveTests
      let comparisons = 0
      f.deps.run = (input) => {
        if (lockfile && input.command === 'catalogue') return green()
        if (input.args.includes('--no-ext-diff')) {
          const baseDiff = ++comparisons % 3 === 0
          if (lockfile) return { ...green(), stdout: baseDiff ? 'package-lock.json\0' : 'lib.mjs\0package-lock.json\0' }
          if (baseDiff && (sleepRed || proofRed || unmeasuredReproof || timeout || comparisons === 12)) return { ...green(), stdout: 'base.txt\0' }
        }
        return run(input)
      }
      if (proofRed) f.deps.proveTests = async (input) => {
        const result = await prove(input)
        return input.base !== 'HEAD' && f.calls.filter((call) => call === 'proof').length === 2
          ? { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, base: { state: 'green' }, build: { state: 'green' } }] } : result
      }
      if (sleepRed) f.deps.proveTests = async (input) => {
        const result = await prove(input)
        return input.base === 'HEAD' ? result : { status: 'red', reason: 'proof-unproven', rows: [], sleep_credited_s: 30, stdout: `reproof ${f.calls.filter((c) => c === 'proof').length}` }
      }
      // A clean-disjoint reproof whose old-source build names no lane test stops at once (#2706).
      if (unmeasuredReproof) f.deps.proveTests = async (input) => {
        const result = await prove(input)
        return input.base === 'HEAD' ? result : { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'proof-not-red-on-base',
          base: { state: null, reason: 'base-build-unmeasured' }, build: { state: 'green' } }] }
      }
      if (timeout) f.deps.proveTests = async (input) => {
        const result = await prove(input)
        return input.base === 'HEAD' ? result : { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'timeout',
          base: { state: null, reason: 'timeout' }, build: { state: null, reason: 'not-run' } }] }
      }
    }
    const baseRuns = []
    let beforeDetach
    if (baseRed) {
      const run = f.deps.run
      f.deps.run = (input) => {
        if (input.args[1] === 'worktree' && input.args[2] === 'add') beforeDetach = f.rows.at(-1)
        if (input.command !== 'catalogue') return run(input)
        if (input.cwd === f.spec.cwd) return { ...redRun(), stderr: 'lane catalogue diagnostic' }
        baseRuns.push(input)
        return { ...redRun(), stderr: 'base catalogue diagnostic' }
      }
    }
    const result = await f.go()
    if (timeout) {
      assert.deepEqual(result, stopped('proof-timeout'), mode)
      assert.equal(f.calls.filter((c) => c === 'proof').length, 3, mode)
      const lastProof = f.calls.lastIndexOf('proof')
      assert.ok(!f.calls.slice(f.calls.lastIndexOf('proof', lastProof - 1) + 1).includes('uncommit'), mode)
      const check = f.rows.findLast((r) => r.event === 'check' && r.check === 'proof')
      const verdict = f.rows.at(-1)
      assert.deepEqual([verdict.event, verdict.status, verdict.reason], ['verdict', 'stopped', 'proof-timeout'], mode)
      assert.deepEqual(verdict.observation, check.result, mode)
      assert.equal(verdict.observation.proofTimeoutMs, 2 * proofTimeoutMs, mode)
      continue
    }
    if (sleepRed) {
      assert.deepEqual(result, stopped('red-after-sleep-rerun'), `${tier}/${mode}`)
      const proofs = f.rows.filter(({ check }) => check === 'proof')
      assert.deepEqual(proofs.map(({ result }) => [result.status, result.stdout]), [['green', undefined], ['red', 'reproof 2'], ['red', 'reproof 3']])
      const after = f.calls.slice(f.calls.lastIndexOf('proof', f.calls.lastIndexOf('proof') - 1) + 1)
      assert.ok(!after.some((call) => ['uncommit', 'seat:reviewer', 'seat:tech-lead', 'publish'].includes(call)))
      assert.deepEqual(f.rows.at(-1).observation, { stage: 'proof', result: proofs.at(-1).result })
      assert.equal(f.rows.at(-1).reason, 'red-after-sleep-rerun')
      continue
    }
    if (proofRed) {
      assert.equal(result.status, 'done')
      assert.deepEqual(f.rows.filter(({ check }) => check === 'proof').map(({ result }) => result.status), ['green', 'red', 'green'])
      const recheck = f.calls.slice(f.calls.lastIndexOf('uncommit'), f.calls.indexOf('publish'))
      assert.equal(recheck[0], 'uncommit')
      for (const call of ['proof', 'suite', 'seat:reviewer']) assert.ok(recheck.includes(call), call)
      assert.ok(!f.rows.some((row) => row.event === 'recheck-scope' && row.review === 'skipped'))
      continue
    }
    if (unmeasuredReproof) {
      assert.deepEqual(result, stopped('base-build-unmeasured'), tier)
      assert.equal(f.calls.filter((c) => c === 'proof').length, 2, tier)
      continue
    }
    if (baseRed) {
      assert.deepEqual(result, stopped('base-red'), tier)
      const { args } = f.seen['worktree-add']
      const scratch = args.at(-2)
      assert.notEqual(scratch, f.spec.cwd)
      assert.deepEqual(args, ['--no-replace-objects', 'worktree', 'add', '--detach', '--quiet', scratch, O])
      assert.deepEqual(baseRuns, [{ cwd: scratch, command: 'catalogue', args: ['--check'], lane: f.spec.id, timeoutMs: 5000 }])
      assert.deepEqual(f.seen['worktree-remove'].args, ['worktree', 'remove', '--force', '--force', scratch])
      const last = f.rows.at(-1)
      const stageRows = f.rows.filter((r) => r.stage === 'base-fast-check')
      assert.deepEqual(stageRows.map((r) => r.check ?? r.event), ['stage-start', 'base-fast-check', 'stage-end', 'verdict'])
      assert.equal(beforeDetach, stageRows[0])
      assert.deepEqual([last.event, last.status, last.reason, last.stage, last.observation], ['verdict', 'stopped', 'base-red', 'base-fast-check', { onto: O, command: 'catalogue --check', outputTail: ['base catalogue diagnostic'] }])
      assert.deepEqual(f.requests.map((request) => request.role), ['planner', 'builder'])
      continue
    }
    assert.equal(result.status, !mechanical && mode === 'bound' ? 'stopped' : 'done', `${tier}/${mode}`)
    if (result.status === 'stopped') assert.equal(result.reason, 'recheck-bound')
    assert.ok(f.calls.indexOf('uncommit') < f.calls.indexOf('proof'))
    assert.equal(f.rows.filter((r) => r.event === 'pre-check-base-move').length, 1)
    assert.equal(f.calls.filter((c) => c === 'uncommit').length, mechanical ? 1 : 4)
    assert.equal(f.calls.filter((c) => c === 'proof').length, mechanical ? 2 : mode === 'skip-at-bound' ? 5 : 4)
    assert.equal(f.calls.filter((c) => c === 'suite').length, mechanical ? 2 : 4)
    assert.equal(f.rows.filter((r) => r.event === 'recheck-scope' && r.review === 'skipped').length, mode === 'skip-at-bound' ? 1 : 0)
  }

  const root = scratchDir('loop-base-ci-'), laneDir = join(root, 'dt-lane', 'lane'), taskDir = join(laneDir, 'task')
  const repository = 'github.com/o/r'
  const f = fakes({ spec: { suiteGate: 'ci', taskDir }, checkBase: { ...green(), stdout: O },
    rebase: answers(MOVED, { ...MOVED, onto: O }), proof: { status: 'unmeasured', reason: 'timeout', rows: [] },
    deps: { now: () => 1_000, baseCiCommand: (file, args) => {
      if (file === 'git' && args.slice(-3).join(' ') === 'remote get-url origin') return { status: 0, stdout: 'git@github.com:o/r.git\n' }
      if (file === 'gh' && args[args.indexOf('--commit') + 1] === O) return { status: 0, stdout: JSON.stringify([{
        headSha: O, workflowName: 'CI', databaseId: 42, attempt: 1, status: 'completed', conclusion: 'failure', url: `https://${repository}/actions/runs/42`,
      }]) }
      return { status: 1 }
    } },
  })
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(laneDir, 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(f.spec))
  const start = { event: 'check', check: 'base-ci', state: 'running', baseCommit: MOVED.onto, repository, base: 'main', at: 1, lane: f.spec.id, runs: [] }
  await f.go()
  const proof = f.rows.findIndex((r) => r.event === 'stage-start' && r.stage === 'proof')
  assert.ok(proof > 0, 'the red base must not stop the lane before proof')
  writeFileSync(join(taskDir, 'journal.jsonl'), [start, ...f.rows.slice(0, proof)].map((r) => JSON.stringify(r)).join('\n') + '\n')
  let out = ''
  lanes([], { root, archiveRoot: join(root, 'archive'), stdout: (line) => { out += line } })
  assert.ok(out.startsWith(`Base CI ${repository} main: red ${O.slice(0, 8)} `), out)
})

test('pre-check rebasing preserves ignored and generated file rules (#2403)', async () => {
  for (const mode of ['ignored', 'generated']) {
    const root = scratchDir('precheck-rules-'), cwd = join(root, 'lane'), remote = join(root, 'origin.git'), taskDir = join(root, 'task')
    mkdirSync(cwd); mkdirSync(taskDir)
    const g = (...args) => repoGit(cwd, ...args)
    g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
    writeFileSync(join(cwd, '.gitignore'), '*.log\n'); writeFileSync(join(cwd, 'gen.txt'), 'base\n')
    g('add', '.'); g('commit', '-qm', 'base'); repoGit(root, 'init', '--bare', '-q', remote)
    g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
    const generated = { paths: ['gen.txt'], command: process.execPath, args: ['-e', "require('fs').writeFileSync('keep.log','overwrite');require('fs').writeFileSync('gen.txt','rebuilt\\n')"] }
    const seats = fakes({ edit: (v) => { if (v.role === 'planner') v.details.plan_path = join(taskDir, 'plan.md'); return v } })
    writeFileSync(join(taskDir, 'plan.md'), 'Build.')
    let checked = 0
    const result = await runLoop({ ...seats.spec, cwd, taskDir, generated }, {
      resolveAgents: seats.deps.resolveAgents,
      runSeat: async (r) => {
        if (r.role === 'builder') {
          g('checkout', '-q', 'main')
          writeFileSync(join(cwd, mode === 'ignored' ? 'keep.log' : 'gen.txt'), 'upstream\n')
          g('add', '-f', mode === 'ignored' ? 'keep.log' : 'gen.txt'); g('commit', '-qm', 'advance'); g('push', '-q', 'origin', 'main'); g('checkout', '-q', 'lane')
          writeFileSync(join(cwd, 'keep.log'), 'mine\n'); writeFileSync(join(cwd, 'gen.txt'), 'lane\n')
          writeFileSync(join(cwd, 'build.txt'), 'lane\n')
        }
        await seats.deps.runSeat(r); writeFileSync(r.returnPath, await seats.deps.readFile(r.returnPath))
      },
      proveTests: async () => {
        checked++; assert.equal(g('rev-parse', 'HEAD').trim(), g('rev-parse', 'origin/main').trim())
        assert.equal(readFileSync(join(cwd, 'gen.txt'), 'utf8'), 'rebuilt\n')
        return { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }
      },
      runSuite: async () => green(), openPullRequest: async () => ({ status: 'green', reason: null, pr: PR }),
    })
    assert.equal(result.status, mode === 'ignored' ? 'stopped' : 'done', JSON.stringify(result))
    assert.equal(checked, mode === 'ignored' ? 0 : 1)
    if (mode === 'ignored') { assert.equal(result.reason, 'dirty-worktree'); assert.match(g('status', '--porcelain'), /gen.txt/); assert.equal(g('rev-list', '--count', 'main..HEAD').trim(), '0') }
    else assert.doesNotMatch(g('ls-tree', '-r', '--name-only', 'HEAD'), /keep.log/)
    assert.equal(readFileSync(join(cwd, 'keep.log'), 'utf8'), 'mine\n')
    assert.equal(g('worktree', 'list', '--porcelain').split('\n').filter((s) => s.startsWith('worktree ')).length, 1)
  }
})

test('a pre-check change already upstream stops before checks (#2403)', async () => {
  const root = scratchDir('precheck-upstream-'), cwd = join(root, 'lane'), remote = join(root, 'origin.git'), taskDir = join(root, 'task')
  mkdirSync(cwd); mkdirSync(taskDir)
  const g = (...args) => repoGit(cwd, ...args)
  g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'lib.mjs'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base')
  repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
  const seats = fakes({ edit: (v) => { if (v.role === 'planner') v.details.plan_path = join(taskDir, 'plan.md'); return v } })
  writeFileSync(join(taskDir, 'plan.md'), 'Build.')
  const result = await runLoop({ ...seats.spec, cwd, taskDir }, {
    resolveAgents: seats.deps.resolveAgents,
    runSeat: async (r) => {
      if (r.role === 'builder') {
        g('checkout', '-q', 'main'); writeFileSync(join(cwd, 'lib.mjs'), 'lane\n'); g('commit', '-qam', 'upstream'); g('push', '-q', 'origin', 'main'); g('checkout', '-q', 'lane')
        writeFileSync(join(cwd, 'lib.mjs'), 'lane\n')
      }
      await seats.deps.runSeat(r); writeFileSync(r.returnPath, await seats.deps.readFile(r.returnPath))
    },
    proveTests: seats.deps.proveTests, runSuite: seats.deps.runSuite, openPullRequest: seats.deps.openPullRequest,
  })
  assert.deepEqual(result, stopped('nothing-to-commit'))
  assert.equal(seats.requests.some((r) => r.role === 'reviewer'), false)
  for (const call of ['proof', 'suite', 'publish']) assert.equal(seats.calls.includes(call), false)
  assert.equal(g('rev-parse', 'HEAD').trim(), g('rev-parse', 'origin/main').trim())
  assert.equal(g('status', '--porcelain'), '')
})

test('pre-check fetch retries ref locks and stops before checks on failure (#2403)', async () => {
  for (const mode of ['recovered', 'spent', 'other', 'timeout']) {
    const waits = [], lock = { ...redRun(128), stderr: 'cannot lock ref' }
    const terminal = mode === 'other' ? { ...redRun(128), stderr: 'fatal: offline' } : mode === 'timeout' ? { ...timeoutRun(), stderr: 'cannot lock ref' } : lock
    const updateLock = { ...lock, stderr: 'unable to update local ref' }
    const responses = mode === 'recovered' ? [lock, updateLock, green()] : mode === 'spent' ? [lock, updateLock, lock] : [terminal]
    const next = answers(green(), ...responses, green())
    const f = fakes({ fetch: next, deps: { sleep: async (ms) => waits.push(ms) } })
    const result = await f.go()
    assert.equal(result.status, mode === 'recovered' ? 'done' : 'stopped', mode)
    assert.deepEqual(waits, ['recovered', 'spent'].includes(mode) ? [1000, 2000] : [])
    const after = f.calls.slice(f.calls.indexOf('build-paths') + 1)
    assert.deepEqual(after.slice(0, ['recovered', 'spent'].includes(mode) ? 3 : 1), Array(['recovered', 'spent'].includes(mode) ? 3 : 1).fill('fetch'))
    if (mode === 'recovered') assert.ok(after.indexOf('check-base') < after.indexOf('proof'))
    else {
      assert.equal(result.reason, terminal.reason)
      assert.ok(after.every((call) => call === 'fetch'))
      assert.equal(f.calls.includes('base-commit'), false)
    }

    const predictionWaits = [], fetches = []
    const p = fakes({ deps: { sleep: async (ms) => predictionWaits.push(ms) } })
    const run = p.deps.run, predictFetch = answers(...responses)
    p.deps.run = (input) => {
      if (input.command !== 'git' || input.args[0] !== 'fetch' || input.args[1] !== '--refmap=') return run(input)
      fetches.push(input.args)
      return predictFetch()
    }
    assert.equal((await p.go()).status, 'done', mode)
    const predictions = p.rows.filter(({ event }) => event === 'conflict-prediction')
    assert.deepEqual(predictions.map(({ result, onto, step, reason }) => ({ result, onto, step, reason })), [mode === 'recovered'
      ? { result: 'clean', onto: 'c'.repeat(40), step: undefined, reason: undefined }
      : { result: 'unmeasured', onto: null, step: 'fetch', reason: terminal.reason }], mode)
    assert.deepEqual(fetches, Array(responses.length).fill(['fetch', '--refmap=', 'origin', '+refs/heads/main:refs/remotes/origin/main']), mode)
    assert.deepEqual(predictionWaits, ['recovered', 'spent'].includes(mode) ? [1000, 2000] : [], mode)
  }
})

const MOVED = { status: 'green', reason: null, head: 'b'.repeat(40), onto: 'c'.repeat(40) }
const O = 'd'.repeat(40)
// A check answering from a sequence (the last answer repeats), for proof and suite seams that must differ across calls.
const answers = (...list) => { let n = 0; return () => structuredClone(list[Math.min(n++, list.length - 1)]) }
const moved = (options = {}) => fakes({ rebase: MOVED, spec: { tier: 'mechanical' }, unseated: ['planner', 'reviewer', 'lead'], edit: (v) => { if (v.role === 'builder') v.details.subject = 'fix: mechanical'; return v }, ...options })

test('a failed conflict turn is undone and a second publishing conflict gets a turn only on a moved base', async () => {
  const A = 'a'.repeat(40), C = 'c'.repeat(40)
  const conflict = { status: 'red', reason: 'rebase-conflict', onto: O, conflicts: ['list.txt'] }
  const resolved = { ...MOVED, onto: O }, question = 'Can you restore a green base?', gap = 'Missing criterion'
  for (const mode of ['insufficient', 'follow-up', 'unmeasured', 'refused', 'reset', 'clean', 'same-base', 'moved-base', 'resolved-escalation', 'resolved-with-gap', 'resolved-with-gap-publish']) {
    const publishesGap = mode === 'resolved-with-gap-publish'
    const resolvedWithGap = mode === 'resolved-with-gap' || publishesGap
    const second = mode === 'same-base' || mode === 'moved-base'
    const onto = mode === 'moved-base' ? 'f'.repeat(40) : O
    let escalation
    const f = fakes({ checkBase: second ? { ...green(), stdout: O } : undefined,
      ...(resolvedWithGap ? { spec: { tier: 'mechanical' }, unseated: ['planner', 'reviewer', 'lead'], suite: answers(redRun(), green()) } : {}),
      ...(publishesGap ? { lead: 'bounce', target: 'builder' } : {}),
      cleanHead: mode === 'moved-base' ? MOVED.head : undefined,
      rebase: answers({ ...MOVED, head: A }, conflict, ...(second ? [
        { ...MOVED, onto: O }, { ...conflict, onto }, { ...MOVED, onto }, { ...MOVED, head: C, onto },
      ] : [mode === 'resolved-escalation' || resolvedWithGap ? resolved : conflict]), ...(publishesGap ? [{ ...resolved, head: C }] : [])),
      checkedTree: () => ({ ...green(), stdout: (f.discardArgs.length < 2 ? 'e' : 'f').repeat(40) }),
      commit: answers({ status: 'green', reason: null, head: A, files: ['lib.mjs'] }, { status: 'green', reason: null, head: C, files: ['lib.mjs'] }),
      discard: (input) => input.args.includes(mode) ? { ...green(), status: 'red', reason: 'exit-nonzero', code: 1 } : green(),
      edit: (v, r) => {
        if (resolvedWithGap && v.role === 'builder') v.details.subject = 'fix: mechanical'
        if (r.feedback[0]?.id !== 'rebase-conflict') return v
        if (mode === 'resolved-escalation') return (escalation = { ...v, status: 'escalate', details: { ...v.details, question } })
        if (resolvedWithGap) return { ...v, status: 'insufficient', details: { ...v.details, gap } }
        return mode === 'insufficient' ? { ...v, status: 'insufficient' } : mode === 'unmeasured' ? '' : mode === 'refused' ? 'not JSON' : v
      },
    })
    const gitArgs = [], run = f.deps.run
    let comparisons = 0
    f.deps.run = (input) => {
      gitArgs.push(input.args)
      // The conflict turn forbids the skip even when comparisons find no shared path.
      return mode === 'moved-base' && input.args.includes('--no-ext-diff') && ++comparisons === 3
        ? { ...green(), stdout: 'list.txt\0' } : run(input)
    }
    const result = await f.go()
    const conflictRows = f.rows.filter((r) => r.event === 'envelope' && r.stage === 'conflict')
    assert.equal(conflictRows.length, mode === 'moved-base' ? 2 : 1, mode)
    for (const row of conflictRows) {
      const request = f.requests.find((r) => r.id === row.id)
      assert.equal(request.feedback[0]?.id, 'rebase-conflict', mode)
      assert.equal(request.partialReturnEligible, false, mode)
    }
    if (mode === 'resolved-escalation' || resolvedWithGap) {
      if (resolvedWithGap) {
        const lead = f.requests.find((r) => r.role === 'lead')
        assert.ok(lead, 'the resolved mechanical gap must reach the build lead')
        assert.equal(lead.tier, 'build')
        const raised = f.rows.findIndex((r) => r.event === 'tier-raised' && r.from === 'mechanical' && r.to === 'build' && r.reason === 'builder-insufficient')
        assert.ok(raised > f.rows.indexOf(conflictRows[0]) && raised < f.rows.findIndex((r) => r.event === 'stage-start' && r.stage === 'lead'))
        const { held, feedback } = lead.feedback[0]
        assert.deepEqual(held, conflictRows[0].parsed)
        assert.equal(held.details.gap, gap)
        assert.deepEqual(feedback.map((item) => item.id), ['rebase-resolved'])
        if (publishesGap) {
          assert.deepEqual(result, { status: 'done', reason: null, pr: PR })
          assert.equal(builderTurns(f).at(-1).tier, 'build')
          assert.equal(f.requests.some((r) => r.role === 'planner'), false)
          assert.match(f.seen.publish.body, /^Purpose: Mechanical$/m)
          continue
        }
        assert.deepEqual(result, stopped('lead-escalated'))
        assert.deepEqual(builderTurns(f).map((r) => r.feedback.map((item) => item.id)), [[], ['suite-repair'], ['rebase-conflict']])
        assert.deepEqual(f.rows.filter((r) => r.event === 'check' && r.check === 'suite').map((r) => r.result.status), ['red', 'green'])
        assert.deepEqual(f.rows.at(-1).observation.envelope, held)
        assert.equal(f.rows.at(-1).observation.question, 'Which way should the lane go?')
      } else {
        assert.deepEqual(result, stopped('seat-escalated'))
        assert.deepEqual(f.rows.at(-1).observation, { role: 'builder', reason: 'escalate', envelope: escalation, question })
      }
      assert.deepEqual(f.rows.findLast((r) => r.event === 'stage-end' && r.stage === 'rebase').outcome, resolved)
      assert.deepEqual(f.discardArgs, [])
      assert.deepEqual(f.calls.filter((call) => call === 'conflict-undo' || call === 'publish'), [])
      continue
    }
    if (mode === 'moved-base') {
      assert.deepEqual(result, { status: 'done', reason: null, pr: PR })
      assert.deepEqual(f.discardArgs, [['reset', '--soft', O], ['reset', '--soft', onto]])
      const recheck = f.calls.slice(f.calls.lastIndexOf('uncommit') + 1, f.calls.indexOf('publish'))
      for (const call of ['proof', 'seat:reviewer', 'suite']) assert.ok(recheck.includes(call), call)
      const row = f.rows.find((r) => r.event === 'recheck-scope')
      assert.equal(row?.review, 'fresh')
      assert.equal(row.techLeadReview, undefined)
      continue
    }
    assert.deepEqual(result, stopped(['reset', 'clean'].includes(mode) ? 'exit-nonzero' : 'rebase-conflict'), mode)
    if (!second) {
      const abort = gitArgs.findIndex((args) => args[0] === 'rebase' && args[1] === '--abort')
      assert.ok(abort >= 0)
      assert.deepEqual(gitArgs.slice(abort + 1, abort + (mode === 'reset' ? 2 : 3)), [['reset', '--hard', A], ...(mode === 'reset' ? [] : [['clean', '-f', '-d']])])
      assert.deepEqual(f.discardArgs, [['reset', '--hard', A], ...(mode === 'reset' ? [] : [['clean', '-f', '-d']])])
      assert.equal(f.rows.at(-1).event, 'verdict')
      assert.equal(f.rows.at(-1).status, 'stopped')
      assert.ok(f.rows.findLastIndex((r) => r.stage === 'conflict-undo') < f.rows.length - 1)
    } else assert.deepEqual(f.discardArgs, [['reset', '--soft', O]])
    if (!['reset', 'clean'].includes(mode)) assert.deepEqual(f.rows.at(-1).observation.conflicts, conflict.conflicts)
    assert.equal(f.calls.includes('publish'), false)
  }
  const guidance = 'Keep the original constraint.', instructions = 'Proceed with the resolved tree.'
  const plan = { role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'Held plan', details: {
    subject: 'fix(crew): held plan', plan_path: '/virtual/task/plan.md', tests: [], files_in_scope: ['lib.mjs'],
  } }
  const resumed = finishSpec({ guidance, subject: null, planPath: null, findings: [], planning: {
    entry: 'lead', plan, planner: { returnPath: '/virtual/task/planner-1.json', parsed: plan, defects: [], error: null }, observation: STOP.observation,
  } })
  for (const mode of ['progress', 'progress-precheck', 'progress-prediction', 'progress-finish', 'progress-empty', 'progress-planning',
    'unchanged', 'unmeasured', 'questionless', 'blank-question', 'repeated-questionless']) {
    let tree = 'before', returned
    const progressed = mode.startsWith('progress'), blank = mode === 'blank-question', questionless = blank || mode.endsWith('questionless')
    const repeated = mode === 'repeated-questionless'
    const precheck = mode === 'progress-precheck', prediction = mode === 'progress-prediction'
    const empty = mode === 'progress-empty', finish = empty || mode === 'progress-finish', planning = mode === 'progress-planning'
    const newReport = { notes: 'Rechecked the rebased work', tests: empty ? [] : [{ file: 'lib.test.mjs', title: 'works after conflict' }] }
    const summary = 'Completed the rebased build'
    const f = fakes({ ...(progressed ? { bounds: { builder: 1 } } : {}), deps: { repoState: () => mode === 'unmeasured' ? null : tree },
      ...(finish ? { spec: finishSpec({ guidance }), unseated: ['planner'] } : planning ? { spec: resumed, lead: 'accept' } : {}),
      checkBase: precheck ? { ...green(), stdout: O } : undefined,
      ...(prediction ? { reviewPaths: [' M lib.mjs\0', 'M  lib.mjs\0'] } : {}),
      rebase: answers({ ...MOVED, head: A }, conflict, resolved, resolved, { ...resolved, head: precheck || prediction ? A : C }),
      commit: answers({ ...MOVED, head: A }, { ...MOVED, head: C }),
      proof: (input) => ({ status: 'green', reason: null, rows: input.tests.map((test) => ({ ...test, proven: true })) }),
      edit: (v, r) => {
        if (r.feedback[0]?.id === 'rebase-conflict') {
          if (progressed) tree = 'resolved'
          return (returned = { ...v, status: questionless ? 'escalate' : 'insufficient', details: { ...v.details, ...(blank ? { question: '  ' } : {}) } })
        }
        if (r.feedback[0]?.id === 'escalate-no-question') {
          return { ...v, status: 'escalate', details: { ...v.details, ...(!repeated ? { question } : {}) } }
        }
        if (v.role === 'builder' && r.feedback.some(({ id }) => id === 'rebase-resolved')) Object.assign(v.details, newReport, { summary })
        return v
      },
    })
    if (prediction) {
      const run = f.deps.run
      f.deps.run = (input) => input.args[0] === 'merge-tree' && !f.calls.includes('base-commit')
        ? { ...redRun(), stdout: `${'e'.repeat(40)}\0list.txt\0` }
        : input.args.at(-1) === 'refs/remotes/origin/main^{commit}' ? { ...green(), stdout: O } : run(input)
    }
    const result = await f.go()
    const follow = builderTurns(f)[2]
    const continuations = f.rows.filter(({ event }) => event === 'builder-continue')
    assert.equal(continuations.length, progressed ? 1 : 0, mode)
    assert.ok(!f.calls.includes('conflict-undo'), mode)
    if (progressed) {
      assert.deepEqual(follow.feedback.map(({ id }) => id), ['builder-continue', 'rebase-resolved', ...(finish || planning ? ['finish-return'] : [])], mode)
      assert.match(follow.feedback[1].summary, /Commit any follow-up work on the rebased HEAD/)
      assert.equal(continuations[0].id, returned.id)
      assert.equal(follow.partialReturnEligible, false)
      assert.equal(f.requests.some(({ role }) => role === 'lead'), planning)
      const validations = f.rows.filter(({ check }) => check === 'rebase')
      assert.deepEqual(validations.slice(2, 4).map(({ result }) => result.head), [resolved.head, resolved.head])
      const adopted = f.rows.find(({ event, id }) => event === 'envelope' && id === follow.id)
      assert.equal(adopted.conflictFollowUp, true)
      assert.ok(f.rows.indexOf(validations[3]) > f.rows.indexOf(adopted))
      assert.equal(result.status, 'done', `${mode}: ${result.reason}`)
      const reviews = f.requests.filter(({ role }) => role === 'reviewer')
      assert.equal(reviews.length, precheck || prediction ? 1 : 2, mode)
      assert.deepEqual(reviews.at(-1).builderReport, newReport)
      const report = finish ? JSON.parse(f.writes.get('/virtual/task/finish-report.json')) : f.seen.publish
      assert.ok(report.body.includes(`How: ${summary}`), mode)
      if (empty) {
        assert.ok(report.body.includes('green on an earlier build turn; the last build turn did not name it.'))
        assert.ok(!f.rows.slice(f.rows.indexOf(adopted)).some(({ check }) => check === 'proof'))
      } else {
        assert.deepEqual(f.seen.proof.tests, newReport.tests, mode)
        assert.match(report.body, /works after conflict was red on the old source, green on the build\./)
      }
      if (finish) assert.equal(f.rows.find(({ event }) => event === 'finish-ready').body, report.body)
      continue
    }
    assert.ok(!f.calls.includes('publish'), mode)
    assert.deepEqual(f.discardArgs, [], mode)
    if (questionless) {
      assert.deepEqual(follow?.feedback.map(({ id }) => id), ['escalate-no-question', 'rebase-resolved'], mode)
      assert.deepEqual(result, stopped(repeated ? 'no-progress' : 'seat-escalated'))
      if (!repeated) assert.equal(f.rows.at(-1).observation.question, question)
    } else {
      const lead = f.requests.find(({ role }) => role === 'lead')
      assert.deepEqual(lead?.feedback[0].held, returned, mode)
      assert.deepEqual(lead.feedback[0].feedback.map(({ id }) => id), ['rebase-resolved'], mode)
      assert.deepEqual(result, stopped('lead-escalated'), mode)
    }
  }
  for (const mode of ['failed-head', 'empty-head']) {
    const f = fakes({ rebase: answers({ ...MOVED, head: A }, conflict), cleanHead: mode === 'empty-head' ? '' : undefined })
    const run = f.deps.run
    f.deps.run = (input) => input.args[0] === 'rev-parse' && input.args[1] === 'HEAD' && f.calls.at(-1) === 'rebase' && mode === 'failed-head' ? { ...green(), status: 'red', reason: 'exit-nonzero', code: 1 } : run(input)
    assert.deepEqual(await f.go(), stopped(mode === 'failed-head' ? 'exit-nonzero' : 'runner-threw'))
    assert.equal(builderTurns(f).filter((r) => r.feedback[0]?.id === 'rebase-conflict').length, 0)
    assert.deepEqual(f.discardArgs, [])
  }

  for (const adopted of ['ordinary', 'explicit', 'mechanical']) await committedReadyReturn(false, { republish: 'clean', adopted })

  const open = { ...finding, id: 'R2', severity: 'should-fix', summary: 'An open follow-up' }
  for (const mode of ['builder', 'planner', 'finish', 'planning']) {
    const finish = mode === 'finish', planning = mode === 'planning', guided = finish || planning
    const fixed = finishSpec({ guidance })
    const f = fakes({ spec: finish ? fixed : planning ? resumed : {}, unseated: finish ? ['planner'] : [],
      review: guided ? 0 : 1, lead: 'bounce', target: mode === 'planner' ? 'planner' : 'builder',
      rebase: answers({ ...MOVED, head: A }, conflict, resolved, { ...resolved, head: C }),
      commit: answers({ ...MOVED, head: A }, { ...MOVED, head: C }),
      edit: (v, r) => {
        if (v.role === 'builder' && !r.partialReturnEligible && r.feedback[0]?.id === 'rebase-conflict') {
          return { ...v, status: 'insufficient', details: { ...v.details, gap } }
        }
        if (v.role === 'lead') {
          if (r.feedback[0].role === 'planner') v.details = { decision: 'accept' }
          else v.details.instructions = instructions
        }
        if (v.role === 'reviewer') {
          if (r.feedback.some((item) => item.id === open.id)) v.details.closed = v.details.closed.filter((item) => item.id !== open.id)
          else v.details.findings.push(open)
        }
        return v
      },
    })
    const result = await f.go()
    const builders = builderTurns(f), [turn, next] = builders.slice(-2)
    const lead = f.requests.find((r) => r.role === 'lead' && r.feedback[0].role === 'builder')
    assert.ok(lead, mode)
    const { held, feedback, targets } = lead.feedback[0]
    assert.equal(held.id, turn.id, mode)
    assert.equal(held.details.gap, gap, mode)
    assert.deepEqual(targets, finish ? ['builder'] : ['builder', 'planner'], mode)
    assert.equal(turn.partialReturnEligible, false, mode)
    assert.equal(next.partialReturnEligible, true, mode)
    if (guided) {
      assert.deepEqual(builders[0].feedback.map((item) => item.id), ['finish-stop', 'finish-return', ...(finish ? [finding.id] : [])], mode)
      for (const items of [turn.feedback, feedback, next.feedback]) assert.equal(items.find((item) => item.id === 'finish-return')?.guidance, guidance, mode)
    } else assert.deepEqual(builders[1].feedback, [finding, open], mode)
    const current = [...(guided ? ['finish-return'] : []), open.id]
    assert.deepEqual(turn.feedback.map((item) => item.id), ['rebase-conflict', ...current], mode)
    assert.deepEqual(feedback.map((item) => item.id).sort(), ['rebase-resolved', ...current].sort(), mode)
    assert.deepEqual(next.feedback.map((item) => item.id), [...(mode === 'planner' ? ['plan-revised'] : []), 'rebase-resolved', ...current, ...(mode === 'planner' ? [] : ['lead-bounce'])], mode)
    for (const items of [turn.feedback, feedback, next.feedback]) assert.deepEqual(items.find((item) => item.id === open.id), open, mode)
    assert.deepEqual(next.feedback.find((item) => item.id === 'rebase-resolved'), feedback.find((item) => item.id === 'rebase-resolved'), mode)
    assert.doesNotMatch(next.feedback.find((item) => item.id === 'rebase-resolved').summary, /commit any follow-up/i)
    if (mode === 'planner') {
      assert.deepEqual(f.requests.findLast((r) => r.role === 'planner').feedback, [{ id: 'plan-gap', role: 'builder', envelope: held, lead: instructions }])
      assert.equal(next.feedback[0].plan_path, next.planPath)
    } else assert.equal(next.feedback.at(-1).summary, instructions, mode)
    assert.deepEqual(f.discardArgs, [...(finish ? [['reset', '--soft', C]] : []), ['reset', '--soft', O]], mode)
    assert.ok(f.calls.lastIndexOf('uncommit') < f.calls.lastIndexOf('seat:builder') && f.calls.lastIndexOf('seat:builder') < f.calls.lastIndexOf('suite'), mode)
    if (!finish) assert.ok(f.calls.indexOf('publish') > f.calls.lastIndexOf('suite'), mode)
    if (mode === 'builder') {
      const build = f.calls.lastIndexOf('seat:builder')
      const commit = f.calls.indexOf('commit', build + 1)
      assert.ok(commit > build && commit < f.calls.indexOf('publish'))
      const checks = f.calls.slice(build + 1, commit)
      for (const call of ['suite', 'seat:reviewer']) assert.ok(checks.includes(call), call)
    }
    assert.deepEqual(result, { status: 'done', reason: null, pr: finish ? null : PR }, mode)
  }
})

// MUTATION: skip the finish checked-tree guard or stage after the review.
test('a finish run whose suite or review changes the checked tree stops before it commits and reports nothing ready', async () => {
  const T = { ...green(), stdout: `${'e'.repeat(40)}\n` }, T2 = { ...green(), stdout: `${'f'.repeat(40)}\n` }
  for (const tier of ['build', 'mechanical']) {
    const clean = fakes({ spec: { ...finishSpec(), tier } })
    assert.equal((await clean.go()).status, 'done')
    assert.deepEqual(clean.calls.slice(clean.calls.indexOf('review-paths'), clean.calls.indexOf('commit') + 1), ['review-paths', 'suite-stage', 'checked-tree', 'seat:reviewer', 'suite', 'paths', 'checked-tree', 'commit'])
    for (const [options, reason] of [
      [{ paths: 'MM lib.mjs\0' }, 'dirty-worktree'],
      [{ paths: 'M  lib.mjs\0?? coverage.json\0' }, 'dirty-worktree'],
      [{ checkedTree: answers(T, T2) }, 'dirty-worktree'],
      [{ checkedTree: { ...green(), stdout: '' } }, 'paths-unmeasured'],
    ]) {
      const f = fakes({ spec: { ...finishSpec(), tier }, ...options })
      assert.deepEqual(await f.go(), stopped(reason), tier)
      assert.equal(f.calls.includes('commit'), false)
      assert.equal(f.writes.size, 0)
      assert.equal(f.rows.some((row) => row.event === 'finish-ready'), false)
    }
  }
})

// MUTATION: skip the parent probe and a dropped build (HEAD is the base it was rebased onto) is reset off a base commit.
test('a mechanical stop after a rebase that moved the head is finishable: crew finish uncommits the rebased build onto its base, and an unrelated, dropped, unprobed or pushed head is still finish-committed', async () => {
  const red = { ...green(), status: 'red', code: 1, reason: 'exit-nonzero' }
  for (const variant of ['suite', 'proof', 'publish', 'unrelated', 'parent-moved', 'parent-red', 'pushed', 'dropped']) {
    const options = variant === 'proof'
      ? { proof: answers({ status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }, { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false }] }) }
      : variant === 'publish' ? { publish: { status: 'red', reason: 'exit-nonzero' } }
        : { suite: answers(green(), red), ...(variant === 'dropped' ? { rebase: { ...MOVED, head: MOVED.onto } } : {}) }
    const f = moved(options)
    assert.deepEqual(await f.go(), stopped(variant === 'proof' ? 'proof-unproven' : variant === 'dropped' ? 'nothing-to-commit' : 'exit-nonzero'), variant)
    const root = scratchDir(), task = join(root, 'dt-lane', 'lane', 'task'), journal = join(task, 'journal.jsonl')
    mkdirSync(task, { recursive: true })
    writeFileSync(join(task, 'lean.json'), JSON.stringify({ ...f.spec, cwd: root }))
    const before = `${f.rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    writeFileSync(journal, before)
    const calls = [], spawned = []
    const head = variant === 'unrelated' ? O : variant === 'dropped' ? MOVED.onto : MOVED.head
    const deps = {
      git: (_cwd, args) => {
        calls.push(args)
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { status: 'green', stdout: head }
        if (args[0] === 'rev-parse') return { status: variant === 'parent-red' ? 'red' : 'green', stdout: variant === 'parent-moved' ? O : { [`${MOVED.head}^`]: MOVED.onto, [`${MOVED.onto}^`]: O }[args[1]] ?? '' }
        if (args[0] === 'ls-remote') return { status: 'green', stdout: variant === 'pushed' ? `${MOVED.head}\trefs/heads/lane\n` : '' }
        if (args[0] === 'symbolic-ref') return { status: 'green', stdout: 'lane\n' }
        return { status: 'green', stdout: '' }
      },
      platform: 'linux', spawnDetached: (...args) => { spawned.push(args); return 4242 },
      now: () => 1_700_000_000_000,
      log: () => {},
    }
    if (['suite', 'proof', 'publish'].includes(variant)) {
      assert.doesNotThrow(() => finishLane({ lane: 'lane', root, deps }), variant)
      assert.deepEqual(calls.filter((args) => args[0] === 'reset'), [['reset', '--soft', MOVED.onto]], variant)
      assert.deepEqual(JSON.parse(readFileSync(journal, 'utf8').trim().split('\n').at(-1)), { event: 'finish-uncommit', lane: 'lane', at: 1_700_000_000_000, head: MOVED.head, onto: MOVED.onto, committed: 'a'.repeat(40) }, variant)
      assert.equal(spawned.length, 1, variant)
    } else {
      assert.throws(() => finishLane({ lane: 'lane', root, deps }), (error) => error instanceof FinishRefusal && error.reason === 'finish-committed', variant)
      assert.equal(spawned.length, 0, variant)
      assert.deepEqual(calls.filter((args) => args[0] === 'reset'), [], variant)
      assert.equal(readFileSync(journal, 'utf8'), before, variant)
      assert.equal(readdirSync(task).some((name) => name.endsWith('.claim')), false, variant)
    }
  }
})

// MUTATION: drop the post-rebase clean-tree check and proof or suite that edits the tree publishes bytes no commit holds.
test('a post-rebase check that dirties the tree or moves HEAD stops a mechanical lane before it publishes (PT1)', async () => {
  for (const options of [{ cleanStatus: ' M lib.mjs\0' }, { cleanStatus: '?? extra.mjs\0' }, { cleanHead: 'c'.repeat(40) }]) {
    const f = moved(options)
    assert.deepEqual(await f.go(), stopped('dirty-worktree'))
    assert.equal(f.calls.includes('publish'), false)
  }
  assert.deepEqual(await moved({ cleanStatus: 'garbage' }).go(), stopped('paths-unmeasured'))
})

test('a moved-head recheck uses full review when scope is unmeasured and scoped review on a path mismatch (#2359, #2532)', async () => {
  const A = 'a'.repeat(40), C = 'c'.repeat(40)
  for (const [reviewed, rebased] of [['unknown', MOVED.head], [A, 'unknown']]) {
    const f = fakes({ spec: { tier: 'judge' }, rebase: answers({ ...MOVED, head: A }, { ...MOVED, head: rebased, onto: O }, { ...MOVED, head: C }),
      checkedTree: () => ({ ...green(), stdout: String(1 + f.calls.filter((c) => c === 'uncommit').length).repeat(40) }),
      commit: answers({ status: 'green', reason: null, head: reviewed }, { status: 'green', reason: null, head: C }) })
    assert.equal((await f.go()).status, 'done')
    const turn = f.requests.filter((r) => r.role === 'reviewer')[1]
    assert.equal(Object.hasOwn(turn, 'recheckReview'), false)
    assert.equal(Object.hasOwn(turn, 'deltaReview'), false)
    assert.equal(Object.hasOwn(turn, 'reserveReview'), false)
    const rows = f.rows.filter((row) => row.event === 'recheck-scope')
    assert.equal(rows.length, 1)
    const { scope, review, reason, reviewed: r, onto, rebased: h } = rows[0]
    assert.deepEqual({ scope, review, reason, reviewed: r, onto, rebased: h }, { scope: 'unmeasured', review: 'full', reason: 'scope-unmeasured', reviewed, onto: O, rebased })
  }
  for (const [mode, failed] of [['failed', 0], ['failed', 1], ['failed', 2], ['missing', 2], ['truncated', 2], ['shared'], ['rename'], ['changed'], ['lock-file-write'], ['base-build-unmeasured'], ['base-red']]) {
    const writes = mode === 'lock-file-write'
    const baseRed = mode === 'base-red', reproofStops = baseRed || mode === 'base-build-unmeasured'
    const lockfile = writes || reproofStops
    const scoped = failed === undefined && !writes
    const f = fakes({ spec: { tier: 'judge', ...(lockfile ? { fastChecks: ['fast-check'] } : {}) },
      rebase: answers({ ...MOVED, head: A }, { ...MOVED, onto: O }, { ...MOVED, head: C }),
      cleanHead: MOVED.head,
      ...(writes ? { reviewPaths: ' M Cargo.lock\0', paths: 'M  Cargo.lock\0' } : {}),
      checkedTree: () => ({ ...green(), stdout: String(1 + f.calls.filter((c) => c === 'uncommit').length).repeat(40) }),
      commit: answers({ status: 'green', reason: null, head: A }, { status: 'green', reason: null, head: C }) })
    const proofBases = []
    if (reproofStops) {
      const prove = f.deps.proveTests
      f.deps.proveTests = async (input) => {
        proofBases.push(input.base)
        const result = await prove(input)
        return input.base === `${MOVED.head}^` ? { status: 'red', reason: 'proof-unproven', rows: [{ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'proof-not-red-on-base',
          base: { state: null, reason: 'base-build-unmeasured' }, build: { state: 'green' } }] } : result
      }
    }
    const run = f.deps.run
    let comparisons = 0, wrote = false
    f.deps.run = (input) => {
      if (input.command === 'fast-check') {
        if (input.cwd !== f.spec.cwd) return baseRed ? { ...redRun(), stderr: 'base fast-check diagnostic' } : green()
        wrote = writes && comparisons === 3
        return wrote ? redRun() : green()
      }
      if (input.args[0] === 'status' && wrote && !f.calls.includes('uncommit')) return { ...green(), stdout: ' M Cargo.lock\0' }
      if (!input.args.includes('--no-ext-diff')) return run(input)
      const comparison = comparisons++
      if (comparison === failed) return mode === 'failed' ? redRun() : { ...green(), stdout: mode === 'truncated' ? 'base.txt' : undefined }
      let stdout = lockfile ? 'Cargo.lock\0' : 'lib.mjs\0'
      if (mode === 'changed') stdout = ['lib.mjs\0', 'other.mjs\0', 'base.txt\0'][comparison]
      if (mode === 'rename' && comparison === 2) stdout = input.args.includes('--no-renames') ? 'lib.mjs\0other.mjs\0' : 'other.mjs\0'
      return { ...green(), stdout }
    }
    const outcome = await f.go()
    if (reproofStops) {
      assert.deepEqual(outcome, stopped(mode), mode)
      assert.deepEqual(proofBases, ['HEAD', `${MOVED.head}^`], mode)
      assert.equal(f.calls.slice(f.calls.lastIndexOf('proof') + 1).includes('seat:builder'), false, mode)
      if (baseRed) assert.deepEqual(f.rows.at(-1).observation, { onto: O, command: 'fast-check', outputTail: ['base fast-check diagnostic'] })
      else assert.equal(f.rows.find((r) => r.event === 'check' && r.check === 'base-fast-check' && r.onto === O)?.result.status, 'green')
      continue
    }
    assert.equal(outcome.status, 'done', mode)
    assert.equal(f.calls.filter((c) => c === 'uncommit').length, 1, mode)
    assert.equal(f.calls.filter((c) => c === 'suite').length, 2, mode)
    for (const role of ['reviewer', 'tech-lead']) {
      const turn = f.requests.filter((r) => r.role === role)[1]
      assert.equal(Object.hasOwn(turn, 'recheckReview'), scoped, mode)
      if (writes) {
        assert.equal(Object.hasOwn(turn, 'deltaReview'), false)
        assert.equal(Object.hasOwn(turn, 'reserveReview'), false)
        assert.deepEqual(turn.changedPaths, ['Cargo.lock'])
      }
    }
    const row = f.rows.find((r) => r.event === 'recheck-scope')
    assert.deepEqual([row.scope, row.review, row.reason], writes ? ['measured', 'full', 'fast-check-write'] : scoped ? ['measured', 'scoped', null] : ['unmeasured', 'full', 'scope-unmeasured'], mode)
    if (writes) assert.deepEqual([row.reviewed, row.onto, row.rebased], [A, O, MOVED.head])
  }
})

// MUTATION: commit without comparing the checked tree or the work-tree records.
test('a build or judge lane whose tree changes after its suite and reviews start stops before it commits, on the first pass and on a moved-head recheck', async () => {
  const T = { ...green(), stdout: `${'e'.repeat(40)}\n` }, T2 = { ...green(), stdout: `${'f'.repeat(40)}\n` }
  for (const tier of ['build', 'judge']) {
    for (const [options, reason, commits] of [
      [{ paths: 'MM lib.mjs\0' }, 'dirty-worktree', 0],
      [{ reviewPaths: 'MM lib.mjs\0', paths: 'MM lib.mjs\0' }, 'dirty-worktree', 0],
      [{ paths: ' M lib.mjs\0?? coverage.json\0' }, 'dirty-worktree', 0],
      [{ checkedTree: answers(T, T2) }, 'dirty-worktree', 0],
      [{ checkedTree: { ...green(), stdout: '' } }, 'paths-unmeasured', 0],
      [{ rebase: answers({ ...MOVED, head: 'a'.repeat(40) }, { ...MOVED, onto: O }), checkedTree: answers(T, T, T, T2) }, 'dirty-worktree', 1],
    ]) {
      const f = fakes({ spec: { tier }, ...options })
      assert.deepEqual(await f.go(), stopped(reason), tier)
      assert.equal(f.calls.filter((call) => call === 'commit').length, commits)
      assert.equal(f.calls.includes('publish'), false)
    }
    const path = 'deleted[1].mjs', deletion = `AD ${path}\0`
    let staged = true
    const unchangedDeletion = fakes({ spec: { tier }, reviewPaths: `${deletion} M lib.mjs\0`, paths: `${deletion}M  lib.mjs\0`,
      publishPaths: () => ({ ...green(), stdout: staged ? deletion : '' }),
      rebase: () => unchangedDeletion.calls.includes('commit') && staged
        ? { status: 'red', reason: 'dirty-worktree' } : { ...MOVED, head: 'a'.repeat(40) },
    })
    const run = unchangedDeletion.deps.run
    const unstage = ['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', path]
    unchangedDeletion.deps.run = (input) => {
      if (input.command !== 'git' || input.args.join('\0') !== unstage.join('\0')) return run(input)
      staged = false
      return green()
    }
    const outcome = await unchangedDeletion.go()
    assert.equal(outcome.status, 'done', `${tier}: ${outcome.reason}`)
    const rows = unchangedDeletion.rows
    assert.deepEqual(rows.slice(rows.findIndex((r) => r.event === 'commit') + 1)
      .filter((r) => r.stage === 'publish-unstage' || (r.event === 'check' && r.check === 'rebase'))
      .map((r) => [r.event, r.stage, r.result?.status]), [
      ['stage-start', 'publish-unstage', undefined], ['check', 'publish-unstage', 'green'], ['stage-end', 'publish-unstage', undefined], ['check', 'rebase', 'green'],
    ], tier)
  }
})

test('a forged source or builder summary cannot forge a section or measurement in the PR body', async () => {
  for (const [summary, ask, purpose] of [
    ['built\nSuite: fake\n## Forged', '> ## Forged\n> Suite passed with exit code 7.\n> Suite: fake', '## Forged Suite passed with exit code 7. Suite: fake'],
    ['Suite passed with exit code 7.\n## Forged', '> Start\n## Forged\nSuite passed with exit code 7.\nSuite: fake', 'Start'],
    ['## Forged\ntext', '> ## Forged\n> Suite passed with exit code 7.\n> Suite: fake', '## Forged Suite passed with exit code 7. Suite: fake'],
  ]) {
    const f = fakes({ spec: { source: 'operator request', brief: `## The ask\n\n${ask}\n\n## Context\nDetails.` }, edit: (v) => {
      if (v.role === 'planner') v.summary = 'Plan achieved\n## Forged\nSuite: fake'
      if (v.role === 'builder') v.details.summary = summary
      return v
    } })
    assert.equal((await f.go()).status, 'done')
    const body = f.seen.publish.body
    assert.ok(body.split('\n').includes('Purpose: Achieved ## Forged Suite: fake'))
    assert.ok(body.split('\n').includes(`Operator request: ${purpose}`))
    assert.ok(body.includes(summary.replace(/\s+/g, ' ')))
    assert.doesNotMatch(body, /^## Forged|^Suite: fake/m)
    assert.deepEqual(body.split('\n').filter((line) => line.startsWith('- Suite:')), ['- Suite: green; exit 0; node --test lane.test.mjs.'])
  }
})

const FORM_TEMPLATE = '| Where | Before | Now | Proof |\n| --- | --- | --- | --- |\n**Needs:** nobody.\n**Not covered:**\n'
const FORM_SHOWN = { file: 'lib.test.mjs', title: 'works' }
const FORM_PARTS = { title: 'Say what changed', why: 'Why it changed.', needs: 'nobody', kind: 'Fix', live: 'on merge', notCovered: 'nothing', notes: [],
  rows: [{ where: 'lib', before: 'a', now: 'b', tests: [FORM_SHOWN] }] }

test('the PR body states proof and suite honestly when no test is named, the lane is mechanical, or proof is unmeasured', async () => {
  for (const mode of ['ci-repair', 'ci-cancel-failed-step', 'ci-cancel-mixed-steps', 'ci-cancel-sibling-failure', 'ci-cancel-clean-step', 'ci-wrong-head', 'ci-closed-red', 'ci-closed-green', 'none', 'mechanical', 'mechanical-named', 'unmeasured', 'repair', 'ci', 'ci-empty', 'ci-conflicting']) {
    const finish = ['unmeasured', 'repair'].includes(mode)
    const mechanical = mode.startsWith('mechanical')
    const ciGate = mode.startsWith('ci')
    const empty = ['ci-empty', 'ci-conflicting'].includes(mode)
    const conflict = mode === 'ci-conflicting', wrongHead = mode === 'ci-wrong-head'
    const prClosed = mode.startsWith('ci-closed-'), closedRed = mode === 'ci-closed-red'
    const cancelled = mode.startsWith('ci-cancel-')
    const mixedSteps = mode === 'ci-cancel-mixed-steps', siblingFailure = mode === 'ci-cancel-sibling-failure'
    const repair = mode === 'ci-repair' || mode === 'ci-cancel-failed-step' || mixedSteps || siblingFailure
    const scanJobs = cancelled && (!repair || siblingFailure)
    const reason = conflict || wrongHead || prClosed || (cancelled && !repair) ? 'ci-unmeasured' : empty ? 'ci-no-required-checks' : null
    const noProof = mode === 'none' || ciGate
    const head = 'a'.repeat(40), successor = 'b'.repeat(40), repairTree = 'f'.repeat(40)
    const pr = { ...PR, url: `https://github.com/o/r/pull/${PR.number}` }
    const closed = { ...finding, severity: 'should-fix', summary: 'Close this point' }
    const surviving = { ...closed, id: 'keep', location: 'lib.mjs:2', summary: 'Keep this point' }
    const added = { ...closed, id: 'new', location: 'lib.mjs:3', summary: 'Add this point' }
    const reuse = { id: 'Q1', class: 'reuse', location: 'lib.mjs:12', summary: 'Repeats the guard', better: 'Call checkInput', existing: 'guard.mjs:3-8' }
    const updated = { ...reuse, id: 'Q4', summary: 'Repeats the new guard', existing: 'guard.mjs:20' }
    const shape = { id: 'Q2', class: 'shape', location: reuse.location, summary: 'Mixes input and output', better: 'Extract readInput' }
    const doc = { id: 'D1', kind: 'docs', location: 'lib.mjs:2-3', other: 'README.md:4-6', summary: 'Update the example', fix: 'Describe the new result' }
    const consider = { ...finding, id: 'idea', severity: 'consider', summary: 'Consider an example' }
    const originalNotes = 'Notes from the published build.', fixNotes = 'Notes from the touch-up.'
    const originalHow = 'Build the published change', fixHow = 'Touch up the open points'
    let remoteHead = head, localHead = head, dirty = false, staged = false, clock = 0, successorReads = 0, polls = 0, editedBody
    let repoState = 'original'
    const options = { spec: ciGate ? { suiteGate: 'ci', ciTimeoutMs: mode === 'ci' ? 90_000 : repair ? 60_000 : 1_000 } : finish ? finishSpec() : mechanical ? { tier: 'mechanical' } : {}, edit: (v, request) => {
      if (v.role === 'planner' && noProof) v.details.tests = []
      if (v.role === 'builder') {
        if (mechanical) v.details.subject = 'fix: mechanical'
        if (noProof || ['mechanical', 'unmeasured', 'repair'].includes(mode)) v.details.tests = []
        if (repair || mode === 'none') {
          dirty = request.feedback.some(({ id }) => id === 'ci-repair')
          const continuing = request.feedback[0]?.id === 'builder-continue'
          const touchUp = continuing || request.feedback.some(({ id }) => id === closed.id || id === 'outward-doc-1')
          v.details.summary = dirty ? 'Repair the required check' : touchUp ? fixHow : originalHow
          if (mode === 'none' && touchUp) {
            // The partial edit is undone by the time the fix is checked for review reuse.
            repoState = continuing ? 'original' : 'partial edit'
            if (!continuing) {
              v.status = 'insufficient'
              v.details.notes = 'Unfinished touch-up notes.'
            }
          }
          if (!dirty && !touchUp) v.details.notes = originalNotes
          else if (!dirty && mode === 'ci-repair') v.details.notes = fixNotes
          else if (dirty && cancelled) v.details.notes = 'Notes from the repair.'
          else if (dirty) v.details.tests = [{ file: 'lib.test.mjs', title: 'works' }]
        }
      }
      if (mode === 'none' && v.role === 'reviewer') v.details.findings = [consider]
      if (mode === 'ci-repair' && v.role === 'reviewer') {
        v.details.findings = dirty ? [added] : [closed, surviving]
        v.details.closed = v.details.closed.filter(({ id }) => id === closed.id)
        v.details.quality = dirty
          ? [updated, { ...shape, id: 'Q5', location: 'lib.mjs:40' }, { ...shape, id: 'Q6', location: 'lib.mjs:50' }]
          : [reuse, shape, { ...shape, id: 'Q3', location: 'lib.mjs:30' }]
      }
      return v
    } }
    if (mode === 'none') Object.assign(options, { outwardItems: [doc], deps: { repoState: () => repoState } })
    // For an empty read, publication has already used the ten-minute grace.
    if (ciGate) options.publish = { status: 'green', reason: null, pr, head, ciGraceMs: empty ? 0 : 600_000 }
    if (repair || cancelled || mode === 'ci') options.deps = { now: () => clock, sleep: (ms) => { clock += Math.min(ms, 1_000) } }
    if (repair) Object.assign(options, {
      bounds: { builder: 1, reviewer: 1 },
      checkedTree: () => ({ ...green(), stdout: dirty ? repairTree : 'e'.repeat(40) }),
      commit: () => {
        if (dirty) localHead = successor
        dirty = staged = false
        return { ...green(), head: localHead }
      },
    })
    const f = mode === 'repair' ? sequenced([redRun(7), green()], options) : fakes(options)
    const missingStart = { startedAt: null, startedAtReason: 'not-reported' }, missingEnd = { completedAt: null, completedAtReason: 'not-reported' }
    const startedAt = '2026-11-28T00:00:00Z', completedAt = '2026-11-28T00:01:00Z'
    const checkRow = { name: 'test', workflow: '', bucket: 'pass', link: 'https://example.test/runs/1' }
    const check = { ...checkRow, ...missingStart, ...missingEnd }
    const timedCheck = { ...checkRow, name: 'timed' }
    const runPath = '/o/r/actions/runs/123', step = 'Run tests', jobFailure = 'cancelled job assertion'
    const passingStep = `After ${step}`, packagesStep = 'Test packages', stopStep = 'Stop the run on failure'
    const cancelledCheck = { name: check.name, workflow: 'CI', bucket: 'cancel', link: `https://github.com${runPath}/job/456`, run: '123', job: '456', startedAt, completedAt }
    const infra = { ...cancelledCheck, name: 'infra', bucket: 'pass', link: `https://github.com${runPath}/job/455`, job: '455' }
    const packages = { ...cancelledCheck, name: 'packages', link: `https://github.com${runPath}/job/789`, job: '789', ...missingStart, ...missingEnd }
    const jobRead = ['api', 'repos/o/r/actions/jobs/456', '--hostname', 'github.com']
    const jobsRead = ['run', 'view', '123', '--json', 'jobs', '-R', 'github.com/o/r']
    const ghArgs = [], gitArgs = []
    if (ciGate) {
      const run = f.deps.run
      f.deps.run = (input) => {
        const { args } = input
        if (input.command === 'git') {
          if (!f.seen.publish) return run(input)
          gitArgs.push(args)
          if (args[0] === 'status') return { ...green(), stdout: dirty ? `${staged ? 'M ' : ' M'} lib.mjs\0` : '' }
          if (args[0] === 'rev-parse') return { ...green(), stdout: `${localHead}\n` }
          if (args[0] === 'symbolic-ref') return { ...green(), stdout: 'lane\n' }
          if (args[0] === 'check-ref-format') return green()
          if (args.includes('show')) return { ...green(), stdout: `${localHead} ${head} ${repairTree}\n` }
          if (args[0] === 'ls-remote') return { ...green(), stdout: `${remoteHead}\trefs/heads/lane\n` }
          if (args[0] === 'push') { remoteHead = args[2].split(':')[0]; return green() }
          if (args.includes('add')) staged = true
          return run(input)
        }
        ghArgs.push(args)
        const json = (data) => ({ ...green(), stdout: JSON.stringify(data) })
        const red = (repair || wrongHead || closedRed) && remoteHead === head
        // Keep the old source's read working so the proof fails on the missing repair, not the command fake.
        if (args[1] === 'checks') return json([{ ...check, bucket: red ? 'fail' : 'pass' }])
        if (cancelled && args[0] === 'api' && args[1] === jobRead[1]) {
          const steps = [{ name: step, conclusion: repair && !siblingFailure ? 'failure' : 'cancelled' }]
          if (mixedSteps) steps.push({ name: passingStep, conclusion: 'success' })
          return json({ id: 456, run_id: 123, conclusion: 'cancelled', steps })
        }
        if (args[0] === 'run' && args[1] === 'view' && args[4] === 'jobs') {
          assert.deepEqual(args, jobsRead)
          return json({ jobs: [
            { databaseId: 455, name: infra.name, conclusion: 'success' },
            { databaseId: 456, name: cancelledCheck.name, conclusion: 'cancelled', steps: [{ name: step, conclusion: 'cancelled' }] },
            { databaseId: 789, name: packages.name, conclusion: 'cancelled', steps: [
              { name: packagesStep, conclusion: siblingFailure ? 'failure' : 'cancelled' },
              { name: stopStep, conclusion: siblingFailure ? 'success' : 'skipped' },
            ] },
          ] })
        }
        if (cancelled && args[0] === 'run' && args[1] === 'view' && args.includes('--log')) {
          const failed = siblingFailure ? packages : cancelledCheck
          assert.deepEqual(args, ['run', 'view', '123', '--log', '--job', failed.job, '-R', 'github.com/o/r'])
          const failure = `${failed.name}\t${siblingFailure ? packagesStep : step}\t2026-11-28T00:00:00Z \x1b[31mnot ok 1 - ${jobFailure}\x1b[0m`
          const noise = `${failed.name}\t${siblingFailure ? stopStep : passingStep}\t2026-11-28T00:00:01Z not ok 2 - passing step noise`
          return { ...green(), stdout: mixedSteps || siblingFailure ? `${failure}\n${noise}` : failure }
        }
        if (args[0] === 'pr' && args[1] === 'edit') { editedBody = args.at(-1); return green() }
        if (args[0] === 'pr' && args[1] === 'view' && args.at(-1) === 'body') return json({ body: editedBody })
        if (args[1] === 'view') return json({ headRefOid: remoteHead, baseRefName: pr.baseRefName, state: pr.state })
        if (args[0] === 'api' && args[1] === 'graphql') {
          // The PR API can lag behind ls-remote, then report a merged PR once checks pass.
          const repaired = repair && remoteHead === successor
          const oid = wrongHead ? successor : repaired && successorReads++ === 0 ? head : remoteHead
          const state = prClosed ? 'CLOSED' : repaired && oid === successor ? 'MERGED' : pr.state
          const checkState = mode === 'ci' && polls++ < 2 ? 'PENDING' : red ? 'FAILURE' : 'SUCCESS'
          const legacy = { __typename: 'StatusContext', context: check.name, isRequired: true, state: checkState, targetUrl: check.link, createdAt: startedAt }
          const node = cancelled && remoteHead === head ? {
            __typename: 'CheckRun', name: cancelledCheck.name, isRequired: true, status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: cancelledCheck.link,
            startedAt, completedAt,
            checkSuite: { app: { slug: 'github-actions' }, workflowRun: { resourcePath: runPath, event: 'pull_request', workflow: { name: cancelledCheck.workflow } } },
          } : mode === 'ci' ? {
            __typename: 'CheckRun', name: timedCheck.name, isRequired: true, detailsUrl: timedCheck.link,
            status: polls === 1 ? 'QUEUED' : polls === 2 ? 'IN_PROGRESS' : 'COMPLETED', conclusion: checkState,
            startedAt: polls > 1 ? startedAt : null, completedAt: polls === 3 ? completedAt : null,
          } : legacy
          const nodes = empty ? [] : mode === 'ci' ? [legacy, node] : scanJobs && remoteHead === head
            ? [{ ...node, name: infra.name, detailsUrl: infra.link, conclusion: 'SUCCESS' }, node] : [node]
          const statusCheckRollup = { contexts: { pageInfo: { hasNextPage: false }, nodes } }
          return json({ data: { repository: { pullRequest: {
            headRefOid: oid, baseRefName: pr.baseRefName, state, mergeable: conflict ? 'CONFLICTING' : 'MERGEABLE',
            commits: { nodes: [{ commit: { oid, statusCheckRollup } }] },
          } } } })
        }
        throw new Error(`unexpected gh command: ${args}`)
      }
    }
    const outcome = await f.go()
    if (reason) assert.deepEqual(outcome, stopped(reason), mode)
    else assert.equal(outcome.status, 'done', `${mode}: ${outcome.reason}`)
    const body = finish ? JSON.parse(f.writes.get('/virtual/task/finish-report.json')).body : f.seen.publish.body
    assert.match(body, noProof ? /Proof: no criterion is machine-checked/ : mode === 'mechanical-named' ? /Review: none, mechanical lane, not reviewed/ : mechanical ? /Proof: mechanical lane, not reviewed/ : /Proof: unmeasured/)
    if (mode === 'mechanical-named') assert.match(body, /lib\.test\.mjs: works was red on the old source, green on the build/)
    else assert.doesNotMatch(body, /red on the old source|green on the build/)
    if (mode === 'none') {
      assert.ok(body.includes(`- ${doc.id} (docs): ${doc.location} <> ${doc.other}: ${doc.summary} Fix: ${doc.fix}`))
      assert.ok(body.split('\n').includes(`How: ${originalHow} — ${fixHow}`))
      assert.deepEqual(f.seen.publish.builderNotes, { text: originalNotes, file: 'task/builder-2.json' })
      assert.equal(body.split('## Open points\n')[1]?.split('\n\n')[0], `- outward docs: ${doc.summary} (${doc.other})\n- consider: ${consider.summary} (${consider.location})`)
      const builders = f.requests.filter(({ role }) => role === 'builder')
      assert.equal(builders.length, 3)
      assert.equal(builders[2].feedback[0].id, 'builder-continue')
      const unfinished = f.rows.find(({ event, id }) => event === 'envelope' && id === builders[1].id)
      assert.deepEqual(builders[2].feedback.slice(1), [
        { id: 'open-findings-incomplete', summary: 'Finish the listed open findings you have not fixed yet.', envelope: unfinished.parsed },
        ...builders[1].feedback,
      ])
      const continued = f.rows.find(({ event, id }) => event === 'envelope' && id === builders[2].id)
      assert.equal(continued.counted, false)
      assert.equal(count(f, 'reviewer'), 1)
    }
    if (ciGate) {
      for (const text of [body, f.seen.commit.body]) {
        assert.match(text, /Suite: not run in the lane \(`suiteGate: ci`\).*required checks gate the change/)
        assert.doesNotMatch(text, /Suite: green/)
      }
      assert.ok(!f.calls.includes('suite'))
      const evidence = f.rows.filter((r) => r.event === 'pr' || (r.event === 'check' && r.check === 'ci' && r.action === 'wait') || (r.event === 'verdict' && r.status === outcome.status))
      assert.deepEqual(evidence.map(({ event, check }) => check ?? event), repair ? ['pr', 'ci', 'ci', 'verdict'] : ['pr', 'ci', 'verdict'])
      assert.equal(evidence[0].awaitingCi, true)
      assert.deepEqual(evidence[0].pr, pr)
      const { sleep_credited_s, ...ci } = evidence.at(-2).result
      const finalChecks = wrongHead ? null : empty ? [] : cancelled && !repair ? [infra, cancelledCheck] : closedRed ? [{ ...check, bucket: 'fail' }]
        : mode === 'ci' ? [check, { ...timedCheck, startedAt, completedAt }] : [check]
      assert.deepEqual(ci, { status: reason ? 'unmeasured' : 'green', reason, head: repair ? successor : head, checks: finalChecks,
        ...(conflict ? { detail: 'pr-conflicting' } : wrongHead ? { detail: 'pr-head-or-target-changed', observedHead: successor } : prClosed ? { detail: 'pr-not-open' } : {}) })
      assert.ok(Number.isFinite(sleep_credited_s) && sleep_credited_s >= 0)
      assert.equal(evidence.at(-2).seconds, mode === 'ci' ? 60 : repair ? 30 : 0)
      if (mode === 'ci') {
        assert.equal(polls, 3)
        const pending = { ...check, bucket: 'pending' }
        assert.deepEqual(f.rows.filter(({ event }) => event === 'ci-progress').map(({ stage, head, checks }) => ({ stage, head, checks })), [
          { stage: 'ci', head, checks: [pending, { ...timedCheck, bucket: 'pending', ...missingStart, ...missingEnd }] },
          { stage: 'ci', head, checks: [pending, { ...timedCheck, bucket: 'pending', startedAt, ...missingEnd }] },
          { stage: 'ci', head, checks: finalChecks },
        ])
      }
      const turns = f.rows.filter((r) => r.event === 'seat-turn' && r.role === 'builder' && r.stage === 'ci-repair')
      assert.equal(turns.length, repair ? 1 : 0)
      assert.equal(f.requests.filter(({ role }) => role === 'builder').length, mode === 'ci-repair' ? 3 : repair ? 2 : 1)
      if (repair || wrongHead) {
        assert.deepEqual(gitArgs.filter(([verb]) => verb === 'push'), repair ? [['push', 'origin', `${successor}:refs/heads/lane`]] : [])
        assert.ok(!gitArgs.some(([verb]) => verb === 'rebase' || verb === 'fetch'))
        assert.deepEqual(ghArgs.filter(([verb, sub]) => verb === 'pr' && sub === 'edit'), repair
          ? [['pr', 'edit', String(pr.number), '--repo', 'github.com/o/r', '--body', editedBody]] : [])
        assert.deepEqual(ghArgs.filter(([verb, sub, ...args]) => verb === 'pr' && sub === 'view' && args.at(-1) === 'body'), repair
          ? [['pr', 'view', String(pr.number), '--repo', 'github.com/o/r', '--json', 'body']] : [])
        const publicationChecks = f.rows.filter(({ event, check, action }) => event === 'check' && (['push', 'pr-body'].includes(check) || check === 'ci' && action === 'wait'))
        assert.deepEqual(publicationChecks.map(({ check }) => check), repair ? ['ci', 'push', 'pr-body', 'ci'] : ['ci'])
        if (repair) {
          assert.equal(publicationChecks[2].result.status, 'green')
          const combined = mode === 'ci-repair'
          const how = combined ? `${originalHow} — ${fixHow}` : originalHow
          const notes = combined ? `${originalNotes}\n\n${fixNotes}` : originalNotes
          assert.ok(body.split('\n').includes(`How: ${how}`))
          assert.ok(editedBody.split('\n').includes(`How: ${how}`))
          assert.deepEqual(f.seen.publish.builderNotes, { text: notes, file: combined ? 'task/journal.jsonl' : 'task/builder-2.json' })
          assert.equal(editedBody.split('## Builder notes\n\n')[1]?.split('\n\nCloses:')[0], notes)
          assert.doesNotMatch(editedBody, /Notes from the repair/)
        }
        assert.deepEqual(f.calls.slice(f.calls.indexOf('publish') + 1).filter((call) => ['rebase', 'fetch', 'publish'].includes(call)), [])
      }
      if (mode === 'ci-repair') {
        const section = (text, heading) => text.split(`## ${heading}\n`)[1]?.split('\n\n')[0].split('\n').sort()
        assert.deepEqual(section(body, 'Open points'), [closed, surviving].map(({ summary, location }) => `- should-fix: ${summary} (${location})`).sort())
        assert.deepEqual(section(editedBody, 'Open points'), [surviving, added].map(({ summary, location }) => `- should-fix: ${summary} (${location})`).sort())
        assert.match(editedBody, /works was red on the old source, green on the build\./)
        const shapeLines = (locations) => locations.map((location) => `- reviewer (shape): lib.mjs:${location}: Mixes input and output Better: Extract readInput`)
        assert.deepEqual(section(body, 'Quality'), ['- reviewer (reuse): lib.mjs:12: Repeats the guard Better: Call checkInput Existing: guard.mjs:3-8', ...shapeLines([12, 30])].sort())
        assert.deepEqual(section(editedBody, 'Quality'), ['- reviewer (reuse): lib.mjs:12: Repeats the new guard Better: Call checkInput Existing: guard.mjs:20', ...shapeLines([12, 30, 40, 50])].sort())
      }
      if (cancelled) {
        assert.deepEqual(ghArgs.filter(([, endpoint]) => endpoint === jobRead[1]), [jobRead])
        assert.deepEqual(ghArgs.filter(([verb, sub, , flag, field]) => verb === 'run' && sub === 'view' && flag === '--json' && field === 'jobs'), scanJobs ? [jobsRead] : [])
      }
      if (repair) {
        const failedCheck = siblingFailure ? { ...packages, required: false, bucket: 'fail', originalBucket: 'cancel', failedStep: packagesStep }
          : cancelled ? { ...cancelledCheck, bucket: 'fail', originalBucket: 'cancel', failedStep: step } : { ...check, bucket: 'fail' }
        assert.equal(evidence[1].result.status, 'red')
        assert.equal(evidence[1].result.reason, 'ci-red')
        assert.deepEqual(evidence[1].result.checks, siblingFailure ? [infra, cancelledCheck, failedCheck] : [failedCheck])
        assert.equal(evidence[1].result.head, head)
        assert.deepEqual(f.rows.filter(({ event }) => event === 'commit').map((row) => row.head), [head, successor])
        const item = f.requests.find(({ id }) => id === turns[0].id).feedback[0]
        assert.equal(item.id, 'ci-repair')
        assert.equal(item.severity, 'must-fix')
        assert.equal(item.checks[0].link, failedCheck.link)
        if (cancelled) {
          assert.equal(item.checks[0].name, failedCheck.name)
          assert.deepEqual(item.checks[0].failingTests, [jobFailure])
          assert.deepEqual(item.checks[0].outputTail, [`not ok 1 - ${jobFailure}`])
        }
      }
    } else assert.match(body, /- Suite: green; exit 0; node --test lane\.test\.mjs\./)
  }

  const doc = { id: 'D1', kind: 'docs', location: 'lib.mjs:2', other: 'README.md:3', summary: 'Update the example. Explain the result.', fix: 'Show the new result' }
  const first = { ...finding, severity: 'consider', location: ` ${doc.location}\n`, summary: 'Handle the case. Explain why.' }
  const distinct = { ...first, id: 'R2', location: doc.other, summary: 'Keep the full line. It is a different location.' }
  const repeat = { ...first, id: 'T1', location: doc.location, summary: `#42 ${'😀'.repeat(200)}` }
  const initialNotes = 'Fixes #42', fixNotes = '😀'.repeat(1_500)
  let fixingDocs = false
  const f = fakes({ spec: { tier: 'judge' }, outwardItems: [doc],
    checkedTree: () => ({ ...green(), stdout: (fixingDocs ? 'f' : 'e').repeat(40) }), edit: (v, request) => {
      if (v.role === 'planner' || v.role === 'builder') v.details.tests = []
      if (v.role === 'builder') {
        fixingDocs = request.feedback.some(({ id }) => id === 'outward-doc-1')
        Object.assign(v.details, { summary: fixingDocs ? '😀'.repeat(299) : 'Build #42', notes: fixingDocs ? fixNotes : initialNotes })
      }
      if (v.role === 'reviewer') v.details.findings = [first, distinct]
      if (v.role === 'tech-lead') v.details.findings = [repeat]
      return v
    } })
  assert.equal((await f.go()).status, 'done')
  const publish = f.seen.publish
  assert.equal(publish.body.split('## Open points\n')[1]?.split('\n\n')[0], [
    '- consider R1 (also outward D1, lib.mjs:2): Handle the case.',
    `  also raised as T1 (consider): issue 42 ${'😀'.repeat(190)}…`,
    '- consider: Keep the full line. It is a different location. (README.md:3)',
  ].join('\n'))
  assert.equal(publish.body.split('## Outward review\n')[1]?.split('\n\n')[0], '- D1 (docs, resolved): lib.mjs:2 <> README.md:3: Update the example.')
  assert.ok(publish.body.split('\n').includes(`How: Build issue 42 — ${'😀'.repeat(282)}…`))
  assert.deepEqual(publish.builderNotes, { text: `${initialNotes}\n\n${fixNotes}`, file: 'task/journal.jsonl' })
  const cutNotice = 'Builder notes were cut. Full notes: `task/journal.jsonl`.\n\nCloses: #12'
  const composed = composeLanePrBody({ ...publish, refs: [] })
  assert.equal(composed.split('## Builder notes\n\n')[1],
    `Fixes issue 42\n\n${'😀'.repeat(1_484)}\n\n${cutNotice}`)
  for (const [text, prefix] of [
    [`- Checks:\n\n  \`\`\`sh\n  ${fixNotes}\n  \`\`\``, '- Checks:\n\n'],
    [`- \`\`\`sh\n  echo ok\n  \`\`\`\n\n\`\`\`\n${fixNotes}`, ''],
    [`Checks:\n\n\`\`\`sh\n${fixNotes}\n\`\`\``, 'Checks:\n\n'],
    [`Checks:\r\nText ~~~\r\n~~~\r\n${fixNotes}`, 'Checks:\r\n'],
    [`Checks:\r${'😀'.repeat(1_491)}~~~\r${fixNotes}`, 'Checks:\r'],
  ]) {
    const body = composeLanePrBody({ ...publish, refs: [], builderNotes: { ...publish.builderNotes, text } })
    assert.equal(body.split('## Builder notes\n\n')[1], [prefix, cutNotice].filter(Boolean).join('\n\n'))
  }
  // With the repository's own form (#3044) the report moves to one comment, and a failed comment keeps it in the body.
  const parts = { ...FORM_PARTS, notes: [{ touch: 'lib.mjs', know: 'the guard stays' }],
    rows: [{ where: 'proved', before: 'a', now: 'b', tests: [FORM_SHOWN] }, { where: 'part proved', before: 'a', now: 'b', tests: [FORM_SHOWN, { file: 'other.test.mjs', title: 'unnamed' }] }] }
  const formPr = { ...PR, url: 'https://github.com/o/r/pull/73' }
  let report
  // A part gh cannot take is invalid, not a stopped lane.
  const unsendable = { long: { title: `#1 ${'t'.repeat(250)}` }, nul: { why: 'a NUL \0 separator' }, surrogate: { why: 'cut \ud83d' } }
  for (const mode of ['confirmed', 'denied', 'unread', ...Object.keys(unsendable), 'moved', 'absent']) {
    let body = '', title = '', opened = false
    const writes = []
    const comments = [{ id: 1, body: 'unrelated' }]
    const run = async ({ command, args }) => {
      const out = (value) => ({ ...green(), stdout: JSON.stringify(value) })
      if (command === 'git') return args.includes('symbolic-ref') ? { ...green(), stdout: 'lane\n' }
        : args.includes('rev-parse') ? { ...green(), stdout: `${(mode === 'moved' ? 'c' : 'a').repeat(40)}\n` }
        : args.includes('ls-remote') ? { ...green(), stdout: `${'a'.repeat(40)}\trefs/heads/lane\n` }
        : (args[0] === 'push' && writes.push(args), green())
      if (['create', 'edit'].includes(args[1]) || args.includes('--method')) writes.push(args)
      if (args[0] === 'api') {
        const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET'
        if (method === 'GET') return out([comments])
        if (mode === 'denied') return { ...green(), status: 'red', reason: 'exit-nonzero', code: 1 }
        if (mode === 'unread') return green()
        const text = args.at(-1).slice('body='.length)
        if (method === 'POST') comments.push({ id: comments.length + 1, body: text })
        else comments.find(({ id }) => args.at(-3).endsWith(`/${id}`)).body = text
        return green()
      }
      if (args[1] === 'list') return out(opened ? [{ ...formPr, isCrossRepository: false, body }] : [])
      if (args[1] === 'create') opened = true
      if (args.includes('--title')) title = args[args.indexOf('--title') + 1]
      if (args.includes('--body')) body = args.at(-1)
      return out({ body })
    }
    const f = fakes({ template: mode === 'absent' ? '' : FORM_TEMPLATE,
      edit: (v, request) => { if (request.prForm) v.details.prForm = { ...parts, ...unsendable[mode] } },
      deps: { openPullRequest: (input) => openPullRequest(input, { run }) } })
    const result = await f.go()
    // The form was measured at one head, so a branch that moved publishes nothing, under the local suite gate too.
    if (mode === 'moved') {
      assert.deepEqual([result.status, result.reason, writes], ['stopped', 'push-unmeasured', []])
      continue
    }
    assert.equal(result.status, 'done', `${mode}: ${result.reason}`)
    const recorded = f.rows.find((row) => row.event === 'pr')
    if (Object.hasOwn(unsendable, mode)) {
      const problem = `Crew did not use the repository's pull request template: \`prForm.${Object.keys(unsendable[mode])[0]}\` is missing or invalid.`
      assert.ok(body.startsWith(`${report}\n\n${problem} <!-- crew:pr-form `), body)
      assert.equal(title, 'fix(crew): planned lane')
      assert.equal(comments.length, 1)
      continue
    }
    if (mode === 'absent') {
      // Today's one write, and nothing else.
      assert.deepEqual(writes, [['pr', 'create', '--base', 'main', '--head', 'lane', '--title', 'fix(crew): planned lane', '--body', report]])
      assert.equal(comments.length, 1)
      assert.ok(f.requests.every((request) => !request.prForm))
      assert.equal(recorded.prForm, undefined)
      continue
    }
    assert.equal(title, parts.title, mode)
    const ordered = ['Why it changed.', '**Needs:** nobody.', '**Fix** · Live: on merge · Closes: #12', '| Where | Before | Now | Proof |', '| proved | a | b | test |', '| part proved | a | b | **none** |', '**Not covered:** nothing', '<summary>For agents: 1 note</summary>']
    const positions = ordered.map((text) => body.indexOf(text))
    assert.ok(positions.every((at, i) => at >= 0 && (i === 0 || at > positions[i - 1])), `${mode}: ${body}`)
    if (mode !== 'confirmed') {
      assert.ok(body.includes(`<summary>Crew report</summary>\n\n${report}\n\n</details>`), body)
      assert.equal(comments.length, 1)
      continue
    }
    assert.ok(!body.includes('## Verification'), body)
    assert.equal(comments.length, 2)
    report = comments[1].body.slice(comments[1].body.indexOf('\n') + 1)
    assert.match(report, /^## Summary\nPurpose: [\s\S]*## Verification/)
    assert.ok(report.startsWith(recorded.body), report)
    // A republish edits that same comment.
    const marker = comments[1].body.split('\n')[0]
    const edited = await updateRepublishedBody({ cwd: '/virtual', pr: formPr, body: 'The new report', prForm: recorded.prForm }, { run })
    assert.equal(edited.status, 'green')
    assert.deepEqual(comments, [{ id: 1, body: 'unrelated' }, { id: 2, body: `${marker}\nThe new report` }])
  }
})

test('a CI repair replaces an earlier form on a PR crew opened and leaves a hand-opened PR on the old path', async () => {
  const head = 'a'.repeat(40), successor = 'b'.repeat(40), repairTree = 'f'.repeat(40)
  const pr = { ...PR, url: 'https://github.com/o/r/pull/73' }
  const marker = '<!-- crew:lane-report lane -->'
  // 'left': an earlier run's form and comment are on the PR, and the template is now gone.
  for (const [tier, mode] of [['mechanical', 'form'], ['build', 'hand'], ['build', 'left']]) {
    const hand = mode === 'hand', left = mode === 'left'
    let body = left ? '<!-- crew:pr-form lane -->' : 'Written by hand', title = left ? 'Form title' : 'By hand'
    let opened = hand || left, remoteHead = head, localHead = head, dirty = false, staged = false, published = false, clock = 0
    const comments = left ? [{ id: 1, body: `${marker}\nThe form's report` }] : [], edits = [], writes = []
    const json = (value) => ({ ...green(), stdout: JSON.stringify(value) })
    const host = (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const state = remoteHead === head ? 'FAILURE' : 'SUCCESS'
        const nodes = [{ __typename: 'StatusContext', context: 'test', isRequired: true, state, targetUrl: 'https://example.test/runs/1', createdAt: '2026-12-01T00:00:00Z' }]
        return json({ data: { repository: { pullRequest: { headRefOid: remoteHead, baseRefName: 'main', state: 'OPEN', mergeable: 'MERGEABLE',
          commits: { nodes: [{ commit: { oid: remoteHead, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] } } } } })
      }
      if (args[0] === 'api') {
        if (!args.includes('--method')) return json([comments])
        writes.push(args)
        const text = args.at(-1).slice('body='.length)
        if (args.includes('POST')) comments.push({ id: comments.length + 1, body: text })
        else comments[0].body = text
        return green()
      }
      if (args[1] === 'checks') return json([{ name: 'test', workflow: '', bucket: remoteHead === head ? 'fail' : 'pass', link: 'https://example.test/runs/1' }])
      if (args[1] === 'list') return json(opened ? [{ ...pr, isCrossRepository: false, body }] : [])
      if (args[1] === 'create') opened = true
      if (args[1] === 'create' || args[1] === 'edit') {
        writes.push(args)
        if (args[1] === 'edit') edits.push(args)
        if (args.includes('--title')) title = args[args.indexOf('--title') + 1]
        body = args.at(-1)
        return green()
      }
      return json({ body, headRefOid: remoteHead, baseRefName: 'main', state: 'OPEN' })
    }
    const git = (args) => {
      if (args[0] === 'symbolic-ref') return { ...green(), stdout: 'lane\n' }
      if (args[0] === 'rev-parse') return { ...green(), stdout: `${localHead}\n` }
      if (args[0] === 'status') return { ...green(), stdout: dirty ? `${staged ? 'M ' : ' M'} lib.mjs\0` : '' }
      if (args.includes('show')) return { ...green(), stdout: `${localHead} ${head} ${repairTree}\n` }
      if (args[0] === 'ls-remote') return { ...green(), stdout: `${remoteHead}\trefs/heads/lane\n` }
      if (args[0] === 'push') { if (args[2].includes(':')) remoteHead = args[2].split(':')[0]; return green() }
      if (args.includes('add')) staged = true
      return args[0] === 'check-ref-format' ? green() : null
    }
    const f = fakes({ template: left ? '' : FORM_TEMPLATE, bounds: { builder: 1, reviewer: 1 }, spec: { id: 'lane', suiteGate: 'ci', ciTimeoutMs: 60_000, ...(tier === 'mechanical' ? { tier } : {}) },
      checkedTree: () => ({ ...green(), stdout: dirty ? repairTree : 'e'.repeat(40) }),
      commit: () => { if (dirty) localHead = successor; dirty = staged = false; return { ...green(), head: localHead } },
      edit: (v, request) => {
        if (v.role !== 'builder') return
        dirty = request.feedback.some(({ id }) => id === 'ci-repair')
        if (tier === 'mechanical') v.details.subject = dirty ? 'fix: repaired' : 'fix: mechanical'
        // A build-tier repair can leave the report's text as it was, so the comment is aged to show the repair's write.
        if (left && dirty) comments[0].body = `${marker}\nBefore the repair`
        // The repair turn names no parts, so the first turn's claims must not come back.
        if (request.prForm && !dirty) v.details.prForm = FORM_PARTS
      },
      deps: { now: () => clock, sleep: async (ms) => { clock += Math.min(ms, 1_000) },
        openPullRequest: async (input) => { const out = await openPullRequest(input, { run: async ({ command, args }) => command === 'gh' ? host(args) : git(args) ?? green() }); published = true; return out } } })
    const run = f.deps.run
    f.deps.run = (input) => (published ? input.command === 'gh' ? host(input.args) : git(input.args) : null) ?? run(input)
    const result = await f.go()
    assert.equal(result.status, 'done', `${tier}: ${result.reason}`)
    const recorded = f.rows.find((row) => row.event === 'pr')
    if (hand) {
      assert.equal(title, 'By hand')
      assert.ok(edits.length === 2 && edits.every((args) => !args.includes('--title') && args.at(-1).startsWith('## Summary') && !args.at(-1).includes('<!-- crew:')))
      assert.deepEqual([writes.length, comments.length, recorded.prForm, recorded.owned, recorded.formShown], [2, 0, undefined, undefined, undefined])
      continue
    }
    if (left) {
      // The repaired report is in the body and in the one comment, under the subject this run first published.
      assert.deepEqual([recorded.prForm, recorded.owned, recorded.formShown], [undefined, true, true])
      assert.ok(edits.length === 2 && edits.every((args) => args.includes('--title')), JSON.stringify(edits))
      assert.deepEqual([comments.length, title], [1, recorded.legacyTitle])
      assert.ok(body.startsWith('## Summary'), body)
      assert.equal(comments[0].body, `${marker}\n${body}`)
      continue
    }
    assert.ok(recorded.prForm.text.includes('| lib | a | b | test |'))
    assert.ok(body.includes('the builder returned no `prForm`') && !body.includes('| test |'), body)
    assert.ok(body.startsWith('## Summary'), body)
    // The form's title goes with its body: the PR takes back the subject it was first published under.
    assert.deepEqual([title, recorded.legacyTitle], ['fix: mechanical', 'fix: mechanical'])
    assert.equal(comments.length, 1)
    assert.ok(body.startsWith(comments[0].body.slice(comments[0].body.indexOf('\n') + 1)), comments[0].body)
  }
})

// A planner's plan_path must name an existing regular file inside the task dir.
const pathed = (details) => (v) => (v.role === 'planner' ? { ...v, details: { ...v.details, ...details } } : v)
const regular = async (path) => {
  if (!['/virtual/task/plan.md', '/virtual/task/gate.mjs', '/virtual/outside.mjs', '/virtual/task-sibling/gate.mjs', '/virtual/task/link.mjs'].includes(path)) {
    if (path === '/virtual/task' || path === '/virtual/task/dir') return { isFile: () => false }
    throw Object.assign(new Error(`no ${path}`), { code: 'ENOENT' })
  }
  return { isFile: () => true }
}

// MUTATION: drop plan_path from the artifact iteration and a line-range suffix is accepted.
test('a planner return whose plan_path is missing, a directory or carries a line-range suffix is refused naming plan_path (PP1)', async () => {
  for (const plan_path of ['/virtual/task/plan.md:1-42', 'plan.md:1-42', '/virtual/task/missing.md', '/virtual/task/dir']) {
    const f = fakes({ edit: pathed({ plan_path }), deps: { stat: regular } })
    assert.deepEqual(await f.go(), stopped('envelope-refused'), plan_path)
    assert.equal(count(f, 'planner'), 2)
    assert.ok(f.requests[1].repair.defects.some((d) => d.includes('plan_path')))
    assert.ok(!f.calls.includes('seat:builder'))
  }
  // a file that really carries the suffix in its name is still a citation, not a path
  const named = fakes({ edit: pathed({ plan_path: '/virtual/task/plan.md:1-42' }), deps: { stat: async () => ({ isFile: () => true }) } })
  assert.equal((await named.go()).reason, 'envelope-refused')
  assert.ok(named.requests[1].repair.defects.some((d) => d.includes('plan_path') && d.includes('line-range')))
  const denied = fakes({ deps: { stat: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } } })
  assert.equal((await denied.go()).reason, 'envelope-refused')
  assert.ok(denied.requests[1].repair.defects.some((d) => d.includes('plan_path') && d.includes('denied')))
})

test('a proof whose every unproven test is base-build-unmeasured and green on the build stops without a builder turn, after a sleep re-run and the base-red check (#2706)', async () => {
  const row = (build) => ({ file: 'lib.test.mjs', title: 'works', proven: false, reason: 'proof-not-red-on-base', base: { state: null, reason: 'base-build-unmeasured' }, build })
  const unmeasured = (build, extra = {}) => ({ status: 'red', reason: 'proof-unproven', rows: [row(build)], stdout: '', stderr: 'extern location does not exist', ...extra })
  const proven = { status: 'green', reason: null, rows: [{ file: 'lib.test.mjs', title: 'works', proven: true }] }
  const builderTurnsAfterProof = (f) => f.calls.slice(f.calls.indexOf('proof') + 1).filter((call) => call === 'seat:builder')
  for (const mode of ['stop', 'build-not-green', 'mixed', 'slept', 'base-red']) {
    const green = { state: 'green' }
    const proof = mode === 'build-not-green' ? answers(unmeasured({ state: null, reason: 'no-report' }), proven)
      : mode === 'slept' ? answers(unmeasured(green, { sleep_credited_s: 30 }), proven)
      : mode === 'mixed' ? answers({ ...unmeasured(green), rows: [row(green), { ...row(green), title: 'other', base: { state: null, reason: 'base-test-uncompilable' } }] }, proven)
      : unmeasured(green)
    const f = fakes({ proof, spec: mode === 'base-red' ? { fastChecks: ['catalogue --check'], fastChecksTimeoutMs: 5000 } : {} })
    if (mode === 'base-red') {
      const run = f.deps.run
      f.deps.run = (input) => input.command === 'catalogue' && input.cwd !== f.spec.cwd ? { ...redRun(), stderr: 'base catalogue diagnostic' } : run(input)
    }
    const outcome = await f.go()
    const proofs = f.rows.filter((r) => r.event === 'check' && r.check === 'proof')
    if (mode === 'stop') {
      assert.deepEqual(outcome, stopped('base-build-unmeasured'))
      assert.deepEqual(builderTurnsAfterProof(f), [])
      assert.deepEqual(f.rows.findLast((r) => r.event === 'verdict').observation.rows, [row(green)])
    }
    if (mode === 'build-not-green' || mode === 'mixed') {
      assert.equal(outcome.status, 'done', mode)
      assert.deepEqual(builderTurnsAfterProof(f), ['seat:builder'])
    }
    if (mode === 'mixed') {
      const tests = f.requests.filter((r) => r.role === 'builder').at(-1).feedback.find((item) => item.id === 'proof-unproven').tests
      assert.deepEqual(tests.map((test) => test.base.reason), ['base-build-unmeasured', 'base-test-uncompilable'])
    }
    if (mode === 'slept') {
      assert.equal(outcome.status, 'done', mode)
      assert.equal(proofs.length, 2)
      assert.deepEqual(builderTurnsAfterProof(f), [])
    }
    if (mode === 'base-red') {
      assert.deepEqual(outcome, stopped('base-red'))
      assert.equal(f.rows.findLast((r) => r.event === 'verdict').observation.command, 'catalogue --check')
    }
  }
})

test('a reviewer re-reporting a shown open should-fix ID with a raised severity is accepted without repair (#2853)', async () => {
  const should = { ...finding, id: 'S1', severity: 'should-fix', summary: 'Open fix' }
  const raised = { ...should, severity: 'must-fix', summary: 'Raised fix' }
  let turns = 0
  const f = fakes({ review: 2, bounds: { builder: 6, reviewer: 6 }, edit: (v, request) => {
    if (v.role !== 'reviewer' || request.repair) return v
    turns += 1
    if (turns === 1) v.details.findings = [finding, should]
    if (turns === 2) { v.details.findings = [raised]; v.details.closed = [{ id: finding.id, evidence: 'fixed' }] }
    return v
  } })
  assert.equal((await f.go()).status, 'done')
  const reviews = f.requests.filter((r) => r.role === 'reviewer')
  assert.ok(reviews.every((r) => !r.repair), 'no envelope repair turn')
  assert.ok(reviews[1].feedback.some((item) => item.id === 'S1' && item.severity === 'should-fix'), 'the open should-fix is shown')
  assert.ok(reviews[2].feedback.some((item) => item.id === 'S1' && item.severity === 'must-fix' && item.summary === 'Raised fix'), 'the report is updated')
  assert.ok(!reviews[2].feedback.some((item) => item.id === 'S1' && item.severity === 'should-fix'), 'the old should-fix is gone')
})

test('a finish tech-lead prompt shows imported blockers as context, also one with a malformed ID (#2853)', () => {
  const blockers = [{ id: { toString: null }, severity: 'must-fix', summary: 'Malformed' }, { id: 'T1', severity: 'must-fix', summary: 'Blocker' }]
  const request = { role: 'tech-lead', id: 'lane.tech-lead.4', returnPath: '/task/r.json', brief: 'b', feedback: [], changedPaths: [], builderReport: null }
  const render = (extra) => promptFor({ request: { ...request, ...extra }, spec: { cwd: process.cwd(), shape: 'finish', finish: {} }, source: 'tech-lead.md', charters: [], body: 'body', section: '' })
  const prompt = render({ importedBlockers: blockers })
  const section = prompt.split('\n## Imported blockers\n')[1]?.split('\n\n')[0]
  assert.ok(prompt.indexOf('## Feedback') < prompt.indexOf('## Imported blockers'))
  assert.match(section, /^Context only, not Feedback/)
  assert.equal(section.split('\n')[1], JSON.stringify(blockers))
  assert.ok(!render({}).includes('## Imported blockers'))
})

test('a should-fix or consider re-report replaces the earlier entry of that seat; a must-fix keeps it (#2853)', () => {
  const state = { open: new Map(), consider: new Map(), order: 0 }
  const should = { id: 'T1', severity: 'should-fix', summary: 'Open' }
  mergeReviewFindings(state, 'tech-lead', { findings: [should, { ...should, id: 'S1' }] }, { seed: true })
  // A must-fix may carry another seat's blocker under the same ID: it never removes the open point, and a malformed ID never throws.
  mergeReviewFindings(state, 'tech-lead', { findings: [{ ...should, severity: 'must-fix' }, { ...should, id: { toString: null }, severity: 'must-fix' }, { ...should, id: 'S1', severity: 'consider' }] })
  assert.deepEqual([...state.open.keys()], ['tech-lead:T1'])
  assert.deepEqual([...state.consider.keys()], ['tech-lead:S1'])
  mergeReviewFindings(state, 'tech-lead', { findings: [{ ...should, id: 'S1' }] }, { seed: true })
  assert.deepEqual([[...state.open.keys()], [...state.consider.keys()]], [['tech-lead:T1', 'tech-lead:S1'], []])
})

test("pause and return preserve the builder's uncommitted changes", { timeout: 120_000 }, async () => {
  const root = scratchDir('loop-pause-'), crewRoot = join(root, '.crew'), laneDir = join(crewRoot, 'dt-lane', 'lane')
  const taskDir = join(laneDir, 'task'), cwd = join(root, 'checkout'), remote = join(root, 'remote.git')
  mkdirSync(taskDir, { recursive: true }); mkdirSync(cwd)
  const g = (...args) => repoGit(cwd, ...args)
  g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'lib.mjs'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base')
  repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
  const seats = fakes({ spec: { cwd, taskDir } })
  const journal = join(taskDir, 'journal.jsonl'), published = []
  const building = Promise.withResolvers(), release = Promise.withResolvers()
  writeFileSync(join(taskDir, 'lean.json'), JSON.stringify(seats.spec))
  writeFileSync(join(taskDir, 'plan.md'), 'Build the lane.')
  writeFileSync(join(taskDir, 'run.pid'), `${process.pid}\n`)
  writeFileSync(join(laneDir, 'crew.json'), JSON.stringify({ members: { builder: {} } }))
  const deps = {
    resolveAgents: seats.deps.resolveAgents,
    journal: async (row) => appendFileSync(journal, `${JSON.stringify(row)}\n`),
    runSeat: async (request) => {
      if (request.role === 'builder') {
        writeFileSync(join(cwd, 'lib.mjs'), 'builder bytes\n')
        building.resolve()
        await release.promise
      }
      await seats.deps.runSeat(request); writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath))
    },
    proveTests: seats.deps.proveTests,
    runSuite: async () => green(),
    openPullRequest: async () => {
      published.push(g('show', 'HEAD:lib.mjs'))
      return { status: 'green', reason: null, pr: PR }
    },
  }

  const first = runLoop(seats.spec, deps)
  let asked
  try {
    await Promise.race([building.promise, first])
    // An inherited CREW_HOME would send the verb to another checkout.
    asked = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/crew.mjs', import.meta.url)), 'pause', 'lane'], { env: { ...process.env, HOME: root, CREW_HOME: '' }, encoding: 'utf8' })
  } finally { release.resolve() }
  assert.equal((await first).reason, 'paused')
  assert.equal(asked.status, 0, asked.stderr)
  assert.deepEqual(published, [])

  const guidance = join(root, 'guidance.txt')
  writeFileSync(guidance, '')
  const resume = () => decideFinish({ lane: 'lane', root: crewRoot, choice: 'return', file: guidance, deps: {
    alive: () => false, spawnDetached: () => 4242, holdIdleSleep: () => {}, log: () => {},
  } })
  // A changed checkout is refused before anything is written; the restored one resumes.
  const written = () => [readFileSync(journal, 'utf8'), readdirSync(taskDir).sort()]
  const before = written()
  writeFileSync(join(cwd, 'lib.mjs'), 'edited while paused\n')
  await assert.rejects(resume(), { reason: 'finish-worktree', message: /changed paths: \["lib\.mjs"\]/ })
  assert.deepEqual(written(), before)
  writeFileSync(join(cwd, 'lib.mjs'), 'builder bytes\n')
  const rerun = async () => runLoop(JSON.parse(readFileSync((await resume()).specPath, 'utf8')), deps)
  const lastPause = () => readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse).findLast((row) => row.reason === 'paused').observation
  // A checkout that cannot be read at all after the return compared it says so.
  const unread = await resume()
  renameSync(join(cwd, '.git'), join(root, 'git-away'))
  try { assert.equal((await runLoop(JSON.parse(readFileSync(unread.specPath, 'utf8')), deps)).reason, 'paused') } finally { renameSync(join(root, 'git-away'), join(cwd, '.git')) }
  assert.deepEqual(lastPause().unreadable, [])
  if (process.getuid?.() !== 0) { // root lists any directory
    // A directory that turns unreadable after the return compared the checkout stops the resumed run, by name.
    const launched = await resume(), secret = join(cwd, 'secret')
    mkdirSync(secret); chmodSync(secret, 0o000)
    try { assert.equal((await runLoop(JSON.parse(readFileSync(launched.specPath, 'utf8')), deps)).reason, 'paused') } finally { rmdirSync(secret) }
    assert.match(lastPause().unreadable.join(), /secret/)
  }
  assert.equal((await rerun()).status, 'done')
  assert.deepEqual(published, ['builder bytes\n'])
  assert.deepEqual(seats.requests.map((request) => request.role), ['planner', 'builder', 'reviewer'])
  await oldFlowPauses()
  await unprovenWarmPauses()
})

// The pause cancels a pending warm-up and cannot prove it dead. No later checkout of either resumed run warms again.
async function unprovenWarmPauses() {
  const root = scratchDir('loop-warm-pause-'), taskDir = join(root, 'task'), cwd = join(root, 'checkout'), remote = join(root, 'remote.git')
  mkdirSync(taskDir); mkdirSync(cwd)
  const g = (...args) => repoGit(cwd, ...args)
  // A reftable checkout is kept cold, so the warm-up this case waits for needs the files backend.
  execFileSync('git', ['init', '-qb', 'main'], { cwd, env: { ...process.env, GIT_DEFAULT_REF_FORMAT: 'files' } })
  g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'lib.mjs'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base')
  repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
  writeFileSync(join(taskDir, 'plan.md'), 'Build the lane.')
  const source = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('reads it', () => assert.equal(readFileSync(new URL('./lib.mjs', import.meta.url), 'utf8'), 'fixed\\n'))\n"
  const warmups = [], warming = Promise.withResolvers(), rows = []
  let want = false, pauseWhen
  const seats = fakes({
    spec: { cwd, taskDir, projectDir: taskDir, project: { suite: 'npm test', proof: [], outwardWarmup: `${process.execPath} {projectDir}/warm.mjs` } },
    outwardItems: [{ id: 'R1', kind: 'reader', location: 'lib.mjs:1', other: 'lib.mjs:1', summary: 'Wrong value', fix: 'Write it' }],
    edit: (v, request) => {
      if (request.role !== 'builder') return
      writeFileSync(join(cwd, 'lib.mjs'), request.outwardBatch ? 'fixed\n' : 'built\n')
      if (request.outwardBatch) v.details.outwardAnswers = request.outwardBatch.items.map(({ id, candidate }) => {
        writeFileSync(candidate, source)
        return { id, result: 'fixed', file: 'repro.test.mjs', title: 'reads it', input: 'staged', writer: 'lib.mjs:1' }
      })
    },
  })
  const deps = {
    resolveAgents: seats.deps.resolveAgents, proveTests: seats.deps.proveTests, runSuite: async () => green(),
    openPullRequest: async () => ({ status: 'green', reason: null, pr: PR }),
    openInvocation: () => ({ token: `w${rows.length}`, requested: () => want, close: () => {} }),
    journal: async (row) => { rows.push(row); if (pauseWhen?.(row)) want = true },
    run: async (input) => {
      if (input.args[0] !== join(taskDir, 'warm.mjs')) return runSuite(input)
      warmups.push(input.cwd)
      warming.resolve()
      if (!input.signal.aborted) await new Promise((wake) => input.signal.addEventListener('abort', wake, { once: true }))
      return { ...green(), status: 'cancelled', reason: 'cancelled', cleanup: 'unproven' }
    },
    runSeat: async (request) => {
      await seats.deps.runSeat(request)
      if (request.outwardReview) {
        // A preparation that never warms releases the seat, so the assertions below report it.
        const bound = setTimeout(warming.resolve, 30_000)
        await warming.promise
        clearTimeout(bound)
        want = true
      }
      writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath))
    },
  }
  const paused = async (spec) => {
    assert.equal((await runLoop(spec, deps)).reason, 'paused', JSON.stringify(rows.at(-1)))
    want = false
    pauseWhen = undefined
    const path = join(taskDir, rows.findLast((row) => row.reason === 'paused').observation.continuation)
    assert.equal(deserialize(readFileSync(path)).warmupCleanupUnproven, true)
    return { ...seats.spec, resume: { continuation: path } }
  }
  // The unproven checkouts are kept on purpose; they go under this case's own directory.
  const tmp = join(root, 'tmp'), prior = process.env.TMPDIR
  mkdirSync(tmp)
  try {
    process.env.TMPDIR = tmp
    const first = await paused(seats.spec)
    pauseWhen = (row) => row.event === 'stage-end' && row.stage === 'build' && Boolean(row.outcome?.outward)
    const second = await paused(first)
    assert.equal((await runLoop(second, deps)).status, 'done', JSON.stringify(rows.at(-1)))
    assert.equal(warmups.length, 1)
    const { repro } = rows.find((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome.checks[0]
    assert.deepEqual([repro.initial.state, repro.rerun.state], ['red', 'green'])
  } finally { if (prior === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prior }
}

// A check-seat record names no `oldStages` and holds no HEAD read for a finish pass whose checks were seeded.
async function oldFlowPauses() {
  for (const at of ['before the batch', 'after the batch', 'at the rerun', 'twice']) {
    const root = scratchDir('loop-old-pause-'), taskDir = join(root, 'task'), cwd = join(root, 'checkout'), remote = join(root, 'remote.git')
    mkdirSync(taskDir); mkdirSync(cwd)
    const g = (...args) => repoGit(cwd, ...args)
    g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
    writeFileSync(join(cwd, 'lib.mjs'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base')
    repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
    writeFileSync(join(cwd, 'lib.mjs'), 'built\n'); g('commit', '-qam', 'build')
    const source = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('reads it', () => assert.equal(readFileSync(new URL('./lib.mjs', import.meta.url), 'utf8'), 'built\\n'))\n"
    writeFileSync(join(taskDir, 'outward-repro-2.bin'), source)
    writeFileSync(join(taskDir, 'plan.md'), 'Plan')
    const outwardSeed = { id: 'lane.reviewer.1', closedDocs: [], batchPending: true, report: {
      items: [{ id: 'R1', kind: 'reader', location: 'lib.mjs:1', other: 'lib.mjs:1', summary: 'Wrong value', fix: 'Write it' }], docsIds: [], reason: null,
      checks: [{ verdict: 'reproduced', turnId: 'lane.reviewer.2', evidence: 'read', repro: { artifact: 'outward-repro-2.bin', sha256: createHash('sha256').update(source).digest('hex'),
        file: 'repro.test.mjs', title: 'reads it', input: 'staged', writer: 'lib.mjs:1', initial: { state: 'red', reason: null } } }] } }
    let invalid = at === 'twice', want = false, batches = 0, pauseWhen
    const seats = fakes({ spec: { ...finishSpec({ outwardSeed, planPath: join(taskDir, 'plan.md'), mutations: [], findings: [{ ...finding, severity: 'should-fix' }] }), cwd, taskDir }, edit: (v, request) => {
      if (!request.outwardBatch) return
      batches++
      if (invalid) { invalid = false; want = true; return }
      v.details.outwardAnswers = request.outwardBatch.items.map(({ id, candidate }) => {
        writeFileSync(candidate, source)
        return { id, result: 'fixed', file: 'repro.test.mjs', title: 'reads it', input: 'staged', writer: 'lib.mjs:1' }
      })
    } })
    const rows = []
    const deps = {
      resolveAgents: seats.deps.resolveAgents, proveTests: seats.deps.proveTests, runSuite: async () => green(),
      openInvocation: () => ({ token: `t${rows.length}`, requested: () => want, close: () => {} }),
      journal: async (row) => { rows.push(row); if (pauseWhen?.(row)) want = true },
      runSeat: async (request) => { await seats.deps.runSeat(request); writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath)) },
    }
    const batched = () => rows.some((row) => row.event === 'stage-start' && row.openFindingsTurn)
    const ended = (stage) => (row) => row.event === 'stage-end' && row.stage === stage
    const paused = async (spec, when) => {
      want = false
      pauseWhen = when
      const result = await runLoop(spec, deps)
      assert.equal(result.reason, 'paused', `${at}: ${JSON.stringify(rows.at(-1))}`)
      want = false
      pauseWhen = undefined
      const { nextStage, continuation } = rows.findLast((row) => row.reason === 'paused').observation
      return { nextStage, path: join(taskDir, continuation) }
    }
    const first = await paused(seats.spec, at === 'at the rerun' ? (row) => batched() && ended('suite')(row)
      : at === 'after the batch' ? (row) => batched() && ended('outward-rerun')(row) : ended('suite'))
    assert.equal(first.nextStage, at === 'at the rerun' ? 'outward-rerun' : 'paths', at)

    // Age the record: drop the marker, and the one HEAD read this flow adds before a seeded batch.
    const { oldStages, log, ...record } = deserialize(readFileSync(first.path))
    assert.equal(oldStages, -1, at)
    const head = log.findIndex(({ key }) => key === 'run:git rev-parse HEAD')
    assert.ok(head >= 0, at)
    // Its saved-test run returned the old checks, not the answers this flow records.
    const age = (row) => {
      if (row.key !== 'outward-checks') return row
      const { outcome, ...done } = deserialize(row.ok)
      const checks = outwardSeed.report.checks.map((check, n) => {
        const { tree: _, ...rerun } = outcome.checks[n].repro.rerun
        return { ...check, repro: { ...check.repro, rerun } }
      })
      return { ...row, ok: serialize({ ...done, outcome: { ...outcome, checks } }) }
    }
    writeFileSync(first.path, serialize({ ...record, log: log.toSpliced(head, 1).map(age) }))

    const seated = seats.requests.length
    const resume = (path) => ({ ...seats.spec, resume: { continuation: path } })
    let last = first.path
    if (at === 'twice') {
      const second = await paused(resume(first.path))
      assert.equal(deserialize(readFileSync(second.path)).oldStages, record.stages.length, at)
      last = second.path
    }
    assert.equal((await runLoop(resume(last), deps)).status, 'done', `${at}: ${JSON.stringify(rows.at(-1))}`)
    const later = seats.requests.slice(seated).map(({ role, outwardBatch }) => [role, Boolean(outwardBatch)])
    // An old batch that ran owes nothing and keeps its reused review; one that goes live owes its answers.
    assert.deepEqual(later, at === 'before the batch' ? [['builder', true], ['reviewer', false]]
      : at === 'twice' ? [['builder', true], ['builder', true], ['reviewer', false]] : [], at)
    assert.equal(batches, at === 'twice' ? 2 : 1, at)
  }
}

test('a batch resent by crew finish is measured on the tree from before it was first sent', { timeout: 120_000 }, async () => {
  const items = ['first', 'second'].map((id) => ({ id, kind: 'reader', location: 'lib.mjs:1', other: 'lib.mjs:1', summary: `outward item ${id}`, fix: 'write it' }))
  const source = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\ntest('reads it', () => assert.equal(readFileSync(new URL('./lib.mjs', import.meta.url), 'utf8'), 'fixed\\n'))\n"
  // The first run saves the first item's test, makes the fix and stops before its return is accepted.
  for (const variant of ['reused', 'resaved', 'unknown']) {
    const root = scratchDir('loop-resent-batch-'), taskDir = join(root, 'dt-lane', 'lane', 'task'), cwd = join(root, 'checkout'), remote = join(root, 'remote.git')
    mkdirSync(taskDir, { recursive: true }); mkdirSync(cwd)
    const g = (...args) => repoGit(cwd, ...args)
    g('init', '-qb', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid')
    writeFileSync(join(cwd, 'lib.mjs'), 'base\n'); g('add', '.'); g('commit', '-qm', 'base')
    repoGit(root, 'init', '--bare', '-q', remote); g('remote', 'add', 'origin', remote); g('push', '-qu', 'origin', 'main'); g('checkout', '-qb', 'lane')
    writeFileSync(join(cwd, 'lib.mjs'), 'built\n'); g('commit', '-qam', 'build')
    const before = g('write-tree').trim()
    writeFileSync(join(taskDir, 'plan.md'), 'Plan')
    let first = true
    const seats = fakes({ outwardItems: items, spec: { ...finishSpec({ planPath: join(taskDir, 'plan.md'), mutations: [], findings: [{ ...finding, severity: 'should-fix' }] }), cwd, taskDir }, edit: (v, request) => {
      if (!request.outwardBatch) return
      const answered = request.outwardBatch.items
      // 'reused' saves in the resumed turn only what the stopped one did not; 'resaved' saves both again.
      for (const [at, { candidate }] of answered.entries()) if (first ? at === 0 : variant === 'resaved' || at === 1) writeFileSync(candidate, source)
      if (first) {
        writeFileSync(join(cwd, 'lib.mjs'), 'fixed\n'); g('add', 'lib.mjs')
        v.status = 'escalate'
        v.details.question = 'Which way should the lane go?'
        return
      }
      v.details.outwardAnswers = answered.map(({ id }) => ({ id, result: 'fixed', file: 'repro.test.mjs', title: 'reads it', input: 'staged', writer: 'lib.mjs:1' }))
    } })
    const rows = []
    const deps = {
      resolveAgents: seats.deps.resolveAgents, proveTests: seats.deps.proveTests, runSuite: async () => green(),
      journal: async (row) => { rows.push(structuredClone(row)) },
      runSeat: async (request) => { await seats.deps.runSeat(request); writeFileSync(request.returnPath, await seats.deps.readFile(request.returnPath)) },
    }
    assert.notEqual((await runLoop(seats.spec, deps)).status, 'done', variant)
    first = false
    const sent = (row) => row.event === 'stage-start' && row.stage === 'build' && row.openFindingsTurn
    const stop = { event: 'verdict', status: 'stopped', stage: 'build', reason: 'runner-threw' }
    const seedFrom = (journal, task, spec = seats.spec) => {
      writeFileSync(join(task, 'lean.json'), JSON.stringify({ ...spec, taskDir: task }))
      writeFileSync(join(task, 'planner-1.json'), JSON.stringify({ role: 'planner', id: 'lane.planner.1', status: 'done', summary: 'planned', details: { subject: 'fix(crew): planned lane', plan_path: join(task, 'plan.md'), tests: [], files_in_scope: ['lib.mjs'] } }))
      const planned = { event: 'envelope', role: 'planner', id: 'lane.planner.1', defects: [], parsed: { status: 'done' } }
      writeFileSync(join(task, 'journal.jsonl'), [planned, ...journal].map((row) => JSON.stringify(row)).join('\n') + '\n')
      finishLane({ lane: 'lane', root: join(task, '..', '..', '..'), guidance: 'Resume the stopped lane.', deps: { platform: 'linux', log: () => {}, spawnDetached: () => 4242 } })
      return JSON.parse(readFileSync(join(task, 'finish.json'), 'utf8'))
    }
    const history = (name, journal) => {
      const task = join(root, name, 'dt-lane', 'lane', 'task')
      mkdirSync(task, { recursive: true })
      return seedFrom(journal, task).finish.outwardSeed
    }
    // Without a tree read before the first send, the finish seed says so rather than naming a later one.
    const readings = variant === 'unknown' ? rows.filter((row, at) => !(row.check === 'checked-tree' && at < rows.findIndex(sent))) : rows
    const resumed = seedFrom(readings, taskDir)
    assert.equal(resumed.finish.outwardSeed.batchTree, variant === 'unknown' ? null : before, variant)
    const stoppedRows = rows.length
    assert.equal((await runLoop(resumed, deps)).status, 'done', `${variant}: ${JSON.stringify(rows.at(-1))}`)
    const checks = rows.findLast((row) => row.event === 'stage-end' && row.stage === 'outward-rerun').outcome.checks
    const initial = variant === 'unknown' ? { state: null, reason: 'pre-fix-tree-unknown' } : { state: 'red', reason: null }
    assert.deepEqual(checks.map(({ repro }) => [repro.tree, repro.initial, repro.rerun.state]),
      Array(2).fill([variant === 'unknown' ? undefined : before, initial, 'green']), variant)
    // An item resolves only on a test that was red before the fix and is green after it.
    assert.deepEqual(checks.map(passedRerun), Array(2).fill(variant !== 'unknown'), variant)
    if (variant !== 'resaved') continue
    // The first send wins over a later one, and the tree goes with the batch once it completes.
    const again = rows.findIndex((row, at) => at >= stoppedRows && sent(row))
    assert.equal(rows[again].owesAnswers, true)
    assert.notEqual(rows.slice(stoppedRows, again).findLast((row) => row.check === 'checked-tree').result.stdout.trim(), before)
    const twice = history('twice', [...rows.slice(0, again + 1), stop])
    assert.deepEqual([twice.batchPending, twice.batchTree], [true, before])
    const completed = history('completed', [...rows.slice(0, rows.findIndex((row, at) => at > again && row.event === 'stage-end' && row.stage === 'build') + 1), stop])
    assert.deepEqual([completed.batchPending, 'batchTree' in completed], [false, false])
  }
})
