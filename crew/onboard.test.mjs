import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ONBOARD_REASONS, OnboardRefusal, checkOnboarding, main, projectHash, projectSettings, requireLaneProject, requireOnboarded } from './onboard.mjs'
import { proveTests } from './proof.mjs'
import { git, scratchDir } from '../test/helpers.mjs'

const probeRun = 'node --test --test-reporter=junit --test-reporter-destination={report} {file}'
const probeText = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('passes', () => {})\ntest('fails', () => assert.fail())\n"

test('projectHash changes when a proof entry gains a list command', () => {
  const entry = { match: '*.xml', run: 'node run.mjs' }
  const project = { suite: 'npm test', proof: [entry] }
  assert.notEqual(projectHash(project), projectHash({ ...project, proof: [{ ...entry, list: 'node list.mjs' }] }))
})

test('projectHash changes when a proof entry gains a manifest', () => {
  const entry = { match: '*.xml', run: 'node run.mjs' }
  const project = { suite: 'npm test', proof: [entry] }
  const withManifest = { ...project, proof: [{ ...entry, manifest: 'Cargo.toml' }] }
  assert.notEqual(projectHash(project), projectHash(withManifest))
  assert.notEqual(projectHash(withManifest), projectHash({ ...project, proof: [{ ...entry, manifest: 'pkg.json' }] }))
  assert.throws(() => requireOnboarded('/repo', () => JSON.stringify({ ...withManifest, onboarded: { hash: createHash('sha256').update(JSON.stringify([project.suite, [[entry.match, null, entry.run, null]]])).digest('hex') } })), (error) => error.reason === 'onboarding-stale')
})

test('projectHash changes when a proof entry gains newTestFile', () => {
  const entry = { match: '*.xml', run: 'node run.mjs' }
  const project = { suite: 'npm test', proof: [entry] }
  const opted = { ...project, proof: [{ ...entry, newTestFile: true }] }
  const oldHash = projectHash(project)
  const oldNullListHash = createHash('sha256').update(JSON.stringify([project.suite, [[entry.match, null, entry.run, null]]])).digest('hex')
  assert.notEqual(projectHash(opted), oldHash)
  for (const hash of [oldHash, oldNullListHash]) assert.throws(() => requireOnboarded('/repo', () => JSON.stringify({ ...opted, onboarded: { hash } })), (error) => error.reason === 'onboarding-stale')
  assert.equal(requireOnboarded('/repo', () => JSON.stringify({ ...opted, onboarded: { hash: projectHash(opted) } })).proof[0].newTestFile, true)
})

