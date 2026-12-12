// The crew's first-party pi subagent extension: one `agent` tool that spawns a
// read-only pi child from a register-granted agent definition, blocks on it, and
// returns schema-validated findings plus a complete-or-absent pi Usage.
//
// Why .ts: pi loads extensions through jiti (dist/core/extensions/loader.js:14,
// :358, :368), so no build step exists. Node imports this file directly via
// unflagged type stripping, which means it MUST stay erasable-syntax-only:
// annotations, `interface`, `type`, `as`, `satisfies` — never `enum`, never
// `namespace`, never parameter properties.
//
// Why zero-dep: pi is not a dependency of this checkout, so pi's types are
// declared locally instead of imported. This file and its first-party helpers
// must load without installing pi or any other package.
//
// Re-authored from the bundled subagent example in
// @earendil-works/pi-coding-agent 0.84.2 (examples/extensions/subagent).
// pi is MIT-licensed (package.json "license": "MIT", "author": "Mario Zechner",
// upstream github.com/earendil-works/pi), but its npm tarball ships NO licence
// file: the package.json `files` allowlist is ["dist","docs","examples",
// "containerization.md","CHANGELOG.md","npm-shrinkwrap.json"] and there is no
// LICENSE, COPYING or NOTICE anywhere in the installed package. A notice that
// pointed at that file would point at nothing, so the licence is vendored HERE,
// in full:
//
//   MIT License
//
//   Copyright (c) 2025 Mario Zechner
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// Nothing here is a copy: the tool surface, the schema validation, the
// register-sourced allowlist, the depth guard, the complete-or-absent usage
// record and the journal row are this repo's own.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync as nodeExists, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// adapter-pi is first-party and imports only builtins and the binary resolver.
// The granting seat is a pi seat, so adapter-pi is its adapter.
import { modelString } from '../../adapters/adapter-pi.mjs'
import { resolveNodeBinary } from '../../acp/resolve-binary.mjs'
import { journalPathOf, spawnCountPathOf } from '../context-layout.mjs'
import { runPiChild, STREAM_CAP_BYTES } from '../pi-child.mjs'
import { byteLength, utf8Prefix } from '../text-bounds.mjs'

export { STREAM_CAP_BYTES }
export { carriesOwnSpend, completePiUsage, createStreamReducer } from '../pi-child.mjs'

const AGENT_TOOL_NAME = 'agent'
export const AGENTS_ENV = 'CREW_PI_AGENTS'
export const DEPTH_ENV = 'CREW_PI_SUBAGENT_DEPTH'

// The child's enforced boundary. --exclude-tools beats --tools on pi's filter,
// so this is the real read-only line; the definition's `tools` is an activator.
const SUBAGENT_DENY = ['edit', 'write', 'bash']

// A plain JSON Schema object: pi takes an explicit non-TypeBox branch when the
// schema carries no Symbol.for('TypeBox.Kind')
// (@earendil-works/pi-ai/dist/utils/validation.js:285-286), so no typebox
// import is needed.
//
// PERMISSIVE BY DESIGN, and that is load-bearing rather than lazy. pi validates
// tool arguments BEFORE execute() and, when validation fails, throws a message
// that embeds `JSON.stringify(toolCall.arguments, null, 2)` verbatim and
// unbounded (validation.js:302-307); agent-loop.js:445-450 turns that message
// into the tool RESULT the model reads, and the session file persists it.
// execute() is never reached, so nothing written here can bound it. A TIGHTER
// schema therefore makes refusals LESS payload-free, not more: a missing key, an
// extra key and a wrong type all divert into pi's unbounded echo instead of our
// bounded, payload-free refusal. Measured both ways in
// evidence/schema-permissive.out — and the tight schema also silently COERCED
// (`agent: 12` arrived as `"12"`), which is a second reason to type-check below.
// Every constraint therefore lives in execute(), and the properties carry
// descriptions only: a `type` here is a constraint that can fail.
//
// This is NOT a claim that a refusal is payload-free end to end. pi also emits
// the raw arguments to the terminal on every call, before validation and before
// execute (@earendil-works/pi-agent-core/dist/agent-loop.js:335-340), and we
// cannot bound that. What is bounded is everything THIS tool returns.
export const AGENT_PARAMS = {
  type: 'object',
  additionalProperties: true,
  properties: {
    agent: { description: 'The name of an agent granted to this seat by the crew capability register.' },
    task: { description: 'The one narrow question the scout must answer.' },
  },
}

