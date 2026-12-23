import { readFileSync as fsReadFileSync, realpathSync, existsSync, cpSync, mkdirSync, statSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { journalPathOf } from '../pi/context-layout.mjs'
import { DEFAULT_WAIT_S } from '../lane-core.mjs'
import { resolveNodeBinary } from '../acp/resolve-binary.mjs'
import { refuse } from '../acp/refusal.mjs'
import { copySeatSkill, preflightSeatSkills, skillDirName } from './seat-skills.mjs'
import { hookDeny, invokedDirectly, isInside, readHookInput } from '../../hooks/hook-helpers.mjs'

const require = createRequire(import.meta.url)
let sharedFffSearchProgram

export const CLAUDE_SEAT_SETTINGS = fileURLToPath(new URL('./claude-seat.settings.json', import.meta.url))

const NO_GRANTS = Object.freeze({ tools: [], extensions: [], agents: [], skills: [], advisor: false, mcp_servers: [] })
const FFF_MCP_NAME = 'fff'
export const FFF_HOOK_PATH = fileURLToPath(import.meta.url)
const SCOUT_DEFINITION = fileURLToPath(new URL('./claude-scout.json', import.meta.url))
const READGATE_HOOK_PATH = fileURLToPath(new URL('./claude-readgate.mjs', import.meta.url))
const TURN_HOOK_PATH = fileURLToPath(new URL('./claude-turn-hooks.mjs', import.meta.url))

function hasFffGrant(grants = NO_GRANTS) {
  return Array.isArray(grants?.mcp_servers) && grants.mcp_servers.some((server) => (
    server?.name === FFF_MCP_NAME
  ))
}

function fffEnvironment(grants, nodeBin) {
  return {
    CREW_FFF: hasFffGrant(grants) ? '1' : '0',
    CREW_FFF_NODE: hasFffGrant(grants) ? nodeBin : '',
    CREW_FFF_HOOK: hasFffGrant(grants) ? FFF_HOOK_PATH : '',
  }
}

function fffSearchProgramForClaude(command) {
  if (!sharedFffSearchProgram) {
    const readgate = require('../pi/extensions/readgate.ts')
    if (typeof readgate?.fffSearchProgram !== 'function') throw new Error('fff search classifier is unavailable')
    sharedFffSearchProgram = readgate.fffSearchProgram
  }
  return sharedFffSearchProgram(command)
}

function hookInput(payload) {
  if (Buffer.isBuffer(payload)) return payload.toString('utf8')
  return payload
}

export function fffHookDecision(payload, options = {}) {
  const input = typeof options === 'boolean' ? { granted: options } : (options && typeof options === 'object' ? options : {})
  let granted = input.granted
  if (granted === undefined) {
    try { granted = (input.env ?? process.env)?.CREW_FFF === '1' } catch { granted = false }
  }
  if (granted !== true) return undefined

  let value = hookInput(payload)
  if (typeof value === 'string') {
    if (!value.trim()) return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.')
    try { value = JSON.parse(value) } catch { return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.') }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.')
  }

  const hasToolName = Object.hasOwn(value, 'tool_name') || Object.hasOwn(value, 'toolName')
  const toolName = value.tool_name ?? value.toolName
  if (!hasToolName) return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.')
  if (toolName !== 'Bash') return undefined

  const toolInput = value.tool_input ?? value.toolInput ?? value.input
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput) || typeof toolInput.command !== 'string' || toolInput.command.trim() === '') {
    return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.')
  }
  let program
  try { program = fffSearchProgramForClaude(toolInput.command) } catch {
    return hookDeny('Refusing Bash: unable to verify the command for fff search enforcement.')
  }
  if (program === undefined) return undefined
  const replacement = program === 'grep' || program === 'rg' ? 'mcp__fff__grep' : 'mcp__fff__find_files'
  return hookDeny(`Refusing ${program}: use ${replacement} instead.`)
}

