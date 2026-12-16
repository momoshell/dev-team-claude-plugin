// crew leftovers [--since YYYY-MM-DD]: read open points from this repository's archived lanes.
import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkpointGitEnv } from './checkpoint.mjs'
import { publishedOpenPoints } from './finish.mjs'
import { fileHistory, findingCollisionLine, findingLine, githubRepo, handReviewLabel, isoTime, journalTime, openFindingsLine, outwardLine, outwardReportNote, RUN_OPTIONS, terminalLine, within } from './lane-core.mjs'
import { createLeanSource, readCloseoutMode } from './lean-source.mjs'
import { TIERS } from './protocols.mjs'
import { parsePrUrl } from './record-pr.mjs'

const defaultRun = (cmd, args, options) => spawnSync(cmd, args, { ...RUN_OPTIONS, ...options })
function read(run, cmd, args, options) {
  const out = run(cmd, args, options)
  if (out?.status !== 0 || out.error || typeof out.stdout !== 'string') throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed${out?.error?.code ? ` (${out.error.code})` : ''}`)
  return out.stdout.trim()
}

export function main(argv = process.argv.slice(2), {
  root = join(homedir(), '.crew'), archiveRoot, cwd = process.cwd(), run = defaultRun, now = Date.now,
  stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text),
} = {}) {
  const until = argv.length === 0 ? now() : Infinity
  const since = argv.length === 0 ? until - 14 * 86400_000
    : argv.length === 2 && argv[0] === '--since' && /^\d{4}-\d{2}-\d{2}$/.test(argv[1]) ? isoTime(argv[1]) : NaN
  if (!Number.isFinite(since)) {
    stderr('usage: crew leftovers [--since YYYY-MM-DD]\n')
    return 2
  }
  const env = checkpointGitEnv()
  try {
    const repo = githubRepo(read(run, 'git', ['remote', 'get-url', 'origin'], { cwd, env }))
    if (!repo) throw new Error('checkout origin is not a GitHub repository')
    const source = createLeanSource({ crewRoot: root, archiveRoot })
    const candidates = [], blind = [], unassigned = []
    let noJournal = 0
    for (const copy of source.archivedCopies()) {
      const label = terminalLine(`${basename(dirname(copy.dir))}/${basename(copy.dir)}`)
      let receipt, receiptError
      try {
        receipt = readCloseoutMode(copy)
        if (receipt && receipt.destination !== copy.path) throw new Error('closeout receipt names a different archive copy')
      } catch (error) { receiptError = error.message }
      let known = false
      try {
        const journal = join(copy.dir, 'task', 'journal.jsonl')
        let entry
        try { entry = lstatSync(journal) } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        }
        if (!entry) {
          if (receipt || receiptError) throw new Error(`task journal is missing (${receiptError ?? 'closeout receipt exists'})`)
          noJournal++
          continue
        }
        if (!entry.isFile()) throw new Error('task journal is not a regular file')
        if (!within(copy.dir, journal)) throw new Error('task journal resolves outside the lane')
        const { rows, error, skipped_malformed: skipped } = source.readJournalRows(copy)
        if (error) throw new Error(error)
        const publication = rows.findLastIndex(({ event }) => event === 'pr')
        const row = rows[publication]
        if (!receiptError && receipt?.mode === 'discarded') {
          if (receipt.pr === undefined && row?.actor === 'operator') receipt = null
          else if (row || !skipped) continue
        }
        if (!row) {
          if (skipped || receipt || receiptError) throw new Error(receiptError ?? 'no readable PR row')
          continue
        }
        const pr = parsePrUrl(row.pr?.url)
        if (githubRepo(pr.url.replace(/\/pull\/\d+$/, '')) !== repo) continue
        const at = journalTime(row.at)
        if (!Number.isFinite(at)) throw new Error('invalid PR time')
        if (at < since || at > until) continue
        known = true
        if (receiptError) throw new Error(receiptError)
        if (receipt && receipt.pr !== pr.url) throw new Error('closeout receipt names a different PR')
        if (skipped) throw new Error(`${skipped} unreadable journal ${skipped === 1 ? 'row' : 'rows'}`)
        let mergedHead = receipt?.headRefOid
        if (!receipt) {
          const view = JSON.parse(read(run, 'gh', ['pr', 'view', pr.url, '--json', 'state,headRefOid'], { cwd }))
          if (view?.state === 'CLOSED' || view?.state === 'OPEN') continue
          if (view?.state !== 'MERGED') throw new Error('gh pr view did not give a PR state')
          mergedHead = view.headRefOid
        }
        const points = publishedOpenPoints(rows, copy.tier)
        if (!points || points.malformed) throw new Error('open points could not be replayed')
        const history = rows.slice(0, publication)
        const tier = TIERS.includes(copy.tier) ? copy.tier
          : history.findLast((row) => row.event === 'roster' && TIERS.includes(row.tier))?.tier
        let outwardNote = outwardReportNote(points.outwardReport)
        if (!points.outwardReport && !points.handFinished) {
          const outwardExpected = TIERS.indexOf(tier) > 0 || history.some((row) => row.event === 'tier-raised' && TIERS.indexOf(row.to) > 0)
          if (outwardExpected) outwardNote = outwardReportNote({ reason: 'no outward review was recorded' })
          else if (tier === undefined) outwardNote = 'tier unknown'
        }
        candidates.push({ lane: copy.lane, at, pr, points, outwardNote, head: points.head ?? (points.handFinished ? mergedHead : undefined) })
      } catch (error) {
        (known ? blind : unassigned).push(`${label} (${terminalLine(error.message)})`)
      }
    }
    const measure = fileHistory(run, { cwd, env })
    let listed = 0, incomplete = 0
    for (const { lane, pr, points, outwardNote, head } of candidates.sort((a, b) => b.at - a.at)) {
      const prefix = `${lane} | ${pr.url} | `
      const history = (location) => measure(head, location)
      if (points.handFinished) stdout(`${prefix}${handReviewLabel(points)}\n`)
      for (const point of points.findings) stdout(`${prefix}${findingLine(point, history)}\n`)
      for (const point of points.outward) stdout(`${prefix}${outwardLine(point, history)}\n`)
      if (outwardNote) stdout(`${prefix}Outward review: ${outwardNote}\n`)
      if (points.collisions) stdout(`${prefix}${findingCollisionLine(points.collisions)}\n`)
      if (points.openFixes) stdout(`${prefix}${openFindingsLine(points.openFixes)}\n`)
      if (points.findings.length || points.outward.length) listed++
      else if (outwardNote) incomplete++
    }
    stdout(`Lanes in window: ${candidates.length + blind.length} | listed with items: ${listed} | with none: ${candidates.length - listed - incomplete}`
      + ` | incomplete outward review with no items listed: ${incomplete}`
      + ` | unreplayable in window: ${blind.length}${blind.length ? ` (${blind.join('; ')})` : ''}`
      + ` | unreadable, repo or date unknown: ${unassigned.length}${unassigned.length ? ` (${unassigned.join('; ')})` : ''}`
      + ` | no lane journal: ${noJournal}\n`)
    return 0
  } catch (error) {
    stderr(`crew leftovers: ${terminalLine(error.message)}\n`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