// The ONE constraint that earns its place on the parameters schema: the
// granted NAMES, so a model reading only the tool definition can make a valid
// call first time instead of guessing and being refused (#435). Derived from
// AGENT_PARAMS by spread rather than restated, so the permissive envelope
// above cannot drift: `additionalProperties` stays true, there is still no
// `required`, and `task` keeps carrying a description and nothing else. Those
// are the keys whose absence keeps pi's unbounded pre-execute argument echo
// (see AGENT_PARAMS) out of reach for a missing, extra or mistyped key; only a
// WRONG AGENT NAME now diverts there, and that name is the one thing this tool
// was already refusing on. Names are clamped with boundAgentName because the
// register is a file: a schema is no place for an unbounded string.
function agentParams(allowlist: any[] = []): any {
  const list = Array.isArray(allowlist) ? allowlist : []
  const names = [...new Set(list.map((one) => boundAgentName(String(one?.name))))]
  if (!names.length) return AGENT_PARAMS
  return {
    ...AGENT_PARAMS,
    properties: {
      ...AGENT_PARAMS.properties,
      agent: { ...AGENT_PARAMS.properties.agent, enum: names },
    },
  }
}

// pi's stated limits for content returned TO THE MODEL
// (dist/core/tools/truncate.js:10-11). They bound the result, nothing else.
export const OUTPUT_CAP_BYTES = 50 * 1024
export const OUTPUT_CAP_LINES = 2000

// A model-supplied agent name is an IDENTIFIER, not a payload. Clamped once at
// the top of execute so every downstream use — details.agent and the journal
// row — is bounded by construction rather than by remembering to bound it.
export const AGENT_NAME_CAP_BYTES = 128

// The child's deadline. Enforced by an injected timer that reuses the abort
// path's SIGTERM-then-SIGKILL escalation. node's own spawn `timeout` option is
// deliberately NOT used: measured, it emits close(null, 'SIGTERM') with no
// escalation and no distinguishing signal, so a child that ignores SIGTERM
// leaves execute pending forever (evidence/spawn-timeout.out).
export const CHILD_TIMEOUT_MS = 10 * 60 * 1000
const SCOUT_POLICY = {
  shell: false,
  unrefTimers: true,
  stringifyChunks: true,
  trimFrameWhitespace: true,
  stderrPrefixChars: 4096,
}

// The per-seat-turn budget bounds cost even when children fail immediately.
// The concurrency cap separately bounds how many Pi children run at once.
export const SUBAGENT_SPAWN_BUDGET = 24
const MAX_CONCURRENT_SCOUTS = 3

// The outcome a budget refusal carries in its subagent_usage row. Distinct from
// 'ok' and from 'refused' on purpose: a bound that is indistinguishable from a
// subagent that ran and failed is a bound nobody can tune.
export const SPAWN_BUDGET_OUTCOME = 'budget-refused'

// Reservations live beside the journal, in one directory per issued turn.
const SPAWN_SLOTS_DIR = 'subagent-spawns'

// Every code this validator can return, as a closed set. The refusal text is
// built from these and NOTHING else, which is what bounds it: a payload cannot
// lengthen the refusal, because the only strings that reach it come from here.
// Structural impossibility over an assertion (docs/conventions.md 2026-08-01).
export const FINDINGS_ERROR_CODES = Object.freeze([
  'payload-not-an-object', 'unknown-key', 'summary-invalid', 'findings-not-a-non-empty-array',
  'finding-not-an-object', 'finding-unknown-key', 'finding-claim-invalid',
  'finding-evidence-invalid', 'finding-confidence-invalid', 'gaps-invalid',
])

