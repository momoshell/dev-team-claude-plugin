// Calibrate project proof runners in a disposable worktree (ADR-057).
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installBoard, listBoards } from './board.mjs'
import { CI_TIMEOUT_DEFAULT_MS, literalRelative, runSuite, validFastChecks, validReviewPartLines, validSuiteSlots, validTimeout } from './checks.mjs'
import { acceptedSteps, checkEntry, checkScript, withClaim } from './ci-learning.mjs'
import { githubRepo, RUN_OPTIONS } from './lane-core.mjs'
import { checkpointGitEnv } from './checkpoint.mjs'
import { entryCommand, entryValues, missingProjectSnapshot, PROOF_ENTRY_KEYS, PROOF_TIMEOUT_DEFAULT_MS, readJUnitReport, scratchWorktree, splitCommand, testState, titleHits, validProjectDir, validProofEntry, validWorktreeSetup, WORKTREE_SETUP_TIMEOUT_MS } from './proof.mjs'

export const SUITE_TIMEOUT_DEFAULT_MS = 1800000
export { WORKTREE_SETUP_TIMEOUT_MS }
export const ONBOARD_REASONS = Object.freeze(['not-onboarded', 'onboarding-stale'])
export class OnboardRefusal extends Error {
  constructor(reason, message = 'run crew onboard (or /onboard to calibrate) for this checkout') {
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
const validMaxActiveLanes = (n) => n === undefined || (Number.isSafeInteger(n) && n > 0)
const boolean = (v) => typeof v === 'boolean'
const OPTIONAL_KEYS = {
  suiteTimeoutMs: { valid: validTimeout, fallback: SUITE_TIMEOUT_DEFAULT_MS },
  proofTimeoutMs: { valid: validTimeout, fallback: PROOF_TIMEOUT_DEFAULT_MS },
  suiteLock: { valid: boolean },
  builderChecks: { valid: validBuilderChecks },
  worktreeSetup: { valid: validWorktreeSetup },
  outwardWarmup: { valid: validWorktreeSetup },
  verificationBoundary: { policies: Object.freeze(['ask', 'drill']) },
  baseGaps: { policies: Object.freeze(['build', 'prerequisite']) },
  suiteGate: { valid: validSuiteGate, fallback: 'lane' },
  ciTimeoutMs: { valid: validTimeout, fallback: CI_TIMEOUT_DEFAULT_MS },
  maxActiveLanes: { valid: validMaxActiveLanes },
  suiteSlots: { valid: validSuiteSlots },
  reviewPartLines: { valid: validReviewPartLines },
  fastChecks: { valid: validFastChecks },
  fastChecksTimeoutMs: { valid: validTimeout },
  environmentSignatures: { valid: validEnvironmentSignatures },
  protectedPaths: { valid: validProtectedPaths },
  laneOverlapStop: { valid: boolean },
}
// Callers check policy defects separately to preserve their refusal order.
function planningPolicyDefect(project) {
  for (const [key, { policies }] of Object.entries(OPTIONAL_KEYS)) {
    if (!policies) continue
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
const projectKey = (key) => key === 'suite' || key === 'proof' || Object.hasOwn(OPTIONAL_KEYS, key)
const validProject = (p, record = false) => p && typeof p === 'object' && !Array.isArray(p)
  && Object.keys(p).every((key) => projectKey(key) || (record && key === 'onboarded'))
  && typeof p.suite === 'string' && p.suite.trim() && !/["'\\\0]/.test(p.suite) && Array.isArray(p.proof) && p.proof.every(validProofEntry)
  && Object.entries(OPTIONAL_KEYS).every(([key, { valid }]) => !valid || p[key] === undefined || valid(p[key]))

export const projectSettings = (p) => Object.fromEntries(Object.entries(OPTIONAL_KEYS).flatMap(([key, { fallback }]) => {
  const value = p[key] ?? fallback
  return value === undefined ? [] : [[key, value]]
}))

function requireDirectory(path, location = '') {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && !entry.isDirectory()) throw new Error(`${path} must be a real directory${location} with no symbolic links`)
}

function regularFile(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && !entry.isFile()) throw new OnboardRefusal('onboarding-stale', `${path} must be a regular file with no symbolic links`)
  return Boolean(entry)
}

export const readRegular = (path, encoding) => { regularFile(path); return readFileSync(path, encoding) }

function requireProjectDirectory(dir, root) {
  if (!validProjectDir(dir)) throw new Error('expected an absolute project record directory without whitespace')
  const path = relative(root, dir)
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) throw new Error(`project record directory is outside ${root}`)
  for (const part of path.split(sep)) {
    root = join(root, part)
    requireDirectory(root, ' under the crew root')
  }
}

export function resolveProjectDir(checkout, crewRoot = join(homedir(), '.crew'), git = spawnSync) {
  const origin = git('git', ['-C', checkout, 'remote', 'get-url', 'origin'], { ...RUN_OPTIONS, env: checkpointGitEnv() })
  if (origin.status !== 0 || !String(origin.stdout ?? '').trim()) throw new OnboardRefusal('not-onboarded', 'cannot read origin (missing or unreadable); set a GitHub origin and run crew onboard')
  const parts = githubRepo(String(origin.stdout).trim())?.split('/')
  if (!parts || !parts.every((part) => /^[a-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')) throw new OnboardRefusal('not-onboarded', 'origin is not a supported GitHub repository URL; set a GitHub origin and run crew onboard')
  const dir = resolve(crewRoot, 'projects', 'github.com', ...parts)
  if (!validProjectDir(dir)) throw new OnboardRefusal('not-onboarded', `project record directory contains whitespace: ${dir}`)
  try { requireProjectDirectory(dir, resolve(crewRoot)) } catch (error) { throw new OnboardRefusal('onboarding-stale', error.message) }
  return dir
}

export function requireOnboarded(projectDir, read = readRegular) {
  const path = join(projectDir, 'project.json')
  let project
  try { project = JSON.parse(read(path, 'utf8')) } catch (error) {
    if (error instanceof OnboardRefusal) throw error
    throw new OnboardRefusal(error?.code === 'ENOENT' ? 'not-onboarded' : 'onboarding-stale', `${path}: ${error?.code ?? 'cannot read project record'}; run crew onboard (or /onboard to calibrate)`)
  }
  return validateRecord(project, path)
}

function validateRecord(p, path) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new OnboardRefusal('onboarding-stale')
  const defect = planningPolicyDefect(p)
  if (defect) throw new OnboardRefusal('onboarding-stale', `${path}: ${defect}`)
  if (!Object.hasOwn(p, 'onboarded')) throw new OnboardRefusal('not-onboarded')
  if (!validProject(p, true) || !p.onboarded || typeof p.onboarded !== 'object' || (p.onboarded.hash !== projectHash(p) && (Object.hasOwn(p, 'worktreeSetup') || p.proof.some((e) => Object.hasOwn(e, 'build')) || p.onboarded.hash !== nullListHash(p)))) throw new OnboardRefusal('onboarding-stale')
  return p
}

export function requireLaneProject(spec) {
  if (!Object.hasOwn(spec, 'onboarded')) return
  const missing = missingProjectSnapshot(spec)
  if (missing) throw new OnboardRefusal(missing.reason, missing.detail)
  let project
  try { project = validateRecord(spec.project, 'lane project snapshot') } catch (error) {
    if (!(error instanceof OnboardRefusal)) throw error
    throw new OnboardRefusal(error.reason, 'lane project snapshot is invalid; restart the lane from its brief')
  }
  const settings = projectSettings(project)
  const mismatch = project.onboarded.hash !== spec.onboarded ? 'hash'
    : !validProjectDir(spec.projectDir) ? 'projectDir'
    : !Array.isArray(spec.suite?.args ?? []) || JSON.stringify(splitCommand(project.suite, spec.projectDir)) !== JSON.stringify([spec.suite?.command, ...(spec.suite?.args ?? [])]) ? 'suite'
    : settings.suiteTimeoutMs !== spec.suite?.timeoutMs ? 'suiteTimeoutMs'
    : settings.proofTimeoutMs !== spec.proofTimeoutMs ? 'proofTimeoutMs' : null
  if (mismatch) throw new OnboardRefusal('onboarding-stale', `lane project snapshot does not match its saved ${mismatch}; restart the lane from its brief`)
  return project
}

function readDraft(draft) {
  const p = JSON.parse(readFileSync(draft, 'utf8'))
  if (!Array.isArray(p?.proof) || !p.proof.every((e) => e && typeof e === 'object' && !Array.isArray(e))) throw new Error('invalid suite or proof')
  const probes = p.proof.map((e) => e.calibrate)
  const project = { ...p, proof: p.proof.map(({ calibrate, ...entry }) => entry) }
  const extra = Object.keys(project).find((key) => !projectKey(key))
  if (extra !== undefined) throw new Error(`unknown key ${JSON.stringify(extra).slice(1, -1)}`)
  for (const [i, entry] of project.proof.entries()) {
    const extra = Object.keys(entry).find((key) => !PROOF_ENTRY_KEYS.includes(key))
    if (extra !== undefined) throw new Error(`unknown key proof[${i}].${JSON.stringify(extra).slice(1, -1)}`)
  }
  if (!validProject(project)) throw new Error('invalid suite or proof')
  const defect = planningPolicyDefect(project)
  if (defect) throw new Error(`${draft}: ${defect}`)
  return { project, probes }
}

async function calibrateEntry(entry, i, { tree, probe, run, projectDir }) {
  const { root, tmp } = tree
  if (tree.keep) throw new Error('command cleanup unproven')
  let path = root
  for (const part of probe.file.split('/')) {
    path = join(path, part)
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (st?.isSymbolicLink() || (st && path !== join(root, probe.file) && !st.isDirectory())) throw new Error('unsafe probe path')
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, probe.text)
  if (entry.setup) {
    const [command, ...args] = splitCommand(entry.setup, projectDir)
    const setup = await run(tree, command, args)
    if (setup.status !== 'green') throw new Error(`setup: ${setup.reason ?? setup.status}`)
  }
  for (const [side, title, expected] of [['pass', probe.pass, 'green'], ['fail', probe.fail, 'red']]) {
    const report = join(tmp, `report-${i}-${side}.xml`)
    const [command, ...args] = entryCommand(entry.run, { ...entryValues(probe.file, title, report), projectDir })
    const result = await run(tree, command, args)
    if (result.status === 'unmeasured') throw new Error(`${side}: ${result.reason}`)
    const { events } = readJUnitReport(report)
    const state = testState(titleHits(events, title))
    if (state.state !== expected) throw new Error(`${side}: expected ${expected}, got ${state.state ?? state.reason}`)
  }
}

async function removeScratch(trees, rows) {
  for (const tree of trees) {
    const failure = await tree.dispose()
    if (failure) rows.push({ match: 'cleanup', reason: `cleanup-unproven: ${failure.error.message}; kept ${failure.kept}` })
  }
}

function writeProjectFile(dir, crewRoot, project) {
  const target = join(dir, 'project.json')
  requireProjectDirectory(dir, crewRoot)
  regularFile(target)
  mkdirSync(dir, { recursive: true })
  // The claim `crew ci-checks accept` writes under: no entry it adds can fall between this read and the replace.
  withClaim(dir, () => {
    const merged = keepAcceptedChecks(target, project)
    replaceProjectRecord(dir, { ...merged, onboarded: { hash: projectHash(merged) } })
  })
}

// `crew ci-checks accept` adds its entry to the record, not to a draft, so a re-onboard keeps the ones the draft
// lacks. To drop one, delete it from the record.
function keepAcceptedChecks(target, project) {
  let recorded
  try { recorded = JSON.parse(readRegular(target, 'utf8'))?.fastChecks } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return project
    throw error
  }
  const kept = [...acceptedSteps(recorded)].map(([id, at]) => checkEntry(checkScript(id, at))).filter((entry) => !project.fastChecks?.includes(entry))
  return kept.length ? { ...project, fastChecks: [...(project.fastChecks ?? []), ...kept] } : project
}

// Staged beside the record and renamed over it, so a reader sees the old record or the new one.
function replaceProjectRecord(dir, record) {
  const staged = join(dir, `.onboard-${randomUUID()}`)
  try {
    writeFileSync(staged, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' })
    renameSync(staged, join(dir, 'project.json'))
  } finally { rmSync(staged, { force: true }) }
}

// Appends one `fastChecks` entry and keeps every other value, the onboarding hash included: the hash does
// not cover `fastChecks`. `expected` is the text the caller validated, so a record edited since is refused.
export function addFastCheck(projectDir, expected, entry) {
  const target = join(projectDir, 'project.json')
  if (readRegular(target, 'utf8') !== expected) throw new Error(`${target} changed while the check ran`)
  const project = JSON.parse(expected)
  replaceProjectRecord(projectDir, { ...project, fastChecks: [...(project.fastChecks ?? []), entry] })
}

export async function checkOnboarding({ checkout, draft, projectDir, crewRoot = typeof projectDir === 'string' ? dirname(projectDir) : null, timeoutMs = 120_000 }) {
  let rows = [], project
  const trees = []
  const refuse = (error) => {
    if (!rows.length) rows.push({ match: 'draft', reason: error.message })
    else for (const row of rows) if (!row.reason || row.reason === 'not-run') row.reason = error.message
  }
  try {
    requireProjectDirectory(projectDir, crewRoot)
    regularFile(join(projectDir, 'project.json'))
    const { project: validated, probes } = readDraft(draft)
    project = validated
    rows = project.proof.map((e) => ({ match: e.match, reason: 'not-run' }))
    for (const [i, c] of probes.entries()) {
      if (!c || typeof c !== 'object' || typeof c.file !== 'string' || !literalRelative(c.file) || typeof c.text !== 'string' || !c.text || typeof c.pass !== 'string' || !c.pass.trim() || typeof c.fail !== 'string' || !c.fail.trim() || c.pass === c.fail || project.proof.findIndex((entry) => matchesGlob(c.file, entry.match)) !== i) throw new Error(`invalid calibration for ${rows[i].match}`)
    }
    const proofTimeout = project.proofTimeoutMs ?? timeoutMs
    const run = (tree, command, args, timeoutMs = proofTimeout) => tree.run({ cwd: tree.root, command, args, timeoutMs })
    const open = async () => {
      const tree = scratchWorktree({ cwd: checkout, timeoutMs, runCommand: runSuite, prefix: 'crew-onboard-', leaf: 'tree', canonical: true, probeAdd: true })
      trees.push(tree)
      const add = await tree.add('HEAD')
      if (!tree.added) throw new Error(`worktree add: ${add.reason ?? add.status}`)
      if (project.worktreeSetup) {
        const [command, ...args] = splitCommand(project.worktreeSetup, projectDir)
        const setup = await run(tree, command, args, WORKTREE_SETUP_TIMEOUT_MS)
        if (setup.status !== 'green') throw new Error(`worktreeSetup: ${setup.reason ?? setup.status}`)
      }
      return tree
    }
    const builds = new Map()
    for (const [i, e] of project.proof.entries()) {
      if (!e.build) continue
      const tree = await open()
      builds.set(i, tree)
      const [command, ...args] = splitCommand(e.build, projectDir)
      const build = await run(tree, command, args)
      if (build.status !== 'green') rows[i].reason = `build: ${build.reason ?? build.status}`
    }
    if (rows.some((row) => row.reason !== 'not-run')) return { status: 'red', rows }
    const shared = !rows.length || builds.size !== rows.length ? await open() : null
    for (const [i, entry] of project.proof.entries()) {
      try {
        await calibrateEntry(entry, i, { tree: builds.get(i) ?? shared, probe: probes[i], run, projectDir })
        rows[i].reason = null
      } catch (error) { rows[i].reason = error.message }
    }
  } catch (error) { refuse(error) } finally {
    await removeScratch(trees, rows)
  }
  if (rows.some((row) => row.reason)) return { status: 'red', rows }
  // Cleanup must be proven before the project file is written.
  try {
    writeProjectFile(projectDir, crewRoot, project)
    return { status: 'green', rows }
  } catch (error) {
    refuse(error)
    return { status: 'red', rows }
  }
}

function migrateProject(checkout, projectDir, write) {
  const target = join(projectDir, 'project.json')
  if (!regularFile(target)) {
    const legacy = join(checkout, '.crew')
    requireDirectory(legacy)
    // Copy the record last so a failed agents copy can be retried.
    for (const name of ['agents.json', 'project.json']) {
      const source = join(legacy, name), destination = join(projectDir, name)
      if (regularFile(destination) || !regularFile(source)) continue
      mkdirSync(projectDir, { recursive: true })
      copyFileSync(source, destination, constants.COPYFILE_EXCL)
      write(`crew onboard: copied ${source} to ${destination}; the repository copy can be deleted\n`)
    }
  }
  if (!regularFile(target)) {
    write('crew onboard: no project record; run crew onboard --check <draft.json>\n')
    return 1
  }
  try { requireOnboarded(projectDir) } catch (error) {
    if (!(error instanceof OnboardRefusal)) throw error
    write(`crew onboard: ${error.reason}; run crew onboard --check <draft.json>\n`)
    return 1
  }
  write(`crew onboard: project record at ${target}\n`)
  return 0
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let draft, checkout, board, seats = false, boards = false, bad = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--seats') { if (seats) bad = true; seats = true; continue }
    if (flag === '--boards') { if (boards) bad = true; boards = true; continue }
    if (!['--check', '--checkout', '--board'].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith('-') || { '--check': draft, '--checkout': checkout, '--board': board }[flag]) { bad = true; break }
    if (flag === '--check') draft = resolve(argv[++i]); else if (flag === '--board') board = resolve(argv[++i]); else checkout = resolve(argv[++i])
  }
  if (bad || [draft, seats, boards, board].filter(Boolean).length > 1) { process.stderr.write('usage: crew onboard [--check <draft.json> | --seats | --boards | --board <draft.json>] [--checkout <dir>]\n'); return 2 }
  if (!checkout) {
    const git = await runSuite({ cwd: process.cwd(), command: 'git', args: ['rev-parse', '--show-toplevel'] })
    if (git.status !== 'green') { process.stderr.write('crew onboard: not inside a git checkout; pass --checkout <dir>\n'); return 1 }
    checkout = git.stdout.trim()
  }
  const write = deps.write ?? ((text) => process.stdout.write(text))
  const crewRoot = resolve(deps.crewRoot ?? join(homedir(), '.crew'))
  let projectDir, cells
  try {
    projectDir = resolveProjectDir(checkout, crewRoot, deps.spawnSync)
    const say = (text) => write(`crew onboard: ${text}`)
    if (boards) return await listBoards({ projectDir, write: say, deps: deps.boardDeps })
    if (board) return await installBoard({ projectDir, draft: board, write: say, deps: deps.boardDeps })
    if (!draft && !seats) return migrateProject(checkout, projectDir, write)
  } catch (error) { write(`crew onboard: ${error.message}\n`); return 1 }
  try {
    const { probeRoster } = await import('./seat-probe.mjs')
    cells = await probeRoster({ checkout, crewRoot, projectDir, readProject: readRegular, binaries: deps.binaries, clientFactory: deps.clientFactory, env: deps.env, checkGrants: seats })
  } catch (error) { write(`crew onboard: roster: ${error.message}\n`); return 1 }
  for (const cell of cells) {
    const uses = cell.uses.map(({ role, tier }) => `${role}@${tier}`).join(', ')
    write(`crew onboard: seat ${cell.agent} ${cell.model} ${cell.effort} (${uses}): ${cell.status}${cell.status === 'unavailable' ? `: ${cell.text}` : cell.status === 'unmeasured' ? `: ${cell.reason}` : ''}\n`)
  }
  if (cells.some((cell) => cell.status === 'unavailable')) {
    write(`crew onboard: unavailable seats above; override in ${join(crewRoot, 'agents.json')} or ${join(projectDir, 'agents.json')}\n`)
    return 1
  }
  if (seats) return 0
  const result = await checkOnboarding({ checkout, draft, projectDir, crewRoot })
  for (const row of result.rows) write(`crew onboard: ${row.match}: ${row.reason ?? 'proven'}\n`)
  if (!result.rows.length) write(`crew onboard: ${result.status === 'green' ? 'no proof entries; project recorded' : 'failed'}\n`)
  return result.status === 'green' ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main()