test('requireOnboarded distinguishes missing and stale project records', () => {
  const suite = 'npm test', proof = []
  const hash = createHash('sha256').update(JSON.stringify([suite, proof])).digest('hex')
  const valid = { suite, proof, onboarded: { hash } }
  assert.deepEqual(ONBOARD_REASONS, ['not-onboarded', 'onboarding-stale'])
  assert.ok(Object.isFrozen(ONBOARD_REASONS))
  const loaded = requireOnboarded('/repo', () => JSON.stringify(valid))
  assert.deepEqual(loaded, valid)
  assert.deepEqual(projectSettings(loaded), { suiteTimeoutMs: 1800000, proofTimeoutMs: 120000, suiteGate: 'lane', ciTimeoutMs: 3600000 })
  for (const [input, reason] of [
    [null, 'not-onboarded'], [{ suite, proof }, 'not-onboarded'],
    ['{', 'onboarding-stale'], [{ ...valid, suite: 'cargo test' }, 'onboarding-stale'],
    [{ ...valid, suite: '"npm test"' }, 'onboarding-stale'], [{ ...valid, proof: null }, 'onboarding-stale'],
    [{ ...valid, onboarded: null }, 'onboarding-stale'],
  ]) {
    const read = () => { if (input === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return typeof input === 'string' ? input : JSON.stringify(input) }
    assert.throws(() => requireOnboarded('/repo', read), (error) => error.reason === reason && error.message.includes('/onboard'))
  }
})

test('checkOnboarding records a valid builderChecks list in project.json and refuses a string, an empty entry or a multi-line entry without writing', async () => {
  const checks = ['cargo clippy -- -D warnings', 'cargo test -p fence']
  const unknown = [{ suiteSlot: 3 }, { laneOverlapstop: true }, { maxActiveLane: 2 }, { proof: [{ match: 'probe/**', run: probeRun, newTestfile: true }] }]
  for (const [field, status] of [[{ builderChecks: checks, laneOverlapStop: true }, 'green'], [{}, 'green'], [{ builderChecks: 'cargo test' }, 'red'], [{ builderChecks: [''] }, 'red'], [{ builderChecks: ['  '] }, 'red'], [{ builderChecks: ['a\nb'] }, 'red'], ...unknown.map((field) => [field, 'red'])]) {
    const repo = scratchDir('onboard-builder-checks-')
    git(repo, 'init'); writeFileSync(join(repo, 'initial'), 'initial')
    git(repo, 'add', 'initial'); git(repo, 'commit', '-m', 'initial')
    const projectDir = scratchDir('onboard-record-'), draft = join(repo, 'draft.json'), target = join(projectDir, 'project.json')
    const config = { suite: 'npm test', proof: [], ...field }
    const file = 'probe/calibrate.mjs'
    writeFileSync(draft, JSON.stringify({ ...config, proof: config.proof.map((entry) => ({ ...entry, calibrate: { file, text: probeText, pass: 'passes', fail: 'fails' } })) }))
    const { status: actual, rows } = await checkOnboarding({ checkout: repo, draft, projectDir })
    assert.equal(actual, status, JSON.stringify(field))
    assert.equal(existsSync(target), status === 'green')
    if (status === 'green') {
      const project = JSON.parse(readFileSync(target, 'utf8'))
      assert.equal(project.laneOverlapStop, field.laneOverlapStop)
      assert.equal(requireOnboarded(projectDir).laneOverlapStop, field.laneOverlapStop)
      assert.equal(Object.hasOwn(project, 'builderChecks'), Object.hasOwn(field, 'builderChecks'))
      assert.deepEqual(project.builderChecks, field.builderChecks)
    } else if (unknown.includes(field)) {
      const key = config.proof.length ? 'proof[0].newTestfile' : Object.keys(field)[0]
      assert.equal(rows[0].reason, `unknown key ${key}`)
      const record = JSON.stringify({ ...config, onboarded: { hash: projectHash(config) } })
      assert.throws(() => requireOnboarded(repo, () => record), { reason: 'onboarding-stale' })
      if (config.proof.length) {
        mkdirSync(join(repo, 'probe')); writeFileSync(join(repo, file), probeText)
        const result = await proveTests({ cwd: repo, project: config, tests: [{ file, title: 'passes' }] })
        assert.equal(result.reason, 'invalid-project-config')
      }
    }
  }
})

test('checkOnboarding records a configured proofTimeoutMs in project.json and refuses an invalid one without writing it', async () => {
  for (const [field, status] of [
    [{ proofTimeoutMs: 360000 }, 'green'], [{}, 'green'], [{ proofTimeoutMs: 0 }, 'red'],
    [{ maxActiveLanes: 1 }, 'green'], [{ maxActiveLanes: Number.MAX_SAFE_INTEGER }, 'green'],
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null].map((maxActiveLanes) => [{ maxActiveLanes }, 'red']),
  ]) {
    const repo = scratchDir('onboard-proof-timeout-')
    git(repo, 'init'); writeFileSync(join(repo, 'initial'), 'initial')
    git(repo, 'add', 'initial'); git(repo, 'commit', '-m', 'initial')
    const projectDir = scratchDir('onboard-record-'), draft = join(repo, 'draft.json'), target = join(projectDir, 'project.json')
    const config = { suite: 'npm test', proof: [], ...field }
    writeFileSync(draft, JSON.stringify(config))
    assert.equal((await checkOnboarding({ checkout: repo, draft, projectDir })).status, status)
    assert.equal(existsSync(target), status === 'green')
    if (status === 'green') {
      const project = JSON.parse(readFileSync(target, 'utf8')), loaded = requireOnboarded(projectDir)
      assert.equal(Object.hasOwn(project, 'proofTimeoutMs'), Object.hasOwn(field, 'proofTimeoutMs'))
      assert.equal(project.proofTimeoutMs, field.proofTimeoutMs)
      assert.equal(projectSettings(loaded).proofTimeoutMs, field.proofTimeoutMs ?? 120000)
      for (const object of [project, loaded]) {
        assert.equal(Object.hasOwn(object, 'maxActiveLanes'), Object.hasOwn(field, 'maxActiveLanes'))
        assert.equal(object.maxActiveLanes, field.maxActiveLanes)
      }
    } else if (Object.hasOwn(field, 'maxActiveLanes')) {
      assert.throws(() => requireOnboarded(repo, () => JSON.stringify({ ...config, onboarded: { hash: projectHash(config) } })), { reason: 'onboarding-stale' })
    }
  }
  const repo = scratchDir('onboard-probe-budget-'), draft = join(repo, 'draft.json'), projectDir = scratchDir('onboard-record-')
  const wait = 'await new Promise((resolve) => setTimeout(resolve, 100))\n'
  git(repo, 'init'); writeFileSync(join(repo, 'setup.mjs'), wait)
  git(repo, 'add', 'setup.mjs'); git(repo, 'commit', '-m', 'initial')
  for (const side of ['setup', 'pass']) {
    const entry = { match: 'probe/**', run: probeRun, ...(side === 'setup' ? { setup: 'node setup.mjs' } : {}),
      calibrate: { file: 'probe/calibrate.mjs', text: side === 'pass' ? wait + probeText : probeText, pass: 'passes', fail: 'fails' } }
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proofTimeoutMs: 1, proof: [entry] }))
    const result = await checkOnboarding({ checkout: repo, draft, projectDir })
    assert.equal(result.status, 'red')
    assert.equal(result.rows[0].reason, `${side}: timeout`)
    assert.equal(existsSync(join(projectDir, 'project.json')), false)
  }
})

