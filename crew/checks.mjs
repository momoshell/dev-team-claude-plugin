import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GIT_STATUS_ARGS, HEX_OID, UNSAFE_SCRIPT_CHAR, describeError, githubRepo, parseStatus, validOid, worktreeRegistered } from './lane-core.mjs'
import { sampledBudget } from './host-sleep.mjs'
import { acquireSuiteLock } from './suite-lock.mjs'
import { WAVE_NAME, literalRelative } from './protocols.mjs'

export const FINISH_REVIEW_ROUNDS = 3
export const DIRTY_PATHS_MAX = 40

export const CHECK_REASONS = Object.freeze([
  'invalid-input', 'unsupported-platform', 'exit-nonzero', 'signal', 'spawn-error', 'timeout', 'output-limit',
  'suite-lock-timeout', 'suite-lock-unavailable', 'cancelled', 'cleanup-unproven', 'proof-unproven', 'proof-timeout', 'base-build-unmeasured', 'base-report-malformed', 'invalid-project-config', 'setup-failed', 'runner-threw', 'nothing-to-commit', 'commit-failed', 'rebase-conflict', 'rebase-failed',
  'dirty-worktree', 'push-unmeasured', 'pr-unmeasured', 'invalid-remote-data', 'base-red',
  'ci-red', 'ci-unmeasured', 'ci-timeout', 'ci-no-required-checks', 'ci-base-red',
])

export const MAX_CI_REPAIRS = 2
export const CI_TIMEOUT_DEFAULT_MS = 3_600_000
const CI_POLL_MS = 30_000
const CI_NO_CHECKS_MS = 600_000
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
const TERM_GRACE_MS = 150
const REAP_SETTLE_MS = 1000
const POLL_MS = 25
const INHERITED_ENV = ['FORCE_COLOR', 'CLICOLOR_FORCE', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID']

const sleep = (ms) => new Promise((wake) => setTimeout(wake, ms))
const unmeasured = (reason, extra = {}) => ({ status: 'unmeasured', reason, code: null, signal: null, stdout: '', stderr: '', timedOut: false, pgid: null, ...extra })
export const validTimeout = (ms) => Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMEOUT_MS
export const proofRetryTimeoutMs = (ms) => Math.min(2 * ms, MAX_TIMEOUT_MS)
export const validSuiteSlots = (v) => Number.isInteger(v) && v >= 1 && v <= 8
export const validReviewPartLines = (v) => Number.isSafeInteger(v) && v > 0
export const validFastChecks = (v) => Array.isArray(v) && [...v].every((s) => typeof s === 'string' && s.trim() !== '' && !s.includes('\0'))

function cleanEnv() {
  const env = { ...process.env, NO_COLOR: '1' }
  for (const key of INHERITED_ENV) delete env[key]
  return env
}

// shortcut: POSIX process groups only; add verified lineage tracking if escaped groups become required
function signalGroup(child, signal) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 1) return false
  try { process.kill(-child.pid, signal); return true } catch { return false }
}

// Only ESRCH proves the group dead: EPERM means a live group we may not signal, anything else is unknown.
function groupState(probe, pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return 'unknown'
  try { probe(-pgid, 0); return 'live' } catch (error) {
    if (error?.code === 'ESRCH') return 'dead'
    return error?.code === 'EPERM' ? 'live' : 'unknown'
  }
}

// TERM, a short grace, KILL, then a bounded wait for the group to be gone AND the pipes closed.
async function reapGroup(child, probe, isClosed, reapSleep) {
  const reaped = () => groupState(probe, child.pid) === 'dead' && isClosed()
  const until = async (ms) => {
    for (let waited = 0; waited < ms; waited += POLL_MS) {
      if (reaped()) return true
      await reapSleep(POLL_MS)
    }
    return reaped()
  }
  signalGroup(child, 'SIGTERM')
  if (await until(TERM_GRACE_MS)) return true
  signalGroup(child, 'SIGKILL')
  return until(REAP_SETTLE_MS)
}

