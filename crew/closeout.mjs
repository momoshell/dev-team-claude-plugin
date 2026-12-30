// crew closeout <lane> — close a merged lane or discard an ended lane with no PR or a CLOSED PR.
//
// Remove the worktree (forcing only a checkpointed dirty discard), delete the local branch and checkpoint ref,
// then move ~/.crew/dt-<lane> to ~/.crew-journal-archive/dt-<lane> (or a free .archive-<n> suffix).
// Plain closeout requires a MERGED PR in the worktree's origin; a clean lane can fast-forward to its exact head.
// Discard permits stopped or abandoned lanes, published lanes with a done verdict, and quiet lanes without journal state.
// A recorded PR must be CLOSED, including after accept or a planning return.
// It refuses tips on neither a remote-tracking ref nor the base. With an absent worktree,
// ordinary discard skips branch checks and uses the saved repository locator for the checkpoint.
// Checks precede removal; a failed checkpoint deletion or archive move leaves the lane directory for a retry.
import { accessSync, appendFileSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWorktrees } from './active-lanes.mjs'
import { laneSpec, moveBoard } from './board.mjs'
import { captureCheckpoint, checkpointGitEnv, checkpointRef, readCheckpointRepo } from './checkpoint.mjs'
import { publishedOpenPoints } from './finish.mjs'
import { CLOSEOUT_MODE_FILE, createLeanSource, journalState, readCloseoutMode } from './lean-source.mjs'
import { baseCiCheck, stateless, supersededReturn } from './lean-journal-order.mjs'
import { GIT_STATUS_ARGS, HEX_OID, LANE, RUN_OPTIONS, fileHistory, findingLine, githubRepo as repoOf, handReviewLabel, isObject, openFindingsLine, outwardLine, outwardReportNote, parseJournalRows, readGitCommonDir, refMissing, sleepSync, terminalLine, validOid, within } from './lane-core.mjs'
import { reapLaneSeats, stoppedSeatLine } from './seat-reap.mjs'
import { reapWorktreeProcesses } from './worktree-processes.mjs'
import { parsePrUrl, publicationRepairMessage, unrecordedPublication } from './record-pr.mjs'
import { deadRun, openTail, parsePidRecord, probeAlive, recordAlive } from './run-pid.mjs'
import { claimStopFile, recordDeadRun } from './run-died.mjs'

class CloseoutRefusal extends Error {}

const refuse = (message) => { throw new CloseoutRefusal(message) }
const isDir = (path) => { try { return statSync(path).isDirectory() } catch { return false } }
const defaultRun = (cmd, args, options = {}) => spawnSync(cmd, args, { ...RUN_OPTIONS, ...options })

function journalRows(text) {
  return parseJournalRows(text, (kind) => refuse(kind === 'malformed' ? 'task journal has a malformed row' : 'task journal has a non-object row'))
}

function lastPr(rows, lane) {
  const publication = rows.findLast((row) => row.event === 'pr'), pr = publication?.pr
  if (!isObject(pr) || typeof pr.url !== 'string') {
    const { last, reason } = journalState(rows)
    if (!publication && reason === 'run-died' && Number.isSafeInteger(last.observation?.pid)) refuse(`run-died: lane ${lane}'s run (pid ${last.observation.pid}) died with no pull request recorded; record it with crew record-pr ${lane} --pr <url>`)
    refuse('task journal records no pull request')
  }
  try { return parsePrUrl(pr.url) } catch { refuse(`task journal records a malformed pull request url: ${pr.url}`) }
}

// Run a command and refuse unless it exits 0.
function must(run, what, cmd, args, options, inspect = false) {
  const result = run(cmd, args, options)
  if (!result || result.error || result.status !== 0 || (inspect && (typeof result.stdout !== 'string' || result.stderr))) refuse(`${what} failed: ${String(result?.stderr || result?.error?.message || '').trim()}`)
  return String(result.stdout ?? '')
}

function deleteCheckpointRef({ run, env, commonDir, lane }) {
  const ref = checkpointRef(lane), at = [`--git-dir=${commonDir}`]
  const lookup = run('git', [...at, 'rev-parse', '--verify', '--quiet', ref], { env })
  if (refMissing(lookup)) return 'none'
  if (lookup?.error || lookup?.status !== 0 || lookup.stderr?.length) refuse(`could not check checkpoint ref ${ref}`)
  const oid = String(lookup.stdout ?? '').trim()
  if (!HEX_OID.test(oid)) refuse(`could not measure checkpoint ref ${ref}`)
  must(run, 'git checkpoint deletion', 'git', [
    '-c', 'core.hooksPath=/dev/null', ...at, 'update-ref', '--no-deref', '-d', ref, oid,
  ], { cwd: commonDir, env })
  return `deleted ${oid}`
}

function statIfPresent(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT') refuse(`could not inspect ${path}: ${error.code ?? error.message}`)
    return null
  }
}

const canonical = (path) => { try { return typeof path === 'string' && isAbsolute(path) && realpathSync(path) === path } catch { return false } }