test('checkOnboarding records a configured suiteTimeoutMs in project.json and refuses an invalid one without writing it', async () => {
  for (const [value, status] of [[3600000, 'green'], [0, 'red']]) {
    const repo = scratchDir('onboard-timeout-')
    git(repo, 'init')
    writeFileSync(join(repo, 'initial'), 'initial')
    git(repo, 'add', 'initial')
    git(repo, 'commit', '-m', 'initial')
    const projectDir = scratchDir('onboard-record-'), draft = join(repo, 'draft.json'), target = join(projectDir, 'project.json')
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof: [], suiteTimeoutMs: value }))
    assert.equal((await checkOnboarding({ checkout: repo, draft, projectDir })).status, status)
    assert.equal(existsSync(target), status === 'green')
    if (status === 'green') {
      assert.equal(JSON.parse(readFileSync(target, 'utf8')).suiteTimeoutMs, value)
      assert.equal(requireOnboarded(projectDir).suiteTimeoutMs, value)
    }
  }
})

test('checkOnboarding records worktreeSetup, and a changed or added worktreeSetup reads onboarding-stale', async () => {
  for (const value of ['node {projectDir}/seed.mjs', undefined, ' ', 'node {projectDir}/seed.mjs fail']) {
    const repo = scratchDir('onboard-worktree-setup-'), projectDir = scratchDir('onboard-record-')
    git(repo, 'init'); writeFileSync(join(projectDir, 'seed.mjs'), 'if (process.argv[2] === "fail") process.exit(1)\n')
    git(repo, 'commit', '--allow-empty', '-m', 'initial')
    const draft = join(repo, 'draft.json'), target = join(projectDir, 'project.json')
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof: [], ...(value === undefined ? {} : { worktreeSetup: value }) }))
    const result = await checkOnboarding({ checkout: repo, draft, projectDir })
    const fails = value === ' ' || value?.endsWith('fail')
    assert.equal(result.status, fails ? 'red' : 'green')
    if (fails) {
      assert.equal(existsSync(target), false)
      if (value.endsWith('fail')) assert.equal(result.rows[0].reason, 'worktreeSetup: exit-nonzero')
      continue
    }
    const record = JSON.parse(readFileSync(target, 'utf8'))
    assert.equal(record.worktreeSetup, value)
    assert.equal(requireOnboarded(projectDir).worktreeSetup, value)
    record.worktreeSetup = 'node other.mjs'
    writeFileSync(target, JSON.stringify(record))
    assert.throws(() => requireOnboarded(projectDir), (error) => error.reason === 'onboarding-stale')
  }
})