// Returns codes,
// never throws. DELIBERATELY payload-free and index-free, and deduped by the
// caller: a payload with 50k unknown keys, or an unknown key whose NAME is 50KB,
// must not be able to grow the model-visible refusal by one byte. Interpolating
// the offending key or value here is exactly how a schema-invalid child bypassed
// the result cap and echoed itself into the parent's context.
export function validateFindings(value: any): string[] {
  const errors: string[] = []
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['payload-not-an-object']
  for (const key of Object.keys(value)) {
    if (!['summary', 'findings', 'gaps'].includes(key)) errors.push('unknown-key')
  }
  if (typeof value.summary !== 'string' || value.summary.length < 1) errors.push('summary-invalid')
  if (!Array.isArray(value.findings) || value.findings.length < 1) {
    errors.push('findings-not-a-non-empty-array')
  } else {
    value.findings.forEach((item: any) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push('finding-not-an-object'); return }
      for (const key of Object.keys(item)) {
        if (!['claim', 'evidence', 'confidence'].includes(key)) errors.push('finding-unknown-key')
      }
      if (typeof item.claim !== 'string' || item.claim.length < 1) errors.push('finding-claim-invalid')
      if (!Array.isArray(item.evidence) || item.evidence.length < 1) {
        errors.push('finding-evidence-invalid')
      } else if (item.evidence.some((one: any) => typeof one !== 'string' || one.length < 1)) {
        errors.push('finding-evidence-invalid')
      }
      if (item.confidence !== 'verified' && item.confidence !== 'assumed') {
        errors.push('finding-confidence-invalid')
      }
    })
  }
  if (value.gaps !== undefined) {
    if (!Array.isArray(value.gaps) || value.gaps.some((one: any) => typeof one !== 'string')) errors.push('gaps-invalid')
  }
  return errors
}

export function extractFindings(text: string): any {
  const raw = String(text ?? '').trim()
  if (!raw) return { error: 'the child returned no text' }
  if (raw.startsWith('{')) {
    // V8's JSON.parse message embeds a snippet of the INPUT ("Unexpected token
    // 'Q', \"{\\\"a\\\":QQQ\"... is not valid JSON"), so it is payload-derived and
    // does not belong in model-visible text. The class alone is the diagnosis.
    try { return { value: JSON.parse(raw) } } catch { return { error: 'the child\'s JSON did not parse' } }
  }
  const fences = [...raw.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)]
  if (fences.length === 0) return { error: 'the child returned prose, not a findings payload' }
  if (fences.length > 1) return { error: `the child returned ${fences.length} json blocks; exactly one is required` }
  try { return { value: JSON.parse(fences[0][1]) } } catch { return { error: 'the child\'s fenced JSON did not parse' } }
}

// Only for an `agent` result that refused. pi splits the mechanisms: a returned
// value never sets the error flag, the tool_result patch does. The patch carries
// ONLY isError — the runner merges field-by-field and copies a handler field only
// when it is !== undefined (dist/core/extensions/runner.js:660-677), so our
// details and usage survive untouched.
export function toolResultPatch(event: any): any {
  if (!event || event.toolName !== AGENT_TOOL_NAME) return undefined
  if (!event.details || !event.details.refused) return undefined
  return { isError: true }
}

export function parseAgentAllowlist(raw: any): any[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  let parsed
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((one) => one && typeof one.name === 'string' && typeof one.def === 'string')
}

function resolveDefCell(cell: any, { resolveModel, path }: any): any {
  // MUTATION A6: recognising a bare string as something other than a string
  // collapses the named refusal into the generic shape error.
  if (typeof cell === 'string') {
    return { error: `expected a model cell {provider, id}, found a bare string ${JSON.stringify(cell)} — declare a cell, at ${path}` }
  }
  if (!cell || typeof cell !== 'object' || Array.isArray(cell)
    || typeof cell.provider !== 'string' || !cell.provider.trim()
    || typeof cell.id !== 'string' || !cell.id.trim()) {
    return { error: `expected a model cell {provider, id}, found ${JSON.stringify(cell)} — declare a cell, at ${path}` }
  }
  // MUTATION A1: resolving the cell at any id but its own runs the child at
  // model the definition never declared.
  // MUTATION A7: rewriting this text drops adapter-pi's own refusal.
  // MUTATION A8: returning no `error` here silently falls back to the parent
  // cell and SPAWNS — exactly the cost surprise #694 forbids.
  let resolved
  try { resolved = resolveModel({ provider: cell.provider, id: cell.id }) }
  catch (err: any) { return { error: `${err.message}, at ${path}` } }
  const effort = typeof cell.effort === 'string' && cell.effort.trim() ? cell.effort : undefined
  return { model: resolved, effort }
}

