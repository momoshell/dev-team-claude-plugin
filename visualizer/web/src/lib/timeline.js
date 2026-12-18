const MIN_WIDTH = 0.02

// Ordinal positions are drawing coordinates, never time measurements. Preserve
// journal order (including repeated stages) when old records have no intervals.
export function layoutStageOrder(run = {}) {
  const phases = Array.isArray(run.phases) ? run.phases : []
  return phases.map((phase, index) => ({
    ...phase, ordinal: index + 1, x: index / phases.length, width: 1 / phases.length,
    duration_ms: null,
  }))
}

export function leanTime(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : null
}

export function formatLeanDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  const seconds = ms / 1000
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${(ms % 60000) / 1000}s`
}

export function formatLaneDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(ms / 60000)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

export function layoutTimeline(run = {}) {
  const phases = Array.isArray(run.phases) ? run.phases : []
  const intervals = [], unrecorded = []
  for (const phase of phases) {
    const start = leanTime(phase.started_at), end = leanTime(phase.ended_at)
    if (phase.status === 'running' && phase.ended_at == null && start != null) {
      intervals.push({ phase, start, end: null })
      continue
    }
    const reason = start == null ? 'Start time missing or invalid' : end == null ? 'End time missing or invalid' : end < start ? 'Interval ends before it starts' : null
    if (reason) unrecorded.push({ ...phase, x: null, width: null, duration_ms: null, reason })
    else intervals.push({ phase, start, end })
  }
  const origin = intervals.length ? Math.min(...intervals.map((entry) => entry.start)) : null
  const finish = intervals.length ? Math.max(...intervals.map((entry) => entry.end ?? entry.start)) : null
  const span = origin == null ? null : finish - origin
  const blocks = intervals.map(({ phase, start, end }) => {
    const turns = Array.isArray(phase.turns) && phase.role ? phase.turns.filter((turn) => turn.role === phase.role) : []
    const unmeasured = turns.find((turn) => !(Number.isFinite(turn.seconds) && turn.seconds >= 0))
    const seat_ms = turns.length && !unmeasured ? turns.reduce((sum, turn) => sum + turn.seconds, 0) * 1000 : null
    const seat_reason = unmeasured ? (typeof unmeasured.reason === 'string' && unmeasured.reason ? unmeasured.reason : 'seconds-malformed') : null
    return {
      ...phase, phase_id: phase.id ?? null, open: end == null, duration_ms: end == null ? null : end - start,
      seat_ms: end == null ? null : seat_ms, seat_reason: end == null ? null : seat_reason, x: span ? (start - origin) / span : 0,
      width: end == null ? null : Math.max(MIN_WIDTH, span ? (end - start) / span : 0),
    }
  })
  return { origin_at: origin == null ? null : new Date(origin).toISOString(), span_ms: span, blocks, unrecorded }
}
