// crew start <brief.md> [--checkout <dir>] [--allow-red-base]
//
// The lean entry (ADR-052): one P1 brief in, one running lane out. It checks the
// brief, creates the lane worktree and starts the run detached, handing the brief to the
// planner as its whole input. CI lanes check the fetched base before boot. The lane name is the
// brief's file name.
//
// The start stands on the brief parser and the agent definitions alone. It refuses before any
// git call when the brief is not P1 or the definitions do not resolve.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GIT_STATUS_ARGS, LANE, RUN_OPTIONS } from './lane-core.mjs'
import { runSuite } from './checks.mjs'
import { failedBaseRun, readBaseCi } from './base-ci.mjs'
import { ISSUE_SOURCE, parseBrief, TIERS } from './protocols.mjs'
import { resolveAgents, loadRoster, snapshotRoster } from './agents.mjs'
import { selfStartedAt, writeRunPid } from './run-pid.mjs'
import { checkpointGitEnv } from './checkpoint.mjs'
import { holdIdleSleep } from './host-sleep.mjs'
import { askProvenance, readOperatorMessages } from './brief-provenance.mjs'
import { OnboardRefusal, readMaxActiveLanes, requireOnboarded, SUITE_TIMEOUT_DEFAULT_MS, WORKTREE_SETUP_TIMEOUT_MS } from './onboard.mjs'
import { admitLane, gitCommonDir, gitWorktrees, MAX_ACTIVE_LANES } from './active-lanes.mjs'
import { projectBlob, PROJECT_PATH, splitCommand } from './proof.mjs'

const HOME = dirname(dirname(fileURLToPath(import.meta.url)))
const LEAN = join(HOME, 'crew', 'lean.mjs')

export class StartRefusal extends Error {}

export function laneName(briefPath) {
  const lane = basename(briefPath).replace(/\.md$/, '')
  if (!LANE.test(lane)) throw new StartRefusal(`the brief file name ${JSON.stringify(basename(briefPath))} is not a lane name: lowercase letters, digits and -, then .md`)
  return lane
}

const quoteBody = (body) => body.trimEnd().split(/\r?\n/).map((line) => line.trim() ? `> ${line}` : '>').join('\n')