// The four refusal classes and the wording of grantsFor (crew/acp/grants.mjs),
// so the two validators cannot drift apart silently.
export function loadAgentDefinition(grant: any, deps: any = {}): any {
  const readFile = deps.readFile || readFileSync
  const path = String(grant?.def || '')
  let text
  try { text = readFile(path, 'utf8') } catch (err: any) {
    return { error: `expected a readable JSON definition, found unreadable (${err.message}), at ${path}` }
  }
  let definition
  try { definition = JSON.parse(text) } catch (err: any) {
    return { error: `expected parseable JSON, found unparseable (${err.message}), at ${path}` }
  }
  if (typeof definition?.name !== 'string' || definition.name !== grant.name) {
    return { error: `expected name ${JSON.stringify(grant.name)}, found name ${JSON.stringify(definition?.name)}, at ${path}` }
  }
  if (typeof definition.prompt !== 'string' || !definition.prompt.trim()) {
    return { error: `expected a non-empty prompt, found ${JSON.stringify(definition.prompt)}, at ${path}` }
  }
  const tools = Array.isArray(definition.tools) && definition.tools.length ? definition.tools.map(String) : ['read', 'grep', 'find', 'ls']
  let model
  let effort
  if (definition.model !== undefined && definition.model !== null) {
    const cell = resolveDefCell(definition.model, {
      resolveModel: deps.modelString || modelString,
      path,
    })
    if (cell.error) return { error: cell.error }
    model = cell.model
    effort = cell.effort
  }
  const thinking = typeof definition.thinking === 'string' && definition.thinking.trim()
    ? definition.thinking : effort
  return { definition: { name: definition.name, prompt: definition.prompt, tools, model, thinking } }
}

// -p/--no-session are correct HERE (a one-shot child) and forbidden on a seat
// command. --no-extensions (dist/cli/args.js:124-126) is the structural half of
// the depth guard: it disables extension DISCOVERY, and since this argv passes
// no `-e` at all — the one thing --no-extensions still honours (args.js:279) —
// the child cannot load this file again by any route. No --provider, ever.
export function childArgs({ def, task, promptFile, model, thinking }: any): string[] {
  const args = ['--mode', 'json', '-p', '--no-session']
  if (model) args.push('--model', model)
  if (thinking) args.push('--thinking', thinking)
  args.push('--tools', def.tools.join(','))
  args.push('--exclude-tools', SUBAGENT_DENY.join(','))
  args.push('--no-context-files', '--no-extensions', '--no-skills')
  args.push('--append-system-prompt', promptFile)
  args.push(`Task: ${task}`)
  return args
}

// A bare 'pi' would silently run a different version than the parent, and a
// PATH-resolved command also destroys the one distinction the classifier rests
// on: node reports a spawn failure as an `error` event followed by close(-2)
// (evidence/spawn-error-ordering.out), so ENOENT is only distinguishable from a
// child exiting 1 while the command is one the OS can either execute or fail on
// for a knowable reason. Only a Node-hosted script may use PATH for its interpreter.
export function resolvePiBinary(deps: any = {}): any {
  const argv = deps.argv || process.argv
  const execPath = deps.execPath || process.execPath
  const exists = deps.existsSync || nodeExists
  const absolute = (command: string, args: string[]) => (String(command).startsWith('/')
    ? { command, args }
    : { error: 'the pi executable could not be resolved to an absolute path' })
  const script = argv[1]
  const base = String(execPath).split('/').pop() || ''
  if (script && !String(script).startsWith('/$bunfs/root/') && exists(script)) {
    const launch = absolute(execPath, [String(script)])
    if (launch.error || base === 'bun' || process.versions.bun) return launch
    try {
      launch.command = resolveNodeBinary(execPath, deps.env ?? process.env, deps.taskDir ? journalPathOf(deps.taskDir) : null)
    } catch (error) { return { error: error.message } }
    return launch
  }
  if (base && base !== 'node' && base !== 'bun') return absolute(execPath, [])
  return { error: 'the pi executable could not be resolved to an absolute path' }
}

// The LAST line of defence on model-visible refusal text, applied in the single
// result constructor so it covers every refusal class that exists now and every
// one added later. The schema class is payload-free by construction (above), but
// a bound that depends on remembering to keep each individual message short is
// not a bound — this is. The byte limit does not split a UTF-8 character.
export function boundRefusalText(text: string): string {
  const mark = ' …[truncated]'
  let out = String(text ?? '')
  const lines = out.split('\n')
  if (lines.length > OUTPUT_CAP_LINES) out = `${lines.slice(0, OUTPUT_CAP_LINES).join('\n')}${mark}`
  if (byteLength(out) > OUTPUT_CAP_BYTES) out = `${utf8Prefix(out, OUTPUT_CAP_BYTES - byteLength(mark))}${mark}`
  return out
}