export function scoutHookDecision(payload, { env = process.env, writeFile = writeFileSync, appendFile = appendFileSync } = {}) {
  if (env.CREW_SCOUT !== '1') return undefined
  let value = hookInput(payload)
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = undefined }
  }
  const malformed = !value || typeof value !== 'object' || Array.isArray(value)
  if (!malformed && !['Agent', 'Task'].includes(value.tool_name ?? value.toolName)) return undefined
  const input = value?.tool_input ?? value?.toolInput
  let reason
  let outcome = 'refused'
  if (malformed || !input || typeof input !== 'object' || Array.isArray(input) || input.subagent_type !== 'scout') {
    reason = 'Refusing agent: scout is the only permitted subagent type.'
  } else if (typeof input.model === 'string' && input.model.trim()) {
    reason = 'Refusing scout: its model is fixed by its definition.'
  } else if (typeof input.isolation === 'string' && input.isolation.trim()) {
    reason = 'Refusing scout: isolation is not permitted.'
  } else {
    try {
      const { reserveSpawn, SPAWN_BUDGET_OUTCOME } = require('../pi/extensions/subagent.ts')
      const reservation = reserveSpawn({ taskDir: env.CREW_TASK_DIR, env, writeFile })
      reason = reservation.error
      outcome = reason ? SPAWN_BUDGET_OUTCOME : 'ok'
    } catch {
      reason = 'Refusing scout: unable to reserve the spawn budget.'
    }
  }
  try {
    if (env.CREW_TASK_DIR) {
      const { model } = JSON.parse(fsReadFileSync(SCOUT_DEFINITION, 'utf8'))
      appendFile(journalPathOf(env.CREW_TASK_DIR), `${JSON.stringify({
        at: Date.now(), subagent_usage: { spawn_id: value?.tool_use_id ?? randomUUID(), parent_role: env.CREW_ROLE, agent: 'scout', model, outcome,
          ...(env.CREW_PARENT_RECORDING ? { parent_recording: env.CREW_PARENT_RECORDING } : {}) },
        role: env.CREW_ROLE, usage: null, usage_reason: outcome === 'ok' ? 'sdk-reports-no-subagent-usage' : 'not-spawned',
      })}\n`)
    }
  } catch { /* journaling cannot change the decision */ }
  return reason ? hookDeny(reason) : undefined
}

function runHook() {
  let raw
  try { raw = readHookInput() } catch { raw = undefined }
  let payload = raw
  if (typeof raw === 'string') {
    try { payload = raw.trim() ? JSON.parse(raw) : undefined } catch { payload = undefined }
  }
  const decision = !payload || ['Agent', 'Task'].includes(payload.tool_name ?? payload.toolName)
    ? (scoutHookDecision(payload) ?? fffHookDecision(payload))
    : fffHookDecision(payload)
  if (decision !== undefined) process.stdout.write(`${JSON.stringify(decision)}\n`)
}

if (invokedDirectly(FFF_HOOK_PATH)) runHook()

function allowedTools(tools, grants = NO_GRANTS) {
  return [...new Set([...String(tools || '').split(','), ...(grants?.tools || [])].filter(Boolean))].join(',')
}