export async function runSuite({ cwd, command, args = [], timeoutMs = DEFAULT_TIMEOUT_MS, suiteLock = false, suiteSlots = 1, lane, signal, env: added } = {}, deps = {}) {
  if (process.platform === 'win32') return Promise.resolve(unmeasured('unsupported-platform'))
  const valid = typeof cwd === 'string' && cwd !== '' && typeof command === 'string' && command !== ''
    && Array.isArray(args) && args.every((arg) => typeof arg === 'string')
    && validTimeout(timeoutMs) && typeof suiteLock === 'boolean' && validSuiteSlots(suiteSlots)
    && (lane === undefined || (typeof lane === 'string' && lane !== '' && !lane.includes('\0')))
    && (signal === undefined || signal instanceof AbortSignal)
  if (!valid) return unmeasured('invalid-input')
  const lock = suiteLock ? await acquireSuiteLock({ cwd, lane, signal, suiteSlots }) : null
  const wait = {}
  if (lock) for (const key of ['suite_lock_wait_s', 'suite_lock_sleep_credited_s', 'suite_lock_sleep_credit_reason', 'suite_lock_slot', 'suite_lock_holders']) {
    if (key in lock) wait[key] = lock[key]
  }
  // Cancelled while queued: no suite process was started, so there is nothing to clean up.
  const unstarted = () => ({ status: 'cancelled', reason: 'cancelled', code: null, signal: null, stdout: '', stderr: '', timedOut: false, pgid: null, cleanup: 'proven', ...wait })
  if (lock && !lock.ok) return lock.reason === 'cancelled' ? unstarted() : unmeasured(lock.reason, { ...wait, suite_lock_holder: lock.suite_lock_holder ?? null, ...(lock.error ? { error: lock.error } : {}) })
  if (lock && signal?.aborted) {
    // Acquired and cancelled in the same instant: give the turn back without launching.
    try { lock.release() } catch { /* conservative: an unreleased owner is never reclaimed by age */ }
    return unstarted()
  }
  const probe = deps.probeKill ?? ((pid, signal) => process.kill(pid, signal))
  const result = await new Promise((resolveRun) => {
    let child
    try {
      const env = { ...cleanEnv(), ...added }
      if (lane !== undefined) env.CREW_LANE = lane
      const launch = lock ? lock.command(command, args) : { command, args }
      child = spawn(launch.command, launch.args, { cwd, detached: true, stdio: lock ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'], env })
    } catch (error) {
      resolveRun(unmeasured('spawn-error', { error: describeError(error) }))
      return
    }
    const budget = sampledBudget(timeoutMs, deps)
    const pgid = Number.isSafeInteger(child.pid) ? child.pid : null
    let stdout = ''
    let stderr = ''
    let size = 0
    let timedOut = false
    let overflow = false
    let stopping = false
    let cancelling = false
    let closed = false
    let done = false
    let spawnError = null
    let leaderSignal = null
    let exit = { code: null, signal: null }

    const classify = (cleanup) => {
      const base = { code: leaderSignal ? null : exit.code, signal: leaderSignal ?? exit.signal, stdout, stderr, timedOut, pgid, cleanup, ...budget.fields() }
      if (spawnError) return { status: 'unmeasured', reason: 'spawn-error', ...base, error: describeError(spawnError) }
      if (cleanup === 'unproven') return { status: 'unmeasured', reason: 'cleanup-unproven', ...base }
      if (timedOut) return { status: 'unmeasured', reason: 'timeout', ...base }
      if (overflow) return { status: 'unmeasured', reason: 'output-limit', ...base }
      if (cancelling) return { status: 'cancelled', reason: 'cancelled', ...base }
      if (base.code === null) return { status: 'unmeasured', reason: 'signal', ...base }
      if (base.code === 0) return { status: 'green', reason: null, ...base }
      return { status: 'red', reason: 'exit-nonzero', ...base }
    }
    const settle = (cleanup) => {
      if (done) return
      done = true
      budget.stop()
      signal?.removeEventListener('abort', cancel)
      const emitters = [child, child.stdout, child.stderr].filter(Boolean)
      for (const emitter of emitters) { emitter.removeAllListeners(); emitter.on('error', () => {}) }
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolveRun(classify(cleanup))
    }
    // `force` is false only for an ordinary close, where a group already proven dead needs no signalling.
    const stop = async (force, cancellation = false) => {
      if (done || stopping) return
      stopping = true
      cancelling ||= cancellation
      if (!cancellation) budget.stop()
      if (!force && groupState(probe, pgid) === 'dead') return settle('proven')
      const proven = await reapGroup(child, probe, () => closed, deps.reapSleep ?? sleep)
      if (proven || !cancellation) return settle(proven ? 'proven' : 'unproven')
      // Keep the cancellation mark: signals were sent, but the original deadline and close path still apply.
      stopping = false
      if (timedOut || overflow || spawnError || closed) void stop(true)
    }
    const cancel = () => {
      // The leader can exit while a compiler descendant still holds the pipes.
      if (!closed && ((child.exitCode === null && child.signalCode === null) || groupState(probe, pgid) === 'live')) void stop(true, true)
    }
    const append = (chunk, target) => {
      if (overflow) return
      size += Buffer.byteLength(chunk)
      if (size > OUTPUT_LIMIT_BYTES) { overflow = true; void stop(true); return }
      if (target === 'stdout') stdout += chunk
      else stderr += chunk
    }

    // The deadline outlives `exit`: a leader that exits while descendants hold the pipes is still bounded.
    budget.watch(() => { timedOut = true; void stop(true) })
    child.on('error', (error) => {
      spawnError = error
      if (pgid === null) settle('proven')
      else void stop(true)
    })
    child.on('exit', (code, signal) => { exit = { code, signal } })
    child.on('close', (code, signal) => { closed = true; exit = { code, signal }; void stop(false) })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => append(chunk, 'stdout'))
    child.stderr.on('data', (chunk) => append(chunk, 'stderr'))
    if (lock) {
      child.on('message', (message) => {
        if (message?.type === 'spawn-error') spawnError = Object.assign(new Error(message.message), { code: message.code })
        if (message?.type === 'signal') leaderSignal = message.signal
      })
      child.stdin.on('error', () => {})
      if (pgid !== null) try { lock.start(child) } catch (error) {
        spawnError = error
        child.stdin.end()
        void stop(true)
      }
    }
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
  })
  // Keep ownership if the suite group may have survived. A future contender
  // must prove both this launcher and its recorded process group dead.
  if (lock && (result.cleanup === 'proven' || (result.reason === 'spawn-error' && result.pgid === null))) {
    try { lock.release() } catch { /* conservative: an unreleased owner is never reclaimed by age */ }
  }
  return { ...result, ...wait }
}

export { literalRelative }

export const validGenerated = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Array.isArray(v.paths) && v.paths.length > 0 && v.paths.every((path) => typeof path === 'string' && literalRelative(path.endsWith('/') ? path.slice(0, -1) : path) && !/[*?\[\]]/.test(path))
  && typeof v.command === 'string' && v.command.trim() !== '' && !v.command.includes('\0')
  && Array.isArray(v.args) && v.args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
  && (v.timeoutMs === undefined || validTimeout(v.timeoutMs))

const ISSUE_TOKEN = /#(\d+)/g
// A ref-like name that is never an option, never blank, never a control character.
const SAFE_NAME = /^[^-\x00-\x20\x7f][^\x00-\x20\x7f]*$/
const GIT_PATHS = ['index', 'index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false']

const red = (reason, extra = {}) => ({ status: 'red', reason, ...extra })
const guarded = async (work) => {
  try { return await work() } catch (error) { return unmeasured('runner-threw', { error: describeError(error) }) }
}
const wellFormed = (r) => {
  if (!r || typeof r !== 'object' || typeof r.stdout !== 'string' || typeof r.stderr !== 'string') return false
  if (r.status === 'green') return r.code === 0 && r.reason === null && !r.signal && r.timedOut !== true
  if (r.status === 'red') return Number.isInteger(r.code) && r.code !== 0 && typeof r.reason === 'string'
  return r.status === 'unmeasured' && CHECK_REASONS.includes(r.reason)
}

// Every git and gh call goes through here, so a test or caller can replace the one process boundary.
async function runCommand(spec, deps) {
  let result
  try { result = await (typeof deps.run === 'function' ? deps.run : runSuite)(spec) } catch (error) {
    return unmeasured('runner-threw', { error: describeError(error) })
  }
  return wellFormed(result) ? result : unmeasured('runner-threw', { error: { code: null, message: 'the runner returned a malformed result' } })
}

// A command that did not come back green becomes the caller's closed reason: red stays measured, anything else stays unmeasured.
function notGreen(result, reason) {
  const detail = result.stderr.trim() || null
  return result.status === 'red' ? red(reason, { detail }) : unmeasured(result.reason, { detail })
}

// Positive integer issue ids, deduplicated; null when any entry is not one.
function issueList(list) {
  if (!Array.isArray(list) || !list.every((issue) => Number.isSafeInteger(issue) && issue > 0)) return null
  return [...new Set(list)]
}

export function issueLines(closes, refs) {
  const closingLines = closes.map((issue) => `Closes: #${issue}`)
  const open = refs.filter((issue) => !closes.includes(issue))
  return open.length === 0 ? closingLines : [...closingLines, `Refs: ${open.map((issue) => `#${issue}`).join(', ')}`]
}

export const withoutIssueTokens = (text) => text.replace(ISSUE_TOKEN, 'issue $1')
const joinBlocks = (blocks) => blocks.filter((block) => block !== '').join('\n\n')

// Issue numbers appear only on the dedicated trailer lines, so prose can never close or reference an issue.
function composeLaneMessage({ subject, body, closes, refs }) {
  return joinBlocks([withoutIssueTokens(subject), withoutIssueTokens(body), issueLines(closes, refs).join('\n')])
}

function cutNotesPrefix(notes, characters, limit) {
  const prefix = characters.slice(0, limit).join('')
  // Search the full notes even if the budget cuts through a marker.
  const marker = notes.search(/```|~~~/)
  if (marker === -1) return prefix
  return prefix.slice(0, 1 + Math.max(notes.lastIndexOf('\r', marker), notes.lastIndexOf('\n', marker)))
}

export function composeLanePrBody({ body, closes, refs, builderNotes }) {
  const prose = withoutIssueTokens(body)
  const trailers = issueLines(closes, refs).join('\n')
  if (typeof builderNotes?.text !== 'string' || builderNotes.text === '') return joinBlocks([prose, trailers])

  const heading = '## Builder notes'
  const notes = withoutIssueTokens(builderNotes.text)
  // Count code points after rewriting. Reserve the separator between the heading and notes.
  const room = PR_BODY_LIMIT - [...joinBlocks([prose, heading, trailers])].length - 2
  const characters = [...notes]
  const limit = 1_500
  if (characters.length <= Math.min(limit, room)) return joinBlocks([prose, joinBlocks([heading, notes]), trailers])

  const cut = withoutIssueTokens(`Builder notes were cut. Full notes: \`${builderNotes.file}\`.`)
  const prefix = cutNotesPrefix(notes, characters, Math.max(0, Math.min(limit, room - [...cut].length - 2)))
  return joinBlocks([prose, joinBlocks([heading, prefix, cut]), trailers])
}

const singleLine = (text) => typeof text === 'string' && text.trim() !== '' && !/[\r\n\0]/.test(text)

// A name git itself accepts as a branch, so a validated name can never be read as an option.
async function refProblem(git, name) {
  if (typeof name !== 'string' || !SAFE_NAME.test(name)) return unmeasured('invalid-input')
  const checked = await git(['check-ref-format', `refs/heads/${name}`])
  return checked.status === 'green' ? null : unmeasured(checked.status === 'red' ? 'invalid-input' : checked.reason)
}

export { parseStatus }

const isUnmerged = ({ x, y }) => x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')

// HEAD, branch, git paths, status and index entries in one read; `problem` is the first command that did not come back green.
async function readCheckout(git, cwd) {
  const reads = [
    await git(['rev-parse', 'HEAD']),
    await git(['rev-parse', '--abbrev-ref', 'HEAD']),
    await git(['rev-parse', ...GIT_PATHS.flatMap((name) => ['--git-path', name])]),
    await git([...GIT_STATUS_ARGS]),
    await git(['ls-files', '--stage', '-z']),
  ]
  const [head, branch, paths, status, entries] = reads.map((read) => read.stdout)
  const parsed = reads[3].status === 'green' ? parseStatus(status) : null
  const named = [...new Set((parsed ?? []).flatMap(({ path, from }) => from === null ? [path] : [path, from]))]
  const dirtyPaths = parsed && (status === '' || status.endsWith('\0')) ? { paths: named.slice(0, DIRTY_PATHS_MAX) } : {}
  const bad = reads.find((read) => read.status !== 'green')
  if (bad) return { problem: bad, dirtyPaths }
  const lines = paths.split('\n').filter((line) => line !== '')
  if (!HEX_OID.test(head.trim()) || lines.length !== GIT_PATHS.length) return { problem: unmeasured('invalid-remote-data'), dirtyPaths }
  const where = (name) => resolve(cwd, lines[GIT_PATHS.indexOf(name)])
  // Status labels say a path changed, not what it holds; the bytes of every path status names are compared too.
  const digest = createHash('sha256')
  for (const path of named.sort()) {
    let bytes = null
    try { bytes = lstatSync(join(cwd, path)).isFile() ? readFileSync(join(cwd, path)) : null } catch {}
    digest.update(`${path}\0${bytes === null ? 'absent' : createHash('sha256').update(bytes).digest('hex')}\0`)
  }
  return {
    head: head.trim(), branch: branch.trim(), status, entries, contents: digest.digest('hex'), indexPath: where('index'),
    dirtyPaths, busy: GIT_PATHS.filter((name) => name !== 'index' && existsSync(where(name))),
  }
}

const sameCheckout = (a, b) => a.head === b.head && a.branch === b.branch && a.status === b.status && a.entries === b.entries && a.contents === b.contents

// Puts HEAD and the index back to the captured state, then proves it by reading the checkout again.
async function restoreCheckout(git, cwd, before, indexBefore) {
  const problems = []
  const { indexPath } = before
  const now = await git(['rev-parse', 'HEAD'])
  const moved = now.status === 'green' ? now.stdout.trim() : null
  if (moved === null) problems.push('HEAD unreadable')
  else if (moved !== before.head) {
    const back = await git(['update-ref', '-m', 'restore after a failed lane commit', 'HEAD', before.head, moved])
    if (back.status !== 'green') problems.push('HEAD was not restored')
  }
  try {
    if (indexBefore === null) rmSync(indexPath, { force: true })
    else writeFileSync(indexPath, indexBefore)
  } catch (error) { problems.push(`index was not restored: ${describeError(error).message}`) }
  const after = await readCheckout(git, cwd)
  if (after.problem || !sameCheckout(before, after)) problems.push('the checkout differs from its state before the commit')
  return problems
}

// shortcut: one writer per checkout; add an explicit checkout lease before concurrent writers
// Commits exactly the listed files that changed. Anything staged beside them stays staged, and a failed commit leaves HEAD, index and tree as found.
export async function commitChanges(spec = {}, deps = {}) {
  return guarded(async () => {
    const { cwd, files: listed, subject, body = '', closes = [], refs = [], timeoutMs = DEFAULT_TIMEOUT_MS } = spec ?? {}
    deps ??= {}
    const closing = issueList(closes)
    const referenced = issueList(refs)
    const files = Array.isArray(listed) ? [...new Set(listed)] : null
    const valid = typeof cwd === 'string' && cwd !== '' && validTimeout(timeoutMs) && singleLine(subject) && typeof body === 'string'
      && closing && referenced && files && files.every((file) => typeof file === 'string' && literalRelative(file))
    if (!valid) return unmeasured('invalid-input')
    for (const file of files) {
      try { if (lstatSync(join(cwd, file)).isDirectory()) return unmeasured('invalid-input', { detail: `${file} is a directory` }) } catch {}
    }
    if (files.length === 0) return red('nothing-to-commit')
    const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs }, deps)
    const before = await readCheckout(git, cwd)
    if (before.problem) return notGreen(before.problem, 'commit-failed')
    const status = parseStatus(before.status)
    if (!status) return unmeasured('invalid-remote-data')
    const unmerged = new Set(status.filter(isUnmerged).map(({ path }) => path))
    if (before.busy.length > 0 || unmerged.size) {
      let { paths } = before.dirtyPaths
      if (paths && unmerged.size) {
        const others = new Set(status.flatMap(({ path, from }) => from === null ? [path] : [path, from]))
        for (const path of unmerged) others.delete(path)
        paths = [...unmerged, ...Array.from(others).slice(0, Math.max(0, DIRTY_PATHS_MAX - unmerged.size))]
      }
      return red('dirty-worktree', { busy: before.busy, ...(paths ? { paths } : {}) })
    }
    for (const entry of status) {
      if (entry.from !== null && files.includes(entry.path) !== files.includes(entry.from)) {
        return unmeasured('invalid-input', { detail: `${entry.from} -> ${entry.path} must be committed together` })
      }
    }
    // Added to the index then deleted from the tree (AD) is no change against HEAD, and a pathspec for it matches nothing.
    const changed = status.filter((entry) => !(entry.x === 'A' && entry.y === 'D')).flatMap((entry) => (entry.from === null ? [entry.path] : [entry.path, entry.from]))
    const present = files.filter((file) => changed.includes(file))
    if (present.length === 0) return red('nothing-to-commit')
    let indexBefore = null
    try { indexBefore = readFileSync(before.indexPath) } catch (error) {
      if (error?.code !== 'ENOENT') return unmeasured('commit-failed', { error: describeError(error) })
    }
    const toStage = present.filter((file) => status.some((entry) => entry.path === file && entry.y !== ' '))
    const message = composeLaneMessage({ subject, body, closes: closing, refs: referenced })
    let failure = null
    if (toStage.length > 0) {
      const staged = await git(['--literal-pathspecs', 'add', '--', ...toStage])
      if (staged.status !== 'green') failure = staged
    }
    if (!failure) {
      const made = await git(['--literal-pathspecs', ...NO_HOOKS, 'commit', '--only', '-m', message, '--', ...present])
      if (made.status === 'green') {
        const head = await git(['rev-parse', 'HEAD'])
        if (head.status === 'green' && HEX_OID.test(head.stdout.trim()) && head.stdout.trim() !== before.head) {
          return { status: 'green', reason: null, head: head.stdout.trim(), files: present }
        }
        failure = head.status === 'green' ? unmeasured('invalid-remote-data') : head
      } else failure = made
    }
    const outcome = notGreen(failure, 'commit-failed')
    const problems = await restoreCheckout(git, cwd, before, indexBefore)
    return problems.length === 0 ? outcome : unmeasured('cleanup-unproven', { cause: outcome.reason, problems })
  })
}

