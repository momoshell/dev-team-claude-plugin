import { appendFileSync, closeSync, constants, openSync, readFileSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { hookDeny, readHookInput } from '../../hooks/hook-helpers.mjs'
import { journalPathOf } from '../pi/context-layout.mjs'
import { createReadGate } from '../pi/extensions/readgate.ts'

const env = process.env
const statePath = env.CREW_READGATE_STATE
const taskDir = env.CREW_TASK_DIR
const brief = env.CREW_READGATE_BRIEF
const plan = env.CREW_READGATE_PLAN

function journal(row) {
  try { if (taskDir) appendFileSync(journalPathOf(taskDir), `${JSON.stringify({ at: Date.now(), ...row })}\n`) } catch { /* diagnostics cannot block a tool */ }
}

function appendState(row) {
  // One append per hook. A leading newline and an end marker isolate any torn write.
  const record = Buffer.from(`\n${JSON.stringify(row)}\t\n`)
  const fd = openSync(statePath, constants.O_WRONLY | constants.O_APPEND)
  try {
    if (writeSync(fd, record) !== record.length) throw new Error('incomplete readgate state write')
  } finally { closeSync(fd) }
}

function openState() {
  const pendingReads = new Map()
  const deliveries = []
  let generation = null
  for (const line of readFileSync(statePath, 'utf8').split('\n').slice(0, -1)) {
    if (!line.endsWith('\t')) continue
    const row = JSON.parse(line)
    if (row.reset) {
      generation = row.reset
      pendingReads.clear()
      deliveries.length = 0
    } else if (row.generation === generation) {
      if (row.pending) pendingReads.set(row.id, row.pending)
      else if (pendingReads.delete(row.id) && row.delivery) deliveries.push(row.delivery)
    }
  }
  // A completion racing with a reset still carries the generation it inspected.
  return { pendingReads, deliveries, save: (id, delta) => appendState({ generation, id, ...delta }) }
}

function decide(payload) {
  if (typeof payload.agent_id === 'string' && payload.agent_id !== '') return
  const { cwd, hook_event_name: name, source, tool_name: tool, tool_input: input, tool_use_id: toolCallId } = payload
  if (name === 'PostCompact') {
    try { appendState({ reset: randomUUID() }) } finally {
      journal({ claude_compaction: {
        turn_id: env.CREW_SCOUT_TURN_ID || null, role: env.CREW_ROLE || null, recording: env.CREW_PARENT_RECORDING || null,
        tokens_before: null, tokens_before_reason: 'not-reported', summary_usage: null, summary_usage_reason: 'not-reported',
      } })
    }
    return
  }
  if (name === 'SessionStart') {
    if (source === 'compact' && env.CREW_ROLE === 'builder' && brief) {
      return { hookSpecificOutput: { hookEventName: name, additionalContext: `After compaction, use the lane's handed files:\nBrief: ${brief}${plan ? `\nPlan: ${plan}` : ''}` } }
    }
    return
  }
  if (tool !== 'Read' && tool !== 'Bash') return
  const pre = name === 'PreToolUse'
  if (!pre && !['PostToolUse', 'PostToolUseFailure'].includes(name)) return
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('hook cwd is not absolute')
  const read = tool === 'Read'
  const { file_path: path, ...range } = input ?? {}
  const persisted = read && (!pre || Object.hasOwn(range, 'offset') || Object.hasOwn(range, 'limit'))
  if (persisted && (typeof toolCallId !== 'string' || !toolCallId)) throw new Error('Read hook has no tool_use_id')
  // FFF has its own hook. Do not let readgate make its grant or permission decision.
  const gate = createReadGate({ cwd, taskDir, handedFiles: [brief, plan].filter(Boolean), env: { ...env, CREW_FFF: '0' },
    blockedRead: (path, lineCount, maxLines) => ({
      block: true,
      reason: `Refusing whole-file read of ${path}: ${lineCount} lines exceeds threshold ${maxLines}. Use a ranged read, for example: Read ${JSON.stringify({ file_path: String(path), offset: 1, limit: maxLines })}`,
    }),
    searchHint: () => `Use ${env.CREW_FFF === '1' ? 'mcp__fff__grep' : 'Grep'} with a targeted pattern instead.`,
    recordFailure: journal, ...(persisted ? { storage: openState() } : {}) })
  const event = { toolName: read ? 'read' : 'bash', toolCallId, input: read ? { ...range, path } : input }
  if (pre) {
    const result = gate.onToolCall(event)
    if (result?.block) return hookDeny(result.reason)
    return
  }
  if (!read) return
  const response = payload.tool_response
  const file = response?.type === 'text' ? response.file : undefined
  // Claude counts the trailing empty segment. The pending range ends at the last real file line.
  const delivered = typeof file?.content === 'string' && file.content && file.numLines === file.content.split('\n').length
    ? { start: file.startLine, lines: file.numLines } : undefined
  gate.onToolResult({ ...event, delivered, isError: name === 'PostToolUseFailure' })
}

if (statePath) {
  let payload
  try {
    payload = JSON.parse(readHookInput())
    const decision = decide(payload)
    if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`)
  } catch (error) {
    journal({ read_gate_failure: { reason: error.message, tool: payload?.tool_name ?? '', target: payload?.tool_input?.file_path ?? payload?.tool_input?.command ?? '' } })
  }
}
