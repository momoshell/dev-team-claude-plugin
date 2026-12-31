// crew finish <lane> reports a stopped lane; --return <file|-> resumes planning or starts a finish pass (ADR-051).
//
// A finish pass re-enters the lane in its own worktree: rebase onto the current base ->
// builder triage -> refresh base -> proof -> review -> suite -> [outward review] -> commit -> rebase.
// On a judge lane the post-build pass runs the reviewer and tech-lead side by side when both need fresh turns,
// before the suite if one runs; a saved tech-lead pass is reused only when the tree and base still match.
// Only the first check round refreshes the base before proof; a move requires a fresh, counted review.
// After fast checks and any proof, predict conflicts before review. A conflict repeats checks without spending a publishing recheck.
// A needed review after finish suite repair is uncounted.
// Initial, pre-check, prediction and publishing rebases share up to three builder conflict turns per pass.
// After the first turn, the attempted base must differ from the previous turn's base.
// An unresolved conflict stops rebase-conflict. After a completed rebase, builder escalation stops
// seat-escalated and a named builder gap goes to the lead, both without undoing the rebase.
// A failed move restores uncommitted work only when cleanup is proven.
// A mechanical lane is finished on its brief. Only the checked tree is committed; the post-suite rebase
// still repeats proof, review and suite when it moves the head. Post-build passes never re-plan or publish.
// Neither entry re-runs the baseline. A pre-build planning stop can resume its planner or lead, then run its
// normal tier checks and publish its PR without `--accept`. Merging stays the operator's.
// `--accept [--notes <file>]` publishes the PR a ready finish pass measured.
// `--rebase` starts a fresh publishing pass for a done lane's open, conflicting PR.
// `--return <file|->` uses a file or stdin as guidance for the whole run: it resumes planning or runs a post-build
// finish pass on a finishable stop, dead run or ready lane (counted reviews across passes share three rounds).
// `--abandon` ends a stopped, dead run or ready lane unpublished. Each appends a `finish-decision` row; a lane takes one decision per stop or ready.
// Refusals write no decision: `finish-worktree` (the worktree is gone, or changed while the lane was paused), `finish-premise` (the lane never reached
// a build), `finish-running` (a run is active or has claimed the lane), `lane-admission-busy`
// (the project admission lock is held), `finish-published` and `finish-committed` (the build is committed and cannot be proven to be the unpublished HEAD), `finish-no-build`
// (no schema-valid builder envelope in the journal). A non-Chain return at the project's `maxActiveLanes` cap
// refuses `max-active-lanes` after checking lane state, before recording a dead run or claiming the decision.
// A claim whose run is provably gone is
// taken over; a provably dead open tail is stopped as `run-died`. A committed, unpushed build at HEAD, as committed or as the journal-recorded one-commit rebase,
// is uncommitted and recorded as `finish-uncommit` before launch; a rebased build is reset onto its rebase base.
// The PR's measured subject, body and notes have issue tokens rewritten as in openPullRequest; issue numbers ride
// only on trailer lines.
// Accept is refused as `finish-not-ready` (the last run did not end finish-ready), a decision as `finish-decided` (it already
// has one), `finish-head-moved` (accept: the checkout is no longer the head the run measured) or `finish-publish`
// (the PR did not open; nothing is recorded, so it can be retried), or `finish-rounds-spent` (return has no review
// rounds left). Gated accept compares the calibrated worktree and rebase base onboarding hashes when the base is
// readable, and requires the suite to match the lane's and the measured commit to cover the budgets used by the checks
// (the first attempt's budget for a verified automatic proof retry).
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { moveBoard } from './board.mjs'
import { DIRTY_PATHS_MAX, FINISH_REVIEW_ROUNDS, applyWaveLabel, checkRepublish, composeLanePrBody, openPullRequest, proofRetryTimeoutMs, runSuite, validTimeout, withoutIssueTokens } from './checks.mjs'
import { HEX_OID, LANE, RUN_OPTIONS, buildHow, describeError, finishFindingRole, isObject, lastReviewedPoints, MAX_OPEN_FINDINGS_TURNS, mergeReviewFindings, openPointLine, orderedFindings, outwardLine, outwardPoints, outwardReportNote, parseJournalRows, resumesPause, sleepSync, techLeadSeedFindings, terminalLine, trackOpenFindings, validOid, validOpenFindings, within } from './lane-core.mjs'
import { checkoutDrift, readContinuation } from './loop-continuation.mjs'
import { chainGuidance, journalState, overlapDecision, stopDetails } from './lean-source.mjs'
import { validReviewerSnapshot } from './review-continuity.mjs'
import { AGENT_ROLES, FINDING_ID, MAX_OUTWARD_CHECKS, TIERS, markdownSection, mergeQuality, validateEnvelope, validOutwardReport, validQualityItem } from './protocols.mjs'
import { LAUNCH_PENDING, captureIdentity, deadRun, parsePidRecord, pidRecord, probeAlive, provenQuiet, recordAlive, writeRunPid } from './run-pid.mjs'
import { claimPidFile, claimStopFile, recordDeadRun } from './run-died.mjs'
import { publicationRepairMessage, unrecordedPublication } from './record-pr.mjs'
import { checkpointGitEnv, gitRepoEnv } from './checkpoint.mjs'
import { holdIdleSleep } from './host-sleep.mjs'
import { OnboardRefusal, requireLaneProject } from './onboard.mjs'
import { admitLane, gitCommonDir, MAX_ACTIVE_LANES } from './active-lanes.mjs'
import { reapLaneSeats, stoppedSeatLine } from './seat-reap.mjs'
import { runEndCommand } from './run-end-command.mjs'
import { foldOutwardChecks, withoutOutwardReruns } from './outward-check.mjs'

const HOME = dirname(dirname(fileURLToPath(import.meta.url)))
const LEAN = join(HOME, 'crew', 'lean.mjs')

export const FINISH_REASONS = Object.freeze([
  'finish-unreadable', 'finish-worktree', 'finish-premise', 'finish-running', 'finish-published', 'finish-committed',
  'finish-no-build', 'finish-not-ready', 'finish-decided', 'finish-head-moved', 'finish-publish', 'finish-rounds-spent',
  'not-onboarded', 'onboarding-stale', 'finish-not-done', 'finish-rebase-evidence', 'finish-rebase-pr', MAX_ACTIVE_LANES, 'lane-admission-busy',
])

export class FinishRefusal extends Error {
  constructor(reason, message) {
    super(message)
    if (!FINISH_REASONS.includes(reason)) throw new TypeError(`unknown finish refusal: ${reason}`)
    this.reason = reason
  }
}

const defaultDeps = () => ({
  readFileSync, readdirSync, realpathSync, existsSync, statSync, mkdirSync, writeFileSync, appendFileSync, rmSync, openPullRequest, run: runSuite,
  holdIdleSleep, alive: probeAlive, kill: process.kill, spawnSync, sleep: sleepSync, now: Date.now,
  git: (cwd, args) => {
    const r = spawnSync('git', args, { ...RUN_OPTIONS, cwd, env: checkpointGitEnv() })
    return { status: r.status === 0 && !r.error ? 'green' : 'red', stdout: r.stdout ?? '' }
  },
  spawnDetached: (file, args, { cwd, log, env }) => {
    const out = openSync(log, 'a')
    try {
      const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', out, out] })
      child.on('error', () => {})
      child.unref()
      return child.pid
    } finally { closeSync(out) }
  },
  crewRoot: join(homedir(), '.crew'),
  log: (line) => process.stdout.write(`${line}\n`),
})

function readJson(d, path, what) {
  try { return JSON.parse(d.readFileSync(path, 'utf8')) } catch (error) {
    throw new FinishRefusal('finish-unreadable', `cannot read ${what} ${path}: ${error?.code ?? error?.message}`)
  }
}

// ADR-055 §7: a recorded raise survives a finish run.
const raisedTier = (recorded, rows) => rows.reduce((tier, row) => row.event === 'tier-raised' && TIERS.includes(row.to) && TIERS.indexOf(row.to) > TIERS.indexOf(tier) ? row.to : tier, recorded)

// The lane's spec and journal rows.
function loadLane(d, lane, crewRoot) {
  if (typeof lane !== 'string' || !LANE.test(lane)) throw new FinishRefusal('finish-unreadable', `${JSON.stringify(lane)} is not a lane name`)
  const taskDir = join(crewRoot, `dt-${lane}`, lane, 'task')
  const spec = readJson(d, join(taskDir, 'lean.json'), 'the lane spec')
  const journal = join(taskDir, 'journal.jsonl')
  let text
  try { text = d.readFileSync(journal, 'utf8') } catch (error) {
    throw new FinishRefusal('finish-unreadable', `cannot read the lane journal: ${error?.code ?? error?.message}`)
  }
  const rows = parseJournalRows(text, (kind) => {
    if (kind === 'malformed') throw new FinishRefusal('finish-unreadable', 'the lane journal has a malformed row')
  })
  const recordedTier = spec.tier
  spec.tier = raisedTier(spec.tier, rows)
  return { lane, taskDir, journal, text, spec, rows, recordedTier }
}

function requireUnchanged(d, lane, crewRoot, loaded, what) {
  const current = loadLane(d, lane, crewRoot)
  if (!isDeepStrictEqual(current, loaded)) throw new FinishRefusal('finish-running', `lane ${lane} changed while ${what}`)
  return current
}

// Ends the journal's last line before this command, or the run it launches, appends after it. Call it under a claim,
// after the lane was checked unchanged: `text` must still be the file's bytes.
function endJournalLine(d, { lane, journal, text }) {
  if (text.endsWith('\n')) return
  try { d.appendFileSync(journal, '\n', { flag: constants.O_WRONLY | constants.O_APPEND }) } catch (error) {
    throw new FinishRefusal('finish-unreadable', `cannot end the last line of lane ${lane}'s journal: ${error?.code ?? error?.message}`)
  }
}

function requireLaneLocation(crewRoot, { lane, journal, spec, taskDir }) {
  if (spec?.id !== lane) throw new FinishRefusal('finish-unreadable', `lane ${lane}'s spec does not match its journal location`)
  if (!within(crewRoot, taskDir) || !within(dirname(taskDir), taskDir) || !within(dirname(taskDir), journal)) throw new FinishRefusal('finish-unreadable', 'the lane journal resolves outside the lane')
}

function recordLaneEnd(d, crewRoot, loaded) {
  requireLaneLocation(crewRoot, loaded)
  const { lane } = loaded
  return { ...loaded, ...recordDeadRun(loaded, d, {
    changed: (claim) => new FinishRefusal('finish-running', claim ? `lane ${lane} may still be running; claim ${claim}` : `lane ${lane} changed while recording its stop`),
    unreadable: (error) => new FinishRefusal('finish-unreadable', `cannot record run-died in the lane journal: ${error?.code ?? error?.message}`),
  }) }
}

function requireWorktree(d, spec) {
  let isDir = false
  try { isDir = typeof spec?.cwd === 'string' && d.statSync(spec.cwd).isDirectory() } catch { isDir = false }
  if (!isDir) throw new FinishRefusal('finish-worktree', `the lane worktree ${spec?.cwd} does not exist`)
}

const acceptedPlanner = (row) => row.event === 'envelope' && row.role === 'planner'
  && Array.isArray(row.defects) && row.defects.length === 0 && !row.error && row.parsed?.status === 'done'

// The lane's accepted plan and subject, including archived planner returns. Newest first, a planner file that is a
// valid done return is resumed only when the journal records it as accepted.
// One the journal records as refused is skipped. One the journal does not mention
// while it records others is ambiguous (journal writes are not load-bearing, so a missing row proves nothing) and is
// refused rather than passed over for an older plan.
function loadPlan(d, lane, taskDir, rows = []) {
  const numberOf = (row) => Number(/\.planner\.(\d+)$/.exec(String(row.id ?? row.parsed?.id ?? ''))?.[1])
  const recorded = rows.filter((row) => row.event === 'envelope' && row.role === 'planner')
  const accepted = new Set(recorded.filter(acceptedPlanner).map(numberOf))
  const mentioned = new Set(recorded.map(numberOf))
  const files = d.readdirSync(taskDir).map((name) => ({ name, n: Number(/^planner-(\d+)\.json$/.exec(name)?.[1]) }))
    .filter(({ n }) => Number.isInteger(n) && n > 0).sort((a, b) => b.n - a.n)
  if (!files.length) throw new FinishRefusal('finish-premise', `lane ${lane} has no planner return`)
  for (const { name, n } of files) {
    // A file the journal records as refused is never read: it may not even be JSON.
    if (recorded.length && mentioned.has(n) && !accepted.has(n)) continue
    const checked = validateEnvelope('planner', readJson(d, join(taskDir, name), 'the planner return'), { archived: true })
    if (checked.defects.length || checked.envelope?.status !== 'done') continue
    if (accepted.has(n)) return { ...checked.envelope.details, planSummary: checked.envelope.summary }
    if (!mentioned.has(n)) throw new FinishRefusal('finish-premise', `the planner return ${name} has no journal row, so whether it was accepted is unknown`)
  }
  throw new FinishRefusal('finish-premise', `lane ${lane} has no accepted planner return`)
}

function planFor(d, lane, taskDir, recordedTier, rows) {
  if (recordedTier === 'mechanical' && !d.readdirSync(taskDir).some((name) => /^planner-\d+\.json$/.test(name))
    && !rows.some((row) => row.event === 'envelope' && row.role === 'planner')) {
    const builder = rows.findLast((row) => row.event === 'envelope' && row.role === 'builder' && row.stage !== 'conflict'
      && Array.isArray(row.defects) && row.defects.length === 0 && !row.error && row.parsed?.status === 'done' && row.parsed.id === row.id
      && typeof row.parsed.details?.subject === 'string' && row.parsed.details.subject !== '')
    if (!builder) throw new FinishRefusal('finish-premise', `lane ${lane} has no builder subject`)
    return { subject: builder.parsed.details.subject, plan_path: null, files_in_scope: null }
  }
  return loadPlan(d, lane, taskDir, rows)
}

const buildEvidence = (row) => row.role === 'builder' || (row.event === 'stage-start' && ['build', 'conflict', 'review', 'suite', 'commit'].includes(row.stage))
const stageStart = (row, stage) => row.event === 'stage-start' && row.stage === stage
const skippedFix = (row) => row.event === 'stage-end' && row.stage === 'build' && typeof row.outcome?.skippedOpenFindings === 'string' ? row.outcome.skippedOpenFindings : undefined
// A pause is not a boundary for evidence: the resumed run carries its checks, reviews and rounds on.
const boundaryStop = (row) => row.event === 'verdict' && row.status === 'stopped' && row.reason !== 'paused'
const publicationStart = (row) => row.event === 'run-start' || row.event === 'finish-ready' || boundaryStop(row)
  || stageStart(row, 'discard') || stageStart(row, 'republish-checkout')

// Planning stops do not start the finish review budget or combine the two judge seats' findings.
function finishReviewStart(rows, before, recoveredStopAt = before) {
  const build = rows.findIndex(buildEvidence)
  const boundary = rows.findIndex((row, index) => (index > build && boundaryStop(row))
    || (row.event === 'stage-start' && row.stage === 'base-paths'))
  return Math.min(before, recoveredStopAt, boundary < 0 ? before : boundary)
}

