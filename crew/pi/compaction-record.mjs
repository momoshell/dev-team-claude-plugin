import { randomUUID } from 'node:crypto'
import { appendFile, constants } from 'node:fs'
import { journalPathOf } from './context-layout.mjs'
import { completePiUsage } from './pi-child.mjs'

const appendFlags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0

// One observer per Pi process. A start with no end still counts; a lone end
// (Pi can report overflow recovery failure this way) gets its own ID.
export function createCompactionRecorder(env, scout) {
  const { CREW_TASK_DIR: taskDir, CREW_SCOUT_TURN_ID: turnId, CREW_ROLE: role, CREW_PARENT_RECORDING: recording } = env
  if (typeof taskDir !== 'string' || !taskDir.trim() || typeof turnId !== 'string' || !turnId.trim()) return undefined
  const path = journalPathOf(taskDir)
  let activeId = null
  return (frame) => {
    const started = frame?.type === 'compaction_start'
    if (!started && frame?.type !== 'compaction_end') return
    const attemptId = (started ? null : activeId) ?? randomUUID()
    activeId = started ? attemptId : null
    const result = started ? undefined : frame.result
    const before = result?.tokensBefore
    const measuredBefore = tokenCount(before)
    const usage = result?.usage
    const measured = completePiUsage(usage)
    const row = { at: Date.now(), pi_compaction: {
      turn_id: turnId, role: role || null, recording: recording || null, ...scout,
      attempt_id: attemptId, reason: typeof frame.reason === 'string' ? frame.reason : null,
      outcome: started ? null : frame.aborted === true ? 'aborted' : result ? 'completed' : 'failed',
      ...(typeof frame.willRetry === 'boolean' ? { will_retry: frame.willRetry } : {}),
      ...(typeof frame.errorMessage === 'string' ? { error_message: frame.errorMessage } : {}),
      tokens_before: measuredBefore ? before : null,
      tokens_before_reason: measuredBefore ? null : before == null ? 'not-reported' : 'invalid',
      summary_usage: measured ? {
        input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        ...(tokenCount(usage.totalTokens) ? { totalTokens: usage.totalTokens } : {}),
      } : null,
      summary_usage_reason: measured ? null : usage == null ? 'not-reported' : 'incomplete',
    } }
    // Optional diagnostics must not gate either the reply or child teardown.
    appendFile(path, `${JSON.stringify(row)}\n`, { flag: appendFlags }, () => {})
  }
}