// The same byte-truncation, for the one model-supplied IDENTIFIER this tool
// carries. Applied at the entry point, so details.agent and the journal row are
// bounded by construction: b33 shipped a 52,287-byte details.agent because the
// bound lived at the exits instead (evidence/repro-early-refusal-before.out).
function boundAgentName(name: string): string {
  return utf8Prefix(name, AGENT_NAME_CAP_BYTES)
}

// Exclusive creation reserves a slot across processes. Reserve before launch,
// never refund a failed start, and fail closed when the reservation cannot be made.
export function reserveSpawn({ taskDir, env, writeFile, budget = SUBAGENT_SPAWN_BUDGET }: any): any {
  const turnId = env?.CREW_SCOUT_TURN_ID
  if (!taskDir || typeof turnId !== 'string' || !turnId.trim()) {
    return { error: 'refused: the subagent spawn budget cannot be scoped to a seat turn without CREW_TASK_DIR and CREW_SCOUT_TURN_ID' }
  }
  const path = spawnCountPathOf(taskDir, join(SPAWN_SLOTS_DIR, createHash('sha256').update(turnId).digest('hex')))
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    for (let slot = 1; slot <= budget; slot += 1) {
      try {
        writeFile(join(path, String(slot)), '', { flag: 'wx', mode: 0o600 })
        return { count: slot }
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err
      }
    }
  } catch (err: any) {
    return { error: `refused: the seat turn's spawn reservation could not be recorded (${err?.message}), at ${path}` }
  }
  return { error: `refused: this seat turn has spent its subagent spawn budget: ${budget} of ${budget} spawns are already recorded. The seat is fine and nothing failed; the budget is spent (SUBAGENT_SPAWN_BUDGET, counted at ${path})` }
}

// A bare presence key is how every other journal row discriminates itself.
function usageRow({ at, role, parentRecording, agent, spawnId, model, usage, usageReason, outcome }: any): any {
  return {
    at,
    subagent_usage: { spawn_id: spawnId, parent_role: role, agent, model: model ?? null, outcome,
      ...(parentRecording ? { parent_recording: parentRecording } : {}) },
    role,
    usage: usage ?? null,
    usage_reason: outcome === SPAWN_BUDGET_OUTCOME ? 'not-spawned' : usageReason ?? (outcome === 'ok' ? null : 'usage-incomplete'),
    ...(outcome !== 'ok' ? { usage_partial: true } : {}),
  }
}

// Both caps are measured on the content the model actually receives, so the
// rendering is part of the contract rather than an implementation detail.
// Internal on purpose: the execute-path cap fixtures pin its behaviour, so a
// public export would widen the API for nothing.
function renderFindings(findings: any): string {
  return JSON.stringify(findings, null, 2)
}

