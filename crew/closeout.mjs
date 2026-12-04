// crew closeout <lane> — close a merged lane or discard an ended lane with no PR or a CLOSED PR.
//
// Remove the worktree without force, delete the local branch and checkpoint ref,
// then move ~/.crew/dt-<lane> to ~/.crew-journal-archive/dt-<lane> (or a free .archive-<n> suffix).
// Plain closeout requires a MERGED PR in the worktree's origin repository, with the lane branch's tip as its head.
// Discard permits stopped or abandoned lanes, published lanes with a done verdict, and quiet lanes without journal state.
// A recorded PR must be CLOSED, including after accept or a planning return.
// It refuses tips on neither a remote-tracking ref nor the base. With an absent worktree,
// discard skips branch checks and uses the saved repository locator for the checkpoint.
// Checks precede removal; a failed checkpoint deletion or archive move leaves the lane directory for a retry.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkpointGitEnv, checkpointRef, readCheckpointRepo } from './checkpoint.mjs'
import { createLeanSource, journalState } from './lean-source.mjs'
import { stateless, supersededReturn } from './lean-journal-order.mjs'
import { LANE, githubRepo as repoOf, isObject, parseJournalRows, within } from './lane-core.mjs'
import { reapLaneSeats } from './seat-reap.mjs'
import { reapWorktreeProcesses } from './worktree-processes.mjs'
import { parsePrUrl } from './record-pr.mjs'
import { deadRun, parsePidRecord, probeAlive } from './run-pid.mjs'
import { claimStopFile, recordDeadRun } from './run-died.mjs'

class CloseoutRefusal extends Error {}

const refuse = (message) => { throw new CloseoutRefusal(message) }
const isDir = (path) => { try { return statSync(path).isDirectory() } catch { return false } }
const defaultRun = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, ...options })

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
function must(run, what, cmd, args, options) {
  const result = run(cmd, args, options)
  if (!result || result.error || result.status !== 0) refuse(`${what} failed: ${String(result?.stderr || result?.error?.message || '').trim()}`)
  return String(result.stdout ?? '')
}