export async function retryRefLock(run, sleep) {
  for (let attempt = 1; ; attempt++) {
    const result = await run()
    if (attempt === 3 || result.status !== 'red' || result.reason !== 'exit-nonzero'
      || typeof result.stderr !== 'string' || !/cannot lock ref|unable to update local ref/.test(result.stderr)) return result
    await sleep(attempt * 1000)
  }
}

// Measure the checked tree without updating the lane branch, index or worktree.
export async function predictConflict(spec = {}, deps = {}) {
  const { cwd, base, tree } = spec ?? {}
  const missed = (step, reason, onto = null) => ({ onto, result: 'unmeasured', step, reason })
  if (typeof cwd !== 'string' || !cwd || !validOid(tree)) return missed('input', 'invalid-input')
  const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs: DEFAULT_TIMEOUT_MS }, deps ?? {})
  const bad = await refProblem(git, base)
  if (bad) return missed('check-ref-format', bad.reason)
  const ref = `refs/remotes/origin/${base}`
  // Fetch the named branch explicitly: a successful default fetch need not update this ref.
  const fetched = await retryRefLock(() => git(['fetch', '--refmap=', 'origin', `+refs/heads/${base}:${ref}`]), deps?.sleep ?? sleep)
  if (fetched.status !== 'green') return missed('fetch', fetched.reason)
  const resolved = await git(['rev-parse', '--verify', `${ref}^{commit}`])
  if (resolved.status !== 'green') return missed('rev-parse', resolved.reason)
  const onto = resolved.stdout.trim()
  if (!HEX_OID.test(onto)) return missed('rev-parse', 'invalid-remote-data')
  const commit = await git(['commit-tree', '--no-gpg-sign', tree, '-p', 'HEAD', '-m', 'crew conflict prediction'])
  if (commit.status !== 'green') return missed('commit-tree', commit.reason, onto)
  const head = commit.stdout.trim()
  if (!HEX_OID.test(head)) return missed('commit-tree', 'invalid-remote-data', onto)
  const merge = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', onto, head])
  const conflict = merge.status === 'red' && merge.reason === 'exit-nonzero' && merge.code === 1 && !merge.signal && merge.timedOut !== true
  if (merge.status !== 'green' && !conflict) return missed('merge-tree', merge.reason, onto)
  const [mergedTree, ...conflicts] = merge.stdout.slice(0, -1).split('\0')
  // NUL framing preserves newlines and backslashes. The runner decodes UTF-8, so replacement characters are ambiguous.
  if (!merge.stdout.endsWith('\0') || mergedTree.length !== onto.length || !HEX_OID.test(mergedTree)
    || conflict !== (conflicts.length > 0) || conflicts.some((path) => path.includes('\uFFFD')
      || path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))) {
    return missed('merge-tree', 'invalid-remote-data', onto)
  }
  return conflict ? { onto, result: 'conflict', conflicts } : { onto, result: 'clean' }
}

async function resolveGeneratedStops(git, onto, outcome, limit, declared, conflicts) {
  for (let stops = 0; outcome.status === 'red' && stops < limit; stops++) {
    const listed = await git(['diff', '--name-only', '--diff-filter=U', '-z'])
    if (listed.status !== 'green') return { failure: unmeasured('rebase-failed', { detail: 'the conflict list could not be read' }) }
    const paths = listed.stdout.split('\0').filter(Boolean)
    if (!paths.length) break
    for (const path of paths) conflicts.add(path)
    if (!paths.every(declared)) return { failure: red('rebase-conflict', { onto, conflicts: paths, regenerate: 'undeclared-path' }) }
    for (const path of paths) {
      const stages = await git(['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', path])
      if (stages.status !== 'green') return { failure: notGreen(stages, 'rebase-failed') }
      const hasOurs = stages.stdout.split('\0').some((entry) => /^[0-7]+ [0-9a-f]+ 2\t/.test(entry))
      if (hasOurs) {
        const ours = await git(['--literal-pathspecs', 'checkout', '--ours', '--', path])
        if (ours.status !== 'green') return { failure: notGreen(ours, 'rebase-failed') }
      }
      const staged = hasOurs ? await git(['--literal-pathspecs', 'add', '--', path]) : await git(['--literal-pathspecs', 'rm', '-f', '--ignore-unmatch', '--', path])
      if (staged.status !== 'green') return { failure: notGreen(staged, 'rebase-failed') }
    }
    outcome = await git([...NO_HOOKS, '-c', 'core.editor=true', 'rebase', '--continue'])
    if (outcome.status === 'red') {
      const left = await git(['diff', '--name-only', '--diff-filter=U', '-z'])
      const empty = await git(['diff', '--cached', '--quiet'])
      if (left.status === 'green' && left.stdout === '' && empty.status === 'green') outcome = await git([...NO_HOOKS, 'rebase', '--skip'])
    }
  }
  return { outcome }
}

async function withScratchWorktree(git, head, work) {
  let temp = null, tree = null, result
  try {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-regenerate-')))
    tree = join(temp, 'tree')
    const added = await git([...NO_HOOKS, 'worktree', 'add', '--detach', tree, head])
    result = added.status === 'green' ? await work(tree) : { failure: notGreen(added, 'rebase-failed') }
  } catch (error) {
    result = { failure: unmeasured('rebase-failed', { error: describeError(error) }) }
  } finally {
    if (temp) {
      if (tree) await git(['worktree', 'remove', '--force', tree])
      try { rmSync(temp, { recursive: true, force: true }) } catch {}
      await git(['worktree', 'prune'])
      const worktrees = await git(['worktree', 'list', '--porcelain', '-z'])
      if (existsSync(temp) || worktrees.status !== 'green' || worktreeRegistered(worktrees.stdout, tree) !== false) {
        result = { failure: unmeasured('cleanup-unproven', { cause: result?.failure?.reason ?? null, detail: 'scratch worktree removal could not be proven' }) }
      }
    }
  }
  return result
}

async function regenerateInScratch(tree, { rebasedHead, before, onto, generated, declared, conflicts, timeoutMs, deps }) {
  const scratchGit = (args) => runCommand({ cwd: tree, command: 'git', args, timeoutMs }, deps)
  const conflict = (regenerate) => red('rebase-conflict', { onto, conflicts: [...conflicts], regenerate })
  const pathsUnreadable = () => unmeasured('rebase-failed', { detail: 'regenerated paths could not be listed' })
  const pathsOf = (entries) => entries?.flatMap((entry) => entry.from === null ? [entry.path] : [entry.path, entry.from])
  const regenerated = await runCommand({ cwd: tree, command: generated.command, args: generated.args, timeoutMs: generated.timeoutMs ?? DEFAULT_TIMEOUT_MS }, deps)
  if (regenerated.status !== 'green') return { failure: regenerated.status === 'red'
    ? { ...conflict('regenerate-failed'), cause: regenerated.reason }
    : { ...regenerated, conflicts: [...conflicts] } }
  const afterCommand = await readCheckout(scratchGit, tree)
  const entries = !afterCommand.problem && afterCommand.head === rebasedHead && afterCommand.branch === 'HEAD' && afterCommand.busy.length === 0 ? parseStatus(afterCommand.status) : null
  const regeneratedPaths = pathsOf(entries)
  if (!regeneratedPaths) return { failure: pathsUnreadable() }
  if (!regeneratedPaths.every(declared)) return { failure: conflict('undeclared-path') }
  // A command may have force-staged ignored output; leave it in the disposable tree.
  for (const entry of entries.filter((item) => 'ARC'.includes(item.x))) {
    const ignored = await scratchGit(['check-ignore', '--no-index', '-q', '--', entry.path])
    if (ignored.status === 'green') {
      const unstaged = await scratchGit(['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', entry.path])
      if (unstaged.status !== 'green') return { failure: notGreen(unstaged, 'rebase-failed') }
    } else if (ignored.status !== 'red' || ignored.code !== 1) return { failure: notGreen(ignored, 'rebase-failed') }
  }
  const status = await scratchGit([...GIT_STATUS_ARGS])
  const changed = pathsOf(status.status === 'green' ? parseStatus(status.stdout) : null)
  if (!changed) return { failure: pathsUnreadable() }
  for (const path of new Set([...conflicts, ...changed])) {
    try {
      if (lstatSync(join(tree, path)).isFile() && /^(?:<<<<<<<|>>>>>>>)/m.test(readFileSync(join(tree, path), 'utf8'))) {
        return { failure: conflict('conflict-markers') }
      }
    } catch (error) { if (error?.code !== 'ENOENT') return { failure: unmeasured('rebase-failed', { detail: `cannot read ${path}` }) } }
  }
  if (changed.length) {
    const staged = await scratchGit(['add', '-A', '--', '.'])
    const commit = staged.status === 'green'
      ? await scratchGit([...NO_HOOKS, 'commit', ...(rebasedHead === onto ? ['-C', before.head] : ['--amend', '--no-edit'])]) : staged
    if (commit.status !== 'green') return { failure: notGreen(commit, 'rebase-failed') }
  }
  const head = await scratchGit(['rev-parse', 'HEAD'])
  if (head.status !== 'green' || !HEX_OID.test(head.stdout.trim())) return { failure: unmeasured('rebase-failed', { detail: 'regenerated head could not be read' }) }
  return { newHead: head.stdout.trim() }
}

async function adoptRegeneratedHead(git, cwd, before, onto, rebasedHead, newHead) {
  const added = await git(['diff-tree', '-r', '--name-only', '-z', '--diff-filter=A', rebasedHead, newHead])
  if (added.status !== 'green') return { failure: notGreen(added, 'rebase-failed') }
  const paths = []
  for (const path of added.stdout.split('\0').filter(Boolean)) {
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      try {
        const stat = lstatSync(join(cwd, ...parts.slice(0, i)))
        if (i === parts.length || !stat.isDirectory()) { paths.push(path); break }
      } catch (error) {
        if (error?.code !== 'ENOENT') return { failure: unmeasured('rebase-failed', { detail: `cannot inspect ${path}` }) }
        break
      }
    }
  }
  if (paths.length) return { failure: red('dirty-worktree', { paths: paths.slice(0, DIRTY_PATHS_MAX) }) }
  const reset = await git(['reset', '-q', '--keep', newHead])
  if (reset.status !== 'green') return { failure: notGreen(reset, 'rebase-failed') }
  const after = await readCheckout(git, cwd)
  const onBase = await git(['merge-base', '--is-ancestor', onto, 'HEAD'])
  if (!after.problem && after.head === newHead && after.busy.length === 0 && after.status === '' && after.branch === before.branch && onBase.status === 'green') return { newHead }
  return { failure: unmeasured('rebase-failed', { detail: 'the regenerated checkout could not be proven clean and on its base' }) }
}