export function createAgentTool(deps: any = {}) {
  const env = deps.env || process.env
  const readFile = deps.readFile || readFileSync
  const writeFile = deps.writeFile || writeFileSync
  const appendFile = deps.appendFile || appendFileSync
  const mkTempDir = deps.mkTempDir || (() => mkdtempSync(join(tmpdir(), 'crew-pi-subagent-')))
  const removeDir = deps.removeDir || ((dir: string) => rmSync(dir, { recursive: true, force: true }))
  const now = deps.now || (() => Date.now())
  const randomId = deps.randomId || (() => Math.random().toString(36).slice(2, 10))
  // Injected so the abort escalation is deterministic in a test rather than a
  // two-second wall-clock wait.
  const isDirectory = deps.isDirectory || ((path: string) => {
    try { return statSync(path).isDirectory() } catch { return false }
  })
  const setTimer = deps.setTimeout || setTimeout
  const clearTimer = deps.clearTimeout || clearTimeout
  const killGraceMs = deps.killGraceMs ?? 2000
  const waiting = new Set<() => void>()
  let running = 0
  const release = () => {
    // Hand off the permit before a newly arriving call can take it.
    const next = waiting.values().next().value
    if (next) next()
    else running -= 1
  }

  return {
    name: AGENT_TOOL_NAME,
    label: 'Agent',
    description: 'Spawn a read-only scout subagent from the crew capability register and return its schema-validated findings.',
    parameters: agentParams(parseAgentAllowlist(env[AGENTS_ENV])),
    executionMode: 'parallel',
    async execute(_toolCallId: string, params: any, signal: any, _onUpdate: any, ctx: any) {
      const role = String(env.CREW_ROLE || 'unknown')
      const taskDir = String(env.CREW_TASK_DIR || '')
      const spawnId = randomId()
      const agentArg = params?.agent
      const agentName = typeof agentArg === 'string' ? boundAgentName(agentArg) : ''

      // THE result constructor. ONE of them, for success and for every refusal
      // class alike, which is what makes the bound a bound: b33 had two, and the
      // second was unbounded — 52,287 model-visible bytes with the model's own
      // marker echoed back (evidence/repro-early-refusal-before.out). A bound
      // that depends on each future constructor remembering to apply it is not a
      // bound; this one covers every class that exists now and every one added
      // later, for `content` and for `details` alike. The success path is
      // deliberately NOT truncated: findings over the cap are REFUSED below,
      // because handing the model silently shortened findings would be a lie.
      const finish = ({ findings, refused, usage, piUsage }: any) => {
        const bounded = findings ? null : boundRefusalText(String(refused))
        const text = findings ? renderFindings(findings) : bounded
        const details: any = { agent: agentName, spawn_id: spawnId, usage: usage ?? null }
        if (findings) details.findings = findings
        else details.refused = bounded
        // Complete or absent — never partial, never a fabricated zero.
        return piUsage
          ? { content: [{ type: 'text', text }], details, usage: piUsage }
          : { content: [{ type: 'text', text }], details }
      }
      // Pre-spawn refusals: nothing was spent, so they carry no usage and write
      // no journal row. Same constructor, same bound.
      const refuseEarly = (reason: string) => finish({ refused: reason })

      // Depth is OURS to enforce. pi sets PI_CODING_AGENT=true on every child
      // (dist/cli.js:12, dist/rpc-entry.js:6) and reads it NOWHERE in dist — it
      // is a marker for outside observers, not a guard — so nothing downstream
      // stops a second fan-out. --no-extensions is the structural half (the
      // child cannot load this file again) and DEPTH_ENV is the belt.
      const depth = env[DEPTH_ENV]
      if (depth !== undefined && depth !== null && String(depth) !== '' && Number(depth) >= 1) {
        // The raw value is deliberately absent: it is environment-derived and
        // arbitrarily long, and naming the rule IS the whole diagnosis.
        return refuseEarly(`refused: spawn depth is already 1 — a subagent may not fan out again (${DEPTH_ENV} is set)`)
      }
      const allowlist = parseAgentAllowlist(env[AGENTS_ENV])
      if (!allowlist.length) {
        return refuseEarly(`refused: no spawnable agents are granted to this seat; the allowlist comes from the crew capability register (crew/acp/grants.mjs), transported as ${AGENTS_ENV}`)
      }
      // Register-derived, and clamped per name: the only non-literal string any
      // pre-spawn refusal carries.
      const allowedNames = allowlist.map((one) => boundAgentName(String(one.name))).join(', ')
      // The constraints the parameters schema deliberately does not impose (see
      // AGENT_PARAMS). Neither value is ever echoed: both are model-supplied.
      if (!agentName) {
        return refuseEarly(`refused: the "agent" argument must be a non-empty string naming a granted agent; allowed: ${allowedNames}`)
      }
      if (typeof params?.task !== 'string' || !params.task.trim()) {
        return refuseEarly('refused: the "task" argument must be a non-empty string')
      }
      const grant = allowlist.find((one) => one.name === agentName)
      if (!grant) {
        // The REQUESTED name is deliberately absent. Naming what IS allowed is
        // the requirement; echoing what was asked is exactly how a model-supplied
        // 52KB name reached the parent's context in b33.
        return refuseEarly(`refused: that agent is not granted to this seat; allowed: ${allowedNames}`)
      }
      const loaded = loadAgentDefinition(grant, {
        readFile, modelString: deps.modelString,
      })
      if (loaded.error) return refuseEarly(`refused: ${loaded.error}`)
      const def = loaded.definition

      // pi hands the session cwd on the fifth argument. A child spawned into a
      // missing or relative directory fails with an errno that reads like a
      // missing binary, so it is validated HERE, where the diagnosis is exact.
      const cwd = typeof ctx?.cwd === 'string' ? ctx.cwd : ''
      if (!cwd.startsWith('/') || !isDirectory(cwd)) {
        return refuseEarly(`refused: the session cwd is not an existing absolute directory, at ${cwd}`)
      }
      const binary = resolvePiBinary({ ...deps, env, taskDir })
      if (binary.error) return refuseEarly(`refused: ${binary.error}`)

      if (signal?.aborted) return refuseEarly('refused: the call was aborted')
      if (running < MAX_CONCURRENT_SCOUTS) running += 1
      else {
        const acquired = await new Promise<boolean>((resolve) => {
          const abort = () => {
            waiting.delete(admit)
            resolve(false)
          }
          const admit = () => {
            waiting.delete(admit)
            signal?.removeEventListener?.('abort', abort)
            resolve(true)
          }
          waiting.add(admit)
          signal?.addEventListener?.('abort', abort, { once: true })
        })
        if (!acquired) return refuseEarly('refused: the call was aborted')
      }

      let model: string | undefined
      let dir: string | undefined
      let promptFile = ''
      let usage: any = null
      let usageReason: string | null = 'usage-unavailable'
      let piUsage: any = null
      let outcome: string | null = null
      let refused: string | null = null
      let findings: any = null

      try {
        if (signal?.aborted) return refuseEarly('refused: the call was aborted')
        // Validate and check cancellation before charging an allowance. Budget
        // refusals still journal a distinct outcome and a null model (#696).
        outcome = SPAWN_BUDGET_OUTCOME
        const reserved = reserveSpawn({ taskDir, env, writeFile })
        if (reserved.error) return finish({ refused: reserved.error })
        outcome = 'refused'

        // Pi hands the session's model and thinking level on the fifth argument.
        // The parent's thinking level does not carry over to a pinned model.
        const parentModel = ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined
        model = def.model ?? parentModel
        const thinking = def.thinking ?? (def.model ? undefined : ctx?.thinkingLevel)

        dir = mkTempDir()
        promptFile = join(dir as string, 'agent-prompt.md')
        writeFile(promptFile, def.prompt, { mode: 0o600 })

        const childEnv = { ...env }
        childEnv[DEPTH_ENV] = '1'
        // Guard two, independent of --no-extensions: even if the child somehow
        // loaded this file, it would find no allowlist.
        delete childEnv[AGENTS_ENV]

        const args = [...binary.args, ...childArgs({ def, task: String(params?.task || ''), promptFile, model, thinking })]

        const child = await runPiChild({
          binary: binary.command, args, cwd, env: childEnv, signal,
          policy: SCOUT_POLICY, timeoutMs: CHILD_TIMEOUT_MS, graceMs: killGraceMs,
          spawn: deps.spawn || undefined, setTimer, clearTimer,
        })

        {
          // Fold BEFORE classifying: the spend happened either way, and a child
          // that errored after its first message_end still cost what it cost.
          usage = child.usage
          usageReason = child.usageReason
          piUsage = child.piUsage
          const { flags, error, stderr } = child
          if (flags.spawnFailed) {
            refused = `refused: the child could not be spawned (${error.message})`
          } else if (error) {
            // Report the cause, not a negative errno from an asynchronous spawn failure.
            refused = `refused: the child failed (${error?.message || error})`
          } else if (flags.oversize) {
            refused = `refused: the child's event stream exceeded the ${STREAM_CAP_BYTES}-byte stream cap`
          } else if (flags.aborted) {
            refused = 'refused: the call was aborted'
          } else if (flags.timedOut) {
            refused = `refused: the child did not finish inside the ${CHILD_TIMEOUT_MS}ms deadline and was terminated`
          } else if (flags.exit.code !== 0) {
            refused = `refused: the child exited ${flags.exit.code}${stderr ? ` (${stderr.slice(0, 400)})` : ''}`
          } else {
            const extracted = extractFindings(child.text)
            if (extracted.error) {
              refused = `refused: ${extracted.error}`
            } else {
              const errors = [...new Set(validateFindings(extracted.value))]
              if (errors.length) {
                // Deduped closed codes only. Never the validator's view of the
                // payload, and never the payload: both are child-controlled and
                // unbounded, and joining them let a schema-invalid child exceed
                // the result cap and echo itself into the parent's context.
                refused = `refused: the child's findings violated the contract (${errors.length} of ${FINDINGS_ERROR_CODES.length} checks: ${errors.join(', ')})`
              } else {
                const rendered = renderFindings(extracted.value)
                const renderedBytes = byteLength(rendered)
                if (renderedBytes > OUTPUT_CAP_BYTES) {
                  refused = `refused: the findings payload is ${renderedBytes} bytes, over the ${OUTPUT_CAP_BYTES}-byte result cap`
                } else if (rendered.split('\n').length > OUTPUT_CAP_LINES) {
                  refused = `refused: the findings payload is ${rendered.split('\n').length} lines, over the ${OUTPUT_CAP_LINES}-line result cap`
                } else {
                  findings = extracted.value
                  outcome = 'ok'
                }
              }
            }
          }
        }
      } catch (err: any) {
        refused = `refused: the spawn failed (${err?.message || err})`
      } finally {
        // Cleanup and instrumentation are never load-bearing, and the row is
        // written BEFORE the refusal is returned so failure signalling can never
        // erase the spend record.
        try { if (dir) removeDir(dir) } catch { /* nothing to do */ }
        try {
          if (taskDir && outcome) {
            appendFile(journalPathOf(taskDir), `${JSON.stringify(usageRow({
              at: now(), role, parentRecording: env.CREW_PARENT_RECORDING, agent: agentName, spawnId, model, usage, usageReason, outcome,
            }))}\n`)
          }
        } catch { /* nothing to do */ }
        release()
      }

      // The nested LLM call happened whether or not it produced findings, so
      // whenever it was measured pi is told what it cost (pi's docs/extensions.md;
      // pi-agent-core/dist/types.d.ts:316-322). Attaching usage only on success
      // makes every failed spawn free in pi's own footer, /session and RPC totals.
      return finish({ findings, refused, usage, piUsage })
    },
  }
}

