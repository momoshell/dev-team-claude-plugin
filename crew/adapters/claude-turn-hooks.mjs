import { lstatSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { appendHookJournal, readHookInput } from '../../hooks/hook-helpers.mjs'

const { CREW_CLAUDE_TURN_RETURN: returnPath, CREW_CLAUDE_TURN_STATE: state,
  CREW_CLAUDE_TURN_JOURNAL: journal, CREW_CLAUDE_TURN_WARN: warn } = process.env

function claim(name) {
  try { writeFileSync(join(state, name), '', { flag: 'wx', mode: 0o600 }); return true } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return false
  }
}

function returnMissing() {
  try { lstatSync(returnPath); return false } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return true
  }
}

function record(row) {
  appendHookJournal(() => journal, row)
}

function output(value) {
  writeFileSync(1, `${JSON.stringify(value)}\n`)
}

function runHook(event, agentId) {
  if (event === 'Stop') {
    if (!returnMissing() || !claim('stop-blocked')) return
    output({ decision: 'block', reason: 'Finish any running work and write the issued return file before ending this turn.' })
  } else if (event === 'PostToolBatch') {
    // A subagent's batch is not the seat's own: it must not take the one warning.
    if ((typeof agentId === 'string' && agentId !== '') || warn !== '1' || !lstatSync(join(state, 'warning-ready')).isFile()) return
    if (!returnMissing() || !claim('warning-sent')) return
    let wait_warning = 'failed'
    try {
      output({ hookSpecificOutput: {
        hookEventName: 'PostToolBatch',
        additionalContext: 'Crew wait limit: 85% of this turn is used. Return now by writing the issued return file with status "insufficient".',
      } })
      wait_warning = 'sent'
    } finally {
      record({ wait_warning })
    }
  }
}

if (returnPath && isAbsolute(returnPath) && state && isAbsolute(state)) {
  let event
  try {
    const payload = JSON.parse(readHookInput())
    event = payload?.hook_event_name
    runHook(event, payload?.agent_id)
  } catch (error) {
    if (event === 'Stop' || event === undefined) {
      record({ claude_turn_hook_failure: { hook: event ?? null, reason: String(error) } })
    }
  }
}