// The blocking feedback imported by a fixed-plan finish, not a history of open points.
function finishFindings(rows, before, judge, reviewStart, drops, origins) {
  const latest = new Map()
  let imported = false
  for (let index = 0; index < before; index++) {
    const row = rows[index]
    if (index >= reviewStart && (index === reviewStart || row.event === 'finish-ready' || boundaryStop(row))) imported = true
    if (row.event !== 'verdict' || row.status !== 'reviewed') continue
    const role = row.role ?? 'reviewer'
    // The first reviewer in each finish pass replaces both seats' imported findings.
    if (imported && role === 'reviewer') {
      latest.clear()
      imported = false
    } else if (index < reviewStart && !judge) latest.clear()
    const findings = row.verdict === 'changes-needed' && Array.isArray(row.findings) ? row.findings : []
    // A tech-lead verdict without its paired reviewer did not address the imported blockers.
    const carried = imported && role === 'tech-lead' ? (latest.get(role) ?? []).filter((f) => f?.severity === 'must-fix') : []
    latest.set(role, [...carried, ...findings.filter((finding) => !carried.some((f) => isDeepStrictEqual(f, finding)))])
  }
  const open = [...latest].filter(([, findings]) => findings.length)
  // finishOpenHistory counts malformed IDs in both seats' verdicts, including imports.
  if (drops) for (const [role, findings] of open) {
    if (role === 'reviewer' || role === 'tech-lead') drops.retained += findings.filter((finding) => !hasFindingId(finding)).length
  }
  const findings = open.flatMap(([role, findings]) => findings.map((finding) => {
    if (open.length < 2 || role !== 'tech-lead') return finding
    const seated = { ...finding, role }
    origins?.set(seated, finding)
    return seated
  }))
  return { findings, ...(open.length === 1 && open[0][0] === 'tech-lead' ? { findingsRole: 'tech-lead' } : {}) }
}

// Only a matched, completed logical review proves a closure. Split parts have different IDs.
const acceptedReview = (details, row) => details && details.verdict === row.verdict && isDeepStrictEqual(details.findings, row.findings ?? []) ? details : null
const reviewDetails = ({ outcome }) => !outcome?.reused && !outcome?.halt && outcome?.envelope?.status === 'done' ? outcome.envelope.details : null
const reviewClosures = (review) => Array.isArray(review?.closed) ? review.closed : []

function journalReview(row, pending) {
  if (publicationStart(row) || stageStart(row, 'base-paths')) pending.clear()
  if (stageStart(row, 'review')) pending.delete('reviewer')
  if (stageStart(row, 'second-review')) pending.delete('tech-lead')
  if (row.event === 'stage-end' && ['review', 'second-review'].includes(row.stage)) {
    pending.set(row.stage === 'review' ? 'reviewer' : 'tech-lead', reviewDetails(row))
  } else if (row.event === 'verdict' && row.status === 'reviewed') {
    const role = row.role ?? 'reviewer'
    const review = acceptedReview(pending.get(role), row)
    pending.delete(role)
    if (['reviewer', 'tech-lead'].includes(role) && Array.isArray(row.findings ?? [])) return { role, findings: row.findings ?? [], review }
  }
}

const hasFindingId = (finding) => typeof finding?.id === 'string' && FINDING_ID.test(finding.id)

const findingDrops = () => ({ bySource: new Map(), retained: 0 })

function filterFindingIds(findings, drops) {
  const valid = findings.filter(hasFindingId)
  // Replay passes share the source array, even when malformed entries have the same value.
  if (valid.length < findings.length) drops?.bySource.set(findings, findings.length - valid.length)
  return valid
}

function outwardReviewRecord(row, refusalReason) {
  const { report, id } = row
  const checked = report?.items != null ? validateEnvelope('reviewer', row.parsed, { outwardReview: true }) : null
  if (row.role !== 'reviewer' || row.counted !== false || !validOutwardReport(report)
    || (checked && (id !== row.parsed?.id || row.error || row.turnError || !Array.isArray(row.defects) || row.defects.length
      || checked.defects.length || !isDeepStrictEqual(report.items, checked.envelope.details.items) || !isDeepStrictEqual(report.dropped, checked.outwardDrops)))) {
    throw new FinishRefusal(refusalReason, 'the journal has an invalid outward-review report')
  }
  return { id, report }
}

function replayOutwardChecks(report, id, row) {
  if (!report?.items || row.event !== 'stage-end') return report
  // The builder's answers arrive on its batch's build stage; the same row read twice changes nothing.
  const answered = row.stage === 'build' && row.outcome?.outward
  if (report.checksUnreadable && !answered) return report
  if (answered ? report.checks?.some(({ answer }) => answer)
    : !['outward-check', 'outward-rerun'].includes(row.stage) || !Object.hasOwn(row.outcome ?? {}, 'checks')) return report
  const updated = foldOutwardChecks(report, id, answered || row.outcome, row.stage === 'outward-rerun')
  if (updated) return updated
  const { checks: _, ...retained } = report
  return { ...retained, checksUnreadable: true }
}

function markMissingOutwardChecks(report) {
  return !report?.checks && !report?.checksUnreadable && report?.items?.some(({ kind }) => kind !== 'docs')
    ? { ...report, checksUnreadable: true } : report
}

// The tree a `checked-tree` row read, or undefined unless the row holds all of a green reading.
function greenTree(row) {
  const { status, stdout, stdoutBytes } = row.result ?? {}
  return status === 'green' && typeof stdout === 'string' && (stdoutBytes === undefined || stdoutBytes === Buffer.byteLength(stdout)) ? stdout.trim() : undefined
}

function finishOpenHistory(rows, refusalReason, reviewStart = finishReviewStart(rows, rows.length), drops) {
  const logical = new Map(), prior = new Map(), pending = new Set(), closedDocs = new Set(), reproReviews = new Map()
  const findingState = { open: new Map(), closedDocs, order: 0 }
  const reproReviewsComplete = () => reproReviews.size > 0 && [...reproReviews.values()].every(Boolean)
  let turns = 0, boundEnded = false, marked = false, outward, batchPending = false, reproIds, measured = false, imported = false
  // batchTree is the pending batch's pre-fix tree: undefined until it is first sent, null if no tree was read before that.
  let checkedTree, batchTree
  for (const [index, row] of rows.entries()) {
    if (index >= reviewStart && (index === reviewStart || row.event === 'finish-ready' || boundaryStop(row))) imported = true
    if (outward && stageStart(row, 'base-paths')) outward.report = withoutOutwardReruns(outward.report)
    if (row.event === 'check' && row.check === 'checked-tree') checkedTree = greenTree(row) ?? checkedTree
    if (batchPending && batchTree === undefined && stageStart(row, 'build') && row.openFindingsTurn) batchTree = validOid(checkedTree) ? checkedTree : null
    if (stageStart(row, 'build')) marked = false
    const ordinal = stageStart(row, 'build') ? row.openFindingsTurn : undefined
    const completed = row.event === 'stage-end' && row.stage === 'build' && (row.outcome?.openFindingsFix === true || skippedFix(row))
    const legacy = completed || row.event === 'seat-turn' && row.stage === 'build' && row.openFindingsFix === true
    if (!marked && (legacy || Number.isSafeInteger(ordinal) && ordinal > 0 && ordinal <= MAX_OPEN_FINDINGS_TURNS)) {
      turns = legacy ? Math.min(MAX_OPEN_FINDINGS_TURNS, turns + 1) : Math.max(turns, ordinal)
      marked = true
    }
    if (completed) {
      // The initial batch runs after checking non-doc items, even if no repro was admitted.
      if (batchPending) outward.report = markMissingOutwardChecks(replayOutwardChecks(outward.report, outward.id, row))
      // Keep the IDs the builder received, including any suffixes added to avoid collisions.
      reproIds = batchPending && outward.report.checks ? row.outcome.reproIds : undefined
      reproReviews.clear()
      batchPending = false
      batchTree = undefined
      pending.clear()
    }
    if (row.event === 'commit') {
      reproIds = undefined
      if (validOpenFindings(row.openFixes)) {
        measured = true
        turns = Math.max(turns, row.openFixes.turns)
        boundEnded ||= row.openFixes.boundEnded
      }
      // An uncapped commit follows the initial checks, even if no batch was sent.
      if (!boundEnded) {
        if (outward) outward.report = markMissingOutwardChecks(outward.report)
        batchPending = false
        batchTree = undefined
      }
    }
    if (row.event === 'envelope' && row.outwardReview === true) {
      outward = outwardReviewRecord(row, refusalReason)
      batchPending = true
      batchTree = undefined
      reproIds = undefined
      closedDocs.clear()
    } else if (outward) {
      outward.report = replayOutwardChecks(outward.report, outward.id, row)
      if (outward.report.checksUnreadable) reproIds = undefined
    }
    const verdict = journalReview(row, logical)
    if (reproIds !== undefined) {
      // Check at a round boundary: a reused pass can be journaled while the other seat is still starting.
      if (publicationStart(row) || stageStart(row, 'checked-tree')) {
        if (reproReviewsComplete()) reproIds = undefined
        reproReviews.clear()
      }
      if (stageStart(row, 'review')) reproReviews.set('reviewer', false)
      if (stageStart(row, 'second-review')) reproReviews.set('tech-lead', false)
      if (verdict?.review || row.event === 'review-reused') reproReviews.set(verdict?.role ?? row.role, row.verdict === 'pass')
    }
    if (verdict) {
      const { role, findings, review } = verdict
      const details = { findings: filterFindingIds(findings, drops), closed: reviewClosures(review).filter(hasFindingId) }
      let feedback = prior.get(role) ?? []
      // The first finish reviewer gets both seats' blocking findings; the second seat gets neither.
      if (imported && role === 'reviewer') {
        feedback = [...prior.values()].flat()
        prior.clear()
        imported = false
      }
      const carried = imported && role === 'tech-lead' ? feedback : []
      if (carried.length) feedback = []
      prior.set(role, [...carried, ...(row.verdict === 'changes-needed' ? details.findings.filter(({ severity }) => severity === 'must-fix') : [])])
      trackOpenFindings(pending, findingState.open, role, feedback, details, outward !== undefined || turns > 0)
      mergeReviewFindings(findingState, role, details, { outward: outward?.report })
    } else if (row.event === 'review-reused' && row.role === 'tech-lead' && row.verdict === 'pass' && Array.isArray(row.findings)) {
      mergeReviewFindings(findingState, 'tech-lead', { findings: filterFindingIds(row.findings, drops) }, { seed: true })
    }
  }
  return {
    ...(turns || measured ? { openFixes: { turns, boundEnded } } : {}),
    ...(pending.size ? { pendingOpenFindings: [...pending] } : {}),
    ...(outward ? { outwardSeed: { ...outward, report: withoutOutwardReruns(outward.report), closedDocs: [...closedDocs], batchPending,
      ...(batchTree !== undefined ? { batchTree } : {}),
      ...(reproIds !== undefined && !reproReviewsComplete() ? { reproIds } : {}) } } : {}),
  }
}

function finishShouldFixes(rows, role, { findings, findingsRole }, drops) {
  const state = { open: new Map(), order: 0 }, pending = new Map()
  for (const row of rows) {
    const verdict = journalReview(row, pending)
    if (verdict?.role === role) mergeReviewFindings(state, role, {
      findings: filterFindingIds(verdict.findings, drops), closed: reviewClosures(verdict.review),
    })
  }
  const seeded = new Set(findings.filter((finding) => finding?.severity === 'should-fix' && finishFindingRole(finding, findingsRole) === role).map(({ id }) => id))
  return orderedFindings(state.open).map(({ finding }) => finding).filter(({ id }) => !seeded.has(id))
}

function finishTechLeadPass(rows, drops) {
  // Bind a verdict to its second-review turn, not a tree checked by a later stage.
  let checkedTree, secondReviewTree, details, passTree
  const state = { open: new Map(), consider: new Map(), order: 0 }
  for (const row of rows) {
    if (stageStart(row, 'second-review')) {
      secondReviewTree = checkedTree
      checkedTree = details = undefined
    } else if (['checked-tree', 'base-paths', 'build', 'suite-repair', 'ci-repair', 'rebase', 'uncommit', 'conflict'].some((stage) => stageStart(row, stage))
      || row.event === 'run-start' || row.event === 'finish-ready' || boundaryStop(row)) {
      checkedTree = secondReviewTree = details = undefined
    } else if (row.event === 'check' && row.check === 'checked-tree') {
      secondReviewTree = details = undefined
      checkedTree = greenTree(row)
    } else if (row.event === 'stage-end' && row.stage === 'second-review') {
      details = reviewDetails(row)
    } else if (row.role === 'tech-lead' && (row.event === 'review-reused' || row.event === 'verdict' && row.status === 'reviewed')) {
      const reused = row.event === 'review-reused'
      const tree = reused ? row.tree : secondReviewTree
      if (reused && passTree !== tree) { state.open.clear(); state.consider.clear() }
      if (!reused || Array.isArray(row.findings)) mergeReviewFindings(state, 'tech-lead', {
        findings: Array.isArray(row.findings) ? filterFindingIds(row.findings, drops) : [],
        closed: reused ? [] : reviewClosures(acceptedReview(details, row)),
      })
      passTree = row.verdict === 'pass' && validOid(tree) ? tree : undefined
      checkedTree = secondReviewTree = details = undefined
    }
  }
  if (passTree) return { tree: passTree, findings: [...orderedFindings(state.open), ...orderedFindings(state.consider)].map(({ finding }) => finding) }
}

function finishCarries(prefix, blocking, drops) {
  const reviewerShouldFixes = finishShouldFixes(prefix, 'reviewer', blocking, drops)
  const techLeadPass = finishTechLeadPass(prefix, drops)
  const techLeadShouldFixes = techLeadPass ? [] : finishShouldFixes(prefix, 'tech-lead', blocking, drops)
  return { reviewerShouldFixes, techLeadPass, techLeadShouldFixes }
}

// The blocking findings and the carries a fixed-plan finish imports from the rows before a stop.
function importedFindings(rows, before, judge, reviewStart, reason, drops, origins) {
  const publishedRebase = reason === 'published-rebase'
  const blocking = finishFindings(rows, before, judge, reviewStart, publishedRebase ? undefined : drops, origins)
  return { blocking, ...(publishedRebase ? { reviewerShouldFixes: [], techLeadShouldFixes: [] } : finishCarries(rows.slice(0, before), blocking, drops)) }
}

const REVIEW_ROLES = Object.freeze(['reviewer', 'tech-lead'])
const readableFinding = (finding) => ['must-fix', 'should-fix'].includes(finding?.severity)
  && [finding.id, finding.location, finding.summary].every((value) => typeof value === 'string' && terminalLine(value) !== '')
// One key for a recorded finding, with or without the seat an import adds to it.
const slotKey = (role, finding) => JSON.stringify([role, { ...finding, role: undefined }])

const firstLine = (text) => text.trim().split(/[\r\n\u2028\u2029]/, 1)[0]

// A non-object finding slot gets its own object, so two equal bad slots are still counted as two.
const boxSlots = (findings) => Array.isArray(findings) ? findings.map((finding) => isObject(finding) ? finding : { unreadable: finding }) : findings
function boxRow(row) {
  const envelope = row.outcome?.envelope, details = envelope?.details
  return { ...row, findings: boxSlots(row.findings),
    ...(details?.findings ? { outcome: { ...row.outcome, envelope: { ...envelope, details: { ...details, findings: boxSlots(details.findings) } } } } : {}) }
}

// An ordinary review return. The removed outward-check rows are marked, or are uncounted and have no `dropped` list.
const reviewReturn = (row) => REVIEW_ROLES.includes(row.role) && !row.outwardReview && row.outwardCheck !== true
  && !(row.counted === false && !Object.hasOwn(row, 'dropped'))