// The scout nudge: advice from what the seat actually does. It counts read-type
// calls since the last write or scout call; past the threshold across several
// directories it steers the seat once per session. Each seat assignment runs in a
// fresh session, so that is once per assignment; pi's turn_start fires on every
// model step and must not reset it. It never blocks or alters a call, and a journal
// failure never reaches the seat.
export const SCOUT_NUDGE_READ_THRESHOLD = 8
const SCOUT_NUDGE_MIN_DIRECTORIES = 3
export const SCOUT_NUDGE_MESSAGE_TYPE = 'crew-scout-nudge'
const SCOUT_NUDGE_TEXT = 'You have made many read-type calls across several directories since your last write or scout call. Consider asking a scout that question instead, then read only what its findings cite.'

export function createScoutNudge(deps: any = {}): any {
  const { env = process.env, send, appendFile = appendFileSync, now = () => Date.now() } = deps
  let count = 0
  const dirs = new Set<string>()
  let nudged = false
  return {
    onToolCall(event: any) {
      try {
        const tool = String(event?.toolName ?? '')
        if (tool === 'edit' || tool === 'write' || tool === 'agent') {
          count = 0
          dirs.clear()
          return undefined
        }
        if (tool !== 'read' && tool !== 'grep' && tool !== 'find' && tool !== 'ls') return undefined
        const path = event?.input?.path
        count += 1
        dirs.add(tool === 'read' ? dirname(String(path ?? '')) : String(path || '.'))
        if (count >= SCOUT_NUDGE_READ_THRESHOLD && dirs.size >= SCOUT_NUDGE_MIN_DIRECTORIES && !nudged) {
          nudged = true
          try {
            send({ customType: SCOUT_NUDGE_MESSAGE_TYPE, content: SCOUT_NUDGE_TEXT, display: true }, { deliverAs: 'steer' })
          } catch { /* advice only */ }
          const taskDir = env.CREW_TASK_DIR
          if (taskDir) {
            try {
              appendFile(journalPathOf(taskDir), `${JSON.stringify({
                at: now(), scout_nudge: { reads: count, directories: dirs.size }, role: String(env.CREW_ROLE || 'unknown'),
              })}\n`)
            } catch { /* the journal never throws into the seat */ }
          }
        }
      } catch { /* never throws into the seat */ }
      return undefined
    },
  }
}

// pi calls the default export with its api object: jiti.import at
// dist/core/extensions/loader.js:368, then `await factory(api)` at :409 after
// refusing anything that is not a function (:404-406, :370-372). Exactly
// one tool and exactly one handler: pi splits the mechanisms — a returned value
// never sets the error flag, the tool_result patch does.
export default function subagentExtension(pi: any) {
  pi.registerTool(createAgentTool())
  pi.on('tool_result', (event: any) => toolResultPatch(event))
  // The tool that provides scouts is the home of the nudge: no grant, no nudge.
  if (parseAgentAllowlist(process.env[AGENTS_ENV]).length > 0 && typeof pi.sendMessage === 'function') {
    const nudge = createScoutNudge({ send: (message: any, options: any) => pi.sendMessage(message, options) })
    pi.on('tool_call', nudge.onToolCall)
  }
}
