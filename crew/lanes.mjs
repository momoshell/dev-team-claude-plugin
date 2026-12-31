// crew lanes [--all] [--json] — list lean lanes from their journals.
//
// Status, latest stage, stop reason and PR come from the lane journal only (crew/lean-source.mjs).
// A recorded pid can prove an open live run dead. A journal with
// unreadable rows is flagged on its status, since the status was read past a gap.
// The listing signals no process.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeBaseCi } from './base-ci-summary.mjs'
import { createLeanSource, isTooBig, sizeHintLine } from './lean-source.mjs'
import { liveInvocation } from './pause-state.mjs'
import { probeAlive } from './run-pid.mjs'

export { isTooBig, sizeHintLine }

const shown = (value) => (typeof value === 'string' && value !== '' ? value : 'not recorded')

// Lane, peer and session text is printed to a terminal: blank control and format characters.
export const printable = (value) => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')

function withPause(source, run, alive) {
  // Not only running lanes: a resumed run is live before it journals its first stage.
  const found = run.archived ? null : source.resolveLane(run.task_slug)
  // A live row whose copy just left is not answered from the archive.
  return found && !found.archived && liveInvocation(join(found.dir, 'task'), alive)?.requested ? { ...run, pause_requested: true } : run
}

function listedRuns({ root, archiveRoot, all, alive = probeAlive }) {
  const source = createLeanSource({ crewRoot: root, archiveRoot, alive, includeStopText: true, includeSizeHint: true })
  return source.listRuns({ liveOnly: !all }).map((run) => withPause(source, run, alive))
}

// The rows `crew inbox` and `crew wait` read: `run.inbox` carries what their decisions need. Each
// reader probes PIDs afresh, so a long-running caller makes a new one for every sample.
export function inboxReader({ root, archiveRoot, alive = probeAlive, includeSizeHint = false }) {
  const source = createLeanSource({ crewRoot: root, archiveRoot, alive, includeStopText: true, includeInbox: true, includeSizeHint })
  return {
    live: () => source.liveRuns().map((run) => withPause(source, run, alive)),
    named: (lane) => {
      const run = source.readRun(lane)
      return run && withPause(source, run, alive)
    },
  }
}

const laneRow = (run) => ({
  lane: run.task_slug,
  status: run.status,
  latest_stage: run.latest_stage,
  reason: run.reason,
  stop_summary: run.stop_summary,
  stop_question: run.stop_question,
  pr: run.pr?.url ?? null,
  archived: run.archived,
  // null when the journal itself could not be read: its rows were never counted.
  unreadable_rows: run.journal_error === null ? run.journal_skipped_malformed : null,
  unreadable_rows_reason: run.journal_error,
  base_ci: run.base_ci,
  ...(run.warning ? { warning: run.warning } : {}),
  ...(run.pause_requested ? { pause_requested: true } : {}),
  ...(run.merge_orders ? { merge_orders: run.merge_orders } : {}),
})

export function laneRows(options = {}) {
  return listedRuns(options).map(laneRow)
}

export function laneLine(run) {
  const row = laneRow(run)
  const orders = row.merge_orders?.map((order) => ` | merge order: ${order.join(' -> ')}`).join('') ?? ''
  const status = row.pause_requested ? `${shown(row.status)} (pause requested)` : shown(row.status)
  return `${[row.lane, row.unreadable_rows > 0 ? `${status} (journal has ${row.unreadable_rows} unreadable rows)` : status, shown(row.latest_stage), shown(row.reason), shown(row.pr), row.archived ? 'archived' : 'not archived'].join(' | ')}${row.warning ? ` | Warning: ${row.warning}` : ''}${orders}${run.overlap_chained ? ` | ${row.stop_summary}` : ''}${run.first_review_must_fixes ? ` | ${sizeHintLine(run.first_review_must_fixes)}` : ''}`
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { root: join(homedir(), '.crew'), stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const flags = new Set(['--all', '--json'])
  if (argv.some((arg) => !flags.has(arg))) {
    d.stderr('usage: crew lanes [--all] [--json]\n')
    return 2
  }
  const runs = listedRuns({ root: d.root, archiveRoot: d.archiveRoot, all: argv.includes('--all'), alive: d.alive })
  if (argv.includes('--json')) d.stdout(`${JSON.stringify(runs.map(laneRow), null, 2)}\n`)
  else {
    const { bases, stops } = summarizeBaseCi(runs)
    for (const { repository, branch, state, reason, sha, recorded_at, lane } of bases) {
      d.stdout(`Base CI ${shown(repository)} ${shown(branch)}: ${shown(state)}${reason ? ` (${reason})` : ''} ${shown(sha?.slice(0, 8))} (recorded by ${lane} at ${shown(recorded_at)})\n`)
    }
    for (const { link, count } of stops) d.stdout(`ci-base-red: ${count} lane${count === 1 ? '' : 's'} stopped | ${link}\n`)
    for (const run of runs) d.stdout(`${laneLine(run)}\n`)
  }
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
