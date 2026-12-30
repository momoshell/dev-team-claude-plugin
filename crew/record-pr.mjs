// crew record-pr <lane> --pr <url> — record a hand-opened PR or repair a missing PR row.
//
// Record a proven dead run before appending the operator-marked `pr` row.
// A done lane must have publish evidence. Quiet stopped and ready lanes can also record a PR.
import { appendFileSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { laneSpec, moveBoard } from './board.mjs'
import { createLeanSource } from './lean-source.mjs'
import { stateless, supersededReturn } from './lean-journal-order.mjs'
import { LANE, findingLine, isObject, lastReviewedPoints, parseJournalRows, reviewLabel, within } from './lane-core.mjs'
import { parsePidRecord, probeAlive, recordAlive } from './run-pid.mjs'
import { claimStopFile, recordDeadRun } from './run-died.mjs'

class RecordPrRefusal extends Error {}

// A dot segment (`.` or `..`) is refused: a URL parser resolves it away and the link names another PR.
const PR_URL = /^https:\/\/github\.com\/(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?\/)[A-Za-z0-9_.-]+\/pull\/([1-9][0-9]*)$/
const refuse = (message) => { throw new RecordPrRefusal(message) }

export function parsePrUrl(url) {
  const match = typeof url === 'string' ? PR_URL.exec(url) : null
  const number = match ? Number(match[1]) : NaN
  if (!Number.isSafeInteger(number)) refuse('--pr must be https://github.com/<owner>/<repo>/pull/<number>')
  return { number, url }
}

export function unrecordedPublication(rows) {
  if (rows.some((row) => row.event === 'pr')) return
  return rows.findLast((row) => row.event === 'stage-end' && row.stage === 'publish'
    && row.outcome?.status === 'green' && isObject(row.outcome.pr))
}

export function publicationRepairMessage(lane, pr) {
  let parsed
  try { parsed = parsePrUrl(pr.url) } catch { /* No safe URL to print. */ }
  const number = parsed?.number ?? pr.number
  const identity = Number.isSafeInteger(number) && number > 0 ? ` #${number}` : ''
  return `lane ${lane} published a pull request${identity} but did not record it; run crew record-pr ${lane} --pr ${parsed?.url ?? '<url>'}`
}

function parseRows(text) {
  const rows = parseJournalRows(text, (kind) => refuse(kind === 'malformed' ? 'task journal has a malformed row; refusing to append' : 'task journal has a non-object row; refusing to append'))
  if (!rows.length) refuse('task journal is empty')
  return rows
}

function quietReady(dir, taskDir, alive) {
  try {
    if (!within(dir, taskDir)) return false
    const path = join(taskDir, 'run.pid')
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return true
    if (!entry.isFile()) return false
    const record = parsePidRecord(readFileSync(path, 'utf8'))
    return !!record && recordAlive(alive, record) === false
  } catch { return false }
}

export function recordPr({ lane, url, root = join(homedir(), '.crew'), append = appendFileSync, now = Date.now, alive = probeAlive, reportReview } = {}) {
  if (typeof lane !== 'string' || !LANE.test(lane)) refuse('lane must be a lean lane slug')
  const pr = parsePrUrl(url)
  const found = createLeanSource({ crewRoot: root }).resolveLane(lane)
  if (!found) refuse(`no lean lane ${lane}`)
  const taskDir = join(found.dir, 'task')
  const journal = join(taskDir, 'journal.jsonl')
  if (!within(found.dir, taskDir) || !within(found.dir, journal)) refuse('task journal is missing or resolves outside the lane')
  let original
  try { original = readFileSync(journal, 'utf8') } catch (error) { refuse(`task journal unreadable: ${error?.code ?? error?.message}`) }
  const changed = () => new RecordPrRefusal(`lane ${lane} is not stopped; stop it and let it go quiet first`)
  const unreadable = (error) => new RecordPrRefusal(`could not append to the task journal: ${error?.code ?? error?.message}`)
  const d = { readFileSync, writeFileSync, rmSync, appendFileSync: append, now, alive }
  const { rows, text } = recordDeadRun({ lane, taskDir, journal, text: original, rows: parseRows(original) }, d, { changed, unreadable })
  if (rows.some((row) => row.event === 'pr')) refuse(`lane ${lane} already records a pull request`)
  const at = rows.findLastIndex((row, index) => !stateless(rows, row, index) && !supersededReturn(rows, row, index))
  const last = rows[at]
  if (last?.event === 'finish-decision' && last.choice === 'abandon') refuse(`lane ${lane} was abandoned with crew finish --abandon and ended unpublished; record-pr does not record a pull request for it`)
  if (last?.event === 'finish-ready') {
    if (!quietReady(found.dir, taskDir, alive)) refuse(`lane ${lane} is ready-for-operator but not proven quiet; wait for its run to exit`)
  } else if (last?.event === 'verdict' && last.status === 'done') {
    const published = unrecordedPublication(rows)?.outcome.pr
    if (!published) throw changed()
    let expected
    try { expected = parsePrUrl(published.url).url } catch { /* Publish evidence can lack a safe URL. */ }
    if (expected && expected !== url) refuse(`lane ${lane} published ${expected}; use --pr ${expected}`)
  } else if (last?.event !== 'verdict' || last.status !== 'stopped') throw changed()
  let claim
  try {
    if (last.event === 'verdict') {
      // A finish can be spawning from this stop before its new run.pid or first run row exists.
      claim = claimStopFile(d, taskDir, at, changed, unreadable)
      if (readFileSync(journal, 'utf8') !== text || !quietReady(found.dir, taskDir, alive)) throw changed()
    }
    reportReview?.(lastReviewedPoints(rows))
    const row = { event: 'pr', lane, stage: 'operator', actor: 'operator', at: now(), pr }
    append(realpathSync(journal), `${text.endsWith('\n') ? '' : '\n'}${JSON.stringify(row)}\n`)
  } catch (error) {
    if (error instanceof RecordPrRefusal) throw error
    throw unreadable(error)
  } finally {
    if (claim) rmSync(claim, { force: true })
  }
  return { lane, journal, archived: found.archived, pr }
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const [lane, flag, url, ...extra] = argv
  if (lane === undefined || lane.startsWith('-') || flag !== '--pr' || url === undefined || extra.length > 0) {
    d.stderr('usage: crew record-pr <lane> --pr https://github.com/<owner>/<repo>/pull/<number>\n')
    return 2
  }
  try {
    const done = recordPr({ lane, url, root: d.root, append: d.append, now: d.now, alive: d.alive, reportReview: (review) => {
      d.stdout(`${lane}: ${reviewLabel(review)}\n`)
      for (const point of review.findings) d.stdout(`${point.role} ${findingLine(point)}\n`)
      if (review.malformed) d.stderr('crew record-pr: some last review data could not be read\n')
    } })
    d.stdout(`recorded operator-written pr #${done.pr.number} for ${lane}${done.archived ? ' (archived lane)' : ''}\n`)
    d.onRecorded?.(done)
    return 0
  } catch (error) {
    if (!(error instanceof RecordPrRefusal)) throw error
    d.stderr(`crew record-pr: ${error.message.replace(/\p{Cc}+/gu, ' ')}\n`)
    return 1
  }
}

// `main` stays synchronous; the CLI then makes the one bounded board move.
export async function cli(argv = process.argv.slice(2), deps = {}) {
  let recorded
  const code = main(argv, { ...deps, onRecorded: (done) => { recorded = done } })
  if (recorded) {
    await moveBoard('review', laneSpec(dirname(recorded.journal)), { deps: deps.boardDeps,
      log: (line) => (deps.stdout ?? ((text) => process.stdout.write(text)))(`crew record-pr: ${line}\n`) })
  }
  return code
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await cli()
}
