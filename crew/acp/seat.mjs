import {
  appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACP_UPDATE_KINDS, acpClient } from '../acp-client.mjs'
import { permissionHandler, READ_ONLY_BASH_NOTE, readOnlyCommandResult } from '../acp-permission.mjs'
import { SIGNAL_REFUSAL, signalCommandResult } from '../acp-signal.mjs'
import { armGrants, PI_AGENT_DIR_ENV, refuse } from './grants.mjs'
import { resolveBinary, resolveNodeBinary } from './resolve-binary.mjs'
import { WAIT_WARNING_FRACTION } from './wait-warning.mjs'
import { AGENT_ROLES, validateEnvelope } from '../protocols.mjs'
import { DEFAULT_WAIT_S, gitRepoState } from '../lane-core.mjs'
import { isInside } from '../../hooks/hook-helpers.mjs'
import { sampledBudget } from '../host-sleep.mjs'
import * as claudeAdapter from '../adapters/adapter-claude.mjs'
import * as piAdapter from '../adapters/adapter-pi.mjs'
import * as museAdapter from '../adapters/adapter-muse.mjs'
import { journalPathOf, newestAcceptedPlannerReturn } from '../pi/context-layout.mjs'
import { ADVISOR_MANIFEST_FILE, ADVISOR_CONFIG_VERSION, SAFE_MODEL, ADVISED_ROLES, READ_CAP_BYTES, boundText, createAdvisor, loadContext as advisorContext } from '../pi/extensions/advisor.ts'
import { loadAcceptedContext } from '../pi/extensions/skeletonread.ts'
import { createReadGate } from '../pi/extensions/readgate.ts'
import { createScoutNudge } from '../pi/extensions/subagent.ts'

const ROLE = 'seat'
const EDIT_PERMISSION_STALL_MS = 120_000
const WRITES = Object.freeze(['none', 'task-dir', 'repo'])
const DEFAULT_TOOLS = Object.freeze({
  repo: 'Read,Edit,Write,Glob,Grep,Bash',
  'task-dir': 'Read,Glob,Grep,Bash,Write',
  none: 'Read,Glob,Grep',
})
// Tools claude-agent-acp would run without asking when listed in allowedTools.
const UNASKED_WRITES = Object.freeze(['Write', 'Edit', 'NotebookEdit'])
const EFFORTS =Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
const MODEL = /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/
const READ_ONLY_HOOK = fileURLToPath(new URL('../adapters/claude-readonly.mjs', import.meta.url))
const SKILLS_ROOT = fileURLToPath(new URL('../../skills', import.meta.url))
// A plain string replaces claude-agent-acp's claude_code preset; the role prompt arrives in the turn itself.
const LEAN_CLAUDE_SYSTEM_PROMPT = 'You are a coding agent. Work in the current directory with the tools you have. Prefer short command output: use quiet or dot reporters and tail long logs. Be concise.'

// A bare identifier names a checkout skill; a string with a slash or .md suffix is a path.
function resolveSkill(skill, cwd) {
  if (typeof skill !== 'string' || skill === '') throw new Error(`skill must be a nonempty string, got ${JSON.stringify(skill)}`)
  if (skill.includes('/') || skill.endsWith('.md')) return resolve(cwd, skill)
  const file = resolve(SKILLS_ROOT, skill, 'SKILL.md')
  if (!file.startsWith(`${SKILLS_ROOT}${sep}`)) throw new Error(`skill ${JSON.stringify(skill)} escapes the skills root`)
  return file
}

// Arms that read the lane's own context. Each names the planner details it needs.
const CONTEXT_ARMS = Object.freeze({
  advisor: ['files_in_scope'],
  skeletonread: ['files_in_scope', 'plan_path'],
})

const nonempty = (value) => typeof value === 'string' && value !== ''