async function regenerateConflicts(git, outcome, limit, conflicts, { cwd, before, onto, generated, timeoutMs, deps }) {
  const declared = (path) => generated.paths.some((entry) => entry.endsWith('/') ? path.startsWith(entry) : path === entry)
  const resolved = await resolveGeneratedStops(git, onto, outcome, limit, declared, conflicts)
  if (resolved.failure) return resolved
  if (!conflicts.size) return { newHead: null } // No conflict to regenerate; let the original rebase outcome fall through.
  if (resolved.outcome.status !== 'green') return { failure: notGreen(resolved.outcome, 'rebase-failed') }
  const rebased = await readCheckout(git, cwd)
  if (rebased.problem) return { failure: notGreen(rebased.problem, 'rebase-failed') }
  const { failure, newHead } = await withScratchWorktree(git, rebased.head, (tree) =>
    regenerateInScratch(tree, { rebasedHead: rebased.head, before, onto, generated, declared, conflicts, timeoutMs, deps }))
  return failure ? { failure } : adoptRegeneratedHead(git, cwd, before, onto, rebased.head, newHead)
}

async function revertToBefore(git, cwd, before, mode) {
  const mid = await readCheckout(git, cwd)
  if (mid.problem || mid.busy.some((name) => name.startsWith('rebase-'))) await git(['rebase', '--abort'])
  if (mode === 'generated') {
    // The command never ran in this checkout, so reset and clean leave its ignored files alone.
    await git(['reset', '-q', '--hard', before.head])
    await git(['clean', '-f', '-d'])
  }
  let final = await readCheckout(git, cwd)
  // A runner can report failure after git finished the rebase: the branch moved with no rebase left to abort.
  if (mode === 'ordinary' && !final.problem && final.busy.length === 0 && final.status === '' && final.branch === before.branch && final.head !== before.head) {
    await git(['reset', '-q', '--keep', before.head])
    final = await readCheckout(git, cwd)
  }
  return !final.problem && final.busy.length === 0 && sameCheckout(before, final)
}

// Rebases the lane onto `base` (or a pinned `onto`); a stopped rebase is aborted and the checkout proven restored.
export async function rebaseBranch(spec = {}, deps = {}) {
  return guarded(async () => {
    const { cwd, base, onto: pinned, generated, expectedHead, branch, timeoutMs = DEFAULT_TIMEOUT_MS } = spec ?? {}
    deps ??= {}
    if (typeof cwd !== 'string' || cwd === '' || !validTimeout(timeoutMs) || (pinned !== undefined && !validOid(pinned))
      || (expectedHead !== undefined && (!validOid(expectedHead) || typeof branch !== 'string'))
      || (Object.hasOwn(spec ?? {}, 'generated') && !validGenerated(generated))) return unmeasured('invalid-input')
    const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs }, deps)
    const bad = await refProblem(git, base)
    if (bad) return bad
    const before = await readCheckout(git, cwd)
    if (before.problem) return notGreen(before.problem, 'rebase-failed')
    if (before.busy.length > 0 || before.status !== '') return red('dirty-worktree', { busy: before.busy, ...before.dirtyPaths })
    if (before.branch === 'HEAD') return unmeasured('invalid-input', { detail: 'a detached HEAD has no lane branch to rebase' })
    if (expectedHead !== undefined && (before.head !== expectedHead || before.branch !== branch)) return unmeasured('dirty-worktree', { detail: 'checkout moved before rebase' })
    // A bare name can resolve to a tag of the same name, so it is resolved to a branch: the remote-tracking
    // origin/<base> first, because a local base may lag it. The caller fetches before rebasing.
    let onto = pinned
    if (onto === undefined) {
      for (const ref of [`refs/remotes/origin/${base}`, `refs/remotes/${base}`, `refs/heads/${base}`]) {
        const resolved = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
        if (resolved.status === 'green') {
          onto = resolved.stdout.trim()
          if (!HEX_OID.test(onto)) return unmeasured('invalid-remote-data')
          break
        }
      }
      if (onto === undefined) return red('rebase-failed', { detail: `${base} is neither a local nor a remote-tracking branch` })
    }
    // Every step below uses the resolved commit, never the ref: lanes share origin/<base>, and a fetch by another lane
    // between the resolve and the rebase would move it under this one.
    // An ignored file the base tracks can be overwritten by a rebase, and an abort does not bring it back.
    const ignored = await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
    const tracked = await git(['ls-tree', '-r', '-z', '--name-only', onto])
    if (ignored.status !== 'green' || tracked.status !== 'green') return unmeasured('rebase-failed', { detail: 'ignored or base paths could not be listed' })
    const baseFiles = tracked.stdout.split('\0').filter(Boolean)
    const colliding = ignored.stdout.split('\0').filter((path) => path !== '' && baseFiles.some((file) => path.endsWith('/') ? file.startsWith(path) : file === path))
    if (colliding.length > 0) return red('dirty-worktree', { detail: 'ignored files the base tracks would be overwritten', paths: colliding.slice(0, DIRTY_PATHS_MAX) })
    const count = generated ? await git(['rev-list', '--count', `${onto}..${before.head}`]) : null
    if (count && (count.status !== 'green' || !/^\d+$/.test(count.stdout.trim()))) return unmeasured('rebase-failed', { detail: 'lane commits could not be counted' })
    const outcome = await git([...NO_HOOKS, '-c', 'rebase.autoStash=false', 'rebase', onto])
    if (generated && outcome.status === 'red') {
      const conflicts = new Set()
      const { failure, newHead } = await regenerateConflicts(git, outcome, Number(count.stdout.trim()), conflicts, { cwd, before, onto, generated, timeoutMs, deps })
      if (failure) {
        const restored = await revertToBefore(git, cwd, before, 'generated')
        return restored && failure.reason !== 'cleanup-unproven' ? failure
          : unmeasured('cleanup-unproven', { cause: failure.reason, detail: 'the checkout is not proven back at its pre-rebase state' })
      }
      if (newHead) return { status: 'green', reason: null, head: newHead, onto, regenerated: { paths: [...conflicts] } }
    }
    if (outcome.status === 'green') {
      const after = await readCheckout(git, cwd)
      const onBase = await git(['merge-base', '--is-ancestor', onto, 'HEAD'])
      if (!after.problem && after.busy.length === 0 && after.status === '' && after.branch === before.branch && onBase.status === 'green') return { status: 'green', reason: null, head: after.head, onto }
      return unmeasured('rebase-failed', { detail: 'the rebase exited 0 but the checkout could not be proven clean and on its base' })
    }
    const listed = outcome.status === 'red' ? await git(['diff', '--name-only', '--diff-filter=U', '-z']) : null
    if (!await revertToBefore(git, cwd, before, 'ordinary')) {
      return unmeasured('cleanup-unproven', { cause: outcome.reason, detail: 'the checkout is not proven back at its pre-rebase state' })
    }
    if (outcome.status !== 'red') return outcome
    if (listed.status !== 'green') return unmeasured('rebase-failed', { detail: 'the conflict list could not be read' })
    const conflicts = listed.stdout.split('\0').filter((path) => path !== '')
    if (conflicts.length > 0) return red('rebase-conflict', { onto, conflicts })
    return red('rebase-failed', { detail: outcome.stderr.trim() || null })
  })
}

function validPr(record, branch) {
  if (!record || typeof record !== 'object' || !Number.isSafeInteger(record.number) || record.number <= 0) return false
  try { if (new URL(record.url).protocol !== 'https:') return false } catch { return false }
  return record.state === 'OPEN' && record.headRefName === branch && typeof record.baseRefName === 'string' && record.isCrossRepository === false
}

async function branchHead(git, branch) {
  const headRead = await git(['rev-parse', 'HEAD'])
  const current = await git(['symbolic-ref', '--short', 'HEAD'])
  if (headRead.status !== 'green') return notGreen(headRead, 'push-unmeasured')
  if (current.status !== 'green') return notGreen(current, 'push-unmeasured')
  const head = headRead.stdout.trim()
  if (!HEX_OID.test(head)) return unmeasured('invalid-remote-data')
  if (current.stdout.trim() !== branch) return unmeasured('invalid-input', { detail: `checked out branch is ${current.stdout.trim()}, not ${branch}` })
  return { head }
}

async function remoteBranchHead(git, remote, ref) {
  const listed = await git(['ls-remote', '--heads', remote, ref])
  if (listed.status !== 'green') return null
  const lines = listed.stdout.split('\n').filter(Boolean)
  if (!lines.length) return ''
  const [oid, name] = lines[0].split('\t')
  return lines.length === 1 && name === ref && HEX_OID.test(oid) ? oid : null
}

async function confirmBranchPush(git, { remote, branch, head, parent, pinned }) {
  const ref = `refs/heads/${branch}`
  const read = () => remoteBranchHead(git, remote, ref)
  let remoteOid = await read()
  if (parent !== undefined && remoteOid !== parent) return unmeasured('push-unmeasured', { detail: 'remote branch no longer names the published head', remoteOid })
  if (remoteOid !== head) {
    await git(['push', remote, `${pinned ? head : 'HEAD'}:${ref}`])
    remoteOid = await read()
  }
  return remoteOid === head ? { status: 'green', reason: null, head } : unmeasured('push-unmeasured')
}

// Repair only the published branch, with exactly one checked successor commit.
export async function pushCiRepair({ cwd, branch, head, parent, tree }, deps = {}) {
  if (![head, parent, tree].every(validOid) || head === parent) return unmeasured('invalid-input')
  const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs: DEFAULT_TIMEOUT_MS }, deps)
  const bad = await refProblem(git, branch)
  if (bad) return bad
  const local = await branchHead(git, branch)
  if (local.status) return local
  const commit = await git(['--no-replace-objects', 'show', '-s', '--format=%H %P %T', head])
  if (local.head !== head || commit.status !== 'green' || commit.stdout.trim() !== `${head} ${parent} ${tree}`) {
    return unmeasured('push-unmeasured', { detail: 'repair is not a checked commit directly on the published head' })
  }
  const pushed = await confirmBranchPush(git, { remote: 'origin', branch, head, parent, pinned: true })
  return pushed.status === 'green' ? { ...pushed, parent, ciGraceMs: CI_NO_CHECKS_MS } : pushed
}

async function confirmPrBody(gh, target, body, flags = []) {
  const edited = await gh(['pr', 'edit', ...target, ...flags, '--body', body])
  if (edited.status !== 'green') return notGreen(edited, 'pr-unmeasured')
  const viewed = await gh(['pr', 'view', ...target, '--json', 'body'])
  return readJson(viewed)?.body === body ? { status: 'green', reason: null } : unmeasured('pr-unmeasured')
}

// With the repository's form (issue 3044) the body crew writes today moves to one marked comment on the PR.
// The hidden stamp on a body says crew wrote it, so a later run may write the form there.
const PR_BODY_LIMIT = 65_536
// Linux refuses one argument of 131,072 bytes, terminator included, and the comment call sends `body=<text>`.
const ARG_BYTE_LIMIT = 131_072
const fits = (text) => [...text].length <= PR_BODY_LIMIT && Buffer.byteLength(`body=${text}\0`) < ARG_BYTE_LIMIT
const formStamp = (lane) => `<!-- crew:pr-form ${lane} -->`
const reportMarker = (lane) => `<!-- crew:lane-report ${lane} -->`
const markedReport = (lane, report) => `${reportMarker(lane)}\n${report}`
const formBody = ({ lane, text }) => `${text}\n\n${formStamp(lane)}`
const foldedBody = (form, report) => `${formBody(form)}\n\n<details>\n<summary>Crew report</summary>\n\n${report}\n\n</details>`