function deniedTools(deny, grants = NO_GRANTS) {
  const names = []
  const seen = new Set()
  for (const raw of String(deny || '').split(',')) {
    const name = raw.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  if ((grants?.mcp_servers?.length ?? 0) === 0) names.push('mcp__*')
  return [...new Set(names)].join(',')
}

function skillsPluginDir({ taskDir, role } = {}) {
  if (typeof taskDir !== 'string' || !isAbsolute(taskDir)) {
    throw new Error(`adapter-claude.skillsPluginDir: taskDir must be an ABSOLUTE path, got ${JSON.stringify(taskDir)}`)
  }
  if (typeof role !== 'string' || role.trim() === '') {
    throw new Error(`adapter-claude.skillsPluginDir: role must be non-blank, got ${JSON.stringify(role)}`)
  }
  return join(taskDir, 'claude-skills', role)
}

function seatSkillFiles({ taskDir, role, grants } = {}) {
  return (grants?.skills || []).map((source) => join(skillsPluginDir({ taskDir, role }), 'skills', skillDirName(source), 'SKILL.md'))
}

// Sol on #1426 reproduced three ways a materialisation can go wrong, all of them silent:
// a symlinked plugin parent wrote OUTSIDE the task dir (and deleted what was there), a
// granted path that is a DIRECTORY named SKILL.md passed every existence check and booted
// a seat whose skill the CLI would not load, and on a case-insensitive filesystem
// `Foo/SKILL.md` and `foo/SKILL.md` collapsed to one destination so the second silently
// replaced the first. Each is refused by name before anything is written.
const REAL = (path, deps) => {
  try { return (deps.realpathSync ?? realpathSync)(path) } catch { return null }
}

// The plugin root, and every parent of it that exists, must live inside the task dir: a
// symlink anywhere on that chain is an escape, and this function WRITES and REMOVES.
function assertInsideTaskDir(root, taskDir, deps) {
  const realTask = REAL(taskDir, deps) ?? taskDir
  let probe = root
  for (;;) {
    const real = REAL(probe, deps)
    if (real !== null) {
      if (!isInside(realTask, real, `${realTask}/`)) {
        throw refuse('grant-unsupported', `adapter-claude refuses to materialise skills at ${JSON.stringify(root)}: ${JSON.stringify(probe)} resolves to ${JSON.stringify(real)}, outside the task dir ${JSON.stringify(realTask)} — refusing to write outside the seat`)
      }
      return
    }
    const parent = dirname(probe)
    if (parent === probe) return
    probe = parent
  }
}

export function checkSeatSkills(grants, deps = {}) {
  return preflightSeatSkills([...(grants?.skills || [])], {
    stat: deps.statSync ?? statSync, sourcePath: String,
    unreadable: (source, error) => refuse('grant-unsupported', `adapter-claude cannot read granted skill ${JSON.stringify(source)} (${error?.message ?? error}) — refusing to boot a silently weaker seat`),
    invalid: (source) => refuse('grant-unsupported', `adapter-claude granted skill ${JSON.stringify(source)} is not a file — refusing to boot a seat whose skill the CLI will not load`),
    duplicate: (name, prior) => refuse('grant-unsupported', `adapter-claude cannot materialise duplicate skill name ${JSON.stringify(name)}: it collides with ${JSON.stringify(prior)}, which differs only in case on a case-insensitive filesystem — refusing to boot an ambiguous seat`),
  })
}

export function writeSeatSkills({ taskDir, role, grants } = {}, deps = {}) {
  const entries = checkSeatSkills(grants, deps)
  if (entries.length === 0) return
  const cp = deps.cpSync ?? cpSync
  const mkdir = deps.mkdirSync ?? mkdirSync
  const write = deps.writeFileSync ?? writeFileSync
  const rm = deps.rmSync ?? rmSync
  const root = skillsPluginDir({ taskDir, role })
  assertInsideTaskDir(root, taskDir, deps)
  rm(root, { recursive: true, force: true })
  mkdir(root, { recursive: true })
  for (const entry of entries) {
    const destDir = join(root, 'skills', entry.name)
    mkdir(destDir, { recursive: true })
    copySeatSkill(entry, destDir, cp)
  }
  mkdir(join(root, '.claude-plugin'), { recursive: true })
  write(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: `crew-skills-${role}`,
    version: '0.0.0',
    description: `Crew skills for the ${role} seat`,
    author: { name: 'crew' },
  }, null, 2))
}

function assertSkillsMaterialised({ taskDir, role, grants } = {}) {
  const skills = grants?.skills || []
  if (skills.length === 0) return
  for (const skillFile of seatSkillFiles({ taskDir, role, grants })) {
    if (!existsSync(skillFile)) {
      throw refuse('grant-unsupported', `adapter-claude skills not materialised at ${JSON.stringify(skillFile)} — refusing to boot a silently weaker seat`)
    }
  }
}

export function checkGrants(grants) {
  if ((grants?.extensions?.length ?? 0) > 0 || grants?.advisor === true) {
    throw refuse('grant-unsupported', `adapter-claude cannot express grants ${JSON.stringify({ extensions: grants.extensions, advisor: grants.advisor })} — refusing to boot a silently weaker seat`)
  }
  if (!grants?.agents?.length) return undefined
  const native = JSON.parse(fsReadFileSync(SCOUT_DEFINITION, 'utf8'))
  return Object.fromEntries(grants.agents.map(({ name, def }) => {
    if (name !== native.name) throw refuse('grant-unsupported', `adapter-claude has no native definition for ${JSON.stringify(name)}`)
    const { description, prompt } = JSON.parse(fsReadFileSync(def, 'utf8'))
    return [name, { description, prompt, tools: native.tools, disallowedTools: native.disallowedTools, model: native.model.split('/').at(-1) }]
  }))
}

