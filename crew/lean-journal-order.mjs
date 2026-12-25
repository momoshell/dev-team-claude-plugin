// Whether a named event carries lane state by default.
export const JOURNAL_EVENTS = Object.freeze({
  'base-proof-discard': false, // A wait marker: cleanup of the speculative base checkouts is starting.
  'builder-continue': true,
  check: true,
  'ci-progress': false,
  commit: true,
  'conflict-prediction': false,
  envelope: true,
  'finish-decision': true,
  'finish-ready': true,
  'finish-uncommit': false, // The parent records the reset before launch; it is not run evidence.
  'lane-overlap-decision': false,
  'lane-overlap-unreadable': false,
  'lead-bound-refund': true,
  'lead-rulings': true,
  'loop-result': true,
  'memory-empty': true,
  'outward-scratch-discard': false, // A wait marker for pending scratch preparation.
  'pre-check-base-move': true,
  pr: true,
  'recheck-scope': true,
  'review-reused': true,
  roster: true,
  'run-end-command': false,
  'closeout-checkpoint': false,
  'run-start': true,
  'seat-turn': true,
  'stage-end': false,
  'stage-start': true,
  'start-locator': false,
  'tier-raised': true,
  verdict: true,
  'wave-label-failed': false, // A PR label diagnostic; it changes no result.
  'worktree-setup': true,
})

export const baseCiCheck = (row) => row?.event === 'check' && row.check === 'base-ci'

export function stateless(rows, row, index) {
  if (typeof row?.event !== 'string' || (Object.hasOwn(JOURNAL_EVENTS, row.event) && JOURNAL_EVENTS[row.event] === false) || baseCiCheck(row)) return true
  if (row.event === 'check' && row.check === 'outward-warmup') return true
  if (row.event === 'check' && Array.isArray(rows) && Number.isSafeInteger(index)) {
    for (let i = Math.min(index, rows.length) - 1; i >= 0; i--) {
      if (rows[i]?.event === 'stage-start') break
      if (rows[i]?.event === 'verdict' && rows[i].status === 'stopped') return true
    }
  }
  return false
}

// A detached return can write its own rows before its parent's decision reaches the journal.
export function supersededReturn(rows, row, index) {
  return row?.event === 'finish-decision' && row.choice === 'return' && Number.isSafeInteger(row.launchedAt)
    && row.launchedAt >= 0 && row.launchedAt <= index && rows.slice(row.launchedAt, index).some((next) =>
      next.event === 'run-start' || next.event === 'stage-start' || next.event === 'finish-ready' || (next.event === 'verdict' && next.status === 'stopped'))
}
