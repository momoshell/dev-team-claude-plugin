import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkpointGitEnv } from './checkpoint.mjs'
import { LANE, isObject, within } from './lane-core.mjs'
import { baseCiCheck } from './lean-journal-order.mjs'
import { createLeanSource, journalState } from './lean-source.mjs'
import { deadRun, parsePidRecord, probeAlive } from './run-pid.mjs'

export const MAX_ACTIVE_LANES = 'max-active-lanes'

function readGit(d, args) {
  const result = d.spawnSync('git', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: checkpointGitEnv() })
  return !result.error && result.status === 0 ? String(result.stdout ?? '') : ''
}

export function gitCommonDir(d, checkout) {
  const path = readGit(d, ['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '')
  if (!isAbsolute(path)) throw new Error(`cannot measure the Git common directory in ${checkout}`)
  try { return d.realpathSync(path) } catch (cause) {
    throw new Error(`cannot resolve Git common directory ${path}: ${cause.code ?? cause.message}`, { cause })
  }
}

export function gitWorktrees(d, commonDir) {
  const text = readGit(d, [`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain', '-z'])
  const paths = text.slice(0, -2).split('\0\0').map((entry) => entry.split('\0', 1)[0])
  if (!text.endsWith('\0\0') || paths.some((path) => !path.startsWith('worktree ') || !isAbsolute(path.slice(9)))) {
    throw new Error(`cannot read Git worktree registrations in ${commonDir}`)
  }
  return paths.map((path) => path.slice(9))
}

function admissionCandidates(source, crewRoot) {
  const lanes = new Map(source.lanes(true).map((lane) => [lane.lane, lane]))
  let root, names
  try { root = realpathSync(crewRoot); names = readdirSync(root) } catch (error) {
    if (error.code === 'ENOENT') return lanes.values()
    throw error
  }
  // A start reserves a slot before it can publish the spec and members.
  for (const name of names) {
    const lane = name.slice(3)
    if (!name.startsWith('dt-') || !LANE.test(lane) || lanes.has(lane)) continue
    const dir = join(root, name, lane), journal = join(dir, 'task', 'journal.jsonl')
    try {
      if (realpathSync(journal) === journal && lstatSync(journal).isFile()) lanes.set(lane, { lane, dir })
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
    }
  }
  return lanes.values()
}

function countActive({ crewRoot, commonDir, exclude }, d) {
  const alive = d.alive ?? probeAlive
  const source = createLeanSource({ crewRoot, alive })
  let count = 0, worktrees
  for (let lane of admissionCandidates(source, crewRoot)) {
    if (lane.lane === exclude) continue
    const { rows, error, skipped_malformed: malformed } = source.readJournalRows(lane)
    if (error === 'task journal was not recorded' || (!error && !rows.length && malformed)) continue
    if (error) throw new Error(`lane ${lane.lane}: ${error}`)
    const { last, status, running } = journalState(rows)
    const prelaunch = rows.every((row) => row.event === 'start-locator' || row.event === 'worktree-setup' || row.event === 'closeout-checkpoint' || baseCiCheck(row))
    const returning = status === 'returned' || (last?.event === 'finish-decision' && last.choice === 'return')
    const published = status === 'done' && rows.some((row) => row.event === 'pr' && isObject(row.pr))
    if (!prelaunch && !returning && !running && !published && status !== 'stopped' && status !== 'ready-for-operator') continue
    const locator = rows[0]?.event === 'start-locator' ? rows[0] : null
    if (!lane.spec) {
      if (locator?.lane !== lane.lane || locator.line_number !== 1 || locator.commonDir !== commonDir) continue
      if (!prelaunch) {
        // The child can advance the journal after the initial metadata scan.
        const published = source.resolveLane(lane.lane)
        if (!published || published.archived || realpathSync(published.dir) !== lane.dir) continue
        lane = published
      }
    }
    if (typeof locator?.commonDir === 'string' && isAbsolute(locator.commonDir)) {
      if (locator.commonDir !== commonDir) continue
    } else {
      if (typeof lane.spec.cwd !== 'string' || !isAbsolute(lane.spec.cwd)) continue
      let cwd = lane.spec.cwd
      try { cwd = d.realpathSync(cwd) } catch { /* the recorded path can still be registered */ }
      if (!(worktrees ??= gitWorktrees(d, commonDir)).includes(cwd)) continue
    }
    const taskDir = join(lane.dir, 'task')
    const read = (path, encoding) => {
      if (!within(lane.dir, path)) throw new Error('lane file unavailable')
      return readFileSync(path, encoding)
    }
    if (prelaunch) {
      if (locator?.lane === lane.lane && locator.commonDir === commonDir && Number.isSafeInteger(locator.pid) && locator.pid > 0
        && Number.isSafeInteger(locator.startedAt) && locator.startedAt > 0 && alive(locator.pid, locator.startedAt) !== false) {
        count++
        continue
      }
      // The starter writes run.pid before clearing launch.pending. Read in reverse order.
      const pending = within(lane.dir, join(taskDir, 'launch.pending'))
      let pid
      try { pid = parsePidRecord(read(join(taskDir, 'run.pid'), 'utf8')) } catch { /* no recorded PID */ }
      if (pid ? alive(pid.pid, pid.startedAt) !== false : pending) count++
    } else if (returning || running) {
      const stage = rows.findLast((row) => row.event !== 'ci-progress' && typeof row.stage === 'string' && row.stage.trim())?.stage
      if ((returning || stage !== 'ci') && !deadRun({ rows, taskDir, readFileSync: read, alive })) count++
    } else if (published) {
      // Closeout can claim the same row; only a rebase launch reserves a slot here.
      try {
        const text = read(join(taskDir, `finish-${rows.lastIndexOf(last)}.claim`), 'utf8')
        const record = parsePidRecord(text)
        if (text === 'launch pending\n' || (record?.rebase && alive(record.pid, record.startedAt) !== false)) count++
      } catch { /* no readable publication claim */ }
    } else {
      // If the parent could not append the decision, the new run can still own the stop claim.
      const boundary = rows.findLastIndex((row) => row.event === 'finish-ready' || (row.event === 'verdict' && row.status === 'stopped'))
      try {
        const pid = read(join(taskDir, 'run.pid'), 'utf8'), record = parsePidRecord(pid)
        if (record && pid === read(join(taskDir, `finish-${boundary}.claim`), 'utf8') && alive(record.pid, record.startedAt) !== false) count++
      } catch { /* no matching launch evidence */ }
    }
  }
  return count
}

// Take a kernel-owned lock: even a capacity refusal racing a launch must not write a lock file.
// Both forms release on process exit. The lock covers the count and reservation, not a new lane's launch.
async function lockProject(commonDir) {
  if (process.platform === 'darwin') {
    const O_EXLOCK = 0x20 // BSD open(2); Node does not expose this flag.
    const fd = openSync(commonDir, constants.O_RDONLY | constants.O_NONBLOCK | O_EXLOCK)
    return () => closeSync(fd)
  }
  if (process.platform !== 'linux') throw new Error(`no project admission lock on ${process.platform}`)
  const server = createServer((socket) => socket.destroy())
  const key = createHash('sha256').update(commonDir).digest('hex')
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(`\0crew-admit-${key}`, resolve) // Linux abstract socket: no filesystem entry.
  })
  return () => server.close()
}

export async function admitLane(options, d, refuse) {
  if (options.limit === undefined) return
  const now = d.admissionNow ?? (() => performance.now()), wait = d.admissionDelay ?? delay
  const deadline = now() + 30_000
  let release
  do {
    try { release = await lockProject(options.commonDir); break } catch (error) {
      if (!['EAGAIN', 'EADDRINUSE'].includes(error.code)) throw refuse('unreadable', `cannot guard lane admission: ${error.code ?? error.message}`)
    }
    const remaining = deadline - now()
    if (remaining <= 0) break
    await wait(Math.min(100, remaining))
  } while (now() < deadline)
  if (!release) throw refuse('busy', 'another lane admission is in progress; retry after it finishes')
  try {
    let count
    try { count = countActive(options, d) } catch (error) {
      throw refuse('unreadable', `cannot count active lanes: ${error.code ?? error.message}`)
    }
    if (count >= options.limit) throw refuse(MAX_ACTIVE_LANES, `${count} active lanes hold slots (maxActiveLanes: ${options.limit})`)
    return release
  } catch (error) {
    release()
    throw error
  }
}
