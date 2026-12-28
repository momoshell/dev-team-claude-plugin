// Resume for a paused lane. The loop records what each of its effects returned. A resumed run of the same
// spec gets those results back, without running the effects, up to the stage the pause refused. The loop's
// own code thereby rebuilds rounds, turn ids, findings and evidence.
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import { checkpointGitEnv } from './checkpoint.mjs'
import { GIT_STATUS_ARGS, gitLine, oneLine, parseStatus } from './lane-core.mjs'

export const PAUSED = Symbol('paused')
export const MOVED = Symbol('moved base')
const VERSION = 1

// Data only: functions are dropped, and a class instance keeps its own fields.
function copy(value, seen = new Map()) {
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof Date || value instanceof RegExp) return value
  if (seen.has(value)) return seen.get(value)
  const out = Array.isArray(value) ? [] : value instanceof Map ? new Map() : value instanceof Set ? new Set() : {}
  seen.set(value, out)
  if (out instanceof Map) for (const [key, item] of value) out.set(key, copy(item, seen))
  else if (out instanceof Set) for (const item of value) out.add(copy(item, seen))
  else for (const key of Object.keys(value)) out[key] = copy(value[key], seen)
  return out
}
const pack = (value) => serialize(copy(value))
const packError = (error) => pack(error === null || typeof error !== 'object' ? { message: String(error) }
  : { ...error, name: error.name, message: error.message, stack: error.stack })

export function effectLog(record) {
  const log = [], stages = [], nested = new AsyncLocalStorage()
  const queues = new Map(), waiting = new Map()
  for (const [at, row] of (record?.log ?? []).entries()) {
    if (!queues.has(row.key)) queues.set(row.key, [])
    queues.get(row.key).push({ at, row })
  }
  let replaying = Boolean(record), scheduled = false
  // How many of the record's stages the retired check-seat flow ran: all of them when the record does not say,
  // none (-1) for a run that began in the builder-first flow. A later pause carries it on.
  const oldStages = record ? record.oldStages ?? record.stages.length : -1
  // Release results in the order they first completed, one per turn of the event loop.
  const schedule = () => {
    if (scheduled || !waiting.size) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      const at = Math.min(...waiting.keys()), release = waiting.get(at)
      waiting.delete(at)
      release()
      schedule()
    })
  }
  const next = (key) => queues.get(key)?.shift()
  const missing = (key) => new Error(`the pause record has no result for ${key}`)
  const settle = ({ row }) => {
    log.push(row)
    if (!row.error) return deserialize(row.ok)
    const fields = deserialize(row.error)
    throw Object.assign(new Error(fields.message), fields)
  }
  return {
    get replaying() { return replaying },
    // What a replay still has ahead: the stages that ran, then the one the pause refused.
    get ahead() { return replaying ? [...record.stages.slice(stages.length), record.pausedStage] : [] },
    // How many of the stages ahead the check-seat flow ran, or null when this point of the run is not its replay.
    get oldAhead() { return replaying && stages.length <= oldStages ? oldStages - stages.length : null },
    live() { replaying = false },
    wrap(name, effect, { id } = {}) {
      return (...args) => {
        if (nested.getStore()) return effect(...args)
        const key = id ? `${name}:${id(...args)}` : name
        const run = () => nested.run(true, async () => {
          try {
            const value = await effect(...args)
            log.push({ key, ok: pack(value) })
            return value
          } catch (error) {
            log.push({ key, error: packError(error) })
            throw error
          }
        })
        if (!replaying) return run()
        const recorded = next(key)
        if (!recorded) return Promise.reject(missing(key))
        return new Promise((resolve) => { waiting.set(recorded.at, resolve); schedule() }).then(() => settle(recorded))
      }
    },
    sync(name, effect) {
      return (...args) => {
        if (nested.getStore()) return effect(...args)
        if (replaying) {
          const recorded = next(name)
          if (recorded) return settle(recorded)
          throw missing(name)
        }
        const value = effect(...args)
        log.push({ key: name, ok: pack(value) })
        return value
      }
    },
    // True when this entry is the one the pause refused: the run is live from here.
    reaches(name) {
      if (!replaying) return false
      const at = stages.length
      if (name !== (at === record.stages.length ? record.pausedStage : record.stages[at])) throw new Error(`the pause record does not match this run at stage ${name}`)
      if (at < record.stages.length) return false
      replaying = false
      return true
    },
    entered: (name) => { stages.push(name) },
    // Taken when the pause is latched: nothing that happens while the run stops belongs to the record.
    snapshot: () => ({ log: [...log], stages: [...stages], oldStages }),
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

// Bytes that are not UTF-8 decode to U+FFFD, so a name holding one may stand for another.
const lossy = (name) => name.includes('\uFFFD')

// What `git add` would take from one path of the worktree. Throws when that cannot be read exactly.
function worktreeEntry(file, filemode) {
  if (lossy(file)) throw new Error(`${file} cannot be named exactly`)
  let found
  try { found = lstatSync(file) } catch (error) {
    // A tracked file under a directory that is now a file is missing, too.
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return 'missing'
    throw error
  }
  if (found.isSymbolicLink()) return `120000 ${readlinkSync(file, 'hex')}`
  if (found.isDirectory()) {
    // A submodule or nested repository has its own commit and files. Without `.git` it is a plain directory.
    try { lstatSync(join(file, '.git')) } catch (error) {
      if (error?.code === 'ENOENT') return 'directory'
      throw error
    }
    const inner = checkoutState(file)
    if (!inner || inner.unreadable.length) throw new Error(`cannot read the repository at ${file}`)
    return `repository ${sha256(JSON.stringify([inner.head, [...inner.paths]]))}`
  }
  if (!found.isFile()) throw new Error(`${file} is not a file`)
  return `${filemode && found.mode & 0o100 ? '100755' : '100644'} ${sha256(readFileSync(file))}`
}

// What a resume must find unchanged: the commit and the ref it is on, each index entry with its flags, and the
// status, mode and content of each tracked or nonignored untracked path. Every tracked file is read, because status
// hides edits to assume-unchanged, skip-worktree and line-ending-only files. Status tells an intent-to-add entry
// from a staged empty file. Each reading is exact or listed in `unreadable`. Null when Git cannot measure.
export function checkoutState(cwd) {
  try {
    // The repository, index and configuration the resumed run writes through: a shell's own settings could hide an edit.
    const paths = new Map(), unreadable = [], env = checkpointGitEnv()
    // Git can exit zero and leave something out, as with a directory it cannot list: only a silent reading is exact.
    const git = (args, accepted) => {
      const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 })
      if (result.stderr) unreadable.push(`git ${args[0]}: ${oneLine(result.stderr).slice(0, 200)}`)
      if (result.status !== 0 && result.status !== accepted) throw new Error(`git ${args[0]} failed`)
      return result.status === 0 ? result.stdout : null
    }
    const root = gitLine(git(['rev-parse', '--show-toplevel']))
    // With an empty or invalid `.git`, Git answers for an enclosing repository.
    if (realpathSync.native(root) !== realpathSync.native(cwd)) return null
    const filemode = git(['config', '--type=bool', '--default=true', 'core.filemode']).trim() === 'true'
    const add = (path, entry) => paths.set(path, `${paths.get(path) ?? ''}${entry}\n`)
    // No pathspec: Git is at the root, and GIT_LITERAL_PATHSPECS would read `:/` as a file name.
    for (const record of git(['ls-files', '-z', '-v', '--stage', '--full-name']).split('\0').filter(Boolean)) {
      const tab = record.indexOf('\t')
      add(record.slice(tab + 1), record.slice(0, tab))
    }
    const status = parseStatus(git([...GIT_STATUS_ARGS, '--no-renames']))
    if (!status) return null
    for (const { x, y, path } of status) add(path, `${x}${y}`)
    for (const path of paths.keys()) {
      try { add(path, worktreeEntry(join(root, path), filemode)) } catch {
        unreadable.push(path)
        add(path, 'unreadable')
      }
    }
    let head
    if (git(['rev-parse', '--verify', '-q', 'HEAD'], 1) !== null) head = gitLine(git(['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']))
    else {
      // Unborn only when the ref HEAD names is not there at all: a broken ref also fails to verify.
      const ref = gitLine(git(['symbolic-ref', 'HEAD']))
      if (git(['for-each-ref', ref])) return null
      head = `unborn\n${ref}`
    }
    if (lossy(head)) unreadable.push(head)
    return { head, paths, unreadable }
  } catch { return null }
}

