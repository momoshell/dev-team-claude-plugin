import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { HEX_OID, LANE, readGitCommonDir, refMissing } from './lane-core.mjs'

const REPO_FILE = 'checkpoint-repo.json'

export function checkpointRef(lane) {
  if (typeof lane !== 'string' || !LANE.test(lane)) throw new Error('invalid checkpoint lane')
  return `refs/crew/${lane}/checkpoint`
}

export function readCheckpointRepo(taskDir) {
  const path = join(taskDir, REPO_FILE)
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile()) throw new Error('checkpoint repository locator is not a regular file')
  const { commonDir } = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof commonDir !== 'string' || !isAbsolute(commonDir) || resolve(commonDir) !== commonDir) throw new Error('invalid checkpoint repository directory')
  try {
    if (realpathSync(commonDir) !== commonDir) throw new Error('invalid checkpoint repository directory')
  } catch (error) {
    if (error.code === 'ENOENT') error.checkpointRepoMissing = true
    throw error
  }
  return commonDir
}

// process.env without what points Git at another checkout, index, ref namespace or object store. Configuration
// given as GIT_CONFIG_PARAMETERS or GIT_CONFIG_COUNT stays: a fetch or push may need it.
export function gitRepoEnv() {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_CONFIG', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE']) delete env[key]
  return env
}

export function checkpointGitEnv() {
  const env = { ...gitRepoEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  delete env.GIT_CONFIG_PARAMETERS
  delete env.GIT_CONFIG_COUNT
  return env
}

class CheckpointGitError extends Error {}

function withPrivateIndex({ lane, cwd, taskDir }, work, reuseFrom = null) {
  let temp
  try {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('checkpoint needs an absolute worktree path')
    cwd = realpathSync(cwd)
    if (basename(cwd) !== `dt-${lane}`) throw new Error('checkpoint needs the lane worktree')
    const env = checkpointGitEnv()
    const git = (args, index = null, input, allowMissing = false) => {
      const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        '-c', 'core.splitIndex=false', '-c', 'user.name=crew', '-c', 'user.email=crew@localhost', ...args], {
        cwd, env: index === null ? env : { ...env, GIT_INDEX_FILE: index }, input,
        timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
      })
      if (allowMissing && refMissing(result)) return null
      if (result.error || result.status !== 0) {
        const error = new CheckpointGitError(`git ${args[0]} failed (${result.error?.code ?? result.signal ?? result.status})`)
        if (result.error?.code) error.code = result.error.code
        throw error
      }
      if (reuseFrom && result.stderr.length) throw new Error(`git ${args[0]}: ${result.stderr.toString().trim()}`)
      return result.stdout
    }
    const line = (args, index) => git(args, index).toString('utf8').replace(/\n$/, '')
    const top = line(['rev-parse', '--show-toplevel'])
    if (!isAbsolute(top) || realpathSync(top) !== cwd) throw new Error('checkpoint needs the worktree root')
    const head = line(['rev-parse', '--verify', 'HEAD^{commit}'])
    if (!HEX_OID.test(head)) throw new Error('checkpoint could not measure HEAD')
    if (typeof taskDir !== 'string' || !isAbsolute(taskDir)) throw new Error('checkpoint needs an absolute task directory')
    taskDir = realpathSync(taskDir)
    if (taskDir === cwd || taskDir.startsWith(`${cwd}${sep}`)) throw new Error('checkpoint task directory is inside the worktree')
    temp = mkdtempSync(join(taskDir, '.checkpoint-'))
    const index = join(temp, 'index')
    const snapshot = () => {
      git(['read-tree', head], index)
      // Include staged additions and HEAD paths staged for removal. Reset conflict stages
      // to stage zero so add can record the file as it exists on disk.
      const staged = git(['ls-files', '--stage', '-z']).toString('latin1').replace(/(^|\0)([0-7]+ [a-f0-9]+) [123]\t/g, '$1$2 0\t')
      if (staged) git(['update-index', '-z', '--index-info'], index, Buffer.from(staged, 'latin1'))
      git(reuseFrom ? ['add', '--sparse', '-A'] : ['add', '-A'], index)
      if (reuseFrom) {
        // Gitlinks record commits, not the files inside their worktrees.
        for (const entry of git(['ls-files', '--stage', '-z'], index).toString('utf8').split('\0')) {
          if (!entry.startsWith('160000 ')) continue
          const path = join(cwd, entry.slice(entry.indexOf('\t') + 1))
          if (statSync(path, { throwIfNoEntry: false }) && readdirSync(path).length) throw new Error(`checkpoint cannot save files inside ${path}`)
        }
      }
      const tree = git(['write-tree'], index).toString('ascii').trim()
      if (!HEX_OID.test(tree)) throw new Error('worktree snapshot SHA is invalid')
      return tree
    }
    return work({ git, line, head, taskDir, temp, index, snapshot })
  } finally {
    if (temp) try { rmSync(temp, { recursive: true, force: true }) } catch { /* do not hide the result */ }
  }
}

export function measureWorktreeTree(input) {
  return withPrivateIndex(input, ({ snapshot }) => snapshot())
}

export function captureCheckpoint(input) {
  try {
    const ref = checkpointRef(input.lane)
    const { reuseFrom = null } = input
    return withPrivateIndex(input, ({ git, line, head, taskDir, temp, index, snapshot }) => {
      const commonDir = readGitCommonDir((args) => git(args).toString('utf8'), {
        realpath: realpathSync, onInvalid: () => new Error('checkpoint could not measure the Git common directory'),
      })
      if (reuseFrom && commonDir !== reuseFrom) throw new Error('checkpoint repository changed')
      const tree = snapshot()
      let prior = reuseFrom ? git(['rev-parse', '--verify', '--quiet', ref], null, undefined, true)?.toString('utf8').replace(/\n$/, '') : undefined
      if (prior !== undefined) {
        if (!HEX_OID.test(prior) || line(['cat-file', '-t', prior]) !== 'commit') throw new Error('checkpoint ref does not name a commit')
        if (line(['rev-parse', '--verify', `${prior}^{tree}`]) !== tree) prior = undefined
      }
      const checkpoint = prior ?? line(['commit-tree', tree, '--no-gpg-sign', '-p', head, '-m', `crew stop checkpoint ${randomUUID()}`], index)
      if (!HEX_OID.test(checkpoint)) throw new Error('checkpoint commit SHA is invalid')

      if (readCheckpointRepo(taskDir) === null) {
        const locator = join(temp, REPO_FILE)
        writeFileSync(locator, `${JSON.stringify({ commonDir })}\n`, { mode: 0o600 })
        try { linkSync(locator, join(taskDir, REPO_FILE)) } catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      if (readCheckpointRepo(taskDir) !== commonDir) throw new Error('checkpoint repository changed')
      if (!prior) git(['update-ref', '--no-deref', '--create-reflog', '-m', 'crew stop checkpoint', ref, checkpoint])
      return { checkpoint }
    }, reuseFrom)
  } catch (error) {
    return { checkpoint: null, checkpointReason: error instanceof CheckpointGitError ? error.message : error.code ?? error.message }
  }
}