function branchAt(run, prefix, ref, env) {
  const result = run('git', [...prefix, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { env })
  if (result && !result.error && !result.stderr) {
    const oid = String(result.stdout ?? '').trim()
    if (result.status === 0 && HEX_OID.test(oid)) return oid
    if (result.status === 1 && !oid) return null
  }
  refuse(`could not check branch ${ref.slice(11)} in ${prefix.at(-1)}`)
}

function closeoutLane({ lane, discard = false, root = join(homedir(), '.crew'), archiveRoot, stdout, run = defaultRun, renameSync: rename = renameSync, mkdirSync: mkdir = mkdirSync, appendFileSync: append = appendFileSync, alive = probeAlive, kill = process.kill, sleep = sleepSync, now = Date.now, processIdentityIO } = {}) {
  if (typeof lane !== 'string' || !LANE.test(lane)) refuse('lane must be a lean lane slug')
  const archive = archiveRoot ?? join(dirname(root), '.crew-journal-archive')
  const laneDir = join(root, `dt-${lane}`)
  const leaf = join(laneDir, lane), liveTask = join(leaf, 'task')
  const found = createLeanSource({ crewRoot: root, archiveRoot: archive }).resolveLane(lane)
  const journalOnly = discard && (!found || found.archived) && [laneDir, leaf, liveTask].every((path) => statIfPresent(path)?.isDirectory())
    && !statIfPresent(join(liveTask, 'lean.json')) && statIfPresent(join(liveTask, 'journal.jsonl'))?.isFile()
    && within(root, liveTask)
  if (!journalOnly && !found) refuse(`no lean lane ${lane}`)
  if (!journalOnly && found.archived) refuse(`lane ${lane} is already archived`)
  const dir = journalOnly ? leaf : found.dir
  const taskDir = join(dir, 'task')
  const journal = join(taskDir, 'journal.jsonl')
  if (!within(root, taskDir) || !within(dir, taskDir)) refuse('task directory resolves outside the lane')
  const journalStat = statIfPresent(journal)
  let text = null, journalBytes
  if (!journalStat) {
    if (!discard || journalOnly) refuse('task journal is missing or resolves outside the lane')
  } else {
    if (!journalStat.isFile() || !within(dir, journal)) refuse('task journal is not a contained regular file')
    try {
      journalBytes = readFileSync(journal)
      text = journalBytes.toString('utf8')
    } catch (error) { refuse(`task journal unreadable: ${error?.code ?? error?.message}`) }
  }
  let rows = text === null ? [] : journalRows(text)
  const unrecorded = unrecordedPublication(rows)
  if (unrecorded) refuse(publicationRepairMessage(lane, unrecorded.outcome.pr))
  const readRegular = (path, encoding) => {
    if (!lstatSync(path).isFile()) throw new Error(`${path} is not a regular file`)
    return readFileSync(path, encoding)
  }
  const d = { writeFileSync, readFileSync: readRegular, rmSync, appendFileSync: append, now, alive }
  const notStopped = () => new CloseoutRefusal(`lane ${lane} is not stopped`)
  const locator = rows[0]?.event === 'start-locator' ? rows[0] : null
  const preLaunch = rows.length > 0 && rows.slice(locator ? 1 : 0).every((row) => row.event === 'worktree-setup' || row.event === 'closeout-checkpoint' || baseCiCheck(row))
  if (journalOnly && !preLaunch) refuse(`lane ${lane} has no spec and no pre-launch history`)
  if (journalOnly && !locator) {
    const quoted = `'${laneDir.replaceAll("'", "'\\''")}'`
    refuse(`lane ${lane} has no start locator; identify the owning checkout and lane worktree, then run: git -C '<owning-checkout>' worktree remove '<lane-worktree>' (save any changes before adding --force if dirty); git -C '<owning-checkout>' branch -D ${lane}; rm -rf -- ${quoted}`)
  }
  const partial = discard && preLaunch && locator !== null
  const spec = found?.archived ? null : found?.spec
  const worktree = partial ? locator.worktree : spec.cwd
  const receipt = join(taskDir, 'closeout-start.json')
  const pending = join(taskDir, 'launch.pending')
  const pendingAdvice = `; confirm no run is live before removing ${pending} by hand`
  const starterStopped = () => Number.isSafeInteger(locator.pid) && locator.pid > 0 && Number.isSafeInteger(locator.startedAt)
    && recordAlive(alive, locator) === false && !statIfPresent(pending)
  const env = checkpointGitEnv()
  if (!discard) env.GIT_NO_REPLACE_OBJECTS = '1'
  const git = (prefix, args, mutation) => must(run, `git ${args.slice(0, 2).join(' ')}`, 'git', [...prefix, ...args], { env, ...mutation }, !mutation)
  const laneRef = `refs/heads/${lane}`
  const readCommonDir = (prefix, options) => readGitCommonDir((args) => git(prefix, args), options)
  const listWorktrees = (repo) => {
    const text = git(repo, ['worktree', 'list', '--porcelain'])
    try { return parseWorktrees(text, '\n') } catch (error) { refuse(`git worktree list ${error.message}`) }
  }

  const orphanRepo = () => {
    if (!canonical(locator.commonDir)) return false
    const repo = [`--git-dir=${locator.commonDir}`]
    if (readCommonDir(repo) !== locator.commonDir
      || listWorktrees(repo).some(({ path, head }) => path === worktree || head === laneRef)) return false
    return refMissing(run('git', [...repo, 'rev-parse', '--verify', '--quiet', laneRef], { env }))
  }
  // Probe before taking a stop claim. Anything not proven an orphan follows ordinary discard.
  let orphanSource
  if (partial && typeof worktree === 'string' && isAbsolute(worktree)) {
    try {
      if (!statIfPresent(worktree) && !statIfPresent(receipt) && starterStopped()) {
        const source = [laneDir, leaf, taskDir].map((path) => [path, statIfPresent(path)])
        if (source.every(([, stat]) => stat?.isDirectory()) && orphanRepo()) orphanSource = [...source, [journal, journalStat]]
      }
    } catch (error) { if (!(error instanceof CloseoutRefusal)) throw error }
  }
  if (!orphanSource && text !== null) ({ text, rows } = recordDeadRun({ lane, taskDir, journal, text, rows }, d, {
    changed: notStopped,
    unreadable: (error) => new CloseoutRefusal(`could not record run-died in the task journal: ${error?.code ?? error?.message}`),
  }))
  let claim, moved = false
  let archivedDir = join(archive, `dt-${lane}`)
  for (let n = 2; statIfPresent(archivedDir); n++) archivedDir = join(archive, `dt-${lane}.archive-${n}`)
  const checkOwners = () => {
    let claims
    try { claims = readdirSync(taskDir).filter((name) => /^finish-\d+\.(claim|reclaim)$/.test(name) && (!claim || name !== basename(claim))) } catch { throw notStopped() }
    // Ordinary partial discard cannot take over a stop claim while its reclaim file exists.
    if (orphanSource && claims.includes('finish-0.claim') && claims.includes('finish-0.reclaim')) throw notStopped()
    for (const name of ['run.pid', ...claims]) {
      let text
      try { text = readRegular(join(taskDir, name), 'utf8') } catch (error) {
        if (name === 'run.pid' && error?.code === 'ENOENT') continue
        throw notStopped()
      }
      const record = parsePidRecord(text)
      try { if (record && recordAlive(alive, record) === false) continue } catch { /* not proven dead */ }
      throw notStopped()
    }
  }
  const claimQuiet = (stopAt) => {
    try {
      if (!orphanSource) claim = claimStopFile(d, taskDir, stopAt, notStopped, notStopped)
      if (text === null ? statIfPresent(journal) : readRegular(journal, 'utf8') !== text) throw notStopped()
    } catch { throw notStopped() }
    checkOwners()
  }
  try {
    let pr, recoverDirty, view
    if (discard) {
      const history = discardHistory(rows, lane)
      if (history.prAt >= 0) {
        pr = lastPr(rows, lane)
        const viewText = must(run, 'gh pr view', 'gh', ['pr', 'view', pr.url, '--json', 'state'])
        let closedView
        try { closedView = JSON.parse(viewText) } catch { refuse('gh pr view returned unparseable output') }
        const state = closedView?.state
        if (state !== 'CLOSED') {
          const advice = state === 'OPEN' ? `; close it, then use crew closeout ${lane} --discard, or merge it, then use crew closeout ${lane}`
            : state === 'MERGED' ? `; use crew closeout ${lane}` : ''
          refuse(`lane recorded a pull request (${String(state)})${advice}`)
        }
      }
      // A legacy operator PR can follow an open dead run. Only use its prefix for discard eligibility.
      const probe = { rows: history.stopRows, taskDir, alive, readFileSync: readRegular }
      const died = deadRun(probe)
      const ending = classifyDiscardEnding(rows, { lane, partial, locator, history, died })
      recoverDirty = ending.recoverDirty
      claimQuiet(ending.stopAt)
      if (died && !deadRun(probe)) refuse(`lane ${lane} is not stopped`)
      if (partial && !starterStopped()) {
        refuse(`lane ${lane} may still be starting${statIfPresent(pending) ? pendingAdvice : ''}`)
      }
    } else pr = lastPr(rows, lane)

    const { absent, base } = inspectWorktree({ lane, worktree, laneDir, partial, locator, spec, dir, leaf, taskDir })
    if (!discard) {
      const viewText = must(run, 'gh pr view', 'gh', ['pr', 'view', pr.url, '--json', 'state,headRefOid'])
      try { view = JSON.parse(viewText) } catch { refuse('gh pr view returned unparseable output') }
      if (view?.state !== 'MERGED') refuse(`pull request #${pr.number} is not merged (${String(view?.state)})`)
      if (statIfPresent(pending)) refuse(`lane ${lane} is not stopped: ${pending} remains${pendingAdvice}`)
      const ending = classifyPlainEnding(rows, { lane, journal })
      recoverDirty = ending.recoverDirty
      claimQuiet(ending.stopAt)
    }

    const verified = verifyWorktree({ lane, laneRef, worktree, taskDir, base, pr, view, discard, partial, absent, orphanSource, recoverDirty, locator, receipt, run, env, git, readCommonDir, listWorktrees })
    if (verified.diagnostic) stdout(verified.diagnostic)
    if (verified.needsFastForward) verified.tip = fastForwardMerged({ ...verified.needsFastForward, git, run, env })
    let points, history, replayError
    if (!discard) {
      try { points = publishedOpenPoints(rows, spec.tier) } catch (error) { replayError = error.message }
      if (points?.handFinished) {
        const measure = fileHistory(run, { repo: verified.historyRepo ?? verified.repo, env })
        history = (location) => measure(points.head ?? view.headRefOid, location)
      }
    }
    try {
      mkdir(archive, { recursive: true })
      if (within(laneDir, archive) || (!absent && within(worktree, archive)) || statSync(archive).dev !== lstatSync(laneDir).dev) refuse('archive must be outside the lane and on the same filesystem')
      for (const parent of [archive, dirname(laneDir)]) accessSync(parent, constants.W_OK | constants.X_OK)
    } catch (error) {
      if (error instanceof CloseoutRefusal) throw error
      refuse(`could not prepare archive ${archive}: ${error.code ?? error.message}`)
    }
    // A proven prelaunch orphan has no publication and is moved without changing its inventory.
    if (!orphanSource) stageCloseoutMode({ lane, laneDir, dir, taskDir, archivedDir, discard, pr, head: view?.headRefOid })
    const { checkpointOutcome, reaped } = reapAndRemove({ lane, dir, worktree, taskDir, receipt, journal, text, absent, orphanSource, ...verified, readRegular, append, alive, kill, run, sleep, now, processIdentityIO, stdout, git, env })
    archiveLane({ laneDir, archivedDir, orphanSource, orphanRepo, worktree, receipt, starterStopped, checkOwners, journal, journalBytes, notStopped, rename })
    moved = true
    return { lane, pr, worktree, taskDir: join(archivedDir, basename(dir), 'task'), archivedDir, absent, tip: verified.tip, branch: verified.branch, checkpointOutcome, ...reaped, points, history, replayError }
  } finally {
    if (claim) {
      rmSync(claim, { force: true })
      if (moved) rmSync(join(archivedDir, basename(dir), 'task', basename(claim)), { force: true })
    }
  }
}

function discardHistory(rows, lane) {
  const finishAt = rows.findLastIndex((row) => row.event === 'finish-ready' || row.event === 'finish-decision')
  const lastFinish = rows[finishAt]
  const prAt = rows.findLastIndex((row) => row.event === 'pr')
  const abandoned = lastFinish?.event === 'finish-decision' && lastFinish.choice === 'abandon'
  const accepted = lastFinish?.event === 'finish-decision' && lastFinish.choice === 'accept'
  const publishedAfterReturn = lastFinish?.event === 'finish-decision' && lastFinish.choice === 'return'
    && (prAt > finishAt || (prAt >= lastFinish.launchedAt && supersededReturn(rows, lastFinish, finishAt)))
  if (lastFinish && !abandoned && !(accepted && prAt >= 0) && !publishedAfterReturn) {
    const last = rows.findLast((row, index) => !stateless(rows, row, index) && !supersededReturn(rows, row, index))
    const abandon = prAt < 0 && last?.event === 'finish-ready' ? ' --abandon' : ''
    refuse(`lane has a finish record; use crew finish ${lane}${abandon}`)
  }
  const tail = rows.findLast((row, index) => !stateless(rows, row, index) && !(publishedAfterReturn && index === finishAt))
  const stopRows = tail?.event === 'pr' ? rows.slice(0, rows.lastIndexOf(tail)) : rows
  return { prAt, tail, stopRows, lastFinish, abandoned, accepted }
}

function classifyPlainEnding(rows, { lane, journal }) {
  if (openTail(rows)) refuse(`lane ${lane} is not stopped: ${journal} has an open run and run.pid did not prove it dead`)
  const boundary = rows.findLastIndex((row) => row.event === 'finish-ready' || (row.event === 'verdict' && row.status === 'stopped'))
  const stopAt = boundary < 0 ? rows.findLastIndex((row, index) => !stateless(rows, row, index) && !supersededReturn(rows, row, index)) : boundary
  return { stopAt, recoverDirty: false }
}

function classifyDiscardEnding(rows, { lane, partial, locator, history, died }) {
  const { prAt, tail, stopRows, lastFinish, abandoned, accepted } = history
  const last = stopRows.findLast((row, index) => !stateless(rows, row, index))
  const publishedDone = prAt >= 0 && tail?.event === 'verdict' && tail.status === 'done'
  // A repair appends the operator PR after the done verdict. Claim the verdict in that prefix.
  const repairedAt = tail?.event === 'pr' && tail.actor === 'operator' && tail.stage === 'operator' && unrecordedPublication(stopRows)
    ? stopRows.findLastIndex((row, index) => !stateless(stopRows, row, index) && !supersededReturn(stopRows, row, index)) : -1
  const repairedVerdict = stopRows[repairedAt]
  const repairedDone = repairedVerdict?.event === 'verdict' && repairedVerdict.status === 'done'
  const stopped = last?.event === 'verdict' && last.status === 'stopped'
  if (!partial && (tail ? !(stopped || ((abandoned || accepted) && tail === lastFinish) || publishedDone || repairedDone || died) : locator)) refuse(`lane ${lane} is not stopped`)
  const stopAt = partial || !tail ? 0 : died ? stopRows.length : repairedDone ? repairedAt : rows.lastIndexOf(last)
  return { stopAt, recoverDirty: partial || stopped || abandoned || !!died }
}

function inspectWorktree({ lane, worktree, laneDir, partial, locator, spec, dir, leaf, taskDir }) {
  if (typeof worktree !== 'string' || !isAbsolute(worktree)) refuse('lane names no absolute worktree')
  if (basename(worktree) !== `dt-${lane}`) refuse(`worktree ${worktree} is not dt-${lane}`)
  const worktreeStat = statIfPresent(worktree)
  const absent = !worktreeStat
  if (!absent && (!worktreeStat.isDirectory() || within(worktree, laneDir) || within(laneDir, worktree))) refuse('lane names no worktree directory separate from its crew directory')
  const base = partial ? locator.base : spec.base
  if (partial && (locator.lane !== lane || !canonical(locator.commonDir) || typeof base !== 'string' || !base
    || dir !== leaf || ![laneDir, leaf, taskDir].every((path) => statIfPresent(path)?.isDirectory())
    || (spec && (spec.cwd !== worktree || spec.branch !== lane || spec.base !== base)))) refuse('invalid start locator')
  return { absent, base }
}

const mergedMismatch = (lane, tip, merged) => `branch ${lane} is at ${tip}, not the merged head ${typeof merged === 'string' ? merged : '(invalid OID)'}`

function verifyWorktree({ lane, laneRef, worktree, taskDir, base, pr, view, discard, partial, absent, orphanSource, recoverDirty, locator, receipt, run, env, git, readCommonDir, listWorktrees }) {
  let commonDir, approval, diagnostic
  if (partial) {
    const saved = statIfPresent(receipt)
    if (saved) {
      if (!saved.isFile()) refuse('partial closeout receipt is not a regular file')
      try { approval = readFileSync(receipt, 'utf8') } catch { refuse('cannot read partial closeout receipt') }
    }
  }
  if (absent) {
    try { commonDir = readCheckpointRepo(taskDir) } catch (error) {
      if (!discard || partial || !error.checkpointRepoMissing) refuse(`cannot read checkpoint repository: ${error.code ?? error.message}`)
      diagnostic = 'checkpoint repository is gone; its checkpoint ref is already gone\n'
    }
    if (commonDir && readCommonDir([`--git-dir=${commonDir}`]) !== commonDir) refuse('invalid checkpoint repository')
  }
  if (orphanSource) {
    if (!absent || approval !== undefined || (commonDir && commonDir !== locator.commonDir)) refuse('start locator does not match the worktree repository')
    return { commonDir, branch: 'absent' }
  }
  if (!absent || partial) return verifyRegistration({ lane, laneRef, worktree, base, pr, view, discard, partial, absent, recoverDirty, locator, commonDir, approval, run, env, git, readCommonDir, listWorktrees })
  if (!discard) return { commonDir, ...findBranchHolder({ lane, laneRef, worktree, pr, merged: view.headRefOid, run, env, listWorktrees }) }
  return { commonDir, branch: 'unchecked', diagnostic }
}

function verifyRegistration({ lane, laneRef, worktree, base, pr, view, discard, partial, absent, recoverDirty, locator, commonDir, approval, run, env, git, readCommonDir, listWorktrees }) {
  const registeredPath = absent ? worktree : realpathSync(worktree)
  const at = ['-C', registeredPath]
  if (!absent) {
    if (git(at, ['rev-parse', '--show-toplevel']).replace(/\n$/, '') !== registeredPath) refuse('lane path is not the worktree root')
    commonDir = readCommonDir(at, {
      realpath: realpathSync, onInvalid: () => new CloseoutRefusal('git rev-parse did not name an absolute common directory'),
    })
    if (!discard) {
      const origin = repoOf(git(at, ['remote', 'get-url', 'origin']).trim())
      const prRepo = repoOf(pr.url.replace(/\/pull\/\d+$/, ''))
      if (!origin || origin !== prRepo) refuse(`pull request ${pr.url} is not in this worktree's origin (${origin ?? 'not a GitHub remote'})`)
    }
    const head = git(at, ['symbolic-ref', '-q', 'HEAD']).trim()
    if (head !== laneRef) refuse(`worktree ${worktree} is on ${head || 'a detached HEAD'}, not ${lane}`)
  }
  if (partial && (registeredPath !== worktree || (commonDir && commonDir !== locator.commonDir))) refuse('start locator does not match the worktree repository')
  if (absent) commonDir = locator.commonDir
  const repo = [`--git-dir=${commonDir}`]
  const entries = listWorktrees(repo)
  const entry = entries.find(({ path }) => path === registeredPath)
  if ((!absent && (!entry || entry.prunable)) || (entry && (entry.main || entry.locked || entry.head !== laneRef))
    || entries.some((other) => other !== entry && other.head === laneRef)) refuse(`worktree ${worktree} is not a removable registration on ${lane}`)
  const removePath = entry ? registeredPath : undefined
  if (absent) {
    // A partial start can only retry after a previous closeout validated its live registration.
    let approved
    try { if (approval !== undefined) approved = JSON.parse(approval) } catch { refuse('cannot read partial closeout receipt') }
    if (approved?.worktree !== worktree || approved?.commonDir !== commonDir || !HEX_OID.test(approved?.tip ?? '')) refuse('partial start worktree is absent and has no matching closeout receipt')
    const tip = branchAt(run, repo, laneRef, env)
    if (tip === approved.tip) return { commonDir, repo, removePath, tip, branch: 'deleted' }
    if (tip === null && !entry) return { commonDir, repo, removePath, tip, branch: 'absent' }
    refuse(`could not verify branch ${lane} for partial closeout retry`)
  }
  const tip = git(repo, ['rev-parse', '--verify', `${laneRef}^{commit}`]).trim()
  if (!HEX_OID.test(tip)) refuse(`could not measure branch ${lane}`)
  if (discard) {
    const refs = ['refs/remotes/', ...(typeof base === 'string' ? [`refs/heads/${base}`] : [])]
    const reachable = git(repo, ['for-each-ref', '--contains', tip, '--format=%(refname)', ...refs]).trim().split('\n')
    if (!reachable.some((ref) => ref.startsWith('refs/remotes/') || (ref !== laneRef && ref === `refs/heads/${base}`))) refuse(`branch ${lane} tip ${tip} is on neither a remote-tracking ref nor ${base}; push it or delete the branch by hand`)
  }
  const worktreeStatus = () => {
    const status = git(at, ['-c', 'core.fsmonitor=false', ...GIT_STATUS_ARGS, '--ignore-submodules=none'])
    if (status && (!status.endsWith('\0') || !recoverDirty)) refuse(`worktree ${worktree} has uncommitted changes or git status could not be measured; save any changes and retry`)
    const modules = git(at, ['rev-parse', '--path-format=absolute', '--git-path', 'modules']).replace(/\n$/, '')
    if (!isAbsolute(modules)) refuse('git did not name an absolute submodule directory')
    const index = git(at, ['ls-files', '--stage', '-z'])
    if (index && !index.endsWith('\0')) refuse('git did not return a complete index listing')
    if (statIfPresent(modules) || index.split('\0').some((row) => row.startsWith('160000 ') && statIfPresent(join(registeredPath, row.slice(row.indexOf('\t') + 1), '.git')))) refuse('cannot remove a worktree with populated submodules')
    return status
  }
  const verified = { tip, commonDir, branch: 'deleted', repo, removePath }
  if (!discard && tip !== view.headRefOid) return { ...verified, needsFastForward: {
    at, tip, merged: view.headRefOid, lane, laneRef, pr, context: mergedMismatch(lane, tip, view.headRefOid), worktreeStatus,
  } }
  const force = !!worktreeStatus()
  let recordApproval
  if (partial) {
    const expected = JSON.stringify({ worktree, commonDir, tip })
    if (approval === undefined) recordApproval = expected
    else if (approval !== expected) refuse('partial closeout receipt no longer matches the worktree')
  }
  return { ...verified, force, recordApproval }
}

function findBranchHolder({ lane, laneRef, worktree, pr, merged, run, env, listWorktrees }) {
  const parent = dirname(worktree)
  let siblings
  try { siblings = readdirSync(parent) } catch { refuse(`could not list ${parent}; branch ${lane} not checked`) }
  const prRepo = repoOf(pr.url.replace(/\/pull\/\d+$/, ''))
  const matches = []
  for (const name of siblings) {
    const checkout = join(parent, name)
    if (name === basename(worktree) || !isDir(join(checkout, '.git'))) continue
    const origin = run('git', ['-C', checkout, 'remote', 'get-url', 'origin'], { env })
    if (origin && !origin.error && origin.status === 2) continue
    if (!origin || origin.error || origin.status !== 0 || origin.stderr || typeof origin.stdout !== 'string') refuse(`could not check origin in ${checkout}; branch ${lane} not checked`)
    if (repoOf(String(origin.stdout ?? '').trim()) === prRepo) matches.push(checkout)
  }
  if (!matches.length) refuse(`worktree ${worktree} is absent and no checkout of ${prRepo} sits beside it; branch ${lane} not checked`)
  let holder, tip
  for (const checkout of matches) {
    const oid = branchAt(run, ['-C', checkout], laneRef, env)
    if (oid === null) continue
    if (holder) refuse(`branch ${lane} is present in more than one checkout; checkout is ambiguous`)
    holder = checkout
    tip = oid
  }
  if (!holder) return { branch: 'absent', historyRepo: ['-C', matches[0]] }
  if (tip !== merged) refuse(`${mergedMismatch(lane, tip, merged)}; worktree ${worktree} is absent; preserve the local tip, restore the worktree and reconcile it with PR #${pr.number} before retrying crew closeout ${lane}`)
  const repo = ['-C', holder]
  const entries = listWorktrees(repo)
  const entry = entries.find(({ path }) => path === worktree)
  if ((entry && (entry.main || entry.locked || entry.head !== laneRef)) || entries.some((other) => other !== entry && other.head === laneRef)) refuse(`branch ${lane} is held by a worktree that cannot be removed`)
  return { tip, repo, removePath: entry ? worktree : undefined, branch: 'deleted' }
}

function fastForwardMerged({ at, tip, merged, lane, laneRef, pr, context, worktreeStatus, git, run, env }) {
  const noHooks = [...at, '-c', 'core.hooksPath=/dev/null']
  try {
    worktreeStatus()
    if (typeof merged !== 'string' || merged.length !== tip.length || !HEX_OID.test(merged)) refuse('invalid merged head')
    const haveCommit = () => {
      const found = run('git', [...at, 'rev-parse', '--verify', '--quiet', `${merged}^{commit}`], { env })
      return !found?.error && found?.status === 0 && !found.stderr && found.stdout?.trim() === merged
    }
    if (!haveCommit()) {
      git(noHooks, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', 'origin', merged], {})
      if (!haveCommit()) refuse('origin did not supply the merged commit')
      worktreeStatus()
    }
    const ancestor = run('git', [...at, 'merge-base', '--is-ancestor', tip, merged], { env })
    if (ancestor?.status === 1 && !ancestor.error && !ancestor.stderr) refuse('not a fast-forward; preserve the local tip on another branch before reconciling it by hand')
    if (ancestor?.status !== 0 || ancestor.error || ancestor.stderr) refuse('could not verify ancestry')
    const laneHead = () => git(at, ['symbolic-ref', '-q', 'HEAD']).trim() === laneRef && git(at, ['rev-parse', '--verify', 'HEAD']).trim()
    if (laneHead() !== tip) refuse('worktree head changed during closeout')
    git([...noHooks, '-c', 'submodule.recurse=false'], ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', merged], {})
    const head = laneHead()
    if (head !== merged) refuse('fast-forward did not reach the merged head')
    worktreeStatus()
    return head
  } catch (error) {
    if (!(error instanceof CloseoutRefusal)) throw error
    refuse(`${context}; ${error.message}; fetch and inspect the head of PR #${pr.number} before retrying crew closeout ${lane}`)
  }
}

function reapAndRemove({ lane, dir, worktree, taskDir, receipt, journal, text, absent, orphanSource, commonDir, recordApproval, removePath, repo, branch, force, readRegular, append, alive, kill, run, sleep, now, processIdentityIO, stdout, git, env }) {
  let checkpoint
  const saveCheckpoint = () => {
    const { checkpoint: saved, checkpointReason } = captureCheckpoint({ lane, cwd: worktree, taskDir: realpathSync(taskDir), reuseFrom: commonDir })
    if (!saved) refuse(`cannot checkpoint dirty worktree: ${checkpointReason}`)
    if (saved !== checkpoint) stdout(`checkpoint ${saved}: recover with git branch <name> ${saved} before Git collects it\n`)
    checkpoint = saved
  }
  if (force) saveCheckpoint()
  if (recordApproval) {
    try { writeFileSync(receipt, recordApproval, { flag: 'wx', mode: 0o600 }) }
    catch (error) { refuse(`cannot record partial closeout receipt: ${error.code ?? error.message}`) }
  }
  if (!absent) {
    const processes = reapWorktreeProcesses(worktree, { alive: probeAlive, sleep, now })
    const printable = (path) => path.replace(/\p{Cc}+/gu, ' ')
    for (const { pid, executable } of processes.stopped) stdout(`stopped process PID ${pid}: ${printable(executable)}\n`)
    for (const { pid, executable } of processes.unproven) stdout(`process PID ${pid}: ${printable(executable)}: not proven stopped\n`)
    for (const { pid, cwd } of processes.cwdOnly) stdout(`process PID ${pid}: cwd only, left running: ${printable(cwd)}\n`)
    if (!processes.cwdsChecked) stdout('working directories not checked\n')
  }
  const reaped = orphanSource ? { stopped: [], unproven: [] } : reapLaneSeats({ dir, alive, kill, spawnSync: run, sleep, now, processIdentityIO })
  if (force) {
    saveCheckpoint()
    const row = { event: 'closeout-checkpoint', lane, at: now(), checkpoint }
    try {
      if (readRegular(journal, 'utf8') !== text) throw new Error('task journal changed')
      append(journal, `${text.endsWith('\n') ? '' : '\n'}${JSON.stringify(row)}\n`, { flag: constants.O_WRONLY | constants.O_APPEND, flush: true })
    } catch (error) { refuse(`cannot record closeout checkpoint: ${error.code ?? error.message}`) }
  }
  if (removePath) git(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), removePath], { timeout: 0 })
  if (branch === 'deleted') git(repo, ['branch', '-D', lane], {})
  const checkpointOutcome = !orphanSource && commonDir ? deleteCheckpointRef({ run, env, commonDir, lane }) : 'not checked'
  return { checkpointOutcome, reaped }
}

function stageCloseoutMode({ lane, laneDir, dir, taskDir, archivedDir, discard, pr, head }) {
  let temp
  try {
    if (![laneDir, dir, taskDir].every((path) => lstatSync(path).isDirectory())) throw new Error('receipt needs a regular lane task directory')
    const old = readCloseoutMode({ lane, dir })
    if (old?.pr !== undefined && old.pr !== pr?.url) throw new Error(`${join(taskDir, CLOSEOUT_MODE_FILE)} names a different PR`)
    const destination = join(realpathSync(dirname(archivedDir)), basename(archivedDir), basename(dir))
    const row = { lane, destination, mode: discard ? 'discarded' : 'merged', ...(pr && { pr: pr.url }),
      ...(!discard && validOid(head) && { headRefOid: head }) }
    const file = join(taskDir, CLOSEOUT_MODE_FILE)
    temp = mkdtempSync(join(taskDir, '.closeout-mode-'))
    const staged = join(temp, CLOSEOUT_MODE_FILE)
    writeFileSync(staged, `${JSON.stringify(row)}\n`, { flag: 'wx', mode: 0o600, flush: true })
    if (old) renameSync(staged, file)
    else linkSync(staged, file)
  } catch (error) { refuse(`could not record closeout mode: ${error.code ?? error.message}`) }
  finally { if (temp) rmSync(temp, { recursive: true, force: true }) }
}

function archiveLane({ laneDir, archivedDir, orphanSource, orphanRepo, worktree, receipt, starterStopped, checkOwners, journal, journalBytes, notStopped, rename }) {
  if (orphanSource) {
    if (!orphanRepo() || statIfPresent(worktree) || statIfPresent(receipt) || !starterStopped()) throw notStopped()
    checkOwners()
    try {
      if (orphanSource.some(([path, before]) => {
        const current = statIfPresent(path)
        return current?.dev !== before.dev || current?.ino !== before.ino
      }) || !readFileSync(journal).equals(journalBytes) || statIfPresent(archivedDir)) throw notStopped()
    } catch { throw notStopped() }
  }
  try {
    if (statIfPresent(archivedDir)) throw new Error('archive destination already exists')
    rename(laneDir, archivedDir)
  } catch (error) { refuse(`could not move ${laneDir} to ${archivedDir}: ${error?.code ?? error?.message}`) }
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const [lane, ...extra] = argv
  if (!lane || lane.startsWith('-') || !(extra.length === 0 || (extra.length === 1 && extra[0] === '--discard'))) {
    d.stderr('usage: crew closeout <lane> [--discard]\n')
    return 2
  }
  try {
    const done = closeoutLane({ lane, discard: extra.length === 1, root: d.root, archiveRoot: d.archiveRoot, stdout: d.stdout, run: d.run, renameSync: d.renameSync, mkdirSync: d.mkdirSync, appendFileSync: d.appendFileSync, alive: d.alive, kill: d.kill, sleep: d.sleep, now: d.now, processIdentityIO: d.processIdentityIO })
    const removal = !done.absent ? `removed ${done.worktree}, deleted branch ${lane} (was ${done.tip})`
      : done.branch === 'deleted' ? `worktree ${done.worktree} already absent; deleted branch ${lane} (was ${done.tip})`
      : done.branch === 'absent' ? `worktree ${done.worktree} and branch ${lane} already absent`
      : `worktree ${done.worktree} already absent; branch ${lane} not checked`
    d.stdout(`${extra.length ? 'discarded' : 'closed out'} ${lane}: ${removal}, archived to ${done.archivedDir}; checkpoint ref ${done.checkpointOutcome}\n`)
    for (const record of done.stopped) d.stdout(`${stoppedSeatLine(record)}\n`)
    for (const record of done.unproven) d.stdout(`seat ${record.role}${record.pgid == null ? '' : ` pgid ${record.pgid}`}: not proven stopped\n`)
    if (!extra.length) {
      const { points, history, replayError } = done
      if (!points) d.stdout(`Open points unavailable${replayError ? `: ${terminalLine(replayError)}` : ''}\n`)
      else {
        if (points.handFinished) d.stdout(`${handReviewLabel(points)}\n`)
        for (const point of points.findings) if (points.handFinished || point.finding.severity === 'should-fix') d.stdout(`${findingLine(point, history)}\n`)
        for (const point of points.outward) d.stdout(`${outwardLine(point)}\n`)
        const outwardNote = outwardReportNote(points.outwardReport)
        if (outwardNote) d.stdout(`Outward review: ${outwardNote}\n`)
        if (points.openFixes) d.stdout(`${openFindingsLine(points.openFixes)}\n`)
        if (points.malformed) d.stdout('Open consider count unavailable: some last review data could not be read\n')
        else d.stdout(`Open considers: ${points.findings.filter(({ finding }) => finding.severity === 'consider').length}\n`)
      }
      d.onMerged?.(done)
    }
    return 0
  } catch (error) {
    if (!(error instanceof CloseoutRefusal)) throw error
    d.stderr(`crew closeout: ${error.message.replace(/\p{Cc}+/gu, ' ')}\n`)
    return 1
  }
}

// `main` stays synchronous; the CLI then makes the one bounded board move on the archived lane.
export async function cli(argv = process.argv.slice(2), deps = {}) {
  let merged
  const code = main(argv, { ...deps, onMerged: (done) => { merged = done } })
  if (merged) {
    await moveBoard('done', laneSpec(merged.taskDir), { deps: deps.boardDeps,
      log: (line) => (deps.stdout ?? ((text) => process.stdout.write(text)))(`crew closeout: ${line}\n`) })
  }
  return code
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await cli()
}