test('calibration isolates each build and its probes', async () => {
  const repo = scratchDir('onboard-isolated-'), projectDir = scratchDir('onboard-record-'), target = join(projectDir, 'project.json')
  const draft = join(scratchDir('onboard-draft-'), 'draft.json')
  git(repo, 'init')
  writeFileSync(join(projectDir, 'build.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], '')\n")
  git(repo, 'commit', '--allow-empty', '-m', 'initial')
  const initialTrees = git(repo, 'worktree', 'list')
  const proof = ['first', 'second'].map((name) => ({ match: `${name}/**`, build: `node {projectDir}/build.mjs ${name}.artifact`, run: probeRun,
    calibrate: { file: `${name}/probe.mjs`, pass: 'passes', fail: 'fails', text: "import { existsSync } from 'node:fs'\n" + probeText.replace('() => {}', "() => assert.ok(existsSync('first.artifact'))") } }))
  for (const independent of [false, true]) {
    if (independent) proof[1].calibrate.text = proof[1].calibrate.text.replace('first.artifact', 'second.artifact')
    writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof }))
    const result = await checkOnboarding({ checkout: repo, draft, projectDir })
    assert.equal(result.status, independent ? 'green' : 'red')
    assert.deepEqual(result.rows.map((row) => row.reason), [null, independent ? null : 'pass: expected green, got red'])
    assert.equal(existsSync(target), independent)
    assert.equal(git(repo, 'status', '--porcelain').trim(), '')
    assert.equal(git(repo, 'worktree', 'list'), initialTrees)
  }
})

function seatFixture(overrides = {}, behavior = () => ({})) {
  const repo = scratchDir('onboard-seats-')
  git(repo, 'init'); writeFileSync(join(repo, 'initial'), 'initial')
  git(repo, 'add', 'initial'); git(repo, 'commit', '-m', 'initial')
  git(repo, 'remote', 'add', 'origin', 'git@github.com:O/R.git')
  const crewRoot = scratchDir('onboard-personal-'), projectDir = join(crewRoot, 'projects/github.com/o/r')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'agents.json'), JSON.stringify(overrides))
  const draft = join(repo, 'draft.json'), target = join(projectDir, 'project.json')
  writeFileSync(draft, JSON.stringify({ suite: 'npm test', proof: [] }))
  const launches = [], output = []
  const clientFactory = ({ launch }) => {
    const model = launch.sessionParams?._meta?.claudeCode?.options?.model ?? launch.args[launch.args.indexOf('--model') + 1]
    launches.push({ model, args: launch.args })
    const result = behavior(model)
    return { start() {}, initialize() {}, newSession() { if (result.error) throw result.error }, setMode() {}, beginPrompt: () => 1,
      pollPrompt: () => result.turn ?? { stopReason: 'end_turn', refusal: null }, cancelPrompt() {}, cancel() {}, hasExitMarker: () => false, close: () => ({ outcome: 'proven' }) }
  }
  const deps = { crewRoot, binaries: Object.fromEntries(['claudeAcp', 'claude', 'pi', 'muse'].map((key) => [key, process.execPath])), clientFactory, write: (text) => output.push(text) }
  return { repo, draft, target, launches, output, deps }
}

test('bare onboard directs invalid records to calibration and invalid lane snapshots to restart', async () => {
  const f = seatFixture(), argv = ['--checkout', f.repo]
  const project = { suite: 'npm test', proof: [] }, hash = projectHash(project)
  const valid = { ...project, onboarded: { hash } }, stale = { ...project, onboarded: { hash: 'wrong' } }
  const legacyDir = join(f.repo, '.crew'), legacy = join(legacyDir, 'project.json')
  mkdirSync(legacyDir)
  for (const [path, text, reason] of [
    [legacy, JSON.stringify(project), 'not-onboarded'],
    [f.target, JSON.stringify(stale), 'onboarding-stale'],
    [f.target, '{', 'onboarding-stale'],
  ]) {
    writeFileSync(path, text)
    const status = await main(argv, f.deps)
    if (path === legacy) assert.equal(readFileSync(f.target, 'utf8'), text)
    assert.equal(status, 1)
    const output = f.output.splice(0)
    assert.ok(output.includes(`crew onboard: ${reason}; run crew onboard --check <draft.json>\n`))
    assert.doesNotMatch(output.join(''), /project record at/)
  }
  writeFileSync(f.target, JSON.stringify(valid))
  assert.equal(await main(argv, f.deps), 0)
  assert.deepEqual(f.output, [`crew onboard: project record at ${f.target}\n`])

  for (const [value, reason] of [
    [42, 'onboarding-stale'],
    [{ ...valid, verificationBoundary: { policy: 'bad' } }, 'onboarding-stale'],
    [project, 'not-onboarded'],
    [stale, 'onboarding-stale'],
  ]) {
    assert.throws(() => requireLaneProject({ onboarded: hash, project: value }), {
      constructor: OnboardRefusal,
      reason,
      message: `${reason}: lane project snapshot is invalid; restart the lane from its brief`,
    })
  }
})