// One review of a seat: its turns, the last return of each part (`''` is unsplit) and its stage-end outcome.
const blankReview = () => ({ turns: new Set(), returned: new Set(), attempts: new Map(), end: undefined })
const acceptingEnd = (end) => Boolean(end?.envelope) && !end.reused && !end.halt
// Its own stage-end proves the loop accepted no review, so it owes no verdict.
const refusedEnd = (end) => Boolean(end) && Boolean(end.halt || end.threw || !end.envelope)
// An absent count is 0. Any other value that is not a count is unknown (undefined).
function omittedCount(details) {
  const count = details?.findings_omitted
  if (count === undefined) return 0
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined
}
const reviewName = (role, part) => typeof part === 'string' && part ? `${role} part ${terminalLine(part)}` : role
const turnName = (role, id) => typeof id === 'string' && terminalLine(id) ? `${role} turn ${terminalLine(id)}` : `${role} turn`

// The details of a return the loop accepted. A turn error alone does not refuse one.
const attemptDetails = (row) => row && Array.isArray(row.defects) && !row.defects.length && row.error === null
  && row.parsed?.status === 'done' && row.parsed.id === row.id ? row.parsed.details : undefined

// The omitted count of a verdict whose stage-end gives none, from that review's returns. It adds no closure.
function recordedOmissions(role, { turns, attempts, end }, verdict, findings) {
  let omitted = 0
  const unknown = []
  if (!turns.size && !attempts.size && !acceptingEnd(end)) return { omitted, unknown }
  const split = [...attempts.keys()].some(Boolean)
  const seam = attempts.get('seam')?.reviewAssignment
  const expected = !split ? [''] : Array.isArray(seam?.parts) ? [...seam.parts.map((part) => part?.id), 'seam'] : ['seam']
  for (const part of expected) {
    const row = attempts.get(part), details = attemptDetails(row)
    // Combined IDs are rewritten, so a part is matched by its round and an unsplit return by what it said.
    const matches = details && (split ? Array.isArray(seam?.parts) && row.reviewAssignment?.roundId === seam.roundId
      : details.verdict === verdict && isDeepStrictEqual(boxSlots(details.findings), findings))
    const count = omittedCount(details)
    if (matches && count !== undefined) omitted += count
    else unknown.push(reviewName(role, part))
  }
  return { omitted, unknown }
}

// What the rows record about their reviews beyond what a finish pass imports: freshness, and what cannot be read.
function reviewEvidence(rows) {
  const latest = new Map(), advisories = new Map(), records = [], pending = new Map()
  // The reviews of each seat that no verdict covers yet, the newest last.
  const waiting = new Map(REVIEW_ROLES.map((role) => [role, [blankReview()]]))
  // The newest review takes a seat's row. One with its stage-end takes no more: the next stage-start was lost.
  const current = (role) => {
    const reviews = waiting.get(role)
    if (reviews.at(-1).end) reviews.push(blankReview())
    return reviews.at(-1)
  }
  // `stale` holds each seat with no verdict since a builder turn ended.
  const stale = new Set()
  // The current outward scan, and the newest one that ran and has no envelope row.
  let scan = {}, lost
  // A scan with its stage-end takes no more rows, nor does one with another id: the next stage-start was lost.
  const outwardScan = (id) => {
    if (scan.ended || id !== undefined && scan.id !== undefined && scan.id !== id) scan = {}
    scan.id ??= id
    return scan
  }
  let reviewed = false
  for (const row of rows) {
    const logical = journalReview(row, pending)
    // Any of a builder turn's rows shows it ended. A turn before the first review leaves nothing unreviewed.
    if ((row.role === 'builder' && (row.event === 'seat-turn' || row.event === 'envelope')
      || row.event === 'stage-end' && (row.outcome?.envelope?.role === 'builder' || skippedFix(row)))
      && (reviewed || [...waiting.values()].flat().some(({ turns, attempts, end }) => turns.size || attempts.size || end))) for (const role of REVIEW_ROLES) stale.add(role)
    if (publicationStart(row) || stageStart(row, 'base-paths')) for (const reviews of waiting.values()) reviews.push(blankReview())
    const seat = row.stage === 'review' ? 'reviewer' : row.stage === 'second-review' ? 'tech-lead' : null
    if (seat && row.event === 'stage-start') waiting.get(seat).push(blankReview())
    if (seat && row.event === 'stage-end') current(seat).end = row.outcome ?? {}
    // A reused pass covers the current tree. Its row and its stage-end each say so.
    if (row.event === 'review-reused') stale.delete(row.role)
    if (seat && row.event === 'stage-end' && row.outcome?.reused === true) stale.delete(seat)
    // Only an envelope row holds an outward report, so only a later one retires a scan that lost its own.
    if (stageStart(row, 'outward-review')) scan = {}
    if (row.event === 'seat-turn' && row.role === 'reviewer' && row.stage === 'outward-review') {
      const own = outwardScan(row.id)
      if (!own.returned) lost = own
    }
    if (row.event === 'envelope' && row.outwardReview === true) {
      outwardScan(row.id).returned = true
      lost = undefined
    }
    if (row.event === 'stage-end' && row.stage === 'outward-review') {
      const own = outwardScan()
      own.ended = true
      if (!own.returned && ['done', 'unmeasured'].includes(row.outcome?.status)) {
        own.reason = row.outcome.reason
        lost = own
      }
    }
    // A run can die between a review turn and its envelope row. Old check turns are uncounted.
    if (row.event === 'seat-turn' && REVIEW_ROLES.includes(row.role) && row.counted !== false
      && !(typeof row.stage === 'string' && row.stage.startsWith('outward-'))) current(row.role).turns.add(row.id)
    // The last attempt of a seat or split part stands for it within its review.
    if (row.event === 'envelope' && reviewReturn(row)) {
      const review = current(row.role), part = row.reviewAssignment?.id
      review.returned.add(row.id)
      review.attempts.set(typeof part === 'string' ? part : '', row)
    }
    if (row.event !== 'verdict' || row.status !== 'reviewed') continue
    const role = row.role ?? 'reviewer'
    if (!REVIEW_ROLES.includes(role)) continue
    reviewed = true
    stale.delete(role)
    // A verdict covers the newest review only. An earlier one that may have been accepted stays unread.
    const reviews = waiting.get(role), own = reviews.at(-1)
    waiting.set(role, [...reviews.slice(0, -1).filter((review) => !refusedEnd(review.end)), blankReview()])
    if (!logical || !['pass', 'changes-needed'].includes(row.verdict) || !Array.isArray(row.findings)) {
      latest.delete(role)
      records.push(`${role} verdict`)
      continue
    }
    // A stage-end matched without its own review's is an earlier review's, so its count is not this one's.
    const omitted = logical.review && own.end ? omittedCount(logical.review) : undefined
    latest.set(role, { ...logical, ...(omitted === undefined
      ? recordedOmissions(role, own, row.verdict, logical.findings) : { omitted, unknown: [] }) })
    const settled = new Set([...reviewClosures(logical.review).map((entry) => entry?.id),
      ...logical.findings.filter((finding) => ['should-fix', 'consider'].includes(finding?.severity)).map((finding) => finding.id)])
    for (const [finding, seat] of advisories) if (seat === role && hasFindingId(finding) && settled.has(finding.id)) advisories.delete(finding)
    // The carries hold a should-fix with a valid ID and apply its closures. Any other advisory is kept here.
    for (const finding of logical.findings) {
      if (!['must-fix', 'consider'].includes(finding.severity) && !(finding.severity === 'should-fix' && hasFindingId(finding))) advisories.set(finding, role)
    }
  }
  for (const [role, reviews] of waiting) for (const { turns, returned, attempts, end } of reviews) {
    const names = [...[...attempts.keys()].map((part) => reviewName(role, part)), ...[...turns].filter((id) => !returned.has(id)).map((id) => turnName(role, id))]
    records.push(...new Set(names.length || !acceptingEnd(end) ? names : [role]))
  }
  for (const { unknown } of latest.values()) records.push(...unknown)
  const why = typeof lost?.reason === 'string' ? terminalLine(lost.reason) : ''
  const lostOutward = lost && `${turnName('outward review', lost.id)}${why && `, ${why}`}`
  return { reviewed: reviewed || records.length > 0 || Boolean(lost), stale, latest, advisories, records, lostOutward }
}

// The lines a stop report adds: the open findings `--return` would import at `stopAt`. Empty before any review.
export function stoppedFindingsReport(d, { taskDir, rows: recorded, stopAt, reason, skippedLines = [] }) {
  const rows = recorded.map(boxRow)
  const { reviewed, stale, latest, advisories, records, lostOutward } = reviewEvidence(rows.slice(0, stopAt))
  if (!reviewed) return []
  // With no verdict since the builder turn, no seat is named. Otherwise only a stale seat with findings is.
  const since = (seats) => {
    const all = stale.size === REVIEW_ROLES.length
    const behind = all ? undefined : [...stale].find((role) => seats.has(role))
    return all || behind ? `, ${behind ? `${behind} ` : ''}not reviewed since the last builder turn (they may already be fixed)` : ''
  }
  const origins = new Map()
  let imported, reviewStart
  try {
    const spec = readJson(d, join(taskDir, 'lean.json'), 'the lane spec')
    const tier = raisedTier(spec?.tier, rows)
    // The tier decides which seats' findings are imported, so an unknown one leaves the list unknown.
    if (!TIERS.includes(tier)) throw new FinishRefusal('finish-unreadable', 'the lane spec has no known tier')
    reviewStart = finishReviewStart(rows, stopAt, previousRecovery(d, taskDir, stopAt))
    imported = importedFindings(rows, stopAt, tier === 'judge', reviewStart, reason, undefined, origins)
  } catch (error) {
    if (!(error instanceof FinishRefusal)) throw error
    return [`Open findings${since(new Set(latest.keys()))}: unread (${terminalLine(error.message)})`]
  }
  if (lostOutward && reason !== 'published-rebase') records.push(lostOutward)
  // A return also sends a pending outward batch to the builder. After that batch the items go to the PR.
  let outward = []
  try {
    const seed = reason === 'published-rebase' ? undefined : finishOpenHistory(rows.slice(0, stopAt), 'finish-unreadable', reviewStart).outwardSeed
    const note = seed && outwardReportNote(seed.report)
    const pending = seed?.batchPending
      ? outwardPoints(seed.report, new Set(seed.closedDocs)).filter(({ resolved }) => !resolved) : []
    outward = [
      ...(pending.length ? [`Open outward items: ${pending.length}`] : []),
      ...pending.map(({ id, item }) => `  ${terminalLine(id ?? item.id)} ${outwardLine({ item: { ...item, summary: firstLine(item.summary) } })}`),
      ...(note ? [`Outward review: ${terminalLine(note)}`] : []),
    ]
  } catch (error) {
    if (!(error instanceof FinishRefusal)) throw error
    records.push(`outward review: ${terminalLine(error.message)}`)
  }
  const { blocking, reviewerShouldFixes, techLeadShouldFixes, techLeadPass } = imported
  const seated = [
    ...blocking.findings.map((finding) => [finishFindingRole(finding, blocking.findingsRole), finding]),
    ...reviewerShouldFixes.map((finding) => ['reviewer', finding]),
    ...[...techLeadShouldFixes, ...(techLeadPass?.findings ?? [])].map((finding) => ['tech-lead', finding]),
  ]
  // Equal copies are listed once. The same ID with another severity or text is another finding.
  const open = new Map(), unread = new Map(advisories), listedSlots = []
  for (const severity of ['must-fix', 'should-fix']) for (const [role, finding] of seated) {
    if (finding.severity !== severity || !readableFinding(finding)) continue
    open.set(slotKey(role, finding), { role, finding })
    listedSlots.push(origins.get(finding) ?? finding)
  }
  for (const [role, finding] of seated) if (finding.severity !== 'consider' && !readableFinding(finding)) unread.set(origins.get(finding) ?? finding, role)
  for (const slot of listedSlots) unread.delete(slot)
  const names = [...unread].map(([finding, role]) => `${role} ${typeof finding.id === 'string' && terminalLine(finding.id) ? terminalLine(finding.id) : 'finding without an ID'}`)
  let unreadCount = names.length, considers = 0
  for (const [role, { findings, omitted }] of latest) {
    considers += new Set(findings.filter((finding) => finding.severity === 'consider').map((finding) => finding.id ?? finding)).size
    if (Number.isSafeInteger(omitted) && omitted > 0) { unreadCount += omitted; names.push(`${omitted} omitted by ${role}`) }
  }
  records.push(...skippedLines.map((line) => `journal row ${line}`))
  const listed = [...open.values()]
  const count = (severity) => listed.filter(({ finding }) => finding.severity === severity).length
  return [
    `${unreadCount || records.length ? 'Readable open findings' : 'Open findings'}${since(new Set(listed.map(({ role }) => role)))}: ${count('must-fix')} must-fix, ${count('should-fix')} should-fix, ${considers} consider`,
    ...listed.map(({ role, finding: { severity, id, location, summary } }) =>
      `  ${severity} ${role} ${terminalLine(id)} ${terminalLine(location)} — ${terminalLine(firstLine(summary))}`),
    ...outward,
    ...(unreadCount ? [`Unread findings: ${unreadCount} (${names.join('; ')})`] : []),
    ...(records.length ? [`Unread records: ${records.length} (${records.join('; ')}); their findings are unknown`] : []),
  ]
}

// The finish spec for a stop: the stop, the findings still open at that point of the journal, and the turn offset.
function finishFor(d, taskDir, rows, stopped, before, plan, judge, reviewStart, laneOverlapStop, drops, { carryReviewer = true } = {}) {
  const { subject, plan_path: planPath } = plan
  const { turnOffset, checksSpent } = issuedTurns(d, taskDir, rows)
  const prefix = rows.slice(0, before)
  const rulings = prefix.findLast((row) => row.event === 'lead-rulings')?.rulings
  const snapshot = carryReviewer && prefix.findLast((row) => row.event === 'verdict' && row.status === 'reviewed'
    && (row.role === undefined || row.role === 'reviewer') && ['pass', 'changes-needed'].includes(row.verdict)
    && Object.hasOwn(row, 'reviewerSnapshot'))?.reviewerSnapshot
  const publishedRebase = stopped.reason === 'published-rebase'
  const { blocking, reviewerShouldFixes, techLeadPass, techLeadShouldFixes } = importedFindings(rows, before, judge, reviewStart, stopped.reason, drops)
  // The choice for this stop is later than its verdict, unlike the imported findings.
  const overlapAccepted = laneOverlapStop === true ? rows.flatMap((row, index) => (index < before || row.stopAt === before)
    && row.event === 'lane-overlap-decision' && row.choice === 'accept' && Array.isArray(row.pairs) ? row.pairs : []) : []
  return {
    planPath, subject, filesInScope: plan.files_in_scope ?? null, testsRequired: planPath !== null && (!Array.isArray(plan.tests) || plan.tests.length > 0), ...(plan.planSummary ? { planSummary: plan.planSummary } : {}),
    stop: { reason: stopped.reason, observation: stopped.observation ?? null },
    ...blocking,
    ...(validReviewerSnapshot(snapshot) ? { reviewerSnapshot: { base: snapshot.base, tree: snapshot.tree } } : {}),
    ...(publishedRebase ? {} : finishOpenHistory(prefix, 'finish-unreadable', reviewStart, drops)),
    ...(reviewerShouldFixes.length ? { reviewerShouldFixes } : {}),
    ...(techLeadShouldFixes.length ? { techLeadShouldFixes } : {}),
    ...(techLeadPass ? { techLeadPassTree: techLeadPass.tree } : {}),
    ...(techLeadPass?.findings.length ? { techLeadPassFindings: techLeadPass.findings } : {}),
    ...(Array.isArray(rulings) && rulings.length ? { rulings } : {}),
    ...(overlapAccepted.length ? { overlapAccepted } : {}),
    turnOffset, checksSpent,
  }
}