export function acpLaunch(spec = {}) {
  const { bin, claudeBin, cwd, model, tools, deny, effort, promptFile, role, taskDir, grants = NO_GRANTS, env = {}, waitS = DEFAULT_WAIT_S, returnPath, journal, warn } = spec
  const bashTimeoutMs = `${waitS}000`
  const agents = checkGrants(grants)
  assertSkillsMaterialised({ role, taskDir, grants })
  if (typeof bin !== 'string' || !bin || !isAbsolute(bin)) {
    throw new Error(`adapter-claude.acpLaunch: bin must be a nonempty ABSOLUTE ACP path, got ${JSON.stringify(bin)}`)
  }
  if (!claudeBin || !isAbsolute(claudeBin)) {
    throw new Error(`adapter-claude.acpLaunch: claudeBin must be an ABSOLUTE frozen worker path, got ${JSON.stringify(claudeBin)}`)
  }
  const readgate = grants?.readgate === true
  if (readgate && (typeof spec.readgateState !== 'string' || !isAbsolute(spec.readgateState))) {
    throw refuse('grant-unsupported', 'adapter-claude readgate requires an absolute seat state path')
  }
  const nodeBin = spec.nodeBin ?? (agents || readgate || hasFffGrant(grants) ? resolveNodeBinary(process.execPath, { ...process.env, ...env }) : undefined)
  const hasSkills = (grants?.skills?.length ?? 0) > 0
  const hasMcpServers = (grants?.mcp_servers?.length ?? 0) > 0
  const mcpServers = {}
  for (const server of grants?.mcp_servers || []) {
    if (server.command !== null) {
      mcpServers[server.name] = { command: server.command.bin, args: [...server.command.args] }
    } else {
      mcpServers[server.name] = { type: 'http', url: server.url }
    }
  }
  const acpAllowedTools = [...new Set([
    ...allowedTools(tools, grants).split(',').filter(Boolean),
    ...(hasFffGrant(grants) ? ['mcp__fff__find_files', 'mcp__fff__grep', 'mcp__fff__multi_grep'] : []),
    ...(agents ? ['Agent'] : []),
  ])]
  const acpTools = hasSkills ? [...acpAllowedTools.filter((tool) => tool !== 'Skill'), 'Skill'] : acpAllowedTools
  const plugins = [
    ...(hasSkills ? [{ type: 'local', path: skillsPluginDir({ taskDir, role }) }] : []),
  ]
  return {
    bin,
    args: [],
    env: { ...env, CLAUDE_CODE_EXECUTABLE: claudeBin, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...fffEnvironment(grants, nodeBin), CREW_SCOUT: agents ? '1' : '0', ...(agents ? { CREW_SCOUT_NODE: nodeBin, CREW_SCOUT_HOOK: FFF_HOOK_PATH } : {}),
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: bashTimeoutMs, BASH_MAX_TIMEOUT_MS: bashTimeoutMs,
      CREW_CLAUDE_TURN_RETURN: returnPath ?? '',
      CREW_CLAUDE_TURN_STATE: returnPath ? taskDir : '',
      CREW_CLAUDE_TURN_JOURNAL: returnPath ? journal ?? '' : '',
      CREW_CLAUDE_TURN_NODE: returnPath ? nodeBin : '',
      CREW_CLAUDE_TURN_HOOK: returnPath ? TURN_HOOK_PATH : '',
      CREW_CLAUDE_TURN_WARN: returnPath && warn === true ? '1' : '0',
      // A launch env value of undefined removes an inherited key at spawn.
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: role === 'builder' ? '233000' : undefined,
      CREW_READGATE_STATE: readgate ? spec.readgateState : '',
      ...(readgate ? { CREW_READGATE_NODE: nodeBin, CREW_READGATE_HOOK: READGATE_HOOK_PATH,
        CREW_TASK_DIR: env.CREW_TASK_DIR ?? '', CREW_READGATE_BRIEF: spec.briefPath ?? '', CREW_READGATE_PLAN: spec.planPath ?? '' } : {}),
    },
    mode: 'default',
    sessionParams: {
      cwd,
      mcpServers: [],
      _meta: { claudeCode: { options: {
        model,
        settingSources: ['project'], settings: CLAUDE_SEAT_SETTINGS,
        ...(hasMcpServers ? { mcpServers } : {}),
        ...(agents ? { agents } : {}),
        strictMcpConfig: true,
        allowedTools: acpTools,
        tools: acpTools,
        ...(plugins.length > 0 ? { plugins } : {}),
        disallowedTools: deniedTools(deny, grants).split(',').filter(Boolean),
        additionalDirectories: spec.writableDirs,
        extraArgs: { ...(effort ? { effort } : {}), 'append-system-prompt-file': promptFile },
      } } },
    },
  }
}