test('crew onboard refuses and writes no record when the planner seat cell is unavailable', async () => {
  for (const [agent, model, failure, text] of [
    ['muse', 'meta/probe-login', { error: Object.assign(new Error('refused'), { method: 'session/new', errorKind: null, errorMessage: 'log in to Muse before opening a session' }) }, 'log in to Muse before opening a session'],
    ['claude', 'anthropic/probe-key', { turn: { stopReason: null, refusal: { code: -32603, message: 'Internal error: Invalid API key · Fix external API key', errorKind: 'authentication_failed' } } }, 'Internal error: Invalid API key · Fix external API key'],
  ]) {
    const f = seatFixture({ planner: { agent, model, effort: 'high' } }, (selected) => selected === model.split('/')[1] ? failure : {})
    assert.equal(await main(['--check', f.draft, '--checkout', f.repo], f.deps), 1)
    assert.equal(existsSync(f.target), false)
    const out = f.output.join('')
    assert.ok(out.includes(`seat ${agent} ${model} high`)); assert.ok(out.includes('planner@build')); assert.ok(out.includes(text))
    assert.ok(out.includes(join(f.deps.crewRoot, 'agents.json'))); assert.ok(out.includes(join(f.deps.crewRoot, 'projects/github.com/o/r/agents.json')))
  }
})

test('crew onboard reports an unmeasured cell with its closed reason and not as available', async () => {
  for (const missing of [false, true]) {
    const f = seatFixture({ planner: { agent: 'muse', model: 'meta/probe-timeout', effort: 'high' } }, (model) => model === 'probe-timeout' ? { error: Object.assign(new Error('timeout'), { reason: 'acp-request-timeout', method: 'session/new' }) } : {})
    if (missing) { delete f.deps.binaries; f.deps.env = { PATH: '' } }
    assert.equal(await main(['--check', f.draft, '--checkout', f.repo], f.deps), 0)
    assert.equal(existsSync(f.target), true)
    const line = f.output.find((row) => row.includes('seat muse meta/probe-timeout high'))
    assert.ok(line?.includes(`unmeasured: ${missing ? 'binary-missing' : 'timeout'}`)); assert.ok(!line.includes('available'))
  }
  const { SEAT_UNMEASURED_REASONS } = await import('./seat-probe.mjs')
  assert.deepEqual(SEAT_UNMEASURED_REASONS, ['timeout', 'binary-missing', 'spawn-failed', 'agent-exited', 'rate-limited', 'provider-error', 'turn-incomplete', 'probe-failed'])
  assert.ok(Object.isFrozen(SEAT_UNMEASURED_REASONS)); assert.equal(new Set(SEAT_UNMEASURED_REASONS).size, SEAT_UNMEASURED_REASONS.length)
})