// Check the effective grants and their sources without needing a lane or an ACP client.
export function preflightSeatGrants(definition, { cwd, binaries = {}, deps = {} }) {
  const { agent, role = ROLE } = definition
  const env = deps.env ?? process.env
  const isPi = agent === 'pi'
  const isMuse = agent === 'muse'
  const isClaude = agent === 'claude'
  let before = null
  if (isMuse && definition.writes === 'task-dir') {
    try { before = (deps.repoState ?? gitRepoState)(cwd) } catch { /* an unreadable worktree fails closed */ }
    if (typeof before !== 'string') throw refuse('grant-unsupported', 'muse task-dir seat needs a readable git worktree')
  }
  let tools
  if (isClaude) {
    const writes = WRITES.includes(definition.writes) ? definition.writes : 'none'
    const requestedTools = definition.tools === undefined ? DEFAULT_TOOLS[writes].split(',') : definition.tools
    if (!Array.isArray(requestedTools) || !requestedTools.every((tool) => typeof tool === 'string' && tool.trim() !== '')) throw new Error('tools must be a list of nonempty strings')
    tools = [...new Set(requestedTools.map((tool) => tool.trim()))].join(',')
    if (!tools) throw Object.assign(new Error('Claude seat requires at least one tool'), { code: 'ACP_EMPTY_TOOLS' })
  }
  const skills = definition.skills ?? []
  if (!Array.isArray(skills)) throw new Error('skills must be a list of skill names or paths')
  const extensions = definition.extensions ?? []
  if (!Array.isArray(extensions) || !extensions.every(nonempty)) throw new Error('extensions must be a list of extension names')
  if (isPi && extensions.includes('skeletonread')) throw refuse('grant-unsupported', `skeletonread grant is unsupported for pi seat ${role}`)
  const advisor = definition.advisor !== undefined && definition.advisor !== null
  const skeletonread = isMuse && extensions.includes('skeletonread')
  const contextArms = skeletonread ? ['skeletonread'] : []
  let advisorCell
  if ((isPi || isMuse) && advisor) {
    if (!ADVISED_ROLES.has(role)) throw refuse('grant-unsupported', `advisor grant is unsupported for seat ${role}`)
    contextArms.push('advisor')
    advisorCell = advisorCellOf(definition.advisor)
    if (!advisorCell) throw laneContextRefusal(role, contextArms, 'the advisor cell is not a pi provider/id with an effort')
  }
  const readgate = (isMuse || isClaude) && extensions.includes('readgate')
  const armed = armGrants({ role, agent, extensions: readgate ? extensions.filter((name) => name !== 'readgate') : extensions }, { register: deps.register, root: deps.root, exists: deps.exists, env })
  const mcp = armed.mcp_servers.length > 0
  const piBuiltins = isPi && mcp ? ['builtin:mcp'] : []
  const grants = {
    tools: [],
    extensions: [...armed.extensions, ...piBuiltins],
    agents: [...armed.agents],
    skills: skills.map((skill) => resolveSkill(skill, cwd)),
    advisor,
    readgate,
    skeletonread,
    subagent: isMuse && extensions.includes('subagent'),
    mcp_servers: armed.mcp_servers.map((server) => ({ ...server })),
  }
  let piBinary, piAgentConfig
  if (isClaude) {
    claudeAdapter.checkGrants(grants)
    claudeAdapter.checkSeatSkills(grants, deps.skillDeps)
  } else if (isPi) {
    piAdapter.piGrantTools(grants)
    for (const file of grants.skills) {
      if (!statSync(file).isFile()) throw new Error(`granted skill ${JSON.stringify(file)} is not a file`)
    }
    if (mcp) piAgentConfig = readPiAgentConfig({ cwd, env, role })
  } else if (isMuse) {
    museAdapter.assertSupportedGrants(grants)
    if (grants.subagent) {
      try { piBinary = resolveBinary('pi', binaries.pi, 'pi', env) } catch { throw refuse('grant-unsupported', 'muse subagent grant requires an executable pi binary') }
    }
    museAdapter.checkSeatSkills(grants)
  }
  return { grants, tools, contextArms, advisorCell, piBinary, piAgentConfig, before }
}

function piAgentDirRefusal(role, error) {
  return refuse('grant-unsupported', `seat ${role} pi agent directory materialisation failed: ${error.message}`)
}

function readPiAgentConfig({ cwd, env, role }) {
  try {
    const project = join(cwd, '.pi', 'mcp.json')
    if (existsSync(project)) throw new Error(`project MCP config ${project} would add to or override the granted servers`)
    if (env[PI_AGENT_DIR_ENV] === '') throw new Error(`${PI_AGENT_DIR_ENV} must not be empty`)
    const baseDir = resolve(env[PI_AGENT_DIR_ENV] ?? join(homedir(), '.pi', 'agent'))
    let base = {}
    try { base = JSON.parse(readFileSync(join(baseDir, 'settings.json'), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!base || typeof base !== 'object' || Array.isArray(base)) throw new Error('settings.json must contain an object')
    let names = []
    try { names = readdirSync(baseDir) } catch (error) { if (error.code !== 'ENOENT') throw error }
    return { baseDir, base, names }
  } catch (error) { throw piAgentDirRefusal(role, error) }
}

// Write the seat's settings and MCP servers, with the rest of the operator's agent dir symlinked in.
function writePiAgentDir({ agentDir, grants, config: { baseDir, base, names }, role }) {
  try {
    const inside = relative(agentDir, baseDir)
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new Error(`base directory ${baseDir} is within seat destination ${agentDir}`)
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(base, null, 2))
    const mcpServers = {}
    for (const server of grants.mcp_servers) {
      mcpServers[server.name] = { command: server.command.bin, args: [...server.command.args], exposure: 'direct' }
    }
    writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers }, null, 2))
    for (const name of names) if (name !== 'settings.json' && name !== 'mcp.json') symlinkSync(join(baseDir, name), join(agentDir, name))
  } catch (error) { throw piAgentDirRefusal(role, error) }
}

// An existing directory's real path; anything else grants nothing.
function canonicalRoot(dir, real) {
  try {
    const path = real(resolve(dir))
    return statSync(path).isDirectory() ? path : null
  } catch { return null }
}

// Walks the target one component at a time so a symlink or '..' is resolved before it is trusted.
// Only a verified ENOENT is absence (a file about to be created); every other failure is null.
function canonicalWritePath(target, base, real) {
  if (!nonempty(target) || target.includes('\0') || !nonempty(base)) return null
  const root = isAbsolute(target) ? parse(target).root : ''
  let current = root || base
  let absent = false
  for (const part of target.slice(root.length).split(sep)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (absent) return null
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    if (!absent) {
      try { lstatSync(next) } catch (error) {
        if (error?.code !== 'ENOENT') return null
        absent = true
      }
    }
    if (absent) { current = next; continue }
    try { current = real(next) } catch { return null }
  }
  return current
}

// The target and roots have already been canonicalized by the caller.
function writeDecision({ writes, role, roots }, target) {
  const { workRoot, taskRoot, leanRoot, journal } = roots
  if (target == null) return false
  if (isInside(leanRoot?.toLowerCase(), target.toLowerCase())) return false
  if (journal && target.toLowerCase() === journal.toLowerCase()) return false
  const name = basename(target).toLowerCase()
  if (taskRoot && dirname(target).toLowerCase() === taskRoot.toLowerCase() && /^[a-z][a-z0-9-]*-\d+\.json$/i.test(name) && !new RegExp('^' + role + '-\\d+\\.json$', 'i').test(name)) return false
  if (writes === 'task-dir') return isInside(taskRoot, target)
  if (writes === 'repo') return isInside(workRoot, target) || isInside(taskRoot, target)
  return false
}