// The line is left out when it would push a report that publishes today over a limit.
const withLine = (report, line) => {
  const full = joinBlocks([report, line])
  return fits(full) ? full : report
}
const legacyBody = (report, prForm) => prForm?.problem ? withLine(report, `${prForm.problem} ${formStamp(prForm.lane)}`) : report
const unused = (report, lane, why) => withLine(report, `Crew did not use the repository's pull request template: ${why}. ${formStamp(lane)}`)

// How the form and the report fit: in one body ('folded'), in a body and a comment ('split'), or not at all (null).
function formFit(form, report) {
  if (!fits(formBody(form)) || !fits(markedReport(form.lane, report))) return null
  return fits(foldedBody(form, report)) ? 'folded' : 'split'
}
// What the body holds until the comment is confirmed.
const firstBody = (fit, form, report) => fit === 'folded' ? foldedBody(form, report)
  : fit === 'split' ? withLine(report, formStamp(form.lane))
    : unused(report, form.lane, 'the form or the report is too long for GitHub')

// True when the one marked comment is read back with exactly this text, null when there is none to edit, false when
// neither is confirmed. An unknown or ambiguous list writes nothing, and a create is never retried.
async function writeReport(gh, { repo, number }, lane, report, { create = true } = {}) {
  if (!repo) return false
  const path = `repos/${repo.join('/')}/issues`
  const body = markedReport(lane, report)
  const marked = async () => {
    const pages = readJson(await gh(['api', '--hostname', 'github.com', '--paginate', '--slurp', `${path}/${number}/comments`]))
    if (!Array.isArray(pages) || !pages.every((page) => Array.isArray(page) && page.every((comment) => typeof comment?.body === 'string'))) return null
    const found = pages.flat().filter((comment) => comment.body.startsWith(reportMarker(lane)))
    return found.every((comment) => Number.isSafeInteger(comment.id)) ? found : null
  }
  const found = await marked()
  if (!found || found.length > 1) return false
  if (!found.length && !create) return null
  await gh(['api', '--hostname', 'github.com', '--method', found.length ? 'PATCH' : 'POST', found.length ? `${path}/comments/${found[0].id}` : `${path}/${number}/comments`, '-f', `body=${body}`])
  const read = await marked()
  return read?.length === 1 && read[0].body === body
}

const titled = (title) => title === undefined ? [] : ['--title', title]
// A comment that is not confirmed never stops the lane; the green result says so for the journal.
const reported = (commented) => commented === false ? { reportComment: 'unconfirmed' } : {}

// The form's title is on a PR only with the form body. `title` is today's, sent with every other body. The report stays
// in the body until the comment is confirmed, so a failed comment loses nothing.
async function publishForm(gh, identity, form, report, { written = false, title, fit = formFit(form, report) } = {}) {
  const { target } = identity
  if (!written) {
    const first = await confirmPrBody(gh, target, firstBody(fit, form, report), titled(fit === 'folded' ? form.title : title))
    if (first.status !== 'green') return first
  }
  // A report the form does not replace still updates an earlier comment, and never creates one.
  const commented = await writeReport(gh, identity, form.lane, report, { create: fit !== null })
  const done = { status: 'green', reason: null, ...reported(commented) }
  if (fit && commented) {
    const last = await confirmPrBody(gh, target, formBody(form), titled(form.title))
    // A folded body already holds the form and the report. A split one gets the form here and nowhere else.
    if (fit === 'split') return last
  } else if (fit === 'split') {
    const explained = await confirmPrBody(gh, target, unused(report, form.lane, 'the report comment could not be confirmed'))
    // The report is then the body, and nothing on the PR says why there is no form.
    if (explained.status !== 'green') return { ...done, reportComment: 'unexplained' }
  }
  return done
}

// Writes a PR that is already open. `prForm` is passed only for a PR that is crew's: the form, or today's body,
// which an earlier marked comment then repeats on a best-effort basis. `title` is passed when a form's title may be there.
async function writeOpenPr(gh, identity, prForm, report, title) {
  if (prForm?.text) return publishForm(gh, identity, prForm, report, { title })
  const written = await confirmPrBody(gh, identity.target, legacyBody(report, prForm), titled(title))
  if (written.status !== 'green' || !prForm) return written
  return { ...written, ...reported(await writeReport(gh, identity, prForm.lane, report, { create: false })) }
}

const prTarget = (pr, repo) => [String(pr.number), '--repo', `github.com/${repo.join('/')}`]

// Only hand admission may pin a head from the checkout. Detached runs and pushes must supply the lease.
export async function checkRepublish({ cwd, branch, base, pr, expectedHead, onto, head = expectedHead, conflicting = true, admitHand = false }, deps = {}) {
  const repo = ciRepo(pr)
  if (!repo || (admitHand === true ? conflicting !== true || expectedHead !== undefined || head !== undefined || onto !== undefined
    : !validOid(expectedHead) || !validOid(head)) || branch === base
    || (pr.headRefName !== undefined && pr.headRefName !== branch) || (pr.baseRefName !== undefined && pr.baseRefName !== base)) return unmeasured('invalid-input')
  const git = (args) => runCommand({ cwd, command: 'git', args: ['--no-optional-locks', ...args], timeoutMs: DEFAULT_TIMEOUT_MS }, deps)
  const gh = (args) => runCommand({ cwd, command: 'gh', args, timeoutMs: DEFAULT_TIMEOUT_MS }, deps)
  const bad = await refProblem(git, branch) ?? await refProblem(git, base)
  if (bad) return bad
  const checkout = await readCheckout(git, cwd)
  if (checkout.problem || (admitHand !== true && checkout.head !== head) || checkout.branch !== branch || checkout.status !== '' || checkout.busy.length) {
    return unmeasured('dirty-worktree', { detail: 'checkout is not clean on the expected branch and head', ...checkout.dirtyPaths })
  }
  if (onto !== undefined && (!validOid(onto) || (await git(['merge-base', '--is-ancestor', onto, expectedHead])).status !== 'green')) {
    return unmeasured('invalid-remote-data', { detail: 'published head is not proven on its recorded base' })
  }
  for (const flags of [[], ['--push']]) {
    const result = await git(['remote', 'get-url', ...flags, '--all', 'origin'])
    const remote = result.status === 'green' && githubRepo(result.stdout.trim())
    if (remote !== repo.join('/').toLowerCase()) return unmeasured('pr-unmeasured', { detail: 'origin does not name the recorded PR repository' })
  }
  const live = readJson(await gh(['pr', 'view', ...prTarget(pr, repo), '--json', 'number,url,state,mergeable,headRefName,headRefOid,baseRefName,isCrossRepository']))
  const lease = admitHand === true ? checkout.head : expectedHead
  if (!live || live.number !== pr.number || live.url !== pr.url || live.isCrossRepository !== false || live.headRefName !== branch || live.baseRefName !== base || live.headRefOid !== lease) {
    return unmeasured('pr-unmeasured', { detail: 'live PR identity, branch, base or head does not match the publication' })
  }
  if (live.state !== 'OPEN' || (conflicting && live.mergeable !== 'CONFLICTING')) return unmeasured('pr-unmeasured', { detail: conflicting ? 'PR is not open and conflicting' : 'PR is not open' })
  return { status: 'green', reason: null, pr: { number: live.number, url: live.url, state: live.state, headRefName: branch, baseRefName: base }, ...(admitHand === true ? { expectedHead: live.headRefOid } : {}) }
}

// Only this writer can replace a published branch. The server, not a tracking ref, enforces the lease.
export async function pushRepublish(input, deps = {}) {
  const { cwd, branch, expectedHead, head } = input
  if (!validOid(head) || head === expectedHead) return unmeasured('push-unmeasured', { detail: 'rebase did not produce a replacement head' })
  const checked = await checkRepublish({ ...input, conflicting: false }, deps)
  if (checked.status !== 'green') return checked
  const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs: DEFAULT_TIMEOUT_MS }, deps)
  const ref = `refs/heads/${branch}`
  const result = await git(['push', '--porcelain', `--force-with-lease=${ref}:${expectedHead}`, 'origin', `${head}:${ref}`])
  // Up-to-date pushes bypass the lease; only credit a successful update of this exact ref.
  if (result.status !== 'green') return notGreen(result, 'push-unmeasured')
  if (!result.stdout.split('\n').some((line) => ['+', ' '].includes(line[0]) && line.slice(1).startsWith(`\t${head}:${ref}\t`))) return unmeasured('push-unmeasured', { detail: 'git did not report replacing the leased ref' })
  if (await remoteBranchHead(git, 'origin', ref) !== head) return unmeasured('push-unmeasured', { detail: 'replacement head was not confirmed on origin' })
  return { ...checked, head, parent: expectedHead, ciGraceMs: CI_NO_CHECKS_MS }
}

export async function updateRepublishedBody({ cwd, pr, body, closes = [], builderNotes, prForm, title, timeoutMs = DEFAULT_TIMEOUT_MS }, deps = {}) {
  const repo = ciRepo(pr), closing = issueList(closes)
  if (!repo || !closing || typeof body !== 'string' || (title !== undefined && !singleLine(title))) return unmeasured('invalid-input')
  const gh = (args) => runCommand({ cwd, command: 'gh', args, timeoutMs }, deps)
  const report = composeLanePrBody({ body, closes: closing, refs: [], builderNotes })
  return writeOpenPr(gh, { target: prTarget(pr, repo), repo, number: pr.number }, prForm, report, title === undefined ? undefined : withoutIssueTokens(title))
}

