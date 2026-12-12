// Calibrate project proof runners in a disposable worktree (ADR-057).
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, matchesGlob, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CI_TIMEOUT_DEFAULT_MS, literalRelative, runSuite, validFastChecks, validReviewPartLines, validSuiteSlots, validTimeout } from './checks.mjs'
import { entryCommand, junitEvents, PROOF_ENTRY_KEYS, PROOF_TIMEOUT_DEFAULT_MS, testState, validProofEntry, validWorktreeSetup, WORKTREE_SETUP_TIMEOUT_MS } from './proof.mjs'

export const SUITE_TIMEOUT_DEFAULT_MS = 1800000
export { WORKTREE_SETUP_TIMEOUT_MS }
export const ONBOARD_REASONS = Object.freeze(['not-onboarded', 'onboarding-stale'])
export class OnboardRefusal extends Error {
  constructor(reason, message = 'run /onboard to calibrate this checkout') {
    super(`${reason}: ${message}`)
    if (!ONBOARD_REASONS.includes(reason)) throw new TypeError(`unknown onboarding refusal: ${reason}`)
    this.reason = reason
  }
}

// Preserve hashes for entries that omit newer fields. A tagged object cannot be mistaken for a positional field.
export const projectHash = ({ suite, proof, worktreeSetup }) => createHash('sha256').update(JSON.stringify([suite, proof.map((e) => {
  const fields = e.newTestFile !== undefined ? [e.match, e.setup ?? null, e.run, e.list ?? null, e.manifest ?? null, e.newTestFile] : e.manifest !== undefined ? [e.match, e.setup ?? null, e.run, e.list ?? null, e.manifest] : e.list === undefined ? [e.match, e.setup ?? null, e.run] : [e.match, e.setup ?? null, e.run, e.list]
  return e.build === undefined ? fields : [...fields, { build: e.build }]
}), ...(worktreeSetup === undefined ? [] : [worktreeSetup])])).digest('hex')
// PR 2243 briefly wrote an absent list as null; records onboarded then stay readable.
const nullListHash = ({ suite, proof }) => createHash('sha256').update(JSON.stringify([suite, proof.map((e) => e.newTestFile !== undefined ? [e.match, e.setup ?? null, e.run, e.list ?? null, e.manifest ?? null, e.newTestFile] : e.manifest === undefined ? [e.match, e.setup ?? null, e.run, e.list ?? null] : [e.match, e.setup ?? null, e.run, e.list ?? null, e.manifest])])).digest('hex')
export const validEnvironmentSignatures = (v) => Array.isArray(v) && [...v].every((s) => typeof s === 'string' && s.trim() !== '')
export const validProtectedPaths = (v) => Array.isArray(v) && [...v].every((path) => {
  if (typeof path !== 'string') return false
  const file = path.endsWith('/') ? path.slice(0, -1) : path
  return file.trim() !== '' && literalRelative(file) && !/[*?\[\]]/.test(file)
})
const SUITE_GATES = Object.freeze(['lane', 'ci'])
export const validSuiteGate = (v) => v === undefined || SUITE_GATES.includes(v)
const validBuilderChecks = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() !== '' && !/[\r\n]/.test(s))
const PLANNING_POLICIES = Object.freeze({
  verificationBoundary: Object.freeze(['ask', 'drill']),
  baseGaps: Object.freeze(['build', 'prerequisite']),
})
function planningPolicyDefect(project) {
  for (const [key, policies] of Object.entries(PLANNING_POLICIES)) {
    const v = project[key]
    if (v === undefined) continue
    if (!v || typeof v !== 'object' || Array.isArray(v)) return `${key} must be an object`
    if (!policies.includes(v.policy)) return `${key}.policy must be one of: ${policies.join(', ')}`
    if (v.note !== undefined && (typeof v.note !== 'string' || /[\r\n\u2028\u2029]/.test(v.note))) return `${key}.note must be a one-line string`
    const extra = Object.keys(v).find((key) => key !== 'policy' && key !== 'note')
    if (extra !== undefined) return `unknown key ${key}.${JSON.stringify(extra).slice(1, -1)}`
  }
  return null
}
const validMaxActiveLanes = (n) => n === undefined || (Number.isSafeInteger(n) && n > 0)
const PROJECT_KEYS = Object.freeze(['suite', 'proof', 'suiteLock', 'suiteTimeoutMs', 'proofTimeoutMs', 'builderChecks', 'worktreeSetup', 'suiteGate', 'ciTimeoutMs', 'maxActiveLanes', 'suiteSlots', 'reviewPartLines', 'fastChecks', 'fastChecksTimeoutMs', 'environmentSignatures', 'protectedPaths', 'laneOverlapStop', ...Object.keys(PLANNING_POLICIES)])
const validProject = (p, record = false) => p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every((key) => PROJECT_KEYS.includes(key) || (record && key === 'onboarded')) && typeof p.suite === 'string' && p.suite.trim() && !/["'\\\0]/.test(p.suite) && Array.isArray(p.proof) && p.proof.every(validProofEntry) && (p.suiteLock === undefined || typeof p.suiteLock === 'boolean') && (p.suiteTimeoutMs === undefined || validTimeout(p.suiteTimeoutMs)) && (p.proofTimeoutMs === undefined || validTimeout(p.proofTimeoutMs)) && (p.builderChecks === undefined || validBuilderChecks(p.builderChecks)) && validWorktreeSetup(p)
  && (p.suiteSlots === undefined || validSuiteSlots(p.suiteSlots)) && validMaxActiveLanes(p.maxActiveLanes)
  && (p.reviewPartLines === undefined || validReviewPartLines(p.reviewPartLines))
  && validSuiteGate(p.suiteGate) && (p.ciTimeoutMs === undefined || validTimeout(p.ciTimeoutMs))
  && (p.fastChecks === undefined || validFastChecks(p.fastChecks)) && (p.fastChecksTimeoutMs === undefined || validTimeout(p.fastChecksTimeoutMs))
  && (p.environmentSignatures === undefined || validEnvironmentSignatures(p.environmentSignatures))
  && (p.protectedPaths === undefined || validProtectedPaths(p.protectedPaths))
  && (p.laneOverlapStop === undefined || typeof p.laneOverlapStop === 'boolean')

// Only a regular file is read: a project.json that is a symlink to a FIFO would block the caller.
export const readRegular = (path, encoding) => { if (!statSync(path).isFile()) throw new Error('not a regular file'); return readFileSync(path, encoding) }

// Admission policy is editable without calibrating proof runners.
export function readMaxActiveLanes(checkout, read = readRegular) {
  const path = join(checkout, '.crew', 'project.json')
  let project
  try { project = JSON.parse(read(path, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new OnboardRefusal('onboarding-stale', `cannot read ${path}: ${error?.code ?? error?.message}`)
  }
  if (!project || typeof project !== 'object' || Array.isArray(project) || !validMaxActiveLanes(project.maxActiveLanes)) {
    throw new OnboardRefusal('onboarding-stale', `${path}: expected a project object with an optional positive safe integer maxActiveLanes`)
  }
  return project.maxActiveLanes
}

export function requireOnboarded(checkout, read = readRegular) {
  const path = join(checkout, '.crew', 'project.json')
  let p
  try { p = JSON.parse(read(path, 'utf8')) } catch (error) {
    throw new OnboardRefusal(error?.code === 'ENOENT' ? 'not-onboarded' : 'onboarding-stale')
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new OnboardRefusal('onboarding-stale')
  const defect = planningPolicyDefect(p)
  if (defect) throw new OnboardRefusal('onboarding-stale', `${path}: ${defect}`)
  if (!Object.hasOwn(p, 'onboarded')) throw new OnboardRefusal('not-onboarded')
  if (!validProject(p, true) || !p.onboarded || typeof p.onboarded !== 'object' || (p.onboarded.hash !== projectHash(p) && (Object.hasOwn(p, 'worktreeSetup') || p.proof.some((e) => Object.hasOwn(e, 'build')) || p.onboarded.hash !== nullListHash(p)))) throw new OnboardRefusal('onboarding-stale')
  return { suite: p.suite, proof: p.proof, hash: p.onboarded.hash, suiteTimeoutMs: p.suiteTimeoutMs ?? SUITE_TIMEOUT_DEFAULT_MS, proofTimeoutMs: p.proofTimeoutMs ?? PROOF_TIMEOUT_DEFAULT_MS, ...(p.suiteLock === undefined ? {} : { suiteLock: p.suiteLock }), ...(p.builderChecks === undefined ? {} : { builderChecks: p.builderChecks }), ...(p.worktreeSetup === undefined ? {} : { worktreeSetup: p.worktreeSetup }),
    ...(p.verificationBoundary === undefined ? {} : { verificationBoundary: p.verificationBoundary }),
    ...(p.baseGaps === undefined ? {} : { baseGaps: p.baseGaps }),
    suiteGate: p.suiteGate ?? 'lane', ciTimeoutMs: p.ciTimeoutMs ?? CI_TIMEOUT_DEFAULT_MS,
    ...(p.maxActiveLanes === undefined ? {} : { maxActiveLanes: p.maxActiveLanes }),
    ...(p.suiteSlots === undefined ? {} : { suiteSlots: p.suiteSlots }),
    ...(p.reviewPartLines === undefined ? {} : { reviewPartLines: p.reviewPartLines }),
    ...(p.fastChecks === undefined ? {} : { fastChecks: p.fastChecks }), ...(p.fastChecksTimeoutMs === undefined ? {} : { fastChecksTimeoutMs: p.fastChecksTimeoutMs }),
    ...(p.environmentSignatures === undefined ? {} : { environmentSignatures: p.environmentSignatures }),
    ...(p.protectedPaths === undefined ? {} : { protectedPaths: p.protectedPaths }),
    ...(p.laneOverlapStop === undefined ? {} : { laneOverlapStop: p.laneOverlapStop }) }
}

export async function checkOnboarding({ checkout, draft, timeoutMs = 120_000 }) {
  let rows = [], project
  const trees = []
  const refuse = (error) => {
    if (!rows.length) rows.push({ match: 'draft', reason: error.message })
    else for (const row of rows) if (!row.reason || row.reason === 'not-run') row.reason = error.message
  }
  const git = (args) => runSuite({ cwd: checkout, command: 'git', args: ['worktree', ...args], timeoutMs })
  try {
    const p = JSON.parse(readFileSync(draft, 'utf8'))
    if (!Array.isArray(p?.proof) || !p.proof.every((e) => e && typeof e === 'object' && !Array.isArray(e))) throw new Error('invalid suite or proof')
    const probes = p.proof.map((e) => e.calibrate)
    project = { ...p, proof: p.proof.map(({ calibrate, ...entry }) => entry) }
    const extra = Object.keys(project).find((key) => !PROJECT_KEYS.includes(key))
    if (extra !== undefined) throw new Error(`unknown key ${JSON.stringify(extra).slice(1, -1)}`)
    for (const [i, entry] of project.proof.entries()) {
      const extra = Object.keys(entry).find((key) => !PROOF_ENTRY_KEYS.includes(key))
      if (extra !== undefined) throw new Error(`unknown key proof[${i}].${JSON.stringify(extra).slice(1, -1)}`)
    }
    if (!validProject(project)) throw new Error('invalid suite or proof')
    const defect = planningPolicyDefect(project)
    if (defect) throw new Error(`${draft}: ${defect}`)
    rows = project.proof.map((e) => ({ match: e.match, reason: 'not-run' }))
    for (const [i, c] of probes.entries()) {
      if (!c || typeof c !== 'object' || typeof c.file !== 'string' || !literalRelative(c.file) || typeof c.text !== 'string' || !c.text || typeof c.pass !== 'string' || !c.pass.trim() || typeof c.fail !== 'string' || !c.fail.trim() || c.pass === c.fail || project.proof.findIndex((entry) => matchesGlob(c.file, entry.match)) !== i) throw new Error(`invalid calibration for ${rows[i].match}`)
    }
    const proofTimeout = project.proofTimeoutMs ?? timeoutMs
    const open = async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'crew-onboard-')), root = join(tmp, 'tree')
      const tree = { tmp, root, async run(command, args, budget = proofTimeout) {
        const result = await runSuite({ cwd: root, command, args, timeoutMs: budget })
        if (result.cleanup === 'unproven') tree.keep = true
        return result
      } }
      trees.push(tree)
      const add = await git(['add', '--detach', '--quiet', root, 'HEAD'])
      tree.keep = add.cleanup === 'unproven'
      tree.added = add.status === 'green'
      if (!tree.added) throw new Error(`worktree add: ${add.reason ?? add.status}`)
      if (project.worktreeSetup) {
        const [command, ...args] = project.worktreeSetup.trim().split(/\s+/)
        const setup = await tree.run(command, args, WORKTREE_SETUP_TIMEOUT_MS)
        if (setup.status !== 'green') throw new Error(`worktreeSetup: ${setup.reason ?? setup.status}`)
      }
      return tree
    }
    const builds = new Map()
    for (const [i, e] of project.proof.entries()) {
      if (!e.build) continue
      const tree = await open()
      builds.set(i, tree)
      const [command, ...args] = e.build.trim().split(/\s+/)
      const build = await tree.run(command, args)
      if (build.status !== 'green') rows[i].reason = `build: ${build.reason ?? build.status}`
    }
    if (rows.some((row) => row.reason !== 'not-run')) return { status: 'red', rows }
    const shared = !rows.length || builds.size !== rows.length ? await open() : null
    for (const [i, e] of project.proof.entries()) {
      const tree = builds.get(i) ?? shared, { root, tmp, run } = tree
      try {
        if (tree.keep) throw new Error('command cleanup unproven')
        const c = probes[i]
        let path = root
        for (const part of c.file.split('/')) {
          path = join(path, part)
          const st = lstatSync(path, { throwIfNoEntry: false })
          if (st?.isSymbolicLink() || (st && path !== join(root, c.file) && !st.isDirectory())) throw new Error('unsafe probe path')
        }
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, c.text)
        if (e.setup) {
          const [command, ...args] = e.setup.trim().split(/\s+/)
          const setup = await run(command, args)
          if (setup.status !== 'green') throw new Error(`setup: ${setup.reason ?? setup.status}`)
        }
        for (const [side, title, expected] of [['pass', c.pass, 'green'], ['fail', c.fail, 'red']]) {
          const report = join(tmp, `report-${i}-${side}.xml`)
          const values = { file: c.file, title, report, stem: basename(c.file, extname(c.file)) }
          const [command, ...args] = entryCommand(e.run, values)
          const result = await run(command, args)
          if (result.status === 'unmeasured') throw new Error(`${side}: ${result.reason}`)
          let events
          try { events = junitEvents(readFileSync(report, 'utf8')) } catch {}
          const state = testState(events?.filter((event) => title === event.name || (event.classname && (title === `${event.classname}.${event.name}` || title === `${event.classname}::${event.name}`))))
          if (state.state !== expected) throw new Error(`${side}: expected ${expected}, got ${state.state ?? state.reason}`)
        }
        rows[i].reason = null
      } catch (error) { rows[i].reason = error.message }
    }
  } catch (error) { refuse(error) } finally {
    for (const { tmp, root, added, keep } of trees) {
      let path = root
      try {
        if (keep) throw new Error('command cleanup unproven')
        if (added || lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
          const removed = await git(['remove', '--force', '--force', root])
          if (removed.status !== 'green') throw new Error(removed.reason ?? removed.status)
        }
        path = tmp
        rmSync(tmp, { recursive: true, force: true })
      } catch (error) { rows.push({ match: 'cleanup', reason: `cleanup failed: ${error.message}; kept ${path}` }) }
    }
  }
  if (rows.some((row) => row.reason)) return { status: 'red', rows }
  // Cleanup must be proven before the project file is written.
  try {
    const dir = join(checkout, '.crew'), target = join(dir, 'project.json')
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    const fileStat = dirStat?.isDirectory() ? lstatSync(target, { throwIfNoEntry: false }) : null
    if ((dirStat && !dirStat.isDirectory()) || (fileStat && !fileStat.isFile())) throw new Error('unsafe project path')
    mkdirSync(dir, { recursive: true })
    const staged = join(dir, `.onboard-${randomUUID()}`)
    try {
      writeFileSync(staged, `${JSON.stringify({ ...project, onboarded: { hash: projectHash(project) } }, null, 2)}\n`, { flag: 'wx' })
      renameSync(staged, target)
    } catch (error) {
      rmSync(staged, { force: true })
      throw error
    }
    return { status: 'green', rows }
  } catch (error) {
    refuse(error)
    return { status: 'red', rows }
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let draft, checkout, seats = false, bad = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--seats') { if (seats) bad = true; seats = true; continue }
    if (!['--check', '--checkout'].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith('-') || (flag === '--check' ? draft : checkout)) { bad = true; break }
    if (flag === '--check') draft = resolve(argv[++i]); else checkout = resolve(argv[++i])
  }
  if (bad || Boolean(draft) === seats) { process.stderr.write('usage: crew onboard (--check <draft.json> | --seats) [--checkout <dir>]\n'); return 2 }
  if (!checkout) {
    const git = await runSuite({ cwd: process.cwd(), command: 'git', args: ['rev-parse', '--show-toplevel'] })
    if (git.status !== 'green') { process.stderr.write('crew onboard: not inside a git checkout; pass --checkout <dir>\n'); return 1 }
    checkout = git.stdout.trim()
  }
  const write = deps.write ?? ((text) => process.stdout.write(text))
  let cells
  try {
    const { probeRoster } = await import('./seat-probe.mjs')
    cells = await probeRoster({ checkout, crewRoot: deps.crewRoot ?? join(homedir(), '.crew'), binaries: deps.binaries, clientFactory: deps.clientFactory, env: deps.env })
  } catch (error) { write(`crew onboard: roster: ${error.message}\n`); return 1 }
  for (const cell of cells) {
    const uses = cell.uses.map(({ role, tier }) => `${role}@${tier}`).join(', ')
    write(`crew onboard: seat ${cell.agent} ${cell.model} ${cell.effort} (${uses}): ${cell.status}${cell.status === 'unavailable' ? `: ${cell.text}` : cell.status === 'unmeasured' ? `: ${cell.reason}` : ''}\n`)
  }
  if (cells.some((cell) => cell.status === 'unavailable')) {
    write(`crew onboard: unavailable seats above; override in ~/.crew/agents.json or ${join(checkout, '.crew', 'agents.json')}\n`)
    return 1
  }
  if (seats) return 0
  const result = await checkOnboarding({ checkout, draft })
  for (const row of result.rows) write(`crew onboard: ${row.match}: ${row.reason ?? 'proven'}\n`)
  if (!result.rows.length) write(`crew onboard: ${result.status === 'green' ? 'no proof entries; project recorded' : 'failed'}\n`)
  return result.status === 'green' ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main()