export function runBrief(text, closes, ask = null, title = null, references = []) {
  if (references.length) {
    const section = `## Referenced issues\n\nThese are context, not asks; only closes binds an issue.\n\n${references.map(({ number, title, body }) => `### issue ${number}: ${title}\n\n${quoteBody(body.trim() ? body : 'empty body')}`).join('\n\n')}\n\n`
    // Insert into the valid P1 draft before quoting the source body, whose headings are not boundaries.
    text = text.replace(/^ {0,3}## Context[ \t]*\r?\n[\s\S]*?(?=^ {0,3}#{1,2}\s+|(?![\s\S]))/m, (context) => `${context.trimEnd()}\n\n${section}`)
  }
  if (ask !== null) {
    const quote = quoteBody(ask)
    text = text.replace(/^([^\S\r\n]*---[^\S\r\n]*\r?\n[\s\S]*?\r?\n[^\S\r\n]*---[^\S\r\n]*\r?\n)/, (front) => `${front}${title === null ? '' : `Issue title: ${title.replace(/\s+/g, ' ').trim()}\n`}## The ask\n\n${quote}\n\n`)
  }
  return `# Task\n${closes ? `<!-- crew:bound-issue #${closes} -->\n` : ''}\n${text}`
}

// Keep the handler installed for errors emitted after the write (or main) returns.
const ignoreStdoutError = () => {}
function logStdout(line) {
  try {
    if (!process.stdout.listeners('error').includes(ignoreStdoutError)) process.stdout.on('error', ignoreStdoutError)
    process.stdout.write(`${line}\n`)
  } catch { /* Printing is best-effort. */ }
}

const defaultDeps = () => ({
  readFileSync, realpathSync, existsSync, mkdirSync, writeFileSync, appendFileSync, rmSync, rmdirSync, openSync, closeSync, resolveAgents, snapshotRoster, runSuite, holdIdleSleep,
  spawnSync: (file, args, options) => spawnSync(file, args, { ...RUN_OPTIONS, ...options }),
  spawnDetached: (file, args, { cwd, log, env }) => {
    const out = openSync(log, 'a')
    try {
      const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', out, out] })
      child.on('error', () => {})
      child.unref()
      return child.pid
    } finally { closeSync(out) }
  },
  now: Date.now,
  crewRoot: join(homedir(), '.crew'),
  transcriptRoot: join(homedir(), '.claude', 'projects'),
  log: logStdout,
})

function git(d, checkout, args) {
  const result = d.spawnSync('git', ['-C', checkout, ...args], { env: checkpointGitEnv() })
  return result.status === 0 ? String(result.stdout).trim() : null
}

// A project command as a spec command: whitespace-split, no shell.
function suiteSpec(suite, timeoutMs = SUITE_TIMEOUT_DEFAULT_MS) {
  const [command, ...args] = splitCommand(suite)
  return { command, args, timeoutMs }
}

export async function startLane({ briefPath, checkout, allowRedBase = false, deps = {} }) {
  const d = { ...defaultDeps(), ...deps }
  const logLine = (line) => { try { d.log(line) } catch { /* Instrumentation must not affect the start. */ } }
  const lane = laneName(briefPath)
  const text = d.readFileSync(briefPath, 'utf8')
  const { fields, ask: quotedAsk, paths, issues, defects } = parseBrief(text)
  if (defects.length) throw new StartRefusal(`brief ${briefPath} is not a P1 brief:\n- ${defects.join('\n- ')}`)
  if (fields.shape === 'finish') throw new StartRefusal('shape finish starts from an escalated lane, not a new brief; crew start runs standard only')
  if (quotedAsk.length) {
    const { messages, reason } = readOperatorMessages({ root: d.transcriptRoot })
    if (messages === null) logLine(`crew start: ask provenance unmeasured: ${reason}`)
    else {
      const missing = askProvenance(quotedAsk, messages)
      if (missing.length) throw new StartRefusal(`brief ${briefPath} quotes words the operator did not type (ADR-056):\n- ${missing.join('\n- ')}`)
    }
  }
  const tier = fields.mechanical === true ? 'mechanical' : 'build'
  let resolved
  try { resolved = d.resolveAgents(tier) } catch (cause) { throw new StartRefusal(`cannot resolve the agent definitions: ${cause.message}`, { cause }) }
  checkout ??= git(d, process.cwd(), ['rev-parse', '--show-toplevel'])
  if (!checkout) throw Object.assign(new StartRefusal('not inside a git checkout; pass --checkout <dir>'), { exitCode: 2 })
  let project
  try { project = requireOnboarded(checkout, d.readFileSync) } catch (error) {
    if (error instanceof OnboardRefusal) throw new StartRefusal(error.message, { cause: error })
    throw error
  }
  let roster
  try {
    roster = loadRoster({ personal: join(d.crewRoot, 'agents.json'), project: join(checkout, '.crew', 'agents.json'), readFileSync: d.readFileSync })
    if (roster.files.length) for (const t of TIERS) {
      let result
      try { result = d.resolveAgents(t, undefined, roster.overrides) } catch (cause) {
        const keys = Object.entries(roster.overrides).flatMap(([role, entry]) => Object.keys(entry).map((key) => `${role}.${key}`))
        throw new Error(`${keys.join(', ')}: ${cause.message}`, { cause })
      }
      const required = t === 'mechanical' ? ['builder'] : t === 'judge' ? ['planner', 'builder', 'reviewer', 'tech-lead'] : ['planner', 'builder', 'reviewer']
      for (const role of required) if (!result.seats?.[role]) throw new Error(`${role}.tiers.${t} leaves a required seat unseated`)
      if (t === tier) resolved = result
    }
    roster.snapshot = d.snapshotRoster(roster.overrides)
  } catch (cause) {
    throw new StartRefusal(`cannot resolve roster ${roster?.files.map((file) => file.path).join(', ') ?? ''}: ${cause.message}`, { cause })
  }
  try { checkout = d.realpathSync(checkout) } catch (cause) {
    throw new StartRefusal(`cannot resolve checkout ${checkout}: ${cause.code ?? cause.message}`, { cause })
  }
  const worktree = join(dirname(checkout), `dt-${lane}`)
  const crewDir = join(d.crewRoot, `dt-${lane}`, lane)
  if (d.existsSync(crewDir)) throw new StartRefusal(`crew lane directory ${crewDir} already exists; pick another lane name or use crew closeout ${lane} or crew closeout ${lane} --discard`)
  if (d.existsSync(worktree)) throw new StartRefusal(`worktree ${worktree} already exists; pick another lane name or use crew closeout ${lane} or crew closeout ${lane} --discard`)
  let commonDir, projectCheckout, limit
  try {
    commonDir = gitCommonDir(d, checkout)
    const owner = commonDir === join(checkout, '.git') ? checkout : gitWorktrees(d, commonDir)[0]
    // A bare or separate Git directory has no primary checkout in the registrations.
    if (owner === commonDir) projectCheckout = checkout
    limit = owner === checkout || projectCheckout ? project.maxActiveLanes : readMaxActiveLanes(owner, deps.readFileSync)
  } catch (cause) { throw new StartRefusal(cause.message, { cause }) }
  const taskDir = join(crewDir, 'task'), journal = join(taskDir, 'journal.jsonl')
  const writeLocator = (base, target = journal) => d.appendFileSync(target, `${JSON.stringify({ event: 'start-locator', lane, at: d.now(), worktree, commonDir, base, pid: process.pid, startedAt: selfStartedAt(), ...(projectCheckout ? { projectCheckout } : {}) })}\n`, { flag: 'wx' })
  const cleanups = []
  try {
    const release = await admitLane({ crewRoot: d.crewRoot, commonDir, limit }, d, (reason, message) => {
      const name = reason === MAX_ACTIVE_LANES ? reason : `lane-admission-${reason}`
      return Object.assign(new StartRefusal(`${name}: ${message}`), { reason: name })
    })
    let base
    try {
      const remoteHead = git(d, checkout, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      if (!remoteHead) throw new StartRefusal('cannot read origin/HEAD; repair it with git remote set-head origin --auto')
      base = remoteHead.replace(/^origin\//, '')
      if (release) {
        try {
          const outer = dirname(crewDir)
          d.mkdirSync(d.crewRoot, { recursive: true })
          try {
            d.mkdirSync(outer)
            cleanups.push(() => d.rmdirSync(outer))
          } catch (error) { if (error.code !== 'EEXIST') throw error }
          if (d.realpathSync(outer) !== join(d.realpathSync(d.crewRoot), basename(outer))) throw new Error('lane parent is not canonical')
          d.mkdirSync(crewDir)
          cleanups.push(() => d.rmdirSync(crewDir))
          d.mkdirSync(taskDir)
          cleanups.push(() => d.rmdirSync(taskDir))
          const fd = d.openSync(journal, 'wx')
          cleanups.push(() => d.rmSync(journal, { force: true }))
          try { writeLocator(base, fd) } finally { d.closeSync(fd) }
        } catch (cause) {
          throw new StartRefusal(`cannot reserve lane ${lane} in ${crewDir}: ${cause.code ?? cause.message}`, { cause })
        }
      }
    } finally { release?.() }
    return await launchLane({ d, lane, briefPath, text, fields, paths, issues, checkout, worktree, crewDir, project, roster, resolved, tier, allowRedBase, logLine, base, taskDir, journal,
      recordLocator: release ? () => { cleanups.length = 0 } : () => {
        d.mkdirSync(taskDir, { recursive: true })
        writeLocator(base)
      } })
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { cleanup() } catch (error) { logLine(`crew start: cannot clear reservation in ${crewDir}: ${error.code ?? error.message}`) }
    }
  }
}

function readLaneBase({ d, checkout, base, paths, briefPath, project }) {
  const fetch = d.spawnSync('git', ['-C', checkout, 'fetch', '--refmap=', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], { env: checkpointGitEnv() })
  if (fetch.status !== 0) throw new StartRefusal(`cannot fetch ${base} from origin: ${fetch.error?.message || String(fetch.stderr ?? '').trim() || (fetch.signal ? 'git interrupted' : `git exited with status ${fetch.status}`)}${fetch.signal ? ` (signal ${fetch.signal})` : ''}; the lane was not started and the local branch was not used`)
  const baseCommit = git(d, checkout, ['rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`])
  if (!baseCommit) throw new StartRefusal(`cannot resolve lane base origin/${base}`)
  const missing = paths.filter((path) => {
    const name = posix.normalize(path).replace(/\/+$/, '') || '.'
    if (git(d, checkout, ['cat-file', '-e', `${baseCommit}:${name}`]) === null) return true
    const parts = name === '.' ? [] : name.split('/')
    return parts.some((_, i) => {
      const prefix = parts.slice(0, i + 1).join('/')
      const entry = git(d, checkout, ['--literal-pathspecs', 'ls-tree', '-z', baseCommit, '--', prefix])
      return !entry || !/^(?:040000 tree|100(?:644|755) blob) [0-9a-f]+\t/.test(entry) || entry.slice(entry.indexOf('\t') + 1).replace(/\0$/, '') !== prefix
    })
  })
  if (missing.length) throw new StartRefusal(`brief ${briefPath} could not verify ## Context paths on origin/${base} (ADR-056 Amendment 1); they may be missing, symlinks, submodules, or the git check may have failed:\n- ${missing.join('\n- ')}`)
  const entry = git(d, checkout, ['ls-tree', baseCommit, '--', PROJECT_PATH])
  const config = projectBlob(entry, 'trimmed-tree') ? git(d, checkout, ['show', `${baseCommit}:${PROJECT_PATH}`]) : null
  try {
    const baseProject = requireOnboarded(checkout, () => {
      if (config === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return config
    })
    if (baseProject.hash !== project.hash) throw new OnboardRefusal('onboarding-stale')
  } catch (error) {
    if (error instanceof OnboardRefusal) throw new StartRefusal(`lane base origin/${base}: ${error.message}; commit the approved .crew/project.json to ${base} and push it so the commit reaches origin/${base} before starting`, { cause: error })
    throw error
  }
  return baseCommit
}

function readLaneSettings(d, project) {
  const settingsPath = join(d.crewRoot, 'settings.json')
  let rawSettings
  try { rawSettings = d.readFileSync(settingsPath, 'utf8') } catch (cause) {
    if (cause?.code !== 'ENOENT') throw new StartRefusal(`cannot read ${settingsPath} for suiteLock: ${cause?.code ?? cause?.message}`, { cause })
  }
  let { suiteLock, suiteGate } = project
  if (rawSettings !== undefined) {
    let settings
    try { settings = JSON.parse(rawSettings) } catch (cause) {
      throw new StartRefusal(`invalid JSON in ${settingsPath} for suiteLock: ${cause.message}`, { cause })
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new StartRefusal(`${settingsPath} must contain a JSON object for suiteLock`)
    if (Object.hasOwn(settings, 'suiteLock')) {
      if (typeof settings.suiteLock !== 'boolean') throw new StartRefusal(`${settingsPath}: suiteLock must be a boolean`)
      if (settings.suiteLock) suiteLock = true
    }
    if (Object.hasOwn(settings, 'suiteGate')) {
      if (settings.suiteGate !== 'lane') throw new StartRefusal(`${settingsPath}: suiteGate must be "lane"`)
      suiteGate = 'lane'
    }
  }
  return { suiteLock, suiteGate }
}

function readIssueContext(d, checkout, fields, issues) {
  const readIssue = (number, jsonFields, what) => {
    const result = d.spawnSync('gh', ['issue', 'view', number, '--json', jsonFields], { cwd: checkout })
    const unreadable = `cannot read the ${what} of issue ${number}`
    if (result.error || result.status !== 0) throw new StartRefusal(`${unreadable}: ${result.error?.message || String(result.stderr ?? '').trim() || `gh exited with status ${result.status}`}`)
    try { return JSON.parse(result.stdout) } catch (cause) { throw new StartRefusal(`${unreadable}: invalid JSON`, { cause }) }
  }
  const readTitle = (issue, number) => {
    const title = typeof issue?.title === 'string' ? issue.title.replace(/\s+/g, ' ').trim() : ''
    if (!title) throw new StartRefusal(`issue ${number} has an empty title`)
    return title
  }
  let ask = null, title = null
  const source = ISSUE_SOURCE.exec(fields.source)?.[1]
  if (source) {
    const issue = readIssue(source, 'body,title,blockedBy', 'body, title and blockedBy')
    const { nodes, totalCount } = issue?.blockedBy ?? {}
    const badBlockers = `cannot read blockedBy of issue ${source}: expected a complete list of blocking issues`
    if (!Array.isArray(nodes) || totalCount !== nodes.length) throw new StartRefusal(badBlockers)
    const open = []
    for (const blocker of nodes) {
      if (blocker?.state === 'CLOSED') continue
      if (blocker?.state !== 'OPEN' || !Number.isSafeInteger(blocker.number) || blocker.number < 1 || typeof blocker.title !== 'string' || !blocker.title.trim()) throw new StartRefusal(badBlockers)
      open.push(`#${blocker.number}: ${blocker.title.replace(/\s+/g, ' ').trim()}`)
    }
    if (open.length) throw new StartRefusal(`issue ${source} is blocked by open issues:\n- ${open.join('\n- ')}`)
    if (typeof issue.body !== 'string' || !/[\p{L}\p{N}]/u.test(issue.body)) throw new StartRefusal(`issue ${source} has an empty body: no letter or digit`)
    ask = issue.body
    title = readTitle(issue, source)
  }
  const references = []
  for (const number of issues) {
    if (number === source) continue
    const issue = readIssue(number, 'body,title', 'body and title')
    references.push({ number, title: readTitle(issue, number), body: String(issue?.body ?? '') })
  }
  return { ask, title, references }
}

async function launchLane({ d, lane, briefPath, text, fields, paths, issues, checkout, worktree, crewDir, project, roster, resolved, tier, allowRedBase, logLine, base, taskDir, journal, recordLocator }) {
  const baseCommit = readLaneBase({ d, checkout, base, paths, briefPath, project })
  const settings = readLaneSettings(d, project)
  const baseCi = settings.suiteGate === 'ci' ? await readBaseCi(checkout, base, baseCommit, d.spawnSync.bind(d)) : null
  if (baseCi?.state === 'red' && !allowRedBase) {
    throw new StartRefusal(baseCi.runs.filter(failedBaseRun).map(({ link }) => `base-red: ${baseCommit} ${link}`).join('\n'))
  }
  const { ask, title, references } = readIssueContext(d, checkout, fields, issues)
  const run = runBrief(text, fields.closes, ask, title, references)
  const env = checkpointGitEnv()
  const added = d.spawnSync('git', ['-C', checkout, 'worktree', 'add', '-b', lane, worktree, baseCommit], { env })
  if (added.error || added.status !== 0) throw new StartRefusal(`git worktree add -b ${lane} ${worktree} ${base} failed in ${checkout}`)
  const left = `the worktree ${worktree} and branch ${lane} are left for inspection`
  const handCleanup = `inspect ${crewDir} and clean up by hand`
  try { recordLocator() } catch (cause) {
    throw new StartRefusal(`cannot record recovery journal ${journal}: ${cause.code ?? cause.message}; ${left}; ${handCleanup}`, { cause })
  }
  const recover = `${left}; use crew closeout ${lane} --discard`

  let setup
  if (project.worktreeSetup !== undefined) {
    try {
      setup = await d.runSuite({ cwd: worktree, lane, ...suiteSpec(project.worktreeSetup, WORKTREE_SETUP_TIMEOUT_MS) })
      if (!setup || !['green', 'red', 'unmeasured'].includes(setup.status) || (setup.status !== 'green' && (typeof setup.reason !== 'string' || !setup.reason))) throw new Error('malformed result')
    } catch { setup = { status: 'unmeasured', reason: 'runner-threw' } }
    const reason = setup.status === 'green' ? null : setup.reason
    try {
      d.appendFileSync(journal, `${JSON.stringify({ event: 'worktree-setup', lane, stage: null, status: setup.status, reason, command: project.worktreeSetup, at: d.now() })}\n`)
    } catch (error) { logLine(`crew start: worktree setup journal not recorded: ${error.message}`) }
    logLine(`crew start: worktree setup ${setup.status}${reason === null ? '' : `: ${reason}`}`)
    let result
    try { result = d.spawnSync('git', ['-C', worktree, ...GIT_STATUS_ARGS], { env }) } catch {}
    const prefix = `worktree setup ${setup.status}${setup.status === 'green' ? '' : `: ${setup.reason}`}`
    if (result?.status !== 0 || typeof result.stdout !== 'string' || (result.stdout && !result.stdout.endsWith('\0'))) throw new StartRefusal(`${prefix}; git status could not be read; ${recover}`)
    const fields = result.stdout.split('\0'), paths = []
    for (let i = 0; i < fields.length && fields[i]; i++) {
      const entry = fields[i]
      if (entry.length < 4 || entry[2] !== ' ' || ((entry[0] === 'R' || entry[0] === 'C') && !fields[i + 1])) throw new StartRefusal(`${prefix}; git status could not be read; ${recover}`)
      paths.push(entry.slice(3))
      if (entry[0] === 'R' || entry[0] === 'C') i++
    }
    if (paths.length) throw new StartRefusal(`${prefix}; changed or untracked paths:\n- ${paths.join('\n- ')}; ${recover}`)
  }

  // The run reads a snapshot, so editing the draft cannot change a running lane.
  const started = join(d.crewRoot, 'briefs', 'started')
  const brief = join(started, `${lane}.md`)
  try {
    d.mkdirSync(started, { recursive: true })
    d.writeFileSync(brief, run)
  } catch (cause) {
    throw new StartRefusal(`cannot snapshot lane ${lane} into ${started}: ${cause.code ?? cause.message}; ${recover}`, { cause })
  }

  const log = join(started, `${lane}.run.log`)

  // The lean loop has no boot: the crew directory holds the member metadata `crew show` reads
  // and the spec the detached bridge runs, and the bridge plays each turn itself.
  const specPath = join(taskDir, 'lean.json')
  const members = Object.fromEntries(Object.entries(resolved.seats)
    .filter(([, cell]) => cell)
    .map(([role, cell]) => [role, { agent: cell.agent, model: `${cell.provider}/${cell.id}`, transport: 'lean-acp' }]))
  const spec = buildSpec({ lane, worktree, taskDir, tier, fields, run, base, project, roster, ...settings })
  try {
    d.writeFileSync(join(crewDir, 'crew.json'), `${JSON.stringify({ members }, null, 2)}\n`)
    try { d.writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`, { flag: 'wx' }) }
    catch (error) {
      if (error.code === 'EEXIST') throw error
      // Leave a missing spec, not a partial JSON file that closeout must refuse.
      try { d.rmSync(specPath, { force: true }) } catch (cause) {
        throw new Error(`${error.code ?? error.message}; could not clear ${specPath}: ${cause.code ?? cause.message}`, { cause })
      }
      throw error
    }
    if (baseCi) {
      // The archive reader recognizes this prefix when the run list makes the row large.
      const row = { event: 'check', check: 'base-ci', at: d.now(), lane, ...baseCi,
        ...(baseCi.state === 'red' ? { override: true } : {}) }
      d.appendFileSync(journal, `${JSON.stringify(row)}\n`)
    }
  } catch (cause) {
    throw new StartRefusal(`cannot record lean lane ${lane} in ${crewDir}: ${cause.code ?? cause.message}; ${recover}`, { cause })
  }
  // A detached child can outlive the starter before either its PID or its first row is recorded.
  const pending = join(taskDir, 'launch.pending')
  try { d.writeFileSync(pending, '', { flag: 'wx' }) } catch (cause) {
    throw new StartRefusal(`cannot record launch intent ${pending}: ${cause.code ?? cause.message}; ${recover}`, { cause })
  }
  const clearPending = () => {
    try { d.rmSync(pending, { force: true }); return true } catch (error) {
      logLine(`crew start: cannot clear launch intent ${pending}: ${error.message}`)
      return false
    }
  }
  let pid, startedAt
  try {
    pid = d.spawnDetached(process.execPath, [LEAN, specPath], { cwd: worktree, log, env: process.env })
    startedAt = d.now()
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('no valid pid')
  } catch (cause) {
    const cleanup = clearPending() ? recover : `${left}; confirm no run is live, then ${handCleanup} (${pending} remains)`
    throw new StartRefusal(`cannot launch lane ${lane}; ${cleanup}`, { cause })
  }
  try { d.holdIdleSleep(pid, d) } catch { /* best-effort idle assertion */ }
  if (writeRunPid(taskDir, pid, d, startedAt)) clearPending()
  else logLine(`crew start: run pid not recorded; finish, record-pr and closeout cannot prove this run dead; left ${pending}`)
  logLine(`crew start: lane=${lane} loop=lean tier=${tier} shape=${fields.shape} closes=${fields.closes ?? 'none'} pid=${pid}`)
  logLine(`  worktree ${worktree}`)
  logLine(`  brief    ${brief}`)
  logLine(`  log      ${log}`)
  logLine(`  spec     ${specPath}`)
  logLine(`  sessions node ${join(HOME, 'bin', 'crew.mjs')} show ${lane} [<role>]`)
  return { lane, fields, worktree, brief, log, pid, specPath }
}

function buildSpec({ lane, worktree, taskDir, tier, fields, run, base, project, roster, suiteGate, suiteLock }) {
  return {
    id: lane, cwd: worktree, taskDir, tier, shape: fields.shape, brief: run,
    source: fields.source, branch: lane, base, closes: fields.closes === null ? [] : [fields.closes],
    suite: suiteSpec(project.suite, project.suiteTimeoutMs), proofTimeoutMs: project.proofTimeoutMs, onboarded: project.hash,
    suiteGate, ciTimeoutMs: project.ciTimeoutMs,
    ...(suiteLock === undefined ? {} : { suiteLock }),
    ...(project.suiteSlots === undefined ? {} : { suiteSlots: project.suiteSlots }),
    ...(project.reviewPartLines === undefined ? {} : { reviewPartLines: project.reviewPartLines }),
    ...(project.builderChecks === undefined ? {} : { builderChecks: project.builderChecks }),
    ...(project.verificationBoundary === undefined ? {} : { verificationBoundary: project.verificationBoundary }),
    ...(project.baseGaps === undefined ? {} : { baseGaps: project.baseGaps }),
    ...(project.fastChecks === undefined ? {} : { fastChecks: project.fastChecks }),
    ...(project.fastChecksTimeoutMs === undefined ? {} : { fastChecksTimeoutMs: project.fastChecksTimeoutMs }),
    ...(project.environmentSignatures === undefined ? {} : { environmentSignatures: project.environmentSignatures }),
    ...(project.protectedPaths === undefined ? {} : { protectedPaths: project.protectedPaths }),
    ...(project.laneOverlapStop === undefined ? {} : { laneOverlapStop: project.laneOverlapStop }),
    ...(fields.generated === undefined ? {} : { generated: { paths: fields.generated, ...suiteSpec(fields.regenerate) } }),
    roster,
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const FLAGS = { '--checkout': { value: true }, '--allow-red-base': { value: false } }
  const flags = {}, rest = []
  let bad = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('-')) { rest.push(arg); continue }
    if (!Object.hasOwn(FLAGS, arg) || Object.hasOwn(flags, arg)) { bad = true; break }
    if (FLAGS[arg].value) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) { bad = true; break }
      flags[arg] = argv[++i]
    } else flags[arg] = true
  }
  if (bad || rest.length !== 1) {
    process.stderr.write('usage: crew start <brief.md> [--checkout <dir>] [--allow-red-base]\n')
    return 2
  }
  // Resolve the checkout only after the brief passes.
  const checkout = flags['--checkout'] ? resolve(flags['--checkout']) : null
  try {
    await startLane({ briefPath: resolve(rest[0]), checkout, allowRedBase: flags['--allow-red-base'], deps })
    return 0
  } catch (error) {
    if (!(error instanceof StartRefusal)) throw error
    process.stderr.write(`crew start: ${error.message}\n`)
    return error.exitCode ?? 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