// Pushes the lane branch (never forced) and opens its PR, or returns the PR already open. Every claim is read back.
export async function openPullRequest(spec = {}, deps = {}) {
  return guarded(async () => {
    const { cwd, branch, base, title, body = '', closes = [], refs = [], builderNotes, prForm, remote = 'origin', timeoutMs = DEFAULT_TIMEOUT_MS, suiteGate } = spec ?? {}
    deps ??= {}
    const closing = issueList(closes)
    const referenced = issueList(refs)
    const valid = typeof cwd === 'string' && cwd !== '' && validTimeout(timeoutMs) && singleLine(title) && typeof body === 'string'
      && closing && referenced && typeof remote === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remote)
    if (!valid) return unmeasured('invalid-input')
    if (branch === base) return unmeasured('invalid-input', { detail: 'the lane branch is its own base; nothing is pushed' })
    const git = (args) => runCommand({ cwd, command: 'git', args, timeoutMs }, deps)
    const gh = (args) => runCommand({ cwd, command: 'gh', args, timeoutMs }, deps)
    const bad = await refProblem(git, branch) ?? await refProblem(git, base)
    if (bad) return bad
    const local = await branchHead(git, branch)
    if (local.status) return local
    const { head } = local
    if (spec.head !== undefined && spec.head !== head) return unmeasured('push-unmeasured', { detail: 'local head differs from the checked commit' })

    // null is unknown (failed, malformed or ambiguous query), never an absent PR.
    const openPrs = async () => {
      // Queried by head only: a PR the lane already has on another base must block a second, not hide behind --base.
      const listed = await gh(['pr', 'list', '--state', 'open', '--head', branch, '--json', 'number,url,state,headRefName,baseRefName,isCrossRepository,body'])
      if (listed.status !== 'green') return null
      let records
      try { records = JSON.parse(listed.stdout) } catch { return null }
      if (!Array.isArray(records) || !records.every((record) => validPr(record, branch))) return null
      // The body says whether crew opened the PR. It is not part of the PR the caller records.
      return records.map(({ number, url, state, headRefName, baseRefName, body }) => ({ pr: { number, url, state, headRefName, baseRefName }, body }))
    }
    const existing = await openPrs()
    if (existing === null || existing.length > 1) return unmeasured('pr-unmeasured')
    if (existing.length === 1 && existing[0].pr.baseRefName !== base) return unmeasured('pr-unmeasured', { detail: `the open PR for ${branch} targets ${existing[0].pr.baseRefName}, not ${base}`, pr: existing[0].pr })
    // Crew's: the body carries this lane's stamp. A lane's branch is its id. null is unknown, and stops before any write.
    const lane = prForm?.lane ?? branch
    const stamped = ({ body }) => typeof body === 'string' ? body.includes(formStamp(lane)) : null
    if (existing.length === 1 && stamped(existing[0]) === null) return unmeasured('pr-unmeasured', { detail: 'the open PR body could not be read, so crew cannot tell whether it opened it' })
    const pushed = await confirmBranchPush(git, { remote, branch, head, pinned: suiteGate === 'ci' })
    if (pushed.status !== 'green') return pushed
    // Start the no-checks grace at remote confirmation, including the time spent opening the PR.
    const grace = suiteGate === 'ci' ? sampledBudget(CI_NO_CHECKS_MS, deps) : null
    try {
      grace?.watch(() => {})
      const evidence = () => grace ? { head, ciGraceMs: grace.remaining() } : {}
      const composedBody = composeLanePrBody({ body, closes: closing, refs: referenced, builderNotes })
      const form = prForm?.text ? prForm : null
      const today = withoutIssueTokens(title)
      const identity = (pr) => ({ target: [String(pr.number)], repo: ciRepo(pr), number: pr.number })
      const outcome = (pr, reused, owned, { reportComment } = {}) => ({ status: 'green', reason: null, pr, reused, ...(owned ? { owned: true } : {}), ...(owned && (form || reused) ? { formShown: true } : {}), ...(reportComment ? { reportComment } : {}), ...evidence() })
      // Writes an open PR that this call did not create. One that someone opened by hand keeps today's path.
      const reuse = async (listed) => {
        const { pr } = listed, owned = stamped(listed)
        const edited = await writeOpenPr(gh, identity(pr), owned ? prForm ?? { lane } : undefined, composedBody, owned ? today : undefined)
        return edited.status === 'green' ? outcome(pr, true, owned, edited) : edited
      }
      if (existing.length === 1) return await reuse(existing[0])
      const fit = form ? formFit(form, composedBody) : null
      const created = await gh(['pr', 'create', '--base', base, '--head', branch, '--title', fit === 'folded' ? form.title : today, '--body', form ? firstBody(fit, form, composedBody) : legacyBody(composedBody, prForm)])
      const confirmed = await openPrs() ?? []
      if (confirmed.length !== 1 || confirmed[0].pr.baseRefName !== base) return unmeasured('pr-unmeasured')
      const [listed] = confirmed
      // After a create that did not come back green, the stamp says whose the PR is, not that this text is on it. A
      // stamped one is written like a reused one. Without the stamp it can be someone else's and is left as it is.
      if (created.status !== 'green') return stamped(listed) ? await reuse(listed) : outcome(listed.pr, false, false)
      const written = form ? await publishForm(gh, identity(listed.pr), form, composedBody, { written: true, title: today, fit }) : undefined
      if (written && written.status !== 'green') return written
      return outcome(listed.pr, false, true, written)
    } finally { grace?.stop() }
  })
}