function museToolHooks({ nudge, advisor, cwd }) {
  const toolCalls = new Map()
  const seenNudge = new Set()
  const advised = new Map()
  const seenAdvice = new Set()
  const completed = new Set()
  function onUpdate(update) {
    if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) || !nonempty(update.toolCallId)) return
    const fields = Object.fromEntries(['kind', 'rawInput', 'title'].filter((key) => update[key] !== undefined).map((key) => [key, update[key]]))
    const call = { ...toolCalls.get(update.toolCallId), ...fields }
    toolCalls.set(update.toolCallId, call)
    const inputReady = call.rawInput && (['completed', 'failed'].includes(update.status) || (call.kind === 'execute' ? nonempty(call.rawInput.command) : ['read', 'edit', 'write'].includes(call.kind) ? nonempty(call.rawInput.path ?? call.rawInput.file_path) : true))
    if (nudge && inputReady && !seenNudge.has(update.toolCallId)) {
      seenNudge.add(update.toolCallId)
      const toolName = ({ execute: 'bash', read: 'read', edit: 'edit', write: 'write' })[call.kind] || ({ 'mcp__crew-extras__agent': 'agent', 'mcp__fff__grep': 'grep', 'mcp__fff__multi_grep': 'grep', 'mcp__fff__find_files': 'find' })[call.title] || call.title
      nudge.onToolCall({ toolName, input: { ...call.rawInput, path: call.rawInput.path ?? call.rawInput.file_path } })
    }
    if (advisor && inputReady && !seenAdvice.has(update.toolCallId)) {
      seenAdvice.add(update.toolCallId)
      const toolName = ({ execute: 'bash', read: 'read', edit: 'edit', write: 'write' })[call.kind] || call.title
      advised.set(update.toolCallId, Promise.resolve(advisor.onToolCall({ toolName, input: { ...call.rawInput, path: call.rawInput.path ?? call.rawInput.file_path }, toolCallId: update.toolCallId }, { cwd })).catch(() => undefined))
    }
    if (advisor && seenAdvice.has(update.toolCallId) && ['completed', 'failed'].includes(update.status) && !completed.has(update.toolCallId)) {
      completed.add(update.toolCallId)
      const toolName = ({ execute: 'bash', read: 'read', edit: 'edit', write: 'write' })[call.kind] || call.title
      const content = typeof update.rawOutput === 'string' ? [{ type: 'text', text: update.rawOutput }] : (update.content || []).map((item) => item.content || item)
      advisor.onToolResult({ toolName, input: { ...call.rawInput, path: call.rawInput.path ?? call.rawInput.file_path }, toolCallId: update.toolCallId, isError: update.status === 'failed', content }, { cwd })
    }
  }
  return { onUpdate, toolCalls, advised }
}

const epochMs = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Extract numbered criteria up to the next section.
function planCriteria(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^## Criteria\s*$/.test(line.trim()))
  if (start < 0) return []
  const items = []
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim()
    if (/^##\s/.test(line)) break
    if (/^\d+\.\s+\S/.test(line)) items.push(line)
  }
  return items
}

// A cell the manifest reader would accept, from the definition's advisor entry; anything else is no cell.
function advisorCellOf(advisor) {
  const model = advisor?.model
  if (advisor?.agent !== 'pi' || typeof model !== 'string' || !MODEL.test(model) || !EFFORTS.includes(advisor.effort)) return null
  const cell = { provider: model.slice(0, model.indexOf('/')), id: model.slice(model.indexOf('/') + 1), agent: advisor.agent, effort: advisor.effort, model }
  return Object.values(cell).every((value) => SAFE_MODEL.test(value)) ? cell : null
}

function laneContextRefusal(role, arms, why) {
  return refuse('grant-unsupported', `seat ${role} declares ${arms.join(', ')}, which read the lane context, and ${why} — refusing to boot a silently weaker seat`)
}