function closeoutLane({ lane, discard = false, root = join(homedir(), '.crew'), archiveRoot, stdout, run = defaultRun, renameSync: rename = renameSync, mkdirSync: mkdir = mkdirSync, appendFileSync: append = appendFileSync, alive = probeAlive, kill = process.kill, sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = Date.now } = {}) {
  if (typeof lane !== 'string' || !LANE.test(lane)) refuse('lane must be a lean lane slug')
  const archive = archiveRoot ?? join(dirname(root), '.crew-journal-archive')
  const found = createLeanSource({ crewRoot: root, archiveRoot: archive }).resolveLane(lane)
  if (!found) refuse(`no lean lane ${lane}`)
  if (found.archived) refuse(`lane ${lane} is already archived`)
  const taskDir = join(found.dir, 'task'), journal = join(taskDir, 'journal.jsonl')
  let text
  if (!within(found.dir, journal) || !within(found.dir, taskDir)) {
    try { lstatSync(journal); refuse('task journal is missing or resolves outside the lane') } catch (error) {
      if (!discard || error?.code !== 'ENOENT' || !within(found.dir, dirname(journal))) refuse('task journal is missing or resolves outside the lane')
      text = null
    }
  } else {
    try { text = readFileSync(journal, 'utf8') } catch (error) { refuse(`task journal unreadable: ${error?.code ?? error?.message}`) }
  }
  let rows = []
  const d = { writeFileSync, readFileSync, rmSync, appendFileSync: append, now, alive }
  const notStopped = () => new CloseoutRefusal(`lane ${lane} is not stopped`)
  if (text !== null) ({ text, rows } = recordDeadRun({ lane, taskDir, journal, text, rows: journalRows(text) }, d, {
    changed: notStopped,
    unreadable: (error) => new CloseoutRefusal(`could not record run-died in the task journal: ${error?.code ?? error?.message}`),
  }))
  let pr, claim, moved = false
  let archivedDir = join(archive, `dt-${lane}`)
  for (let n = 2; ; n++) {
    if (!existsSync(archivedDir)) {
      try { lstatSync(archivedDir) } catch (error) {
        if (error?.code === 'ENOENT') break
        refuse(`could not check ${archivedDir}: ${error?.code ?? error?.message}`)
      }
    }
    archivedDir = join(archive, `dt-${lane}.archive-${n}`)
  }
  try {
  if (discard) {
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
    if (prAt >= 0) {
      pr = lastPr(rows, lane)
      const viewText = must(run, 'gh pr view', 'gh', ['pr', 'view', pr.url, '--json', 'state'])
      let view
      try { view = JSON.parse(viewText) } catch { refuse('gh pr view returned unparseable output') }
      if (view?.state !== 'CLOSED') refuse(`lane recorded a pull request; use crew closeout ${lane}`)
    }
    const tail = rows.findLast((row, index) => !stateless(rows, row, index) && !(publishedAfterReturn && index === finishAt))
    const stopRows = tail?.event === 'pr' ? rows.slice(0, rows.lastIndexOf(tail)) : rows
    const last = stopRows.findLast((row, index) => !stateless(rows, row, index))
    // A legacy operator PR can follow an open dead run. Only use its prefix for discard eligibility.
    const died = deadRun({ rows: stopRows, taskDir, alive })
    const publishedDone = prAt >= 0 && tail?.event === 'verdict' && tail.status === 'done'
    if (tail && !(last?.event === 'verdict' && last.status === 'stopped') && !((abandoned || accepted) && tail === lastFinish) && !publishedDone && !died) refuse(`lane ${lane} is not stopped`)
    const stopAt = !tail ? 0 : died ? stopRows.length : rows.lastIndexOf(last)
    try { claim = claimStopFile(d, taskDir, stopAt, notStopped, notStopped) } catch { throw notStopped() }
    if (text === null) {
      try { lstatSync(journal); refuse(`lane ${lane} is not stopped`) } catch (error) { if (error?.code !== 'ENOENT') refuse(`lane ${lane} is not stopped`) }
    } else {
      try { if (readFileSync(journal, 'utf8') !== text) refuse(`lane ${lane} is not stopped`) } catch { refuse(`lane ${lane} is not stopped`) }
    }
    let claims
    try { claims = readdirSync(taskDir).filter((name) => /^finish-\d+\.(claim|reclaim)$/.test(name) && name !== basename(claim)) } catch { refuse(`lane ${lane} is not stopped`) }
    for (const name of ['run.pid', ...claims]) {
      let text
      try { text = readFileSync(join(taskDir, name), 'utf8') } catch (error) {
        if (name === 'run.pid' && error?.code === 'ENOENT') continue
        refuse(`lane ${lane} is not stopped`)
      }
      const record = parsePidRecord(text)
      if (!record || alive(record.pid, record.startedAt) !== false) refuse(`lane ${lane} is not stopped`)
    }
    if (died && !deadRun({ rows: stopRows, taskDir, alive })) refuse(`lane ${lane} is not stopped`)
  } else pr = lastPr(rows, lane)

  const worktree = found.spec.cwd
  if (typeof worktree !== 'string' || !worktree) refuse('lean.json names no existing worktree')
  if (basename(worktree) !== `dt-${lane}`) refuse(`worktree ${worktree} is not dt-${lane}`)
  let absent = false
  try { lstatSync(worktree) } catch (error) {
    if (error?.code === 'ENOENT') absent = true
    else refuse('lean.json names no existing worktree')
  }
  if (!absent && !isDir(worktree)) refuse('lean.json names no existing worktree')
  const laneDir = join(root, `dt-${lane}`)

  let view
  if (!discard) {
    const viewText = must(run, 'gh pr view', 'gh', ['pr', 'view', pr.url, '--json', 'state,headRefOid'])
    try { view = JSON.parse(viewText) } catch { refuse('gh pr view returned unparseable output') }
    if (view?.state !== 'MERGED') refuse(`pull request #${pr.number} is not merged (${String(view?.state)})`)
  }

  let tip, commonDir, branch = 'unchecked'
  if (!absent) {
  commonDir = must(run, 'git rev-parse', 'git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '')
  if (!isAbsolute(commonDir)) refuse('git rev-parse did not name an absolute common directory')
  const mainCheckout = dirname(commonDir)
  if (!discard) {
    const origin = repoOf(must(run, 'git remote get-url', 'git', ['-C', worktree, 'remote', 'get-url', 'origin']).trim())
    const prRepo = repoOf(pr.url.replace(/\/pull\/\d+$/, ''))
    if (!origin || origin !== prRepo) refuse(`pull request ${pr.url} is not in this worktree's origin (${origin ?? 'not a GitHub remote'})`)
  }
  const head = must(run, 'git symbolic-ref', 'git', ['-C', worktree, 'symbolic-ref', '-q', 'HEAD']).trim()
  if (head !== `refs/heads/${lane}`) refuse(`worktree ${worktree} is on ${head || 'a detached HEAD'}, not ${lane}`)
  tip = must(run, 'git rev-parse', 'git', ['-C', mainCheckout, 'rev-parse', '--verify', `refs/heads/${lane}^{commit}`]).trim()
  if (!discard) {
    if (typeof view.headRefOid !== 'string' || tip !== view.headRefOid) refuse(`branch ${lane} is at ${tip}, not the merged head ${String(view.headRefOid)}`)
  } else {
    const base = found.spec.base
    const refs = ['refs/remotes/', ...(typeof base === 'string' ? [`refs/heads/${base}`] : [])]
    if (!must(run, 'git for-each-ref', 'git', ['-C', mainCheckout, 'for-each-ref', '--contains', tip, '--format=%(refname)', ...refs]).trim()) refuse(`branch ${lane} tip ${tip} is on neither a remote-tracking ref nor ${base}; push it or delete the branch by hand`)
  }
  const processes = reapWorktreeProcesses(worktree, { alive: probeAlive, sleep, now })
  const printable = (path) => path.replace(/\p{Cc}+/gu, ' ')
  for (const { pid, executable } of processes.stopped) stdout(`stopped process PID ${pid}: ${printable(executable)}\n`)
  for (const { pid, executable } of processes.unproven) stdout(`process PID ${pid}: ${printable(executable)}: not proven stopped\n`)
  for (const { pid, cwd } of processes.cwdOnly) stdout(`process PID ${pid}: cwd only, left running: ${printable(cwd)}\n`)
  if (!processes.cwdsChecked) stdout('working directories not checked\n')
  must(run, 'git worktree remove', 'git', ['-C', mainCheckout, 'worktree', 'remove', worktree], { timeout: 0 })
  must(run, 'git branch -D', 'git', ['-C', mainCheckout, 'branch', '-D', lane])
  branch = 'deleted'
  } else if (!discard) {
    const parent = dirname(worktree)
    let siblings
    try { siblings = readdirSync(parent) } catch { refuse(`could not list ${parent}; branch ${lane} not checked`) }
    const prRepo = repoOf(pr.url.replace(/\/pull\/\d+$/, ''))
    const matches = []
    for (const name of siblings) {
      const checkout = join(parent, name)
      if (name === basename(worktree) || !isDir(join(checkout, '.git'))) continue
      const origin = run('git', ['-C', checkout, 'remote', 'get-url', 'origin'])
      if (origin && !origin.error && origin.status === 2) continue
      if (!origin || origin.error || origin.status !== 0) refuse(`could not check origin in ${checkout}; branch ${lane} not checked`)
      if (repoOf(String(origin.stdout ?? '').trim()) === prRepo) matches.push(checkout)
    }
    if (!matches.length) refuse(`worktree ${worktree} is absent and no checkout of ${prRepo} sits beside it; branch ${lane} not checked`)
    let holder
    for (const checkout of matches) {
      const result = run('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', `refs/heads/${lane}^{commit}`])
      if (!result || result.error || (result.status !== 0 && !(result.status === 1 && !String(result.stdout ?? '').trim()))) refuse(`could not check branch ${lane} in ${checkout}`)
      if (result.status === 0) {
        if (holder) refuse(`branch ${lane} is present in more than one checkout; checkout is ambiguous`)
        holder = checkout
        tip = String(result.stdout ?? '').trim()
      }
    }
    if (holder) {
      if (typeof view.headRefOid !== 'string' || tip !== view.headRefOid) refuse(`branch ${lane} is at ${tip}, not the merged head ${String(view.headRefOid)}`)
      const worktrees = must(run, 'git worktree list', 'git', ['-C', holder, 'worktree', 'list', '--porcelain'])
      if (worktrees.split('\n').includes(`worktree ${worktree}`)) must(run, 'git worktree remove', 'git', ['-C', holder, 'worktree', 'remove', worktree], { timeout: 0 })
      must(run, 'git branch -D', 'git', ['-C', holder, 'branch', '-D', lane])
      branch = 'deleted'
    } else branch = 'absent'
  }
  const reaped = reapLaneSeats({ dir: found.dir, alive, kill, spawnSync: run, sleep, now })
  if (absent) {
    try { commonDir = readCheckpointRepo(taskDir) } catch (error) { refuse(`cannot read checkpoint repository: ${error.code ?? error.message}`) }
  }
  if (commonDir) must(run, 'git checkpoint deletion', 'git', [
    '-c', 'core.hooksPath=/dev/null', `--git-dir=${commonDir}`, 'update-ref', '--no-deref', '-d', checkpointRef(lane),
  ], { cwd: commonDir, env: checkpointGitEnv() })
  try {
    mkdir(archive, { recursive: true })
    rename(laneDir, archivedDir)
    moved = true
  } catch (error) { refuse(`could not move ${laneDir} to ${archivedDir}: ${error?.code ?? error?.message}`) }
  return { lane, pr, worktree, archivedDir, absent, tip, branch, ...reaped }
  } finally {
    if (claim) {
      rmSync(claim, { force: true })
      if (moved) rmSync(join(archivedDir, basename(found.dir), 'task', basename(claim)), { force: true })
    }
  }
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const [lane, ...extra] = argv
  if (!lane || lane.startsWith('-') || !(extra.length === 0 || (extra.length === 1 && extra[0] === '--discard'))) {
    d.stderr('usage: crew closeout <lane> [--discard]\n')
    return 2
  }
  try {
    const done = closeoutLane({ lane, discard: extra.length === 1, root: d.root, archiveRoot: d.archiveRoot, stdout: d.stdout, run: d.run, renameSync: d.renameSync, mkdirSync: d.mkdirSync, appendFileSync: d.appendFileSync, alive: d.alive, kill: d.kill, sleep: d.sleep, now: d.now })
    const removal = !done.absent ? `removed ${done.worktree}, deleted branch ${lane} (was ${done.tip})`
      : done.branch === 'deleted' ? `worktree ${done.worktree} already absent; deleted branch ${lane} (was ${done.tip})`
      : done.branch === 'absent' ? `worktree ${done.worktree} and branch ${lane} already absent`
      : `worktree ${done.worktree} already absent; branch ${lane} not checked`
    d.stdout(`${extra.length ? 'discarded' : 'closed out'} ${lane}: ${removal}, archived to ${done.archivedDir}\n`)
    for (const record of done.stopped) d.stdout(`stopped seat ${record.role} pgid ${record.pgid}\n`)
    for (const record of done.unproven) d.stdout(`seat ${record.role}${record.pgid == null ? '' : ` pgid ${record.pgid}`}: not proven stopped\n`)
    return 0
  } catch (error) {
    if (!(error instanceof CloseoutRefusal)) throw error
    d.stderr(`crew closeout: ${error.message.replace(/\p{Cc}+/gu, ' ')}\n`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