const ciRepo = ({ number, url } = {}) => {
  const match = /^https:\/\/github\.com\/((?!\.\.?\/)[\w.-]+)\/((?!\.\.?\/)[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url)
  return match && Number.isSafeInteger(number) && match[3] === String(number) ? match.slice(1, 3) : null
}
const readJson = (result) => {
  if (result.status === 'green') try { return JSON.parse(result.stdout) } catch {}
  return null
}

// Puts `wave:<name>` on a confirmed PR. Best effort and never throws: null on success or without a wave, else what failed.
export async function applyWaveLabel({ cwd, pr, wave, timeoutMs = DEFAULT_TIMEOUT_MS } = {}, deps = {}) {
  if (wave === undefined) return null
  const label = `wave:${wave}`
  const failure = (operation, result, detail = result.stderr.trim() || result.error?.message) => ({
    label, operation,
    reason: stripVTControlCharacters([result.reason, detail].filter(Boolean).join(': ')).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').slice(0, 300),
  })
  const repo = ciRepo(pr)?.join('/')
  if (!repo || typeof wave !== 'string' || !WAVE_NAME.test(wave)) return failure('validate', unmeasured('invalid-input'))
  const api = (path, ...args) => runCommand({ cwd, command: 'gh', args: ['api', '--hostname', 'github.com', `repos/${repo}/${path}`, ...args], timeoutMs }, deps)
  const found = await api(`labels/${encodeURIComponent(label)}`)
  let notCreated = null
  if (found.status !== 'green') {
    if (found.status !== 'red' || !found.stderr.includes('HTTP 404')) return failure('lookup', found)
    // A create never overwrites: an existing label keeps its colour and description.
    const created = await api('labels', '-f', `name=${label}`, '-f', 'color=ededed')
    if (created.status !== 'green') notCreated = failure('create', created)
  }
  // POST adds to the PR's labels; it replaces none. A confirmed add also settles a lost create race.
  const added = await api(`issues/${pr.number}/labels`, '-f', `labels[]=${label}`)
  const labels = readJson(added)
  // GitHub label names ignore case and the response carries the stored spelling; `label` is lowercase.
  if (Array.isArray(labels) && labels.some((entry) => String(entry?.name).toLowerCase() === label)) return null
  const unconfirmed = failure('add', added, added.status === 'green' ? 'the response does not confirm the label' : undefined)
  // A create that lost the race may not be why the PR is unlabeled, so both reasons are kept.
  return notCreated ? { ...notCreated, reason: `${notCreated.reason}; add: ${unconfirmed.reason}` } : unconfirmed
}

export const failedAction = (conclusion) => ['failure', 'action_required', 'startup_failure', 'timed_out'].includes(conclusion)

// Use the required contexts gh pr checks uses, but read their commit OID in the same query.
// Separate PR head and checks requests cannot prove which head supplied the contexts.
const REQUIRED_CHECKS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    headRefOid baseRefName state mergeable
    commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on StatusContext { context state targetUrl createdAt isRequired(pullRequestNumber: $number) }
        ... on CheckRun {
          name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $number)
          checkSuite { app { slug } workflowRun { resourcePath event workflow { name } } }
        }
      }
    } } } } }
  } }
}`

function checkTimes(source) {
  const times = {}
  for (const field of ['startedAt', 'completedAt']) {
    const value = source[field]
    times[field] = typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
    if (times[field] === null) times[`${field}Reason`] = 'not-reported'
  }
  return times
}

const failedStep = (steps) => Array.isArray(steps)
  ? steps.find((step) => step?.conclusion === 'failure' && typeof step.name === 'string' && step.name.trim())?.name
  : undefined

const MAX_STEP_COMMAND = 8192
const RUN_MARK = '##[group]Run '
const EXIT_MARK = '##[error]Process completed with exit code'

// The step's `run:` script in an unmodified `gh run view --log` reply: the last `##[group]Run` block before the
// first process-exit error. `gh` prefixes each line with job, step and time, and often labels every line
// `UNKNOWN STEP`. Only the runner's framing is removed, so the script is returned as CI ran it or not at all.
function stepCommand(log, step) {
  const none = (commandReason) => ({ command: null, commandReason })
  if (typeof log !== 'string') return none('log-unavailable')
  if (!log.trim()) return none('empty-log')
  let raw = log.split('\n')
  if (raw.at(-1) === '') raw.pop()
  // A CR is the log's line ending only when every line has one.
  if (raw.every((line) => line.endsWith('\r'))) raw = raw.map((line) => line.slice(0, -1))
  // Each line keeps its place in the log, so a gap in the chosen block shows. Null is an unframed line.
  const parsed = raw.map((line, at) => {
    const match = /^[^\t]*\t([^\t]*)\t\uFEFF?\d{4}-\d\d-\d\dT\S+Z ?([\s\S]*)$/.exec(line)
    return match ? { label: match[1], text: match[2], at } : null
  })
  let lines = parsed.filter(Boolean)
  // The failed step's own lines where `gh` names them, else the whole job's only when it names no step at all.
  if (step !== null && lines.some(({ label }) => label === step)) lines = lines.filter(({ label }) => label === step)
  else if (lines.some(({ label }) => label !== 'UNKNOWN STEP')) return none(step === null ? 'no-failed-step' : 'ambiguous-step-labels')
  const texts = lines.map(({ text }) => text)
  const exit = texts.findIndex((text) => text.startsWith(EXIT_MARK))
  if (exit < 0) return none('no-exit-error')
  const start = texts.slice(0, exit).findLastIndex((text) => text.startsWith(RUN_MARK))
  if (start < 0) return none('no-run-group')
  const end = texts.indexOf('##[endgroup]', start)
  if (end < 0 || end > exit) return none('incomplete-log')
  // A line left out inside the block shortens the script. A left-out header or exit error, or an unframed exit
  // error anywhere before, means another block may be the one that failed.
  const kept = new Set(lines.map(({ at }) => at))
  const from = lines[start].at
  const hides = (line, at) => !kept.has(at) && (line.includes(EXIT_MARK) ? at > from || !parsed[at] : at > from && line.includes(RUN_MARK))
  if (lines[end].at - from !== end - start || raw.slice(0, lines[exit].at).some(hides)) return none('incomplete-log')
  // The script sits between the header and `shell:`. A `uses:` action has no shell line and no script.
  const shell = texts.slice(start + 1, end).findLastIndex((text) => text.startsWith('shell: '))
  if (shell < 0) return none('not-a-script')
  // The runner colours each script line as a whole.
  const command = texts.slice(start + 1, start + 1 + shell).map((line) => line.replace(/^\x1b\[36;1m([\s\S]*)\x1b\[0m$/, '$1')).join('\n')
  if (!command.trim()) return none('not-a-script')
  if (UNSAFE_SCRIPT_CHAR.test(command)) return none('unsafe-text')
  return command.length > MAX_STEP_COMMAND ? none('too-long') : { command, commandReason: null }
}

const actionJobId = (job) => Number.isSafeInteger(job?.databaseId) && job.databaseId > 0 ? String(job.databaseId) : null

function requiredRows(nodes, repo) {
  const latest = new Map(), requiredJobs = new Set()
  const priority = ['pass', 'skipping', 'cancel', 'fail', 'pending']
  for (const node of nodes) {
    if (typeof node?.isRequired !== 'boolean') return null
    if (!node.isRequired) continue
    const legacy = node.__typename === 'StatusContext'
    if (!legacy && node.__typename !== 'CheckRun') return null
    const name = legacy ? node.context : node.name
    const run = node.checkSuite?.workflowRun
    const workflow = run?.workflow?.name ?? ''
    const state = legacy ? node.state : node.status === 'COMPLETED' ? node.conclusion : node.status
    const link = (legacy ? node.targetUrl : node.detailsUrl) ?? ''
    if (typeof name !== 'string' || !name || typeof state !== 'string' || !state || typeof workflow !== 'string' || typeof link !== 'string') return null
    const bucket = state === 'SUCCESS' ? 'pass' : ['SKIPPED', 'NEUTRAL'].includes(state) ? 'skipping'
      : ['ERROR', 'FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(state) ? 'fail' : state === 'CANCELLED' ? 'cancel' : 'pending'
    const key = JSON.stringify(legacy ? [name] : [name, workflow, run?.event ?? '', node.checkSuite?.app?.slug ?? ''])
    // A queued replacement can lack startedAt. Do not let an older completed job hide it.
    const time = Date.parse(legacy ? node.createdAt : node.startedAt) || (bucket === 'pending' ? Infinity : 0)
    const job = /^https:\/\/github\.com(\/[\w.-]+\/[\w.-]+\/actions\/runs\/([1-9]\d*))\/job\/([1-9]\d*)$/.exec(link)
    const linked = job && typeof run?.resourcePath === 'string' && job[1].toLowerCase() === run.resourcePath.toLowerCase()
      && job[1].toLowerCase() === `/${repo.toLowerCase()}/actions/runs/${job[2]}`
    if (linked) requiredJobs.add(job[3])
    const previous = latest.get(key)
    if (previous && (previous.time > time || (previous.time === time && priority.indexOf(previous.row.bucket) >= priority.indexOf(bucket)))) continue
    const row = { name, workflow, bucket, link, ...checkTimes(legacy ? {} : node) }
    if (linked) {
      row.run = job[2]
      row.job = job[3]
    }
    latest.set(key, { time, row })
  }
  return { rows: [...latest.values()].map(({ row }) => row), requiredJobs }
}

export function ciActions({ cwd, pr }, deps) {
  const repo = ciRepo(pr)?.join('/')
  const gh = (args) => repo ? runCommand({ cwd, command: 'gh', args: [...args, '-R', `github.com/${repo}`], timeoutMs: DEFAULT_TIMEOUT_MS }, deps) : unmeasured('invalid-input')
  const log = async (run, args, failedStep, seen) => {
    const result = await gh(['run', 'view', run, ...args])
    if (result.status !== 'green') return null
    // Strip terminal strings before the individual control characters. Keep tabs for gh's column prefix.
    const cleaned = stripVTControlCharacters(result.stdout.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, ''))
      .replace(/\x1b[ -/]*[0-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    // `seen` reads the reply as `gh` sent it, with its columns and its characters.
    seen?.(result.stdout)
    const selected = failedStep === undefined ? '' : cleaned.split('\n').filter((line) => {
      const columns = line.split('\t', 3)
      return columns.length === 3 && columns[1] === failedStep
    }).join('\n')
    const output = (selected || cleaned).replace(/^[^\t\n]*\t[^\t\n]*\t\d{4}-\d\d-\d\dT\S+Z ?/gm, '')
    return output.trim() ? output : null
  }
  return {
    log,
    current: async (head) => {
      const read = readJson(await gh(['pr', 'view', String(pr.number), '--json', 'headRefOid,baseRefName,state']))
      return read?.headRefOid === head && read.baseRefName === pr.baseRefName && read.state === 'OPEN'
    },
    run: async (run) => readJson(await gh(['run', 'view', run, '--json', 'attempt,status,workflowDatabaseId,jobs'])),
    rerun: (run) => gh(['run', 'rerun', run, '--failed']),
    base: async (workflow, base) => {
      if (!Number.isSafeInteger(workflow) || workflow <= 0) return null
      // A repository may collapse base pushes into one CI run (a superseded queued run ends
      // `cancelled` before it starts); a cancelled run says nothing about the base, so read
      // the newest completed run that was not cancelled. When cancelled runs sit above it and
      // it failed, a newer base commit may have fixed that failure: the base state is unknown.
      const rows = readJson(await gh(['run', 'list', '--workflow', String(workflow), '--branch', base, '--event', 'push', '--status', 'completed', '--limit', '20', '--all', '--json', 'databaseId,attempt,headBranch,event,status,conclusion']))
      const index = Array.isArray(rows) ? rows.findIndex((candidate) => candidate?.conclusion !== 'cancelled') : -1
      const row = index < 0 ? null : rows[index]
      if (row && index > 0 && failedAction(row.conclusion)) return null
      if (!row || !Number.isSafeInteger(row.databaseId) || row.databaseId <= 0 || !Number.isSafeInteger(row.attempt) || row.attempt <= 0
        || row.headBranch !== base || row.event !== 'push' || row.status !== 'completed' || typeof row.conclusion !== 'string' || !row.conclusion) return null
      const run = String(row.databaseId), attempt = String(row.attempt)
      return {
        link: `https://github.com/${repo}/actions/runs/${run}`,
        failed: failedAction(row.conclusion),
        log: () => log(run, ['--log-failed', '--attempt', attempt]),
        failedJobs: async () => {
          const jobs = readJson(await gh(['run', 'view', run, '--attempt', attempt, '--json', 'jobs']))?.jobs
          return Array.isArray(jobs) && jobs.every((job) => typeof job?.name === 'string' && typeof job?.conclusion === 'string')
            ? jobs.filter(({ conclusion }) => failedAction(conclusion)).map(({ name }) => name) : null
        },
      }
    },
  }
}

export async function diagnoseCi({ actions, wait, callCheck, onProgress, signatureIn, suiteFailures, listMax, head, base, ciRepairs, handFinished, learn }) {
  const reruns = []
  let environmentSignature
  for (;;) {
    let previous
    const progress = async ({ head, checks }) => {
      const snapshot = JSON.stringify(checks.map(({ name, workflow, bucket, run, job, startedAt, completedAt }) => JSON.stringify([name, workflow, bucket, run, job, startedAt, completedAt])).sort())
      if (snapshot === previous) return
      previous = snapshot
      await onProgress({ head, checks })
    }
    const ci = await wait({ reruns, onProgress: progress, environmentSignature })
    if (ci.reason !== 'ci-red') return ci
    const reads = new Map()
    const readRun = async (run) => {
      const latest = await actions.run(run)
      if (latest) reads.set(run, latest)
      return latest
    }
    const jobOf = ({ run, job }) => {
      const jobs = reads.get(run)?.jobs
      return Array.isArray(jobs) ? jobs.find((candidate) => actionJobId(candidate) === job) : undefined
    }
    const stepOf = (failure) => failure.failedStep ?? failedStep(jobOf(failure)?.steps) ?? null
    const failed = ci.checks.filter(({ bucket }) => bucket === 'fail')
    const failures = []
    for (const check of failed) {
      const promoted = check.originalBucket === 'cancel'
      let raw
      const log = check.run ? await actions.log(check.run, [promoted ? '--log' : '--log-failed', '--job', check.job], promoted ? check.failedStep : undefined, (text) => { raw = text }) : null
      failures.push({ ...check, raw, available: log !== null, signature: signatureIn(log), ...suiteFailures([{ stdout: log }], Infinity) })
    }
    const compare = async ({ name, run, tests, available }) => {
      const unknown = { status: 'unmeasured', reason: 'ci-unmeasured', comparison: 'unmeasured' }
      const workflow = run ? (await readRun(run))?.workflowDatabaseId : null
      const baseRun = await actions.base(workflow, base)
      if (!baseRun) return unknown
      const links = { baseLink: baseRun.link }
      let matches = false
      if (baseRun.failed) {
        if (!available) return { ...unknown, ...links }
        if (tests.length) {
          const log = await baseRun.log()
          if (log === null) return { ...unknown, ...links }
          const baseNames = new Set(suiteFailures([{ stdout: log }], Infinity).tests)
          matches = tests.every((test) => baseNames.has(test))
        } else {
          const jobs = await baseRun.failedJobs()
          if (jobs === null) return { ...unknown, ...links }
          matches = jobs.includes(name)
        }
      }
      return matches ? { status: 'unmeasured', reason: 'ci-base-red', comparison: 'same', ...links } : { status: 'green', reason: null, comparison: 'different', ...links }
    }
    // What a red job teaches the project (#2933). `learn` owns every failure in here, so none reaches the lane.
    const observe = async (notBase) => learn?.(async () => {
      const observations = []
      for (const failure of failures) {
        const { run, job, name, workflow, link, raw, available, tests, startedAt, completedAt } = failure
        if (!await notBase(failure)) continue
        // Without a verified Actions link there is no run to read and no log: what they would tell is unknown.
        const unlinked = run ? null : 'no-verified-run'
        if (run && !reads.has(run)) await readRun(run)
        const step = stepOf(failure)
        const timed = step === null ? undefined : jobOf(failure)?.steps?.find((entry) => entry?.name === step && entry.conclusion === 'failure')
        const started = Date.parse(timed?.startedAt), ended = Date.parse(timed?.completedAt)
        // GitHub reports a step it never timed as year 1.
        const seconds = started > 0 && ended >= started ? (ended - started) / 1000 : null
        observations.push({
          run: run ?? null, job: job ?? null, workflow: workflow || null, jobName: name, link: link || null, step,
          // With no job to name it, the head and the times tell one failure of a check from the next.
          ...(unlinked ? { runReason: unlinked, jobReason: unlinked, head, startedAt, completedAt, startedAtReason: failure.startedAtReason, completedAtReason: failure.completedAtReason } : {}),
          ...(workflow ? {} : { workflowReason: 'not-reported' }), ...(link ? {} : { linkReason: 'not-reported' }),
          stepReason: step !== null ? null : unlinked ?? (jobOf(failure) ? 'no-failed-step' : 'job-unreadable'),
          ...(unlinked ? { command: null, commandReason: unlinked } : stepCommand(raw, step)),
          seconds, secondsReason: seconds === null ? unlinked ?? 'not-reported' : null,
          // A log that was not read listed nothing: that is not "no failing tests".
          ...(available ? { tests: tests.length > 0 } : { tests: null, testsReason: unlinked ?? 'log-unavailable' }),
        })
      }
      return observations
    })
    // Where no gate decision compares with the base, this lookup is for the record only.
    const observeUncompared = () => observe(async (failure) => (await compare(failure)).comparison !== 'same')
    const repeated = failures.find(({ signature }) => signature !== undefined)?.signature
    if (repeated !== undefined) {
      // Before the rerun: the next attempt replaces these jobs.
      await observeUncompared()
      if (reruns.length) return { ...ci, reason: 'red-after-environment-rerun', environmentSignature: repeated }
      environmentSignature = repeated
      const runs = new Map(failures.flatMap(({ run, signature }) => signature === undefined ? [] : [[run, signature]]))
      for (const [run, signature] of runs) {
        const jobs = failed.filter((check) => check.run === run)
        const dispatch = await callCheck('ci', async () => {
          const latest = await actions.run(run)
          if (latest?.status !== 'completed' || !Number.isSafeInteger(latest.attempt) || latest.attempt <= 0
            || !Array.isArray(latest.jobs) || !jobs.every(({ job }) => latest.jobs.some(({ databaseId }) => String(databaseId) === job))) {
            return { status: 'unmeasured', reason: 'ci-unmeasured', detail: 'failed jobs are not confirmed on the latest run attempt' }
          }
          if (!await actions.current(head)) return { status: 'unmeasured', reason: 'ci-unmeasured', detail: 'PR head or target could not be reconfirmed' }
          const result = await actions.rerun(run)
          if (result.status !== 'green') return { status: 'unmeasured', reason: 'ci-unmeasured', detail: result.reason }
          reruns.push({ run, attempt: latest.attempt, failed: jobs })
          return { status: 'green', reason: null, previousAttempt: latest.attempt }
        }, null, { row: { action: 'rerun', head, run, environmentSignature: signature } })
        if (dispatch.status !== 'green') return { ...ci, ...dispatch }
      }
      continue
    }
    if (ciRepairs >= MAX_CI_REPAIRS) {
      await observeUncompared()
      return ci
    }
    let baseRed = null
    const same = new Set()
    for (const failure of failures) {
      const { name, link } = failure
      const comparison = await callCheck('ci', () => compare(failure), null, { row: { action: 'base-comparison', head, name, link } })
      if (comparison.reason === 'ci-base-red') {
        same.add(failure)
        baseRed ??= { ...ci, ...comparison, name, link }
      }
    }
    await observe((failure) => !same.has(failure))
    if (baseRed) return baseRed
    if (handFinished) return ci
    if (!await actions.current(head)) return { ...ci, status: 'unmeasured', reason: 'ci-unmeasured', detail: 'PR head or target could not be reconfirmed' }
    return { repair: failures.map((failure) => {
      const { name, link, tests, files, tail, available } = failure
      return {
        name, link, failedStep: stepOf(failure)?.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ') ?? 'unavailable', failingTests: tests.slice(0, listMax), failingFiles: files.slice(0, listMax),
        ...(available ? { outputTail: tail } : { diagnostic: 'Failed log unavailable.' }),
      }
    }) }
  }
}

// Without jobs, null means the rollup needs attempt evidence.
function rerunReplacements(rows, { run, failed }, jobs) {
  const matched = failed.map((old) => ({ old, row: old.required === false ? null
    : rows.find((row) => row.name === old.name && row.workflow === old.workflow && row.run === run) }))
  const unresolved = matched.filter(({ old, row }) => !row || row.job === old.job)
  const stale = rows.filter((row) => row.run === run && (row.bucket === 'cancel' || row.bucket === 'fail')
    && !matched.some(({ old, row: match }) => match === row && row.job !== old.job))
  const replacements = []
  if (!unresolved.length && !stale.length) return replacements
  if (!jobs?.length || !jobs.every((job) => actionJobId(job) && job.status === 'completed' && singleLine(job.name) && singleLine(job.conclusion))) return null
  if (!unresolved.every(({ old, row }) => old.required === false
    ? jobs.some((job) => actionJobId(job) !== old.job && job.name === old.name)
    : row?.bucket === 'cancel' || row?.bucket === 'fail')) return null
  for (const row of stale) {
    if (jobs.some((job) => actionJobId(job) === row.job)) continue
    const candidates = jobs.filter((job) => job.name === row.name)
    // Only the required rollup can go green.
    if (candidates.some(({ conclusion }) => ['success', 'skipped', 'neutral'].includes(conclusion))) return null
    const replacement = candidates.find(({ conclusion }) => failedAction(conclusion)) ?? candidates[0]
    if (replacement) replacements.push([row, replacement])
  }
  return replacements
}

export async function waitForRequiredChecks({ cwd, pr, head, parent, ciGraceMs, timeoutMs = CI_TIMEOUT_DEFAULT_MS, reruns = [] }, deps = {}) {
  const repo = ciRepo(pr)
  if (typeof cwd !== 'string' || cwd === '' || !repo || !validOid(head)
    || !Number.isFinite(ciGraceMs) || ciGraceMs < 0 || ciGraceMs > CI_NO_CHECKS_MS || !validTimeout(timeoutMs)) return unmeasured('invalid-input')
  const budget = sampledBudget(timeoutMs, deps)
  let checks = null, reported = false, lastReadError = null
  const result = (status, reason, extra = {}) => {
    budget.stop()
    return { status, reason, head, checks, sleep_credited_s: 0, ...budget.fields(), ...extra }
  }
  const gh = (args) => {
    const remaining = budget.remaining()
    return remaining > 0 ? runCommand({ cwd, command: 'gh', args, timeoutMs: Math.ceil(Math.min(CI_POLL_MS, remaining)) }, deps) : unmeasured('timeout')
  }
  const repoName = repo.join('/')
  const readRun = async (run, fields, flags = []) => readJson(await gh(['run', 'view', run, ...flags, '--json', fields, '-R', `github.com/${repoName}`]))
  const readRunJobs = async (run, flags) => {
    const jobs = (await readRun(run, 'jobs', flags))?.jobs
    return Array.isArray(jobs) ? jobs : null
  }
  const awake = () => timeoutMs - budget.remaining()
  const readChecks = async () => {
    const nodes = [], cursors = new Set()
    let cursor, mergeable, open = true, closed = false
    do {
      const read = await gh(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${REQUIRED_CHECKS_QUERY}`,
        '-f', `owner=${repo[0]}`, '-f', `repo=${repo[1]}`, '-F', `number=${pr.number}`, ...(cursor ? ['-f', `endCursor=${cursor}`] : [])])
      const response = readJson(read)
      const pull = response?.data?.repository?.pullRequest
      const commit = pull?.commits?.nodes?.[0]?.commit
      if (!pull || response.errors?.length || !HEX_OID.test(pull.headRefOid ?? '') || !HEX_OID.test(commit?.oid ?? '')) {
        return { error: read.stderr.trim() || read.reason || 'required check data unavailable' }
      }
      if (pull.baseRefName !== pr.baseRefName || !['OPEN', 'MERGED', 'CLOSED'].includes(pull.state)) {
        return { changed: true, observedHead: pull.headRefOid }
      }
      if (pull.headRefOid !== head || commit.oid !== head) {
        // The remote branch is confirmed, but GitHub may still show the replaced commit.
        if (pull.state === 'OPEN' && awake() < ciGraceMs
          && [pull.headRefOid, commit.oid].every((oid) => oid === head || oid === parent)) {
          return { catchingUp: true, error: 'PR still reports the replaced head' }
        }
        return { changed: true, observedHead: pull.headRefOid }
      }
      open &&= pull.state === 'OPEN'
      closed ||= pull.state === 'CLOSED'
      mergeable = pull.mergeable
      const rollup = commit.statusCheckRollup
      if (rollup === null && !cursor) break
      const contexts = rollup?.contexts
      if (!Array.isArray(contexts?.nodes) || typeof contexts.pageInfo?.hasNextPage !== 'boolean') return { error: 'malformed required check rollup' }
      for (const node of contexts.nodes) nodes.push(node)
      cursor = contexts.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null
      if (!contexts.pageInfo.hasNextPage) break
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return { error: 'malformed required check cursor' }
      cursors.add(cursor)
    } while (cursor)
    const required = requiredRows(nodes, repoName)
    return required ? { ...required, mergeable, open, closed } : { error: 'malformed required checks' }
  }
  try {
    budget.watch(() => {})
    while (budget.remaining() > 0) {
      const pollStarted = awake()
      const attempts = new Map(), attemptJobs = new Map()
      for (const { run, attempt } of reruns) {
        const seen = await readRun(run, 'attempt,status')
        if (seen?.status === 'completed' && Number.isSafeInteger(seen.attempt) && seen.attempt > attempt) attempts.set(run, seen.attempt)
      }
      const { rows, requiredJobs, changed, observedHead, mergeable, open, closed, catchingUp, error } = await readChecks()
      if (changed) { checks = null; return result('unmeasured', 'ci-unmeasured', { detail: 'pr-head-or-target-changed', observedHead }) }
      if (rows) {
        checks = rows
        reported ||= rows.length > 0
        await deps.onProgress?.({ head, checks })
      } else lastReadError = error
      let refreshed = attempts.size === reruns.length
      const replacements = new Map()
      if (refreshed && rows) for (const rerun of reruns) {
        if (rerunReplacements(rows, rerun)) continue
        const { run } = rerun, attempt = attempts.get(run)
        const jobs = await readRunJobs(run, ['--attempt', String(attempt)])
        if (jobs === null) lastReadError = `could not read jobs for run ${run}, attempt ${attempt}`
        const settled = rerunReplacements(rows, rerun, jobs)
        if (!settled) { refreshed = false; break }
        attemptJobs.set(run, jobs)
        for (const [row, replacement] of settled) replacements.set(row, replacement)
      }
      if (!closed && refreshed && rows?.length && rows.every(({ bucket }) => bucket === 'pass' || bucket === 'skipping')) return result('green', null)
      if (open === false) return result('unmeasured', 'ci-unmeasured', { detail: 'pr-not-open' })
      if (refreshed && rows?.length && !rows.some(({ bucket }) => bucket === 'pending')) {
        checks = rows.map((row) => {
          const replacement = replacements.get(row)
          if (!replacement) return row
          const { run, name, workflow } = row, job = actionJobId(replacement)
          requiredJobs.add(job)
          return { run, name, workflow, job, bucket: failedAction(replacement.conclusion) ? 'fail' : 'cancel',
            link: `https://github.com/${repoName}/actions/runs/${run}/job/${job}`, ...checkTimes(replacement) }
        })
        for (const [index, check] of checks.entries()) {
          if (check.bucket !== 'cancel' || !check.job) continue
          const steps = readJson(await gh(['api', `repos/${repoName}/actions/jobs/${check.job}`, '--hostname', 'github.com']))?.steps
          const failed = failedStep(steps)
          if (failed) checks[index] = { ...check, bucket: 'fail', originalBucket: 'cancel', failedStep: failed }
        }
        if (checks.some(({ bucket }) => bucket === 'fail')) return result('red', 'ci-red')
        const cancelledRuns = new Map(checks.filter(({ bucket, run }) => bucket === 'cancel' && run).map(({ run, workflow }) => [run, workflow]))
        for (const [run, workflow] of cancelledRuns) {
          for (const candidate of attemptJobs.get(run) ?? await readRunJobs(run) ?? []) {
            const job = actionJobId(candidate)
            if (!job || requiredJobs.has(job) || !singleLine(candidate.name) || !['cancelled', 'failure'].includes(candidate.conclusion)) continue
            const failed = failedStep(candidate.steps)
            if (!failed) continue
            checks.push({ name: candidate.name, workflow, required: false, bucket: 'fail',
              originalBucket: candidate.conclusion === 'cancelled' ? 'cancel' : 'fail', failedStep: failed,
              run, job, link: `https://github.com/${repoName}/actions/runs/${run}/job/${job}`, ...checkTimes(candidate) })
          }
        }
        return checks.length > rows.length ? result('red', 'ci-red') : result('unmeasured', 'ci-unmeasured')
      }
      if (budget.remaining() <= 0) break
      if (rows && !reported && !reruns.length && awake() >= ciGraceMs) {
        return mergeable === 'CONFLICTING' ? result('unmeasured', 'ci-unmeasured', { detail: 'pr-conflicting' }) : result('unmeasured', 'ci-no-required-checks')
      }
      // Re-poll at the grace threshold if the PR is catching up or has not reported checks.
      const next = Math.min(timeoutMs, pollStarted + CI_POLL_MS, catchingUp || (rows && !reported && !reruns.length) ? ciGraceMs : Infinity)
      for (let delay; (delay = next - awake()) > 0;) await (deps.sleep ?? sleep)(Math.ceil(delay))
    }
    return result('unmeasured', 'ci-timeout', lastReadError === null ? {} : { lastReadError })
  } finally { budget.stop() }
}