// What a lean seat's context arms need, read from the lane's own task dir and nowhere else: the lane's run-start
// anchor (written once by the loop, never per seat) and, past the planner, the planner's current return. A seat that
// cannot be given them is refused here, before it starts, rather than booted with arms that read nothing.
function laneContext({ arms, role, laneTaskDir, workdir, cell, deps, requirePlan = false }) {
  const refusal = (why) => { throw laneContextRefusal(role, arms, why) }
  if (!laneTaskDir) return refusal('it has no task dir')
  const read = deps.readFileSync ?? readFileSync
  let journal
  try { journal = read(journalPathOf(laneTaskDir), 'utf8') } catch { return refusal(`the lane journal ${journalPathOf(laneTaskDir)} is unreadable`) }
  let anchor = null
  for (const line of String(journal).split('\n')) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row?.event !== 'run-start') continue
    const at = epochMs(row.at ?? row.started_at ?? row.run_started_at ?? row.timestamp)
    if (at !== null) anchor = at
  }
  if (anchor === null) return refusal('the lane journal has no run-start')
  let planner = null
  if (role !== 'planner' || requirePlan) {
    const needs = [...new Set(arms.flatMap((arm) => CONTEXT_ARMS[arm]))]
    try {
      planner = newestAcceptedPlannerReturn({
        taskDir: laneTaskDir, since: anchor, strict: true, readDir: readdirSync,
        fileMtime: (path) => statSync(path).mtimeMs, readFile: read, validateEnvelope,
      })?.envelope ?? null
    } catch (error) { return refusal(`the lane's planner return could not be checked (${error?.code ?? error?.message})`) }
    const details = planner?.details ?? null
    const missing = details === null ? needs : needs.filter((key) => (Array.isArray(details[key]) ? details[key].length === 0 : !nonempty(details[key])))
    if (missing.length) return refusal(`the lane's planner return written since its start does not carry ${missing.join(', ')}`)
    // The arms' own readers have the last word, so a return this check accepts is one each arm can read.
    const env = { CREW_TASK_DIR: laneTaskDir }
    const unread = arms.filter((arm) => arm === 'skeletonread' && loadAcceptedContext({ taskDir: laneTaskDir, cwd: workdir, env }) === null)
    if (unread.length) return refusal(`${unread.join(', ')} cannot read the lane's planner return`)
  }
  if (!cell) return
  const accepted = role !== 'planner' ? loadAcceptedContext({ taskDir: laneTaskDir, cwd: workdir }) : null
  const criteria = planCriteria(accepted?.plan_text)
  const tests = Array.isArray(planner?.details?.tests) ? planner.details.tests.filter((test) => nonempty(test?.file) && nonempty(test?.title)).map(({ file, title }) => ({ file, title })) : []
  const manifest = { schema_version: ADVISOR_CONFIG_VERSION, generated_at: new Date().toISOString(), task: basename(dirname(laneTaskDir)), run_started_at: anchor, criteria, tests, cell }
  if (Buffer.byteLength(JSON.stringify(manifest)) > READ_CAP_BYTES) {
    // Match the reader's bounds first; JSON escaping can still expand the result beyond its read cap.
    manifest.criteria = criteria.slice(0, 32).map((item) => boundText(item, 512))
    manifest.tests = tests.slice(0, 32).map(({ file, title }) => ({ file: boundText(file, 256), title: boundText(title, 256) }))
    while (Buffer.byteLength(JSON.stringify(manifest)) > READ_CAP_BYTES && (manifest.criteria.length || manifest.tests.length)) {
      if (manifest.criteria.length) manifest.criteria.pop()
      else manifest.tests.pop()
    }
  }
  const target = join(laneTaskDir, ADVISOR_MANIFEST_FILE)
  try {
    ;(deps.writeFileSync ?? writeFileSync)(`${target}.tmp`, JSON.stringify(manifest))
    ;(deps.renameSync ?? renameSync)(`${target}.tmp`, target)
    const written = JSON.parse(read(target, 'utf8'))
    if (written?.run_started_at !== anchor || written.cell?.model !== cell.model) throw new Error('the manifest read back differs from the one written')
  } catch (error) { refusal(`the advisor manifest could not be written: ${error.message}`) }
  if (role !== 'planner' && advisorContext({ taskDir: laneTaskDir, env: { CREW_TASK_DIR: laneTaskDir } }).scope_source === 'absent') refusal(`the advisor cannot read the lane's planner return`)
}

export async function runAcpSeat(input) {
  if (!input.outwardCheck && !input.signal) return runSeat(input)
  let teardown = 'not-started'
  const mark = (value) => Object.assign(value, { teardown })
  try { return mark({ ...await runSeat(input, (outcome) => { teardown = outcome }) }) } catch (error) {
    if (!error || typeof error !== 'object' || !Object.isExtensible(error)) {
      error = Object.assign(new Error(String(error?.message ?? error), { cause: error }), error)
    }
    throw mark(error)
  }
}

