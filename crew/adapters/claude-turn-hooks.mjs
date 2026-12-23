import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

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
  try { if (journal) appendFileSync(journal, `${JSON.stringify({ at: Date.now(), ...row })}\n`) } catch { /* journal faults cannot block the turn */ }
}

function output(value) {
  writeFileSync(1, `${JSON.stringify(value)}\n`)
}

function runHook(event) {
  if (event === 'Stop') {
    if (!returnMissing() || !claim('stop-blocked')) return
    output({ decision: 'block', reason: 'Finish any running work and write the issued return file before ending this turn.' })
  } else if (event === 'PostToolBatch' && warn === '1' && lstatSync(join(state, 'warning-ready')).isFile()) {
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
    event = JSON.parse(readFileSync(0, 'utf8'))?.hook_event_name
    runHook(event)
  } catch (error) {
    if (event === 'Stop' || event === undefined) {
      record({ claude_turn_hook_failure: { hook: event ?? null, reason: String(error) } })
    }
  }
}