// What differs from the checkout a pause recorded, or null when nothing does. `unreadable` is null when the whole
// checkout was read, else what could not be: nothing is named when Git could not measure it at all.
export function checkoutDrift(cwd, paused) {
  const found = checkoutState(cwd)
  if (!found) return { unreadable: [], head: false, paths: [] }
  const head = found.head !== paused.head
  const paths = [...new Set([...paused.paths.keys(), ...found.paths.keys()])].filter((path) => paused.paths.get(path) !== found.paths.get(path)).sort()
  const unreadable = found.unreadable.length ? found.unreadable.sort() : null
  return head || paths.length || unreadable ? { unreadable, head, paths } : null
}

export function writeContinuation(taskDir, token, record) {
  const path = join(taskDir, `continuation-${token}.bin`)
  writeFileSync(`${path}.tmp`, serialize({ version: VERSION, ...record }))
  renameSync(`${path}.tmp`, path)
  return path
}

export function readContinuation(path) {
  const record = deserialize(readFileSync(path))
  if (record?.version !== VERSION || !Array.isArray(record.log) || !Array.isArray(record.stages) || !Array.isArray(record.jumps) || !Array.isArray(record.guidance)
    || typeof record.pausedStage !== 'string' || !record.spec || typeof record.spec !== 'object' || !(record.checkout?.paths instanceof Map)) {
    throw new Error(`${path} is not a version ${VERSION} pause record`)
  }
  return record
}