test('crew onboard probes each distinct seat cell once across roles and tiers, the advisor included', async () => {
  const shared = { agent: 'pi', model: 'openai/probe-shared', effort: 'high' }
  const advisor = { agent: 'pi', model: 'openai/probe-advisor', effort: 'medium' }
  const f = seatFixture({ planner: shared, builder: { advisor } })
  writeFileSync(join(f.deps.crewRoot, 'fff-mcp'), '', { mode: 0o755 })
  f.deps.env = { PATH: f.deps.crewRoot, PI_CODING_AGENT_DIR: scratchDir('onboard-pi-agent-') }
  const personal = join(f.repo, 'personal-agents.json')
  writeFileSync(personal, JSON.stringify({ lead: shared }))
  symlinkSync(personal, join(f.deps.crewRoot, 'agents.json'))
  const argv = ['--seats', '--checkout', f.repo]
  assert.equal(await main(argv, f.deps), 0)
  const lines = f.output.filter((row) => row.startsWith('crew onboard: seat '))
  assert.equal(f.launches.length, lines.length)
  assert.equal(new Set(lines.map((line) => line.split(' (')[0])).size, lines.length)
  assert.equal(f.launches.filter(({ model, args }) => model === 'openai-codex/probe-shared' && args[args.indexOf('--thinking') + 1] === 'high').length, 1)
  assert.ok(f.launches.some(({ model, args }) => model === 'openai-codex/probe-advisor' && args[args.indexOf('--thinking') + 1] === 'medium'))
  assert.ok(lines.some((line) => line.includes('openai/probe-advisor') && line.includes('advisor@')))
  assert.ok(lines.some((line) => line.includes('openai/probe-shared') && line.includes('lead@') && line.includes('planner@')))

  const projectRoster = join(f.deps.crewRoot, 'projects/github.com/o/r/agents.json')
  const claude = { agent: 'claude', model: 'anthropic/probe-claude', effort: 'high' }
  writeFileSync(projectRoster, JSON.stringify({ planner: shared, builder: { advisor, tiers: { build: claude } }, lead: { tiers: { build: claude } } }))
  f.launches.length = f.output.length = 0
  const status = await main(argv, f.deps)
  const claudeLines = f.output.filter((row) => row.includes('claude anthropic/probe-claude high'))
  assert.ok(claudeLines.some((row) => row.includes('(builder@build): unavailable: adapter-claude cannot express grants {"extensions":[],"advisor":true}')))
  assert.ok(claudeLines.some((row) => row.includes('(lead@build): available')))
  assert.equal(f.launches.filter(({ model }) => model === 'probe-claude').length, 1)
  assert.equal(status, 1)
  const models = f.launches.map(({ model }) => model).sort()

  mkdirSync(join(f.repo, '.pi'))
  const mcp = join(f.repo, '.pi', 'mcp.json')
  writeFileSync(mcp, '{}')
  f.launches.length = f.output.length = 0
  assert.equal(await main(argv, f.deps), 1)
  assert.ok(f.output.some((row) => row.includes('seat pi ') && row.includes('builder@mechanical') &&
    row.includes(`unavailable: seat builder pi agent directory materialisation failed: project MCP config ${mcp} would add to or override the granted servers`)))
  assert.deepEqual(f.launches.map(({ model }) => model).sort(), models)
  unlinkSync(mcp)

  writeFileSync(projectRoster, JSON.stringify({ planner: shared, builder: { advisor, tiers: { build: { ...shared, advisor: claude } } }, lead: { tiers: { build: claude } } }))
  f.launches.length = f.output.length = 0
  assert.equal(await main(argv, f.deps), 1)
  assert.ok(f.output.some((row) => row.includes('pi openai/probe-shared high (builder@build): unavailable: seat builder declares advisor, which read the lane context, and the advisor cell is not a pi provider/id with an effort — refusing to boot a silently weaker seat')))
  assert.ok(f.output.some((row) => row.includes('pi openai/probe-shared high') && row.includes('planner@build') && row.includes('): available')))
  assert.deepEqual(f.launches.map(({ model }) => model).sort(), models)

  renameSync(projectRoster, `${projectRoster}.real`)
  symlinkSync(`${projectRoster}.real`, projectRoster)
  f.launches.length = 0
  assert.equal(await main(argv, f.deps), 1)
  assert.ok(f.output.at(-1).includes(projectRoster))
  assert.equal(f.launches.length, 0)
})

test('crew onboard refuses a roster override it cannot resolve without recording', async () => {
  const f = seatFixture({ unknown: { model: 'openai/nope' } })
  assert.equal(await main(['--check', f.draft, '--checkout', f.repo], f.deps), 1)
  assert.ok(f.output.join('').includes('roster:')); assert.ok(f.output.join('').includes('unknown is not a role'))
  assert.equal(existsSync(f.target), false); assert.equal(f.launches.length, 0)
})