function releaseClaim(d, claim) {
  try { d.rmSync(claim, { force: true }) } catch { /* preserve the primary outcome */ }
}

// Writes finish.json and spawns the detached run; a launch that fails releases the claim, so the lane can be retried.
function launch(d, { crewRoot, taskDir, spec, finish, resume, claim, decisionClaim, recovery, drops }) {
  // A resumed pause runs the paused run's own spec, and leaves finish.json as that run wrote it.
  const specPath = join(taskDir, resume ? 'resume.json' : 'finish.json')
  const started = join(crewRoot, 'briefs', 'started')
  const log = join(started, `${spec.id}.run.log`)
  const warnPid = () => {
    try { d.log('crew finish: run pid not recorded; finish, record-pr and closeout cannot prove this run dead') } catch { /* preserve the launch outcome */ }
  }
  let pid, startedAt, linuxIdentity
  try {
    d.mkdirSync(started, { recursive: true })
    d.writeFileSync(specPath, `${JSON.stringify(resume ?? { ...spec, shape: 'finish', finish }, null, 2)}\n`)
    // Until the child PID is recorded, the stop claim must not prove only the launcher dead.
    d.writeFileSync(claim, LAUNCH_PENDING)
    d.rmSync(join(taskDir, 'run.pid'), { force: true })
    try {
      // A resumed run writes the checkout just compared, whatever repository or index this shell names. The two
      // pathspec modes are off because its `git add --literal-pathspecs` dies beside them.
      pid = d.spawnDetached(process.execPath, [LEAN, specPath], { cwd: spec.cwd, log, env: resume ? { ...gitRepoEnv(), GIT_GLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' } : undefined })
      startedAt = d.now()
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('no valid pid')
      linuxIdentity = captureIdentity(pid, d.pidIdentityIO)
    } catch (error) {
      if (recovery && !writeRunPid(taskDir, recovery.pid, d, recovery.startedAt, recovery.linuxIdentity)) warnPid()
      throw error
    }
  } catch (error) {
    releaseClaim(d, claim)
    throw error
  }
  for (const path of decisionClaim ? [claim, decisionClaim] : [claim]) {
    try { d.writeFileSync(path, pidRecord(pid, startedAt, !!finish.republish, linuxIdentity)) } catch { /* the detached run may already be active */ }
  }
  if (!writeRunPid(taskDir, pid, d, startedAt, linuxIdentity)) warnPid()
  try { d.holdIdleSleep(pid, d) } catch { /* best-effort idle assertion */ }
  try {
    d.log(`crew finish: lane=${spec.id} ${finish.republish ? `rebase=${finish.republish.pr.url}` : `stop=${finish.stop.reason} findings=${finish.findings.length}`} pid=${pid}`)
    d.log(`  worktree ${spec.cwd}`)
    d.log(`  log      ${log}`)
    d.log(`  spec     ${specPath}`)
    const ignored = [...drops.bySource.values()].reduce((total, count) => total + count, 0) - drops.retained
    if (ignored > 0) d.log(`crew finish: ${ignored} ${ignored === 1 ? 'finding with a malformed ID' : 'findings with malformed IDs'} ignored`)
  } catch { /* logging cannot undo a live launch */ }
  return { lane: spec.id, worktree: spec.cwd, specPath, pid }
}

export function claimStop(d, lane, taskDir, at) {
  return claimStopFile(d, taskDir, at,
    (claim) => new FinishRefusal('finish-running', `lane ${lane} may still be running; claim ${claim}`),
    (error) => new FinishRefusal('finish-unreadable', `cannot claim lane ${lane}: ${error?.code ?? error?.message}`))
}

const onLaneBranch = (d, spec) => {
  const branch = d.git(spec.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return branch?.status === 'green' && typeof spec.branch === 'string' && String(branch.stdout ?? '').trim() === spec.branch
}

// Repairs repeat envelope rows; issued IDs and files also survive a missing journal write.
// Every later finish pass must stay above the planning resume's IDs too.
function issuedTurns(d, taskDir, rows) {
  let turnOffset = rows.filter((row) => row.event === 'envelope').length, plannerTurn = 0
  const issued = (value) => {
    const match = /\.(planner|builder|reviewer|tech-lead|lead)\.(\d+)(?:\.|$)/.exec(String(value))
      ?? /^(planner|builder|reviewer|tech-lead|lead)-(\d+)\.json$/.exec(String(value))
    const n = Number(match?.[2])
    if (!Number.isSafeInteger(n) || n < 1) return
    turnOffset = Math.max(turnOffset, n)
    if (match[1] === 'planner') plannerTurn = Math.max(plannerTurn, n)
  }
  const checks = new Set()
  for (const row of rows) {
    issued(row.id ?? row.parsed?.id)
    const marked = row.outwardCheck === true ? [row.id] : row.event === 'stage-end' && ['outward-check', 'outward-rerun'].includes(row.stage) && Array.isArray(row.outcome?.checks)
      ? row.outcome.checks.map((check) => check?.turnId) : []
    for (const id of marked) if (typeof id === 'string' && /\.reviewer\.[1-9]\d*$/.test(id)) { checks.add(id); issued(id) }
  }
  for (const name of d.readdirSync(taskDir)) issued(name)
  for (const role of AGENT_ROLES) {
    const dir = join(taskDir, 'lean', role)
    if (d.existsSync(dir)) for (const name of d.readdirSync(dir)) {
      issued(name)
      if (role !== 'reviewer' || !/\.reviewer\.[1-9]\d*\.jsonl$/.test(name)) continue
      try {
        const header = JSON.parse(d.readFileSync(join(dir, name), 'utf8').split('\n', 1)[0])
        if (header?.type === 'prompt' && typeof header.text === 'string' && header.outwardCheck !== true) continue
      } catch { /* A damaged header might have issued a checker. Charge it. */ }
      checks.add(name.slice(0, -'.jsonl'.length))
    }
  }
  return { turnOffset, plannerTurn, checksSpent: Math.min(MAX_OUTWARD_CHECKS, checks.size) }
}

// Only a planning attempt with no build evidence can reopen planning.
function planningReturn(d, taskDir, rows, stopped, stopAt) {
  const before = rows.slice(0, stopAt)
  if (before.some(buildEvidence)) return null
  if (d.readdirSync(taskDir).some((name) => /^builder-\d+\.json$/.test(name))
    || (d.existsSync(join(taskDir, 'lean', 'builder')) && d.readdirSync(join(taskDir, 'lean', 'builder')).length)) return null
  const planAt = before.findLastIndex((row) => row.event === 'stage-start' && ['plan', 'replan'].includes(row.stage))
  if (planAt < 0 && stopped.stage !== 'plan') return null
  const lastStage = before.findLast((row) => row.event === 'stage-start')?.stage
  const stoppedIn = stopped.stage ?? lastStage
  if (!['plan', 'replan', 'lead'].includes(stoppedIn)) {
    // A planning continuation can stop on its initial fetch or rebase before it has a build.
    if (!['fetch', 'rebase'].includes(stoppedIn)) return null
    try { if (!JSON.parse(d.readFileSync(join(taskDir, 'finish.json'), 'utf8'))?.finish?.planning) return null } catch { return null }
  }
  const { turnOffset, plannerTurn } = issuedTurns(d, taskDir, rows)
  const recorded = before.findLast((row) => row.event === 'envelope' && row.role === 'planner' && String(row.id).endsWith(`.planner.${plannerTurn}`))
  const returnPath = plannerTurn ? join(taskDir, `planner-${plannerTurn}.json`) : null
  let parsed = null, error = null
  if (returnPath) try { parsed = JSON.parse(d.readFileSync(returnPath, 'utf8')) } catch (e) { error = e?.code ?? e?.message }
  const checked = validateEnvelope('planner', parsed, { archived: true })
  const accepted = recorded && before.lastIndexOf(recorded) >= planAt && !recorded.error && Array.isArray(recorded.defects) && recorded.defects.length === 0
    && recorded.parsed?.status === 'done' && parsed?.id === recorded.id && checked.defects.length === 0 && parsed.status === 'done'
    && JSON.stringify(recorded.parsed) === JSON.stringify(parsed)
  const leadStop = stopped.reason === 'lead-escalated' || stopped.stage === 'lead' || lastStage === 'lead'
  return {
    planning: { entry: accepted && leadStop ? 'lead' : 'planner', plan: accepted ? parsed : null,
      planner: { returnPath, parsed, defects: recorded?.defects ?? checked.defects, error: error ?? recorded?.error ?? null },
      observation: stopped.observation ?? null },
    turnOffset,
  }
}

function stoppedLane(d, lane, taskDir, rows, allowPlanning = false) {
  const stopped = rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')
  if (!stopped) throw new FinishRefusal('finish-premise', `lane ${lane} has not stopped`)
  // A stop the loop writes after a stage closed carries stage null, so the stage it stopped in is the last one started.
  const stopAt = rows.lastIndexOf(stopped)
  const stoppedIn = rows.slice(0, stopAt).findLast((row) => row.event === 'stage-start')?.stage ?? stopped.stage
  const planning = allowPlanning ? planningReturn(d, taskDir, rows, stopped, stopAt) : null
  const postBuildOverlap = stopped.reason === 'lane-overlap' && rows.slice(0, stopAt).some(buildEvidence)
  if (!planning && !postBuildOverlap && [stopped.stage, stoppedIn].some((stage) => stage === 'plan' || stage === 'baseline')) throw new FinishRefusal('finish-premise', `lane ${lane} stopped in the ${stoppedIn} stage, before any build`)
  return { stopped, stopAt, planning }
}

// Legacy decisions have no launch boundary and retain their chronological meaning.
const decidedAt = (row, at) => row.event === 'finish-decision' && (row.launchedAt === undefined || row.launchedAt > at)

function reportLane({ lane, root, deps = {} }) {
  const d = { ...defaultDeps(), ...deps }
  const crewRoot = root ?? d.crewRoot
  const loaded = recordLaneEnd(d, crewRoot, loadLane(d, lane, crewRoot))
  const { spec, rows } = loaded
  const { last, status } = checkFinishActivity(loaded)
  requireWorktree(d, spec)
  const pr = rows.findLast((row) => row.event === 'pr'), url = pr?.pr?.url
  if (pr && (status === 'done' || (last === pr && isObject(pr.pr) && pr.awaitingCi !== true))) {
    d.log(`crew finish: lane=${lane} published ${url ?? ''}`)
    return
  }
  if (last?.event === 'finish-decision' && last.choice === 'abandon') {
    d.log(`crew finish: lane=${lane} abandoned`)
    return
  }
  if (last?.event === 'finish-ready') {
    d.log(`crew finish: lane=${lane} stop=finish-ready`)
    return
  }
  if (!(last?.event === 'verdict' && last.status === 'stopped')) {
    if (rows.some((row) => row.event === 'verdict' && row.status === 'stopped')) throw new FinishRefusal('finish-running', `lane ${lane} has run again since it stopped`)
    throw new FinishRefusal('finish-premise', `lane ${lane} has not stopped`)
  }
  const { reason } = last
  const checkpoint = !Object.hasOwn(last, 'checkpoint') ? '' : last.checkpoint === null
    ? ` checkpoint=failed (${last.checkpointReason ?? 'reason not recorded'})` : ` checkpoint=${last.checkpoint}`
  d.log(`crew finish: lane=${lane} stop=${reason}${url ? ` ${url}` : ''}${checkpoint}`)
  const cause = reason === 'cleanup-unproven' ? last.observation?.stoppedFor : reason
  if (cause === 'seat-escalated' || cause === 'lead-escalated') {
    const { summary, question } = stopDetails(reason === cause ? last.observation : last.observation?.observation)
    if (summary !== null) d.log(`Summary: ${summary}`)
    if (question !== null) d.log(`Question:\n${question}`)
  } else if (reason === 'lane-overlap') {
    const chain = chainGuidance(rows, last)
    if (chain !== null) d.log(chain)
    else if (typeof last.observation?.question === 'string') d.log(`Question:\n${last.observation.question}`)
  }
  for (const line of stoppedFindingsReport(d, { taskDir: loaded.taskDir, rows, stopAt: rows.indexOf(last), reason })) d.log(line)
}

function reapDeadRunSeats(d, taskDir) {
  const reaped = reapLaneSeats({ dir: dirname(taskDir), alive: d.alive, kill: d.kill, spawnSync: d.spawnSync, sleep: d.sleep, now: d.now, processIdentityIO: d.processIdentityIO })
  for (const record of reaped.stopped) d.log(stoppedSeatLine(record))
  for (const record of reaped.unproven) d.log(`seat ${record.role}${record.pgid == null ? '' : ` pgid ${record.pgid}`}: not proven stopped`)
}

// The recorded stop is history. Re-prove ownership under the current stop claim before recovering seats or launching.
function requireDeadRecovery(d, lane, taskDir, stopped) {
  let record
  try {
    record = parsePidRecord(d.readFileSync(join(taskDir, 'run.pid'), 'utf8'))
    if (record && record.pid === stopped.observation?.pid && record.startedAt === stopped.observation?.startedAt
      && JSON.stringify(record.linuxIdentity) === JSON.stringify(stopped.observation?.linuxIdentity) && recordAlive(d.alive, record) === false) return record
  } catch { /* no current proof */ }
  throw new FinishRefusal('finish-running', `lane ${lane}'s run is no longer proven dead`)
}

export function finishLane({ lane, root, deps = {}, guidance, priorReviewRounds = 0, recoveredStopAt, expected, decisionClaim }) {
  const d = { ...defaultDeps(), ...deps }
  const crewRoot = root ?? d.crewRoot
  const current = expected ? requireUnchanged(d, lane, crewRoot, expected, 'claiming its decision') : loadLane(d, lane, crewRoot)
  finishProject(current.spec)
  const loaded = expected ? current : recordLaneEnd(d, crewRoot, current)
  const { taskDir, spec, rows, recordedTier } = loaded
  checkFinishActivity(loaded)
  requireWorktree(d, spec)
  if (rows.findLast((row) => row.event === 'verdict' && row.status === 'stopped')?.reason === 'paused') throw new FinishRefusal('finish-premise', `lane ${lane} is paused; resume it with crew finish ${lane} --return <file>`)
  const { stopped, stopAt, planning } = stoppedLane(d, lane, taskDir, rows, guidance !== undefined)
  if (stopped.reason === 'lane-overlap' && (!expected || guidance === undefined)) throw new FinishRefusal('finish-premise', 'use --return to answer the overlap stop')
  const died = stopped.reason === 'run-died'
  // A row after the stop means a run has re-entered the lane since: a second finish would race it.
  if (rows.slice(stopAt + 1).some((row) => row.event === 'stage-start' || row.event === 'finish-ready')) throw new FinishRefusal('finish-running', `lane ${lane} has run again since it stopped`)

  if (rows.some((row) => row.event === 'pr')) throw new FinishRefusal('finish-published', `lane ${lane} already has a recorded PR`)
  const lastCommit = rows.findLastIndex((row) => row.event === 'commit')
  const standing = lastCommit >= 0 && !rows.slice(lastCommit + 1).some((row) => row.event === 'finish-uncommit' || (row.event === 'stage-end' && row.stage === 'uncommit' && row.outcome?.status === 'green'))
  const head = rows[lastCommit]?.head
  let undo
  if (standing) {
    const local = d.git(spec.cwd, ['rev-parse', 'HEAD'])
    const now = String(local?.stdout ?? '').trim()
    const rebased = rows.slice(lastCommit + 1, stopAt).findLast((row) => row.event === 'stage-end' && row.stage === 'rebase' && row.outcome?.status === 'green')?.outcome
    if (local?.status === 'green' && typeof head === 'string' && head && now === head) {
      undo = { head, onto: `${head}^` }
    } else if (local?.status === 'green' && typeof head === 'string' && head && typeof rebased?.head === 'string' && rebased.head && typeof rebased.onto === 'string' && rebased.onto && now === rebased.head) {
      const parent = d.git(spec.cwd, ['rev-parse', `${now}^`])
      if (parent?.status !== 'green' || String(parent.stdout ?? '').trim() !== rebased.onto) throw new FinishRefusal('finish-committed', `lane ${lane}'s rebased build is not one commit on its rebase base`)
      undo = { head: now, onto: rebased.onto, committed: head }
    }
    if (!undo) throw new FinishRefusal('finish-committed', `lane ${lane}'s committed build is not the checkout HEAD`)
    if (!onLaneBranch(d, spec)) throw new FinishRefusal('finish-committed', `lane ${lane}'s checkout is not on its branch ${spec.branch}`)
    const remote = d.git(spec.cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${spec.branch}`])
    if (remote?.status !== 'green' || String(remote.stdout ?? '').trim() !== '') throw new FinishRefusal('finish-committed', `lane ${lane}'s remote branch exists or could not be checked`)
  }

  if (!planning && !rows.some((row) => row.event === 'envelope' && row.role === 'builder' && Array.isArray(row.defects) && row.defects.length === 0 && !row.error && (guidance === undefined ? ['done', 'insufficient'] : ['done', 'insufficient', 'escalate']).includes(row.parsed?.status) && row.parsed.id === row.id && (guidance === undefined || validateEnvelope('builder', row.parsed, { archived: true }).defects.length === 0))) throw new FinishRefusal('finish-no-build', `lane ${lane} has no schema-valid builder envelope in its journal`)

  const plan = planning ? planning.planning.plan : null
  const reviewStart = finishReviewStart(rows, stopAt, recoveredStopAt)
  const drops = findingDrops()
  const finish = finishFor(d, taskDir, rows, stopped, stopAt, planning ? (plan ? { ...plan.details, planSummary: plan.summary } : { subject: null, plan_path: null }) : planFor(d, lane, taskDir, recordedTier, rows), spec.tier === 'judge', reviewStart, spec.laneOverlapStop, drops, { carryReviewer: !planning })
  if (planning) Object.assign(finish, planning)
  if (guidance !== undefined) Object.assign(finish, { guidance, priorReviewRounds })
  if (!planning && (died || recoveredStopAt !== undefined)) finish.recoveredStopAt = Math.min(recoveredStopAt ?? stopAt, stopAt)
  const claim = claimStop(d, lane, taskDir, stopAt)
  let recovery
  try {
    // A previous claimant may have finished while this call was probing the remote.
    requireUnchanged(d, lane, crewRoot, loaded, 'claiming its stop')
    requireWorktree(d, spec)
    if (died) recovery = requireDeadRecovery(d, lane, taskDir, stopped)
    if (standing) {
      const local = d.git(spec.cwd, ['rev-parse', 'HEAD'])
      if (local?.status !== 'green' || String(local.stdout ?? '').trim() !== undo.head) throw new FinishRefusal('finish-committed', `lane ${lane}'s committed build is not the checkout HEAD`)
      // The reset moves whichever branch is checked out: another branch at the same commit must never be reset.
      if (!onLaneBranch(d, spec)) throw new FinishRefusal('finish-committed', `lane ${lane}'s checkout is not on its branch ${spec.branch}`)
    }
    endJournalLine(d, loaded)
    if (standing) {
      if (d.git(spec.cwd, ['reset', '--soft', undo.onto])?.status !== 'green') throw new FinishRefusal('finish-committed', `lane ${lane}'s committed build could not be reset`)
      try { d.appendFileSync(join(taskDir, 'journal.jsonl'), `${JSON.stringify({ event: 'finish-uncommit', lane, at: d.now(), ...undo })}\n`) } catch (error) {
        throw new FinishRefusal('finish-unreadable', `cannot record finish-uncommit for lane ${lane}: ${error?.code ?? error?.message}`)
      }
    }
    if (died) reapDeadRunSeats(d, taskDir)
  } catch (error) {
    releaseClaim(d, claim)
    throw error
  }
  return launch(d, { crewRoot, taskDir, spec, finish, claim, decisionClaim, recovery, drops })
}

const NOTES_HEADING = '## Operator notes'

function readDecisionNotes(d, choice, file) {
  const stdin = choice === 'return' && file === '-'
  const source = stdin ? 'stdin' : `the ${choice === 'return' ? 'guidance' : 'notes'} file ${file}`
  let notes
  try { notes = d.readFileSync(stdin ? 0 : file, 'utf8') } catch (error) {
    throw new FinishRefusal('finish-unreadable', `cannot read ${source}: ${error?.code ?? error?.message}`)
  }
  if (stdin && notes === '') throw new FinishRefusal('finish-unreadable', 'stdin is empty')
  return notes
}

function retainReturnNotes(d, taskDir, notes) {
  for (let n = 1; ; n++) {
    const notesFile = `return-notes-${n}.txt`
    try {
      d.writeFileSync(join(taskDir, notesFile), notes, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      let notesError
      try { notesError = describeError(error) } catch { notesError = { code: null, message: 'unprintable error' } }
      return { notesFile: null, notesError }
    }
    return { notesFile }
  }
}

function decisionRow(d, { lane, taskDir, spec, rows }, choice, notes = null, project) {
  return { event: 'finish-decision', lane, choice, at: d.now(),
    ...(choice === 'return' ? { launchedAt: rows.length } : {}),
    notesSha256: notes === null ? null : createHash('sha256').update(notes).digest('hex'),
    ...(choice === 'return' ? retainReturnNotes(d, taskDir, notes) : {}),
    ...(choice === 'accept' && Object.hasOwn(spec, 'onboarded') ? { onboarding: { start: spec.onboarded, finish: project.onboarded.hash } } : {}),
  }
}

const reviewCount = (rows) => Math.max(
  rows.filter((row) => row.counted !== false && row.event === 'verdict' && row.status === 'reviewed' && row.role !== 'tech-lead').length,
  new Set(rows.flatMap((row, index) => row.counted !== false && row.event === 'envelope' && row.role === 'reviewer'
    ? [typeof row.reviewAssignment?.roundId === 'string' ? row.reviewAssignment.roundId : typeof row.id === 'string' ? row.id : index] : [])).size,
)

// One decision per stop or ready row: the claim is exclusive and taken before any effect, so overlapping decisions cannot both act.
function claimDecision(d, lane, taskDir, at) {
  return claimPidFile(d, taskDir, `finish-decision-${at}`,
    (claim) => new FinishRefusal('finish-decided', `lane ${lane} has a decision in progress or already made on this finish run; claim ${claim}`),
    (error) => new FinishRefusal('finish-unreadable', `cannot claim a decision on lane ${lane}: ${error?.code ?? error?.message}`),
    () => {
      // The stop claim can still prove child ownership if the decision claim handoff failed.
      try {
        return provenQuiet(d.readFileSync.bind(d), d.alive.bind(d), join(taskDir, `finish-${at}.claim`))
      } catch (error) { return error?.code === 'ENOENT' }
    })
}

const decisionLine = (notes) => notes.split(/\r?\n/, 1)[0].trim()

// Overlap choices are scoped to one verdict. Repeating a Chain directive never releases it.
function overlapResponse(lane, rows, stopAt, notes, laneOverlapStop) {
  const stop = rows[stopAt]
  if (stop.reason !== 'lane-overlap') return null
  const { pairs, question } = stop.observation ?? {}
  const self = `lane:${lane}`
  if (!Array.isArray(pairs) || !pairs.length || pairs.some((pair) => typeof pair?.path !== 'string' || !pair.path || pair.holder === self
    || typeof pair.holder !== 'string' || !/^(?:lane:[a-z0-9][a-z0-9-]{0,62}|pr:[1-9]\d*)$/.test(pair.holder))) {
    throw new FinishRefusal('finish-unreadable', 'the overlap stop has invalid holder or path evidence')
  }
  const previous = overlapDecision(rows, stopAt)
  const refuse = () => new FinishRefusal('finish-unreadable', typeof question === 'string' ? question : 'provide chain or a complete merge-order on the first line')
  let line = decisionLine(notes)
  if (previous && line !== 'chain' && !line.startsWith('merge-order:')) {
    if (previous.choice !== 'accept') return null // An ordinary return releases Chain.
    if (!Array.isArray(previous.mergeOrder)) throw refuse()
    line = `merge-order: ${previous.mergeOrder.join(' ')}`
    notes = `${line}\n${notes}`
  }
  let choice, mergeOrder
  if (line === 'chain') choice = 'chain'
  else if (line.startsWith('merge-order:')) {
    choice = 'accept'
    mergeOrder = line.slice('merge-order:'.length).trim().split(/\s+/)
    const ids = new Set([self, ...pairs.map(({ holder }) => holder)])
    if (mergeOrder.length !== ids.size || !mergeOrder.every((id) => ids.delete(id))) throw refuse()
  } else throw refuse()
  const replacesChain = laneOverlapStop === true && previous?.choice === 'chain' && choice === 'accept'
  if (previous && !replacesChain && (previous.choice !== choice || !isDeepStrictEqual(previous.mergeOrder, mergeOrder))) {
    throw new FinishRefusal('finish-decided', 'the overlap decision was already recorded; send ordinary guidance to continue')
  }
  return { choice, guidance: notes, record: !previous || replacesChain ? { choice, stopAt, pairs, ...(mergeOrder ? { mergeOrder } : {}) } : null }
}

function classifyChain(d, current, choice, file) {
  let chainStop, guidance, notesError
  if (choice === 'return' && current.spec?.laneOverlapStop === true && typeof file === 'string') {
    const { status, last } = journalState(current.rows)
    if (status === 'stopped' && last.reason === 'lane-overlap') {
      // Read once, including stdin. Let admission and the stop checks precede a read refusal.
      try { guidance = readDecisionNotes(d, choice, file) } catch (error) { notesError = error }
      if (guidance !== undefined && decisionLine(guidance) === 'chain') chainStop = last
    }
  }
  return { chainStop, guidance, notesError }
}

function finishProject(spec) {
  try { return requireLaneProject(spec) } catch (error) {
    if (error instanceof OnboardRefusal) throw new FinishRefusal(error.reason, error.message.replace(`${error.reason}: `, ''))
    throw error
  }
}

async function admitFinish(d, crewRoot, loaded, what) {
  const { lane, rows, spec } = loaded
  const limit = spec.project?.maxActiveLanes
  if (limit === undefined) return
  const cwd = spec?.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return
  const locator = rows[0]?.event === 'start-locator' && rows[0].lane === lane ? rows[0] : null
  let commonDir
  try { commonDir = gitCommonDir(d, cwd) } catch {
    // Legacy lanes without a resolvable project stay on the old path.
    if (locator?.worktree === cwd && typeof locator.commonDir === 'string' && isAbsolute(locator.commonDir)) {
      try { commonDir = d.realpathSync(locator.commonDir) } catch { /* no owning checkout remains */ }
    }
  }
  if (!commonDir) return
  const release = await admitLane({ crewRoot, commonDir, limit, exclude: lane }, d,
    (reason, message) => new FinishRefusal(reason === MAX_ACTIVE_LANES ? reason : reason === 'busy' ? 'lane-admission-busy' : 'finish-unreadable', message))
  try {
    if (release) requireUnchanged(d, lane, crewRoot, loaded, what)
    return release
  } catch (error) {
    release?.()
    throw error
  }
}

function checkFinishActivity({ lane, taskDir, rows }, choice, probe) {
  const { last, status, running } = journalState(rows)
  const readyAt = rows.findLastIndex((row) => row.event === 'finish-ready')
  // A stage in the new run can precede the parent's return decision, leaving journalState ready.
  const active = running || status === 'returned' || (status === 'ready-for-operator' && rows.slice(readyAt + 1).some((row) => row.event === 'run-start' || row.event === 'stage-start'))
  const recovering = active && probe && deadRun({ rows, taskDir, readFileSync: probe.readFileSync, alive: probe.alive })
  const unrecorded = choice !== 'accept' && unrecordedPublication(rows)?.outcome.pr
  if (unrecorded) {
    if (active && !recovering) throw new FinishRefusal('finish-running', `lane ${lane} has an open run and run.pid did not prove it dead`)
    throw new FinishRefusal('finish-published', publicationRepairMessage(lane, unrecorded))
  }
  return { last, status, readyAt, active, recovering }
}

function decisionState(loaded, choice, probe) {
  const { lane, rows } = loaded
  const { status, readyAt, active, recovering } = checkFinishActivity(loaded, choice, probe)
  const published = rows.some((row) => row.event === 'pr')
  if (published && (choice === 'abandon' || !active || recovering)) throw new FinishRefusal('finish-published', `lane ${lane} already has a recorded PR; close the PR before discarding the lane or fix the branch by hand`)
  if (recovering) return { readyAt, stopAt: rows.length }
  if (active) throw new FinishRefusal('finish-running', `lane ${lane} has an open run and run.pid did not prove it dead`)
  const stopAt = rows.findLastIndex((row) => row.event === 'verdict' && row.status === 'stopped')
  if ((choice === 'return' && stopAt > readyAt && status !== 'done') || (choice === 'abandon' && stopAt > readyAt)) {
    if (rows.slice(stopAt + 1).some((row) => decidedAt(row, stopAt))) throw new FinishRefusal('finish-decided', `lane ${lane} already has a decision on this stop`)
  } else {
    // A run that started or stopped after the ready row means the lane's last run did not end finish-ready.
    if ((choice === 'return' && status === 'done') || readyAt < 0 || stopAt > readyAt || rows.slice(readyAt + 1).some((row) => row.event === 'stage-start')) throw new FinishRefusal('finish-not-ready', `lane ${lane}'s last run did not end finish-ready`)
    if (rows.slice(readyAt + 1).some((row) => decidedAt(row, readyAt))) throw new FinishRefusal('finish-decided', `lane ${lane} already has a decision on this finish run`)
  }
  return { readyAt, stopAt }
}

// Accept publishes, return resumes, and abandon ends the lane. The decision claim stays once a decision is recorded or a run starts.
export async function decideFinish({ lane, root, choice, file, deps = {} }) {
  const d = { ...defaultDeps(), ...deps }
  const crewRoot = root ?? d.crewRoot
  if (!['accept', 'return', 'abandon'].includes(choice)) throw new FinishRefusal('finish-unreadable', `${JSON.stringify(choice)} is not a decision`)
  const current = loadLane(d, lane, crewRoot)
  const project = choice === 'abandon' ? undefined : finishProject(current.spec)
  const classification = classifyChain(d, current, choice, file)
  let release
  if (choice === 'return' && !classification.chainStop) {
    requireLaneLocation(crewRoot, current)
    decisionState(current, choice, d)
    release = await admitFinish(d, crewRoot, current, 'admitting its return')
  }
  let result
  try {
    result = await decideLoadedFinish(d, crewRoot, current, choice, file, classification, project)
  } finally { release?.() }
  if (result.choice === 'abandon') await finishMove(d, 'stopped', current.spec)
  return result
}

const finishMove = (d, move, spec) => moveBoard(move, spec, { deps: d.boardDeps, log: (line) => d.log(`crew finish: ${line}`) })

// The paused run goes on from its record: no finish pass, no new round budget.
function resumePausedLane(d, crewRoot, loaded, stopAt, notes) {
  const { lane, taskDir, spec, rows } = loaded
  if (rows.slice(stopAt + 1).some((row) => row.event === 'stage-start' || row.event === 'finish-ready')) throw new FinishRefusal('finish-running', `lane ${lane} has run again since it stopped`)
  if (rows.some((row) => row.event === 'pr')) throw new FinishRefusal('finish-published', `lane ${lane} already has a recorded PR`)
  const name = rows[stopAt].observation?.continuation
  let continuation, record
  try {
    continuation = join(taskDir, basename(name))
    record = readContinuation(continuation)
    if (record.spec.id !== lane || record.spec.cwd !== spec.cwd) throw new Error('it belongs to another lane')
  } catch (error) {
    throw new FinishRefusal('finish-unreadable', `cannot read lane ${lane}'s pause record: ${error?.code ?? error?.message}`)
  }
  requireWorktree(d, spec)
  // The resumed run keeps its results and runs its git steps, so the checkout must be as it paused.
  const drift = checkoutDrift(spec.cwd, record.checkout)
  if (drift) {
    const [oid, ref] = record.checkout.head.split('\n')
    const listed = (kind, paths) => paths.length
      ? `; ${kind} paths: ${JSON.stringify(paths.slice(0, DIRTY_PATHS_MAX))}${paths.length > DIRTY_PATHS_MAX ? ` and ${paths.length - DIRTY_PATHS_MAX} more` : ''}` : ''
    const unreadable = drift.unreadable ?? []
    const what = `${drift.unreadable ? 'cannot be read' : 'changed while it was paused'}${drift.head ? ' (branch or HEAD)' : ''}`
    throw new FinishRefusal('finish-worktree', `lane ${lane}'s checkout ${what}${listed('unreadable', unreadable)}${listed('changed', drift.paths.filter((path) => !unreadable.includes(path)))}. Restore it, on ${ref} at ${oid}, and return it again`)
  }
  const claim = claimDecision(d, lane, taskDir, stopAt)
  let launched = false
  try {
    requireUnchanged(d, lane, crewRoot, loaded, 'claiming its decision')
    const stopClaim = claimStop(d, lane, taskDir, stopAt)
    try {
      requireUnchanged(d, lane, crewRoot, loaded, 'claiming its stop')
      endJournalLine(d, loaded)
    } catch (error) {
      releaseClaim(d, stopClaim)
      throw error
    }
    const started = launch(d, { crewRoot, taskDir, spec, claim: stopClaim, decisionClaim: claim,
      resume: { ...record.spec, resume: { continuation, guidance: notes } },
      finish: { stop: { reason: 'paused' }, findings: [] }, drops: findingDrops() })
    launched = true
    d.appendFileSync(join(taskDir, 'journal.jsonl'), `${JSON.stringify(decisionRow(d, loaded, 'return', notes))}\n`)
    return { ...started, choice: 'return' }
  } finally {
    if (!launched) releaseClaim(d, claim)
  }
}

// The recovery boundary an earlier pass left in finish.json.
function previousRecovery(d, taskDir, stopAt) {
  const lane = basename(dirname(taskDir))
  let previous
  try { previous = JSON.parse(d.readFileSync(join(taskDir, 'finish.json'), 'utf8'))?.finish } catch (error) {
    if (error?.code !== 'ENOENT') throw new FinishRefusal('finish-unreadable', `cannot read the previous finish spec: ${error?.code ?? error?.message}`)
    return undefined
  }
  if (!isObject(previous) || (Object.hasOwn(previous, 'recoveredStopAt') && (!Number.isSafeInteger(previous.recoveredStopAt) || previous.recoveredStopAt < 0 || previous.recoveredStopAt > stopAt))) throw new FinishRefusal('finish-unreadable', `lane ${lane} has invalid recovery metadata`)
  return previous.planning ? undefined : previous.recoveredStopAt
}

function returnStoppedLane(d, crewRoot, loaded, stopAt, file, { guidance, notesError }) {
  const { lane, taskDir, spec, rows } = loaded
  const choice = 'return'
  if (typeof file !== 'string') throw new FinishRefusal('finish-unreadable', '--return needs a guidance file or - for stdin')
  if (notesError) throw notesError
  const notes = guidance ?? readDecisionNotes(d, choice, file)
  if (rows[stopAt].reason === 'paused') return resumePausedLane(d, crewRoot, loaded, stopAt, notes)
  const overlap = overlapResponse(lane, rows, stopAt, notes, spec.laneOverlapStop)
  const recoveredStopAt = previousRecovery(d, taskDir, stopAt)
  const finishRows = rows.slice(finishReviewStart(rows, stopAt, recoveredStopAt), stopAt)
  let priorReviewRounds = reviewCount(finishRows)
  for (let i = 0; i < finishRows.length; i++) {
    const ready = finishRows[i]
    if (ready.event === 'finish-ready' && Number.isSafeInteger(ready.reviewRounds) && ready.reviewRounds >= 0) {
      priorReviewRounds = Math.max(priorReviewRounds, ready.reviewRounds + reviewCount(finishRows.slice(i + 1)))
    }
  }
  if (overlap?.choice !== 'chain' && priorReviewRounds >= FINISH_REVIEW_ROUNDS) throw new FinishRefusal('finish-rounds-spent', `lane ${lane} has spent its finish review rounds`)
  const claim = claimDecision(d, lane, taskDir, stopAt)
  let launched = false
  try {
    let expected = loaded
    if (overlap) {
      requireUnchanged(d, lane, crewRoot, loaded, 'claiming its decision')
      requireWorktree(d, spec)
      if (overlap.record) {
        const row = { event: 'lane-overlap-decision', lane, at: d.now(), ...overlap.record }
        const suffix = `${loaded.text.endsWith('\n') ? '' : '\n'}${JSON.stringify(row)}\n`
        try { d.appendFileSync(loaded.journal, suffix) } catch (error) {
          throw new FinishRefusal('finish-unreadable', `cannot record the overlap decision for lane ${lane}: ${error?.code ?? error?.message}`)
        }
        expected = { ...loaded, text: loaded.text + suffix, rows: [...rows, row] }
      }
      if (overlap.choice === 'chain') {
        d.log(`crew finish: lane=${lane} stays stopped. After the named holders merge, run crew finish ${lane} --return <file> with ordinary guidance.`)
        return { lane, choice: 'chain' }
      }
    }
    const started = finishLane({ lane, root: crewRoot, deps: d, guidance: overlap?.guidance ?? notes, priorReviewRounds, recoveredStopAt, expected, decisionClaim: claim })
    launched = true
    d.appendFileSync(join(taskDir, 'journal.jsonl'), `${JSON.stringify(decisionRow(d, expected, choice, notes))}\n`)
    return { ...started, choice }
  } finally {
    // Chain and failed launches leave the ordinary return claim free. After spawning, keep it even if recording fails.
    if (!launched) releaseClaim(d, claim)
  }
}

function abandonStoppedLane(d, crewRoot, loaded, stopAt) {
  const { lane, taskDir, rows } = loaded
  if (rows.slice(stopAt + 1).some((row) => row.event === 'stage-start' || row.event === 'finish-ready')) throw new FinishRefusal('finish-running', `lane ${lane} has run again since it stopped`)
  const claim = claimDecision(d, lane, taskDir, stopAt)
  let stopClaim
  try {
    requireUnchanged(d, lane, crewRoot, loaded, 'claiming its decision')
    if (rows[stopAt].reason === 'run-died') {
      stopClaim = claimStop(d, lane, taskDir, stopAt)
      requireUnchanged(d, lane, crewRoot, loaded, 'claiming its stop')
      requireDeadRecovery(d, lane, taskDir, rows[stopAt])
      reapDeadRunSeats(d, taskDir)
    }
    endJournalLine(d, loaded)
    d.appendFileSync(join(taskDir, 'journal.jsonl'), `${JSON.stringify(decisionRow(d, loaded, 'abandon'))}\n`)
  } catch (error) {
    releaseClaim(d, claim)
    throw error
  } finally {
    if (stopClaim) d.rmSync(stopClaim, { force: true })
  }
  d.log(`crew finish: lane=${lane} abandoned`)
  return { lane, choice: 'abandon' }
}

function verifyAcceptChecks({ lane, spec, rows }, readyAt) {
  const ready = rows[readyAt]
  // A new build or a soft reset for a recheck supersedes the previous checks, as does a new finish pass.
  const beforeReady = rows.slice(0, readyAt)
  const roundStart = beforeReady.findLastIndex((row) => row.event === 'finish-ready' || boundaryStop(row)
    || (row.event === 'stage-start' && ['base-paths', 'build', 'suite-repair', 'uncommit'].includes(row.stage)))
  const round = beforeReady.slice(roundStart + 1)
  const checks = (spec.suiteGate === 'ci' ? ['proof'] : ['suite', 'proof']).map((name) => [name, round.findLast((row) => row.event === 'check' && row.check === name)])
  for (const [name, row] of checks) {
    if (name === 'proof' && !row && ready.proofChecked === false && !round.some((r) => r.event === 'stage-start' && r.stage === 'proof')) continue
    const budget = name === 'proof' ? spec.proofTimeoutMs : spec.suite.timeoutMs
    let timeoutMs = row?.timeoutMs
    const original = row?.retryOfTimeoutMs
    if (name === 'proof' && Object.hasOwn(row ?? {}, 'retryOfTimeoutMs')) {
      // An automatic retry follows its timeout without another check in between.
      const prior = round.slice(0, round.indexOf(row)).findLast((r) => r.event === 'check')
      const timedOut = prior?.result, tests = row.result?.rows
      const paired = validTimeout(original) && timeoutMs === proofRetryTimeoutMs(original)
        && row.lane === lane && prior?.lane === lane && prior.check === 'proof' && prior.timeoutMs === original
        && timedOut?.status === 'unmeasured' && timedOut.reason === 'proof-timeout' && timedOut.proofTimeoutMs === original
        && Array.isArray(tests) && tests.length && Array.isArray(timedOut.rows) && timedOut.rows.length === tests.length
        && tests.every((test, i) => test?.proven === true && test.file === timedOut.rows[i]?.file && test.title === timedOut.rows[i]?.title)
      timeoutMs = paired ? original : null
    }
    if (row?.lane !== lane || row.result?.status !== 'green' || timeoutMs !== budget) throw new FinishRefusal('onboarding-stale', `lane ${lane}'s finish checks do not verify the saved ${name}TimeoutMs budget; run another finish pass`)
  }
}

function launchReadyReturn(d, crewRoot, loaded, { readyAt, stopped, priorReviewRounds, recoveredStopAt, reviewStart, notes, claim }) {
  const { lane, taskDir, spec, rows, recordedTier } = loaded
  // Use the first pass's spec with new guidance and the review rounds already spent.
  const plan = planFor(d, lane, taskDir, recordedTier, rows)
  const drops = findingDrops()
  const finish = {
    ...finishFor(d, taskDir, rows, stopped, readyAt, plan, spec.tier === 'judge', reviewStart, spec.laneOverlapStop, drops),
    ...(recoveredStopAt === undefined ? {} : { recoveredStopAt }),
    guidance: notes,
    priorReviewRounds,
  }
  // The ready pass's report no longer describes the lane, so it is retired before the new pass can write its own,
  // and put back if the launch fails. The decision is recorded once the run is launched: a failed launch leaves the
  // lane ready, so the pass can be retried.
  const reportPath = join(taskDir, 'finish-report.json')
  const report = d.existsSync(reportPath) ? d.readFileSync(reportPath, 'utf8') : null
  d.rmSync(reportPath, { force: true })
  try {
    const stopClaim = claimStop(d, lane, taskDir, readyAt)
    try {
      requireUnchanged(d, lane, crewRoot, loaded, 'claiming its stop')
      endJournalLine(d, loaded)
    } catch (error) {
      releaseClaim(d, stopClaim)
      throw error
    }
    return launch(d, { crewRoot, taskDir, spec, finish, claim: stopClaim, decisionClaim: claim, drops })
  } catch (error) {
    if (report !== null) try { d.writeFileSync(reportPath, report) } catch { /* the launch error is the one reported */ }
    throw error
  }
}

async function decideLoadedFinish(d, crewRoot, current, choice, file, { chainStop, guidance, notesError }, project) {
  const loaded = recordLaneEnd(d, crewRoot, current)
  const { lane, taskDir, spec, rows } = loaded
  const { readyAt, stopAt } = decisionState(loaded, choice)
  if (chainStop && (stopAt <= readyAt || rows[stopAt] !== chainStop)) throw new FinishRefusal('finish-running', `lane ${lane} changed while settling its overlap stop`)
  if (choice === 'return' && stopAt > readyAt) return returnStoppedLane(d, crewRoot, loaded, stopAt, file, { guidance, notesError })
  if (choice === 'abandon' && stopAt >= 0 && stopAt > readyAt) return abandonStoppedLane(d, crewRoot, loaded, stopAt)
  const ready = rows[readyAt]
  if (choice === 'return' && typeof file !== 'string') throw new FinishRefusal('finish-unreadable', '--return needs a guidance file or - for stdin')
  let stopped, priorReviewRounds, recoveredStopAt, reviewStart
  if (choice === 'return') {
    stopped = rows.slice(0, readyAt).findLast(boundaryStop)
    let previous
    try { previous = JSON.parse(d.readFileSync(join(taskDir, 'finish.json'), 'utf8')).finish } catch { /* older finishes may have no spec */ }
    if (previous?.stop?.reason === 'run-died' && Number.isSafeInteger(previous.recoveredStopAt)
      && previous.recoveredStopAt >= 0 && previous.recoveredStopAt <= readyAt) {
      recoveredStopAt = previous.recoveredStopAt
      // Older finish specs were launched without a journaled death stop.
      if (stopped?.reason !== 'run-died') stopped = { reason: 'run-died', observation: previous.stop.observation }
    }
    if (!stopped) throw new FinishRefusal('finish-premise', `lane ${lane} has no stop before its finish-ready row`)
    reviewStart = finishReviewStart(rows, readyAt, recoveredStopAt)
    const journalReviews = reviewCount(rows.slice(reviewStart, readyAt))
    priorReviewRounds = Math.max(journalReviews, Number.isSafeInteger(ready.reviewRounds) && ready.reviewRounds >= 0 ? ready.reviewRounds : 0)
    if (priorReviewRounds >= FINISH_REVIEW_ROUNDS) throw new FinishRefusal('finish-rounds-spent', `lane ${lane} has spent its finish review rounds`)
  }

  if (choice === 'accept' && project) verifyAcceptChecks(loaded, readyAt)
  const claim = claimDecision(d, lane, taskDir, readyAt)
  let launched = false
  try {
    const notes = typeof file === 'string' ? readDecisionNotes(d, choice, file) : null
    requireUnchanged(d, lane, crewRoot, loaded, 'claiming its decision')
    const journal = join(taskDir, 'journal.jsonl')
    const decision = () => d.appendFileSync(journal, `${JSON.stringify(decisionRow(d, loaded, choice, notes, project))}\n`)

    if (choice === 'abandon') {
      endJournalLine(d, loaded)
      decision()
      d.log(`crew finish: lane=${lane} abandoned`)
      return { lane, choice }
    }

    requireWorktree(d, spec)
    if (choice === 'accept') {
      if (typeof ready.subject !== 'string' || typeof ready.body !== 'string') throw new FinishRefusal('finish-not-ready', `lane ${lane}'s finish-ready row carries no measured subject and body`)
      const body = notes === null ? ready.body : `${ready.body}\n\n${NOTES_HEADING}\n\n${notes}`
      const prBody = { body, closes: spec.closes ?? [], ...(ready.builderNotes ? { builderNotes: ready.builderNotes } : {}) }
      // The checkout must still be the commit the finish run measured: the body reports that run, not a later commit.
      // A HEAD that is unreadable or different here publishes nothing.
      const head = await d.run({ cwd: spec.cwd, command: 'git', args: ['rev-parse', 'HEAD'], timeoutMs: 60_000 })
      // The form was measured at that head, so openPullRequest refuses a branch that moves after this read.
      const form = ready.prForm ? { prForm: ready.prForm, head: ready.head } : {}
      if (head?.status !== 'green' || String(head.stdout ?? '').trim() !== ready.head) throw new FinishRefusal('finish-head-moved', `lane ${lane}'s checkout is not measured at the finish run's head ${ready.head}; nothing was published`)
      // crew record-pr takes no decision claim, so it can record a PR while HEAD is read.
      requireUnchanged(d, lane, crewRoot, loaded, 'measuring its head')
      endJournalLine(d, loaded)
      const published = await d.openPullRequest({ cwd: spec.cwd, branch: spec.branch, base: spec.base, title: ready.subject, ...prBody, ...form })
      if (published?.status !== 'green' || !isObject(published.pr)) throw new FinishRefusal('finish-publish', `the pull request did not open: ${published?.reason ?? 'unmeasured'}`)
      // A reused PR has its own text; apply the same issue-token rewriting as openPullRequest. With a form, openPullRequest
      // has already written the title and body of a PR that is crew's.
      const edited = published.owned && ready.prForm ? { status: 'green' } : await d.run({ cwd: spec.cwd, command: 'gh', args: ['pr', 'edit', String(published.pr.number), '--title', withoutIssueTokens(ready.subject), '--body', composeLanePrBody({ ...prBody, refs: [] })], timeoutMs: 60_000 })
      if (edited?.status !== 'green') throw new FinishRefusal('finish-publish', `the pull request ${published.pr.number} (${published.pr.url ?? 'no url'}) is open but could not be updated with the measured text, and is not recorded: ${edited?.reason ?? 'unmeasured'}`)
      d.appendFileSync(journal, `${JSON.stringify({ event: 'pr', lane, stage: 'publish', at: d.now(), pr: published.pr, ...(published.owned ? { owned: true, legacyTitle: ready.subject, ...(ready.prForm ? { body, prForm: ready.prForm } : {}), ...(published.formShown ? { formShown: true } : {}) } : {}), ...(published.reportComment ? { reportComment: published.reportComment } : {}) })}\n`)
      // The PR is recorded, so the card moves even when recording the decision fails; nothing else would move it.
      try { decision() } finally { await finishMove(d, 'review', spec) }
      const failed = await applyWaveLabel({ cwd: spec.cwd, pr: published.pr, wave: spec.wave }, { run: d.run })
      if (failed) try { d.appendFileSync(journal, `${JSON.stringify({ event: 'wave-label-failed', lane, stage: 'publish', at: d.now(), ...failed, pr: published.pr.number })}\n`) } catch (error) {
        // The PR is open and recorded, so this is said instead of thrown: without the row, `crew show` cannot report it.
        d.log(`crew finish: lane=${lane} label ${failed.label} failed at ${failed.operation}: ${failed.reason}; not recorded in the journal: ${describeError(error).message}`)
      }
      await runEndCommand({ ...spec, id: lane, taskDir }, { status: 'done', pr: published.pr }, { crewRoot, readFileSync: d.readFileSync, appendFileSync: d.appendFileSync, now: d.now, ...d.runEndCommandDeps })
      d.log(`crew finish: lane=${lane} published ${published.pr.url ?? ''}`)
      return { lane, choice, pr: published.pr }
    }

    const started = launchReadyReturn(d, crewRoot, loaded, { readyAt, stopped, priorReviewRounds, recoveredStopAt, reviewStart, notes, claim })
    launched = true
    decision()
    return { ...started, choice }
  } catch (error) {
    if (!launched) releaseClaim(d, claim)
    throw error
  }
}

const buildStage = (row) => ['build', 'suite-repair', 'ci-repair'].includes(row.stage)
// A marked conflict return is eligible once it reaches a checked publication,
// unlike the conflict-only turn that did not replace the build evidence.
const conflictBuilder = (row) => row.stage === 'conflict' && row.conflictFollowUp === true && row.event === 'envelope' && row.role === 'builder'
const builder = (row) => conflictBuilder(row) || (buildStage(row) && row.event === 'envelope' && row.role === 'builder')
const validBuilderReturn = (row) => typeof row?.id === 'string' && row.id === row.parsed?.id && !row.error
  && Array.isArray(row.defects) && row.defects.length === 0 && validateEnvelope('builder', row.parsed, { archived: true }).defects.length === 0
const openFindingsBuilder = (row) => row.stage === 'build' && row.counted === false

function precedingBuild(rows, fix) {
  const before = rows.slice(0, rows.lastIndexOf(fix))
  const start = before.findLastIndex((row) => publicationStart(row) || row.event === 'pr') + 1
  const stage = before.findLastIndex((row) => stageStart(row, 'build'))
  // Envelope repairs share a stage with the fix, not with the preceding build.
  if (stage > start) return before.slice(start, stage).findLast((row) => builder(row) && row.parsed?.status === 'done' && validBuilderReturn(row))
}

function returnedNote(row) {
  const turn = /\.builder\.(\d+)$/.exec(row.id)?.[1], text = row.parsed.details.notes
  if (turn && text?.trim()) return { text, file: `task/builder-${turn}.json` }
}

function publicationNotes(rows, { rebased }) {
  const skipped = new Set(rows.map(skippedFix).filter(Boolean))
  let notes = []
  for (const row of rows) {
    if (skipped.has(row.id) || row.event !== 'envelope' || row.role !== 'builder' || !validBuilderReturn(row)) continue
    const note = returnedNote(row)
    if (rebased || openFindingsBuilder(row)) {
      if (note && (rebased || row.parsed.status === 'done')) notes.push(note)
    } else {
      // A conflict return can replace notes without replacing the checked build.
      notes = note ? [note] : []
    }
  }
  return notes
}

const matchingPublish = (outcome, pr) => outcome?.status === 'green' && outcome.pr?.url === pr.url && outcome.pr.number === pr.number

// The PRs the journal proves crew opened. A hand record or a hand-finished row is no evidence.
const crewPrUrls = (rows) => rows.filter((row) => row.event === 'pr' && row.actor !== 'operator' && row.handFinished !== true
  && (row.owned === true || row.prForm !== undefined)).map((row) => row.pr?.url)

// Read lease and build evidence from this publication, not the current remote or an unrelated commit row.
function publishedBuild(rows, last, prRow, tier) {
  const prAt = rows.lastIndexOf(prRow), before = rows.slice(0, prAt), tail = rows.slice(prAt + 1, rows.lastIndexOf(last) + 1)
  const fail = () => { throw new FinishRefusal('finish-rebase-evidence', 'the journal does not prove the published head, base and accepted build') }
  if (prRow.actor === 'operator' || prRow.handFinished === true) fail()
  const accepted = last === prRow && prRow.stage === 'publish' && rows.slice(prAt + 1).some((row) => row.event === 'finish-decision' && row.choice === 'accept')
  const ready = accepted ? before.findLast((row) => row.event === 'finish-ready') : null
  const rebaseAt = before.findLastIndex((row) => row.event === 'stage-end' && row.stage === 'rebase')
  const publishAt = before.findLastIndex((row) => row.event === 'stage-end' && row.stage === 'publish')
  const rebase = before[rebaseAt]?.outcome, published = before[publishAt]?.outcome
  const originalCommitAt = before.findLastIndex((row) => row.event === 'commit')
  const explicit = prRow.rebased === true
  if (!explicit && (originalCommitAt < 0 || rebaseAt <= originalCommitAt || rebase?.status !== 'green')) fail()
  if (!explicit && !ready && (publishAt <= rebaseAt || !matchingPublish(published, prRow.pr))) fail()
  if (ready && (rebase?.status !== 'green' || rebase.head !== ready.head || before.slice(before.lastIndexOf(ready) + 1).some((row) => row.event === 'stage-start'))) fail()
  const originalHead = explicit ? prRow.head : ready?.head ?? published?.head ?? rebase?.head
  if (!explicit && !ready && published?.head !== undefined && published.head !== rebase?.head) fail()
  const onto = explicit ? prRow.onto : rebase?.onto
  let head = originalHead, buildId = prRow.buildId
  if (prRow.awaitingCi === true) {
    const wait = tail.findLast((row) => row.event === 'check' && row.check === 'ci' && row.action === 'wait')?.result
    const push = tail.findLast((row) => row.event === 'check' && row.check === 'push')?.result
    if (last.status !== 'done' || wait?.status !== 'green' || (push && push.status !== 'green') || wait.head !== (push?.head ?? originalHead)) fail()
    head = wait.head
    if (explicit) {
      if (last.head !== head || last.onto !== onto) fail()
      buildId = last.buildId
    }
  } else if (last !== prRow) fail()
  if (![originalHead, head, onto].every((oid) => typeof oid === 'string' && HEX_OID.test(oid)) || head === onto) fail()
  const repaired = head !== originalHead
  const buildRows = repaired && !explicit ? tail : before
  const commitAt = buildRows === before ? originalCommitAt : tail.findLastIndex((row) => row.event === 'commit')
  if (!explicit && repaired && tail[commitAt]?.head !== head) fail()
  const checkedBuilder = (build) => {
    if (build?.parsed?.status !== 'done' || !validBuilderReturn(build)) fail()
    return build
  }
  const builderBefore = (history, match = builder) => {
    // A measured no-op left the preceding build in force. Skip only its completed stage.
    for (let skippedAt; (skippedAt = history.findLastIndex(skippedFix)) >= 0;) {
      const id = history[skippedAt].outcome.skippedOpenFindings
      const skippedStart = history.slice(0, skippedAt).findLastIndex((row) => row.event === 'stage-start' && row.stage === 'build')
      const attempt = history.slice(skippedStart + 1, skippedAt).findLast((row) => row.event === 'envelope' && row.stage === 'build' && row.role === 'builder')
      if (skippedStart < 0 || attempt?.id !== id || attempt.counted !== false || !validBuilderReturn(attempt)
        || attempt.parsed.status !== 'insufficient' || attempt.parsed.details.gap) fail()
      history = history.filter((_, index) => index < skippedStart || index > skippedAt)
    }
    const at = history.findLastIndex(match)
    if (at >= 0 && history.slice(at + 1).some((row) => buildStage(row) && row.event === 'stage-start')) fail()
    return history[at]
  }
  let build, originalBuild
  if (explicit) build = checkedBuilder(rows.findLast((row) => builder(row) && row.id === buildId))
  else {
    originalBuild = checkedBuilder(builderBefore(before.slice(0, originalCommitAt)))
    // A mechanical lane can publish the adopted follow-up without another commit row.
    if (tier === 'mechanical' && !ready) {
      const followUp = builderBefore(before.slice(originalCommitAt + 1, rebaseAt), conflictBuilder)
      if (followUp) originalBuild = checkedBuilder(followUp)
    }
    build = repaired ? checkedBuilder(builderBefore(tail.slice(0, commitAt))) : originalBuild
  }
  const afterBuild = buildRows.slice(buildRows.indexOf(build) + 1)
  const carried = !repaired && before.findLast((row) => row.event === 'recheck-scope')?.reason === 'clean-disjoint'
  const roles = tier === 'judge' && !ready ? ['reviewer', 'tech-lead'] : ['reviewer']
  const reviewed = explicit ? last.reviewed === true : !carried && roles.every((role) => afterBuild.findLast((row) =>
    (row.event === 'review-reused' || row.event === 'verdict' && row.status === 'reviewed') && (row.role ?? 'reviewer') === role)?.verdict === 'pass')
  const prose = [originalBuild ?? build]
  for (let prior = prose[0]; openFindingsBuilder(prior);) {
    prior = precedingBuild(rows, prior)
    if (!prior) break
    prose.unshift(prior)
  }
  // A rebased publication records its summary: its build can be a CI repair, which does not describe the change.
  const builderSummary = (explicit && prRow.builderSummary) || prose.reduce((prior, row) => buildHow(row.parsed, prior), '')
  // A republish with no builder turn renders the form again from the parts of the build in force.
  const { prForm } = build.parsed.details
  const asked = build.formAsked === true ? { formAsked: true } : {}
  const owned = crewPrUrls(rows).includes(prRow.pr.url)
  return { expectedHead: head, onto, reviewed, buildId: build.id, tests: build.parsed.details.tests ?? [], builderSummary, ...(prForm === undefined ? {} : { prForm }), ...asked,
    // The title the PR was first published under, which a later build's subject must not replace.
    ...(owned ? { owned: true, ...(prRow.legacyTitle ? { legacyTitle: prRow.legacyTitle } : {}), ...(rows.some((row) => row.formShown === true || typeof row.prForm?.text === 'string') ? { formShown: true } : {}) } : {}) }
}

function legacyClosureKeys(openEntries, techImports, body) {
  // Before #2810 the reviewer could close imported tech-lead points. Trust
  // that closure only if the measured body confirms it, not a scan marker.
  if (typeof body !== 'string' || !body.startsWith('## Summary\nPurpose: ') || !markdownSection(body, '## Verification')) return []
  const section = markdownSection(body, '## Open points')
  const points = section.trimEnd().split('\n').slice(1)
  const candidates = new Set(openEntries.filter(([, { finding }]) => techImports.get(finding)).map(([key]) => key))
  if (!candidates.size || (section && (!points.length || !points.every((line) => /^- (?:should-fix|consider|outward docs): /.test(line))))) return []
  const rendered = openEntries.filter(([key]) => !candidates.has(key)).map(([, { finding }]) => openPointLine(finding)).sort()
  // Each removed entry subtracts one line; matching counts rules out the unfiltered replay.
  return isDeepStrictEqual(rendered, points.filter((line) => line.startsWith('- should-fix: ')).sort()) ? candidates : []
}

// Replay each completed publication once. CI repairs belong to the publication they settled.
// Without a done CI verdict, closeout reads through the last successful repair push, or the body write.
function publishedBodySeed(rows, last, publication, recordedTier, { readingArchive = false, drops = findingDrops() } = {}) {
  const history = rows.slice(0, rows.lastIndexOf(last) + 1)
  const samePr = publication.event === 'stage-end' ? (row) => row === publication
    : (row) => row.event === 'pr' && row.actor !== 'operator' && row.handFinished !== true && row.pr?.url === publication.pr.url && row.pr.number === publication.pr.number
  const original = history.findLastIndex((row) => samePr(row) && row.rebased !== true)
  const open = new Map(), consider = new Map(), notes = [], reviewQuality = new Map(), closedDocs = new Set()
  const findingState = { open, consider, closedDocs, order: 0 }
  let outward, outwardId, head, openFixes
  let previousEnd = -1
  for (let at = Math.max(0, original); at < history.length; at++) {
    const pr = history[at]
    if (!samePr(pr)) continue
    const repaired = pr.event === 'stage-end'
    const after = pr.awaitingCi || repaired ? history.slice(at + 1) : []
    const settled = after.findIndex((row) => row.event === 'pr' || row.event === 'run-start'
      || stageStart(row, 'republish-checkout') || (row.event === 'verdict' && ['stopped', 'done'].includes(row.status)))
    const beforeSettle = settled < 0 ? after : after.slice(0, settled)
    const awaitingCi = repaired ? beforeSettle.find((row) => row.event === 'stage-start')?.stage === 'ci' : pr.awaitingCi
    const end = awaitingCi ? at + 1 + settled : at
    const ciDone = awaitingCi && settled >= 0 && history[end].status === 'done'
    const readingBody = readingArchive && pr === publication && !ciDone
    if (!readingBody && awaitingCi && !ciDone) continue
    const before = history.slice(0, at)
    const readyAt = !repaired && pr.rebased !== true && pr.stage === 'publish' && rows.slice(at + 1).some((row) => row.event === 'finish-decision' && row.choice === 'accept')
      ? before.findLastIndex((row) => row.event === 'finish-ready') : -1
    let start = 1 + before.slice(0, readyAt < 0 ? at : readyAt).findLastIndex(publicationStart)
    start = Math.max(start, previousEnd + 1)
    previousEnd = end
    const techImports = new Map()
    let carrySeeds
    const remember = (role, findings, closed) => mergeReviewFindings(findingState, role, { findings, closed }, { outward })
    if (readyAt >= 0) {
      // Seed blocking findings under the original seat before replaying the finish reviews.
      const resumedAt = rows.findLast((row) => row.event === 'finish-decision' && row.choice === 'return'
        && Number.isSafeInteger(row.launchedAt) && row.launchedAt >= start && row.launchedAt < readyAt && !resumesPause(rows, row.launchedAt))?.launchedAt
      const basePaths = before.findIndex((row, index) => index >= start && stageStart(row, 'base-paths'))
      start = resumedAt ?? (basePaths >= 0 ? basePaths : start)
      const prefix = before.slice(0, start)
      if (before.slice(start, readyAt).some((row) => row.event === 'commit' && validOpenFindings(row.openFixes))) {
        const { outwardSeed } = finishOpenHistory(prefix, 'finish-rebase-evidence', undefined, drops)
        if (outwardSeed) {
          outward = outwardSeed.report
          outwardId = outwardSeed.id
          for (const id of outwardSeed.closedDocs) closedDocs.add(id)
        }
      }
      const judge = recordedTier === 'judge' || prefix.some((row) => row.event === 'tier-raised' && row.to === 'judge')
      const initial = finishFindings(rows, start, judge, finishReviewStart(rows, start))
      // finishCarries counts drops against the source rows, not these copied seeds.
      for (const [role, findings] of Map.groupBy(initial.findings.filter(hasFindingId), (finding) => finishFindingRole(finding, initial.findingsRole))) {
        const seed = findings.map(({ role: _, ...finding }) => finding)
        remember(role, seed, [])
        if (role === 'tech-lead') for (const finding of seed) {
          if (finding.severity === 'should-fix') techImports.set(finding, false)
        }
      }
      const { reviewerShouldFixes, techLeadPass, techLeadShouldFixes } = finishCarries(prefix, initial, drops)
      const techLeadCarried = techLeadSeedFindings(techLeadShouldFixes, techLeadPass?.findings)
      carrySeeds = new Set([...reviewerShouldFixes, ...techLeadCarried])
      mergeReviewFindings(findingState, 'reviewer', { findings: reviewerShouldFixes }, { seed: true })
      mergeReviewFindings(findingState, 'tech-lead', { findings: techLeadCarried }, { seed: true })
    }
    const pending = awaitingCi ? beforeSettle : []
    const lastPush = pending.findLastIndex((row) => row.event === 'check' && row.check === 'push' && row.result?.status === 'green')
    // The PR row records the initial body. Closeout also counts reviews through a successful repair push.
    const laterEdit = lastPush < 0 && pr.rebased === true
      ? pending.findLastIndex((row) => row.event === 'check' && row.check === 'pr-body' && row.result?.status === 'green')
      : -1
    const through = !readingBody ? end : lastPush >= 0 ? at + 1 + lastPush : readyAt >= 0 ? readyAt : at + 1 + laterEdit
    if (readingArchive && pr === publication) {
      const stages = history.slice(start, at)
      const publishAt = repaired ? stages.length : stages.findLastIndex((row) => row.event === 'stage-end' && row.stage === 'publish')
      const publish = repaired ? pr.outcome : stages[publishAt]?.outcome
      const rebase = stages.slice(0, Math.max(publishAt, 0)).findLast((row) => row.event === 'stage-end' && row.stage === 'rebase')?.outcome
      const rebaseHead = rebase?.status === 'green' ? rebase.head : undefined
      const initial = pr.rebased === true ? pr.head : readyAt >= 0 ? history[readyAt].head
        : (repaired || matchingPublish(publish, pr.pr)) && (rebaseHead === undefined || publish.head === undefined || publish.head === rebaseHead)
          ? publish.head ?? rebaseHead : undefined
      const candidate = lastPush >= 0 ? pending[lastPush].result.head : initial
      if (validOid(candidate)) head = candidate
    }
    const logical = new Map()
    let outwardCheckStarted = false
    for (let i = start; i <= through; i++) {
      const row = history[i]
      if (row.event === 'commit' && validOpenFindings(row.openFixes)) openFixes = row.openFixes
      const verdict = journalReview(row, logical)
      if (verdict) {
        const { role, findings, review } = verdict
        const closed = reviewClosures(review)
        remember(role, filterFindingIds(findings, drops), closed)
        if (i < readyAt && role === 'reviewer' && techImports.size) for (const closure of closed) {
          if (typeof closure?.id !== 'string' || typeof closure.evidence !== 'string' || !closure.evidence.trim()) continue
          const finding = open.get(`tech-lead:${closure.id}`)?.finding
          if (techImports.has(finding)) techImports.set(finding, true)
        }
        // Older journals could accept reversed reuse ranges. Do not seed invalid items.
        if (!readingArchive && Array.isArray(review?.quality)) mergeQuality(reviewQuality, role, review.quality.filter(validQualityItem))
      } else if (row.event === 'verdict' && row.status === 'reviewed' && row.findings != null && !Array.isArray(row.findings)) {
        throw new FinishRefusal('finish-rebase-evidence', 'the journal has an invalid review verdict')
      } else if (i < readyAt && row.event === 'review-reused' && row.role === 'tech-lead' && row.verdict === 'pass') {
        if (Array.isArray(row.findings)) remember('tech-lead', filterFindingIds(row.findings, drops), [])
      } else if (row.event === 'envelope' && row.outwardReview === true) {
        const { id, report } = outwardReviewRecord(row, 'finish-rebase-evidence')
        outward = report
        outwardId = id
        outwardCheckStarted = false
        closedDocs.clear()
      } else if (stageStart(row, 'outward-check')) outwardCheckStarted = true
      else outward = replayOutwardChecks(outward, outwardId, row)
      if (i === readyAt && techImports.size) {
        // Legacy bodies omitted these carry seeds, but could list a re-reported finding.
        const entries = [...open].filter(([, { finding }]) => !carrySeeds.has(finding))
        for (const key of legacyClosureKeys(entries, techImports, row.body)) open.delete(key)
      }
    }
    if (outwardCheckStarted) outward = markMissingOutwardChecks(outward)
    if (readingArchive) continue
    const readyNotes = history[readyAt]?.builderNotes
    if (typeof readyNotes?.text === 'string' && readyNotes.text.trim()) notes.push(readyNotes)
    else {
      const rebased = pr.rebased === true
      notes.push(...publicationNotes(history.slice(start, rebased ? through + 1 : Math.min(at, through + 1)), { rebased }))
    }
  }
  const quality = {}
  for (const { role, item } of reviewQuality.values()) (quality[role] ??= []).push(item)
  const bodySeed = open.size || consider.size || notes.length || reviewQuality.size || outward || openFixes ? {
    findings: [...orderedFindings(open), ...orderedFindings(consider)].map(({ role, finding }) => ({ role, finding })),
    notes, ...(reviewQuality.size ? { quality } : {}),
    ...(openFixes ? { openFixes } : {}),
    ...(outward ? { outward, closedDocs: [...closedDocs] } : {}),
  } : undefined
  return { bodySeed, head }
}

export function publishedOpenPoints(rows, recordedTier) {
  const at = rows.findLastIndex((row) => row.event === 'pr'), publication = rows[at]
  if (typeof publication?.pr?.url !== 'string') return null
  const publish = publication.actor === 'operator' && publication.stage === 'operator' ? unrecordedPublication(rows.slice(0, at)) : undefined
  const repaired = matchingPublish(publish?.outcome, publication.pr) ? publish : undefined
  if (publication.handFinished === true || (publication.actor === 'operator' && !repaired)) return {
    ...lastReviewedPoints(rows, at), handFinished: true,
    head: validOid(publication.head) ? publication.head : undefined,
    outward: [],
  }
  // Replay from the publish stage, not from the operator row written after CI.
  const { bodySeed, head } = publishedBodySeed(rows, rows.at(-1), repaired ?? publication, recordedTier, { readingArchive: true })
  const findings = bodySeed?.findings ?? []
  if (findings.some(({ finding }) => typeof finding.location !== 'string' || typeof finding.summary !== 'string')) {
    throw new FinishRefusal('finish-rebase-evidence', 'the journal has an invalid open finding')
  }
  const { outward: report, openFixes } = bodySeed ?? {}
  // Only a reading of this very head says whether a saved rerun is about the published tree.
  // The latest reading is the one the body was written from, so a failed one is not skipped.
  const measured = rows.findLast((row) => row.event === 'check' && row.check === 'outward-published-tree' && head !== undefined && row.head === head)
  return {
    head, findings,
    ...(openFixes ? { openFixes } : {}),
    outward: outwardPoints(report, new Set(bodySeed?.closedDocs), measured?.result?.status === 'green' ? measured.result.stdout?.trim() : undefined).filter(({ resolved }) => !resolved),
    outwardReport: report && { reason: report.reason, dropped: report.dropped, ...(report.checksUnreadable ? { checksUnreadable: true } : {}) },
  }
}

export function publishedOpenFindings(rows, recordedTier) {
  const points = publishedOpenPoints(rows, recordedTier)
  return points && !points.handFinished ? points.findings.map(({ finding }) => finding).filter(({ severity }) => severity === 'should-fix') : []
}

async function republishLane(lane, deps) {
  const d = { ...defaultDeps(), ...deps }, crewRoot = d.crewRoot
  const initial = loadLane(d, lane, crewRoot)
  if (initial.spec.id !== lane || initial.spec.taskDir !== initial.taskDir) throw new FinishRefusal('finish-unreadable', `lane ${lane}'s spec does not match its journal location`)
  finishProject(initial.spec)
  const loaded = recordLaneEnd(d, crewRoot, initial)
  const { taskDir, rows, spec, recordedTier } = loaded
  const { last, status, running } = journalState(rows)
  const requireQuiet = () => {
    if (!provenQuiet(d.readFileSync.bind(d), d.alive?.bind(d), join(taskDir, 'run.pid'))) {
      throw new FinishRefusal('finish-running', `lane ${lane}'s previous run is not proven quiet`)
    }
  }
  if (running) throw new FinishRefusal('finish-running', `lane ${lane} has an open run and run.pid did not prove it dead`)
  if (status !== 'done') throw new FinishRefusal('finish-not-done', `lane ${lane}'s last run did not end done (${status})`)
  requireQuiet()
  const publication = rows.findLast((row) => row.event === 'pr')
  if (!isObject(publication?.pr) || typeof publication.pr.url !== 'string' || !Number.isSafeInteger(publication.pr.number)) throw new FinishRefusal('finish-rebase-evidence', `lane ${lane} has no measured pull request identity`)
  requireWorktree(d, spec)
  const origin = publication.handFinished === true ? rows.findLast((row) => row.event === 'pr' && row.handFinished !== true) : publication
  const handFinished = origin?.actor === 'operator' && origin.pr?.url === publication.pr.url && origin.pr.number === publication.pr.number
    && (origin === publication || publication.rebased === true)
  const evidence = handFinished ? { admitHand: true } : publishedBuild(rows, last, publication, spec.tier)
  let plan, planUnavailable
  if (handFinished) {
    const accepted = rows.findLast(acceptedPlanner)
    plan = { plan_path: null }
    if (accepted) {
      const { envelope, defects } = validateEnvelope('planner', accepted.parsed, { archived: true })
      if (defects.length) planUnavailable = `invalid accepted planner return (${defects[0].replace(/\s+/g, ' ')})`
      else plan = envelope.details
    }
  } else plan = planFor(d, lane, taskDir, recordedTier, rows)
  if (plan.plan_path !== null) {
    const file = resolve(taskDir, plan.plan_path)
    let accessible = false
    try { accessible = within(taskDir, file) && d.statSync(file).isFile() } catch { /* plan unavailable */ }
    if (!accessible) {
      if (!handFinished) throw new FinishRefusal('finish-premise', `lane ${lane}'s accepted plan is not an accessible file in the task directory`)
      planUnavailable = 'accepted plan is not an accessible file in the task directory'
      plan = { plan_path: null }
    }
  }
  const finish = {
    ...finishFor(d, taskDir, rows, { reason: 'published-rebase' }, rows.length, plan, false, rows.length, spec.laneOverlapStop, undefined, { carryReviewer: !handFinished }),
    findings: [],
  }
  const checked = await checkRepublish({ cwd: spec.cwd, branch: spec.branch, base: spec.base, pr: publication.pr, ...evidence }, { run: d.run })
  if (checked.status !== 'green') throw new FinishRefusal(checked.reason === 'dirty-worktree' ? 'finish-head-moved'
    : checked.reason === 'invalid-remote-data' ? 'finish-rebase-evidence' : 'finish-rebase-pr', checked.detail ?? checked.reason)
  const drops = findingDrops()
  if (handFinished) {
    finish.testsRequired = false
    finish.republish = { pr: checked.pr, handFinished: true, expectedHead: checked.expectedHead }
  } else {
    const { bodySeed } = publishedBodySeed(rows, last, publication, recordedTier, { drops })
    finish.republish = { pr: checked.pr, ...evidence, ...(bodySeed ? { bodySeed } : {}) }
  }
  const release = await admitFinish(d, crewRoot, loaded, 'admitting its rebase')
  try {
    const claim = claimStop(d, lane, taskDir, rows.lastIndexOf(last))
    try {
      requireUnchanged(d, lane, crewRoot, loaded, 'claiming its publication')
      requireQuiet()
      if (planUnavailable) d.log(`crew finish: plan unavailable: ${planUnavailable}; the conflict builder gets the brief only`)
      endJournalLine(d, loaded)
      return launch(d, { crewRoot, taskDir, spec, finish, claim, drops })
    } catch (error) {
      releaseClaim(d, claim)
      throw error
    }
  } finally { release?.() }
}

const USAGE = 'usage: crew finish <lane> [--accept [--notes <file>] | --return <file|-> | --abandon | --rebase]\nUse --return - to read guidance from stdin.\n'
function parseArgs(argv) {
  const [lane, flag, ...rest] = argv
  if (typeof lane !== 'string' || lane.startsWith('--')) return null
  if (flag === undefined) return { lane }
  if (['--abandon', '--rebase'].includes(flag) && rest.length === 0) return { lane, choice: flag.slice(2) }
  if (flag === '--return' && rest.length === 1 && !rest[0].startsWith('--')) return { lane, choice: 'return', file: rest[0] }
  if (flag === '--accept' && rest.length === 0) return { lane, choice: 'accept' }
  if (flag === '--accept' && rest.length === 2 && rest[0] === '--notes' && !rest[1].startsWith('--')) return { lane, choice: 'accept', file: rest[1] }
  return null
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const parsed = parseArgs(argv)
  if (!parsed) {
    process.stderr.write(USAGE)
    return 2
  }
  try {
    if (parsed.choice === 'rebase') await republishLane(parsed.lane, deps)
    else if (parsed.choice) await decideFinish({ ...parsed, deps })
    else reportLane({ lane: parsed.lane, deps })
    return 0
  } catch (error) {
    if (!(error instanceof FinishRefusal)) throw error
    process.stderr.write(`crew finish: ${error.reason}: ${error.message}\n`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