async function runSeat({ definition, cwd, taskDir, briefPath, planPath, prompt, sessionFile, turnId, briefText, returnPath, partialReturnEligible, signal, binaries = {}, deps = {} }, onTeardown) {
  signal?.throwIfAborted()
  if (!definition || typeof definition !== 'object') throw new Error('definition must be an object')
  if (!['claude', 'pi', 'muse'].includes(definition.agent)) throw new Error(`unsupported agent: ${definition.agent}`)
  if (!nonempty(cwd)) throw new Error('cwd must be a nonempty string')
  if (!nonempty(sessionFile)) throw new Error('sessionFile must be a nonempty string')
  if (typeof prompt !== 'string') throw new Error('prompt must be a string')
  if (typeof definition.model !== 'string' || !MODEL.test(definition.model)) throw new Error(`model must be provider/id, got ${JSON.stringify(definition.model)}`)
  if (!EFFORTS.includes(definition.effort)) throw new Error(`effort must be one of ${EFFORTS.join(', ')}, got ${JSON.stringify(definition.effort)}`)
  if (definition.role !== undefined && !AGENT_ROLES.includes(definition.role)) throw new Error(`unknown role ${JSON.stringify(definition.role)}`)
  const role = definition.role ?? ROLE
  const waitS = definition.wait_s === undefined ? DEFAULT_WAIT_S : definition.wait_s
  if (!Number.isSafeInteger(waitS) || waitS <= 0) throw new Error(`wait_s must be a positive safe integer, got ${JSON.stringify(definition.wait_s)}`)
  const writes = WRITES.includes(definition.writes) ? definition.writes : 'none'
  const workdir = resolve(cwd)
  const recordTo = resolve(sessionFile)
  const model = definition.model.slice(definition.model.indexOf('/') + 1)
  const piModel = definition.agent === 'pi' ? piAdapter.modelString({ provider: definition.model.split('/')[0], id: model }) : definition.model
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Number(process.hrtime.bigint()) / 1e6)
  const wait = deps.wait ?? deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const isClaude = definition.agent === 'claude'
  const issuedReturn = isClaude && typeof returnPath === 'string' && isAbsolute(returnPath) ? returnPath : undefined
  const claudeWarning = Boolean(issuedReturn) && role === 'builder' && partialReturnEligible === true
  const isPi = definition.agent === 'pi'
  const isMuse = definition.agent === 'muse'
  if (isMuse && !definition.model.startsWith('meta/')) throw new Error(`muse requires a meta model, got ${definition.model}`)
  let deny = isClaude && writes === 'task-dir' ? 'Edit,NotebookEdit' : ''
  const claudeAcp = isClaude ? resolveBinary('claude ACP', binaries.claudeAcp, 'claude-agent-acp', env) : null
  const claude = isClaude ? resolveBinary('claude', binaries.claude, 'claude', env) : null
  const pi = isPi ? resolveBinary('pi', binaries.pi, 'pi', env) : null
  const muse = isMuse ? resolveBinary('muse', binaries.muse, 'muse', env) : null
  const { grants, tools, contextArms, advisorCell, piBinary, piAgentConfig, before } = preflightSeatGrants(definition, { cwd: workdir, binaries, deps })
  // fff replaces native search; pi reads Glob and Grep as find and grep.
  if (grants.mcp_servers.some((server) => server.name === 'fff')) deny = [deny, 'Glob,Grep'].filter(Boolean).join(',')

  const append = deps.appendFileSync ?? appendFileSync
  const real = deps.realpathSync ?? realpathSync
  const laneTaskDir = nonempty(taskDir) ? resolve(taskDir) : null
  const nodeBin = resolveNodeBinary(deps.execPath ?? process.execPath, env, laneTaskDir ? journalPathOf(laneTaskDir) : null)
  const readgate = isMuse && grants.readgate ? createReadGate({ cwd: workdir, taskDir: laneTaskDir, env: { ...env, CREW_FFF: grants.mcp_servers.some((server) => server.name === 'fff') ? '1' : '0' }, recordFailure: (row) => {
    if (laneTaskDir) append(journalPathOf(laneTaskDir), `${JSON.stringify({ at: Date.now(), ...row })}\n`)
  } }) : null
  if (contextArms.length) laneContext({ arms: contextArms, role, laneTaskDir, workdir, cell: advisorCell, deps, requirePlan: grants.skeletonread })
  const workRoot = canonicalRoot(workdir, real)
  const taskRoot = laneTaskDir ? canonicalRoot(laneTaskDir, real) : null
  // Refuse edit, write and delete requests under <taskDir>/lean; repo Bash is not confined.
  // crew/lean.mjs protects records with the relayed in-memory copy and lean/ fingerprint.
  // Case is folded because the default macOS volume resolves LEAN and Lean to the same directory.
  const leanRoot = taskRoot ? canonicalWritePath(join(taskRoot, 'lean'), taskRoot, real) : null
  const journal = taskRoot ? canonicalWritePath(journalPathOf(taskRoot), taskRoot, real) : null

  function record(row) {
    try {
      append(recordTo, `${JSON.stringify(row)}\n`, 'utf8')
    } catch { /* session recording never changes the turn */ }
  }
  const advisorNotes = []
  const nudge = isMuse && grants.subagent && grants.agents.length ? createScoutNudge({ env: { ...env, CREW_ROLE: role, CREW_TASK_DIR: laneTaskDir }, send: (message) => advisorNotes.push(message.content) }) : null
  const resolveConsultPi = () => { try { return { command: resolveBinary('pi', binaries.pi, 'pi', env) } } catch { return { error: 'pi binary unresolved' } } }
  const advisor = isMuse && grants.advisor ? createAdvisor({ env: { ...env, CREW_ROLE: role, CREW_TASK_DIR: laneTaskDir }, deps: { ...deps.advisorDeps, cwd: workdir, resolveBinary: resolveConsultPi, send: (message) => advisorNotes.push(message.content) } }) : null
  const museHooks = isMuse ? museToolHooks({ nudge, advisor, cwd: workdir }) : null
  let promptActive = false, usagePartial = null
  const recordUpdate = (payload) => {
    try {
      const update = payload.update
      if (promptActive && update?.sessionUpdate === 'usage_update') {
        const tokens = Object.fromEntries(['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'totalTokens'].filter((key) => Number.isFinite(update.usage?.[key])).map((key) => [key, update.usage[key]]))
        if (Object.keys(tokens).length) usagePartial = { kind: 'tokens', ...tokens }
        else if (Number.isFinite(update.used)) {
          const cost = update.cost
          usagePartial = { kind: 'context', used: update.used, ...(Number.isFinite(cost?.amount) && typeof cost.currency === 'string' ? { cost: { amount: cost.amount, currency: cost.currency } } : {}) }
        }
      }
      museHooks?.onUpdate(update)
      // Wall-clock receipt time is recording evidence; the runner's `now` is monotonic.
      record({ sessionId: payload.sessionId, update, at: (deps.recordNow ?? Date.now)() })
    } catch { /* recording cannot change the turn */ }
  }
  function recordPermission(decision) {
    const { sessionId, toolCall, options, optionId } = decision
    record({
      kind: 'permission', role, writes, sessionId: sessionId ?? null, tool_call_id: toolCall?.toolCallId ?? null,
      tool: toolCall?.kind ?? null, title: toolCall?.title ?? null, option: optionId ?? null,
      option_kind: options.find((o) => o?.optionId === optionId)?.kind ?? null,
    })
  }

  let seatPid = null
  let permissionTool = null
  // The effective definition's writes are the only authority; anything the rules do not name is refused.
  function seatPermission(toolCall) {
    if (readgate && (toolCall?.kind === 'execute' || toolCall?.kind === 'read')) {
      try {
        const input = toolCall.rawInput
        const isRead = toolCall.kind === 'read'
        const path = input?.path ?? input?.file_path
        if (isRead ? nonempty(path) : nonempty(input?.command)) {
          const event = { toolName: isRead ? 'read' : 'bash', input: isRead ? { ...input, path } : input, toolCallId: toolCall.toolCallId }
          const result = readgate.onToolCall(event, { cwd: workdir })
          if (result?.block) return false
          if (isRead) return true
        }
      } catch (error) {
        if (toolCall?.kind === 'read') {
          try { if (laneTaskDir) append(journalPathOf(laneTaskDir), `${JSON.stringify({ at: Date.now(), read_gate_failure: { reason: String(error), tool: 'read', target: '' } })}\n`) } catch { /* journaling cannot block the read */ }
          return true
        }
      }
    }
    if (toolCall?.kind === 'execute') {
      if (!nonempty(toolCall.rawInput?.command)) return false
      const result = writes !== 'repo'
        ? readOnlyCommandResult(toolCall.rawInput.command, { seatRoot: workdir })
        : signalCommandResult(toolCall.rawInput.command, { root: seatPid, processTable: deps.processTable, refuseNested: true })
      // ACP rejection has no reason field; Muse receives it in the next prompt.
      if (isMuse && !result.allowed) advisorNotes.push(result.reason)
      return result.allowed
    }
    if (!['edit', 'write', 'delete'].includes(toolCall?.kind)) return false
    if (writes === 'none') return false
    const named = [toolCall.rawInput?.path, toolCall.rawInput?.file_path].filter((value) => value !== undefined)
    if (named.length === 0 || !named.every((value) => value === named[0]) || !nonempty(named[0])) return false
    const target = canonicalWritePath(named[0], workRoot, real)
    return writeDecision({ writes, role, roots: { workRoot, taskRoot, leanRoot, journal } }, target)
  }
  const decide = permissionHandler({ permit: seatPermission })
  function onPermission({ sessionId, toolCall, options }) {
    let optionId = null
    try {
      if (museHooks?.toolCalls.has(toolCall?.toolCallId)) {
        toolCall = { ...museHooks.toolCalls.get(toolCall.toolCallId), ...Object.fromEntries(Object.entries(toolCall).filter(([, value]) => value !== undefined)) }
      }
    } catch { /* leave the request unchanged */ }
    // The client's synchronous reply callback uses the same resolved kind as the decision.
    permissionTool = toolCall?.kind
    try { optionId = decide({ toolCall, options }) } catch { /* an undecidable request is cancelled */ }
    recordPermission({ sessionId, toolCall, options, optionId })
    return optionId
  }
  try { mkdirSync(dirname(recordTo), { recursive: true }) } catch { /* the first append reports nothing either */ }

  // A lean seat's runtime sits beside its lane's task dir, so a glob over another lane's runtimes cannot reach it.
  const runtimeRoot = deps.runtimeRoot ?? (laneTaskDir ? join(dirname(laneTaskDir), 'seat-runtime') : tmpdir())
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 })
  const runtime = mkdtempSync(join(runtimeRoot, 'acp-seat-'))
  let client = null
  let started = false
  let closed = null
  let budget, permissionWatch = null
  const credit = (value) => {
    budget?.stop()
    const fields = budget?.fields() ?? {}
    if (!Object.keys(fields).length) return value
    if (value && typeof value === 'object' && Object.isExtensible(value)) return Object.assign(value, fields)
    return Object.assign(value instanceof Error || !value || typeof value !== 'object' ? new Error(String(value?.message ?? value), { cause: value }) : {}, value, fields)
  }
  try {
    const promptFile = join(runtime, 'system.md')
    writeFileSync(promptFile, '')
    const writableDirs = writes === 'none' || !laneTaskDir ? [] : [laneTaskDir]
    // taskDir stays the per-seat runtime, where materialised resources live; the lane's task dir reaches the seat through its environment.
    const spec = {
      role, cwd: workdir, effort: definition.effort, promptFile, taskDir: runtime, grants, tools, deny, writableDirs, nodeBin,
      env: {
        ...(laneTaskDir ? { CREW_ROLE: role, CREW_TASK_DIR: laneTaskDir } : { CREW_ROLE: role }),
        CREW_SCOUT_TURN_ID: laneTaskDir && turnId ? turnId : '',
        CREW_PARENT_RECORDING: basename(recordTo),
        // Launch-authoritative: an inherited value never decides whether the seat's refusals carry a reason.
        CREW_READ_ONLY: writes === 'repo' ? '0' : '1', CREW_READ_ONLY_ROOT: workdir, CREW_READ_ONLY_NODE: nodeBin, CREW_READ_ONLY_HOOK: READ_ONLY_HOOK,
      },
    }
    let launch, bashGuidance = ''
    if (isClaude) {
      claudeAdapter.writeSeatSkills({ taskDir: runtime, role, grants }, deps.skillDeps ?? {})
      if (grants.readgate) {
        spec.readgateState = join(runtime, 'readgate.jsonl')
        writeFileSync(spec.readgateState, '', { flag: 'wx', mode: 0o600 })
        if (role === 'builder' && typeof briefText === 'string') {
          spec.briefPath = join(runtime, 'brief.md')
          writeFileSync(spec.briefPath, briefText, { mode: 0o600 })
          if (nonempty(planPath)) spec.planPath = resolve(laneTaskDir ?? workdir, planPath)
        }
      }
      launch = claudeAdapter.acpLaunch({ ...spec, bin: claudeAcp, claudeBin: claude, model, waitS, returnPath: issuedReturn, journal, warn: claudeWarning })
      launch.sessionParams._meta.systemPrompt = LEAN_CLAUDE_SYSTEM_PROMPT
      const options = launch.sessionParams._meta.claudeCode.options
      // The target checkout's permissions.allow would approve calls before they reach onPermission.
      // An explicit empty list overrides the SDK defaults; the usage settings and plugins stay.
      options.settingSources = []
      // Ask before file changes even for repo seats; their Bash calls still use the hook.
      launch.mode = 'default'
      const toolName = (tool) => tool.split('(')[0].trim()
      options.allowedTools = options.allowedTools.filter((tool) => {
        const name = toolName(tool)
        return !UNASKED_WRITES.includes(name) && (name !== 'Bash' || writes === 'repo')
      })
      if (writes !== 'repo' && options.tools.some((tool) => toolName(tool) === 'Bash')) bashGuidance = `\n\n${READ_ONLY_BASH_NOTE}`
    } else if (isPi) {
      if (piAgentConfig) writePiAgentDir({ agentDir: piAdapter.piSeatAgentDir({ taskDir: runtime, role }), grants, config: piAgentConfig, role })
      launch = piAdapter.acpLaunch({
        ...spec, bin: pi, model: piModel,
        env: {
          ...spec.env, CREW_ACP_WAIT_S: String(waitS), CREW_ACP_PARTIAL_RETURN_ELIGIBLE: partialReturnEligible === true ? '1' : '0',
          // Override inherited paths even when this seat has none.
          CREW_PI_BUILDER_BRIEF_PATH: role === 'builder' ? briefPath : undefined,
          CREW_PI_BUILDER_PLAN_PATH: role === 'builder' ? planPath : undefined,
        },
      })
    } else {
      museAdapter.writeSeatSkills({ taskDir: runtime, grants })
      launch = museAdapter.acpLaunch({ ...spec, bin: muse, model, writes, piBinary })
    }
    const sinkKinds = [...ACP_UPDATE_KINDS, 'unknown']
    const clientDeps = {
      seatCommandRoot: runtime,
      ...(laneTaskDir ? { log: (row) => append(journalPathOf(laneTaskDir), `${JSON.stringify(row)}\n`) } : {}),
      ...deps.clientDeps,
    }
    client = (deps.clientFactory ?? acpClient)({
      launch, dir: join(runtime, 'acp'), cwd: workdir, role, onPermission, reapDescendants: isClaude,
      onActivity({ at, permission }) {
        permissionWatch = promptActive && permission?.kind === 'allow_once' && permissionTool === 'edit'
          ? { at, remaining: budget.remaining() } : null
      },
      sinks: Object.fromEntries(sinkKinds.map((kind) => [kind, recordUpdate])),
      deps: clientDeps,
    })
    seatPid = client.start()?.pid ?? null
    started = true
    client.initialize()
    client.newSession(launch.sessionParams)
    if (launch.mode) client.setMode(launch.mode)
    const waitMs = waitS * 1000
    budget = sampledBudget(waitMs, { ...deps, now })
    // ACP's selected rejection carries only an option ID, so give the redirects before the turn.
    const guidance = (grants.readgate ? `\n\nReadgate is active: whole-file reads and cat/head/tail of large files are refused; use a ranged read instead.${grants.mcp_servers.some((server) => server.name === 'fff') ? ' Direct grep/rg/find/fd searches are refused; use mcp__fff__grep or mcp__fff__find_files instead.' : ''}` : '') + (isMuse && writes === 'repo' ? `\n\nSignal gate: rejected process signalling means ${SIGNAL_REFUSAL}` : '')
    const extras = [grants.skeletonread && 'mcp__crew-extras__retrieve', grants.skeletonread && 'mcp__crew-extras__skeleton', grants.subagent && 'mcp__crew-extras__agent'].filter(Boolean)
    const extraGuidance = (extras.length ? `\n\nGranted tools: ${extras.join(', ')}.` : '') + (grants.skeletonread ? ' A whole read of a large in-scope source file is refused; call mcp__crew-extras__skeleton with its path for the indexed signatures and plan citations, then mcp__crew-extras__retrieve for a range or symbol.' : '') + (isClaude && grants.agents.length ? '\n\nThe Agent tool spawns only subagent_type: "scout"; other types are refused.' : '')
    // Muse writes without asking, so a return the advisor blocked is already on disk, however it was written. A
    // blocked turn records the returns this run wrote; after the follow-up turn, any still byte-identical is removed.
    const returnName = new RegExp('^' + role + '-\\d+\\.json$')
    // An unreadable return hashes to null: it is never removed, and a return unreadable at the start is never new.
    const returnHashes = () => {
      const hashes = new Map()
      let names = []
      try { names = laneTaskDir ? readdirSync(laneTaskDir) : [] } catch { /* no returns to judge */ }
      for (const name of names.filter((entry) => returnName.test(entry))) {
        let hash = null
        try { hash = createHash('sha256').update(readFileSync(join(laneTaskDir, name))).digest('hex') } catch { /* stays null */ }
        hashes.set(join(laneTaskDir, name), hash)
      }
      return hashes
    }
    const priorReturns = returnHashes()
    signal?.throwIfAborted()
    let blockedReturns = null
    promptActive = true
    usagePartial = null
    let promptId = client.beginPrompt([{ type: 'text', text: prompt + guidance + extraGuidance + bashGuidance }])
    const finishTurn = async (turn) => {
      permissionWatch = null
      if (blockedReturns) {
        for (const [path, hash] of returnHashes()) if (hash !== null && blockedReturns.get(path) === hash) try { rmSync(path, { force: true }) } catch { /* the block was still delivered */ }
        blockedReturns = null
      }
      // A refused or cancelled turn is terminal: queued advice never turns it into another prompt.
      const terminal = turn.refusal != null || turn.stopReason !== 'end_turn'
      if (advisor && !terminal) {
        let stopTimer
        const settled = await Promise.race([
          (async () => {
            const verdicts = await Promise.all(museHooks.advised.values())
            await advisor.settled()
            return verdicts
          })().catch(() => []),
          new Promise((resolve) => { stopTimer = budget.watch(() => resolve(null)) }),
        ])
        stopTimer()
        if (settled === null || budget.remaining() <= 0) advisorNotes.length = 0
        else {
          museHooks.advised.clear()
          const blocks = settled.filter((verdict) => verdict?.block && nonempty(verdict.reason))
          for (const verdict of blocks) advisorNotes.push(verdict.reason)
          if (isMuse && blocks.length) blockedReturns = new Map([...returnHashes()].filter(([path, hash]) => hash !== null && (!priorReturns.has(path) || (priorReturns.get(path) !== null && priorReturns.get(path) !== hash))))
        }
      }
      if (advisorNotes.length && !terminal) {
        usagePartial = null
        promptId = client.beginPrompt([{ type: 'text', text: advisorNotes.splice(0).join('\n\n') }])
        return null
      }
      if (!turn.usage && (turn.refusal != null || !['end_turn', 'max_tokens', 'max_turn_requests'].includes(turn.stopReason)) && usagePartial) turn = { ...turn, usage_partial: usagePartial }
      return isMuse ? { ...turn, usage: null, usage_reason: 'usage-unavailable' } : turn
    }
    return await pollTurn({ client, budget, finishTurn })

    async function pollTurn({ client, budget, finishTurn }) {
      let stall = null
      let warningReady = claudeWarning ? join(runtime, 'warning-ready') : null
      while (!signal?.aborted) {
        const beforePoll = budget.remaining()
        if (!(beforePoll > 0)) break
        // Nothing can repair a lost runtime, and the stream it held would stay silent until the deadline.
        try { (deps.statSync ?? statSync)(runtime) } catch (error) {
          if (error.code !== 'ENOENT') throw error
          throw Object.assign(new Error(`${role} runtime ${runtime} disappeared mid-turn (acp-seat-runtime-missing)`), { reason: 'acp-seat-runtime-missing' })
        }
        // The hook runs in another process; publish readiness from the same sample that guards the cut.
        if (warningReady && waitMs - beforePoll >= waitMs * WAIT_WARNING_FRACTION) {
          try { writeFileSync(warningReady, '', { flag: 'wx', mode: 0o600 }) } catch { /* warning state is best effort */ }
          warningReady = null
        }
        const turn = client.pollPrompt(promptId)
        if (turn) {
          const finished = await finishTurn(turn)
          if (finished) return credit(finished)
          continue
        }
        const remaining = budget.remaining()
        if (remaining <= 0) break
        // A seat that died with no answer would otherwise hold the turn until its deadline.
        if (client.hasExitMarker?.()) {
          // The answer may have settled between the empty poll and the marker.
          const exitedTurn = client.pollPrompt(promptId)
          if (exitedTurn) {
            const finished = await finishTurn(exitedTurn)
            if (finished) return credit(finished)
            continue
          }
          throw Object.assign(new Error(`${role} exited before answering (acp-seat-closed)`), { reason: 'acp-seat-closed' })
        }
        if (permissionWatch && permissionWatch.remaining - remaining >= EDIT_PERMISSION_STALL_MS) {
          stall = { role, tool: 'edit', permission_at: permissionWatch.at, silence_s: (permissionWatch.remaining - remaining) / 1000 }
          try { clientDeps.log?.({ at: (deps.recordNow ?? Date.now)(), acp_permission_stall: stall }) } catch { /* diagnostics never change the cut */ }
          break
        }
        await wait(budget.next())
      }
      // The cancel is a courtesy: its answer is never awaited, and a failed write cannot replace the cut.
      // A turn that settled too late is no longer pending, so the session-wide cancel stands in for the prompt's.
      try { client.cancelPrompt(promptId) || client.cancel() } catch { /* the cut stands */ }
      signal?.throwIfAborted()
      if (stall) throw Object.assign(new Error(`${role} produced no non-usage update for ${stall.silence_s}s after an edit permission grant (acp-permission-stall)`), { reason: 'acp-permission-stall' })
      throw Object.assign(new Error(`${role} produced no answer within ${waitS}s (acp-seat-deadline)`), { reason: 'acp-seat-deadline' })
    }
  } catch (error) {
    if (usagePartial) {
      if (!error || typeof error !== 'object' || !Object.isExtensible(error)) error = Object.assign(new Error(String(error?.message ?? error)), error)
      error.usage_partial = usagePartial
    }
    throw credit(error)
  } finally {
    promptActive = false
    budget?.stop()
    const fields = budget?.fields() ?? {}
    try { closed = client?.close() ?? null } catch { /* teardown never overwrites the turn */ }
    onTeardown?.(started || client?.spawned ? closed?.outcome === 'proven' ? 'proven' : 'unproven' : 'not-started')
    // An unproven teardown keeps the runtime: it holds the evidence the next owner reclaims by.
    if ((!started && !client?.spawned) || closed?.outcome === 'proven') { try { rmSync(runtime, { recursive: true, force: true }) } catch { /* best effort */ } }
    if (before !== null && (started || client?.spawned)) {
      let after = null
      try { after = (deps.repoState ?? gitRepoState)(workdir) } catch { /* an unreadable worktree fails closed */ }
      if (typeof after !== 'string' || after !== before) {
        const reason = typeof after !== 'string' ? 'acp-seat-repo-unmeasured' : 'acp-seat-wrote-repo'
        const paths = typeof after === 'string' ? `: ${after.split('\0').filter((field) => field && !before.split('\0').includes(field)).slice(0, 3).join(', ') || 'content changed'}` : ''
        throw Object.assign(new Error(`${role} worktree check failed${paths} (${reason})`), { reason }, fields)
      }
    }
  }
}
