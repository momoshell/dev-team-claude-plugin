#!/usr/bin/env node
// crew — run the deployed crew from any folder.
//
//   crew onboard [--check <draft.json> | --seats] [--checkout <dir>]
//   crew onboard --boards [--checkout <dir>]        list the linked project boards and propose a board.json; reads only
//   crew onboard --board <draft.json> [--checkout <dir>]  check a board.json against GitHub, then write it
//   crew start <brief.md> [--checkout <dir>] [--allow-red-base]  run crew/start.mjs: start a lane from a P1 brief (ADR-052)
//   crew show <lane> [<role>] [--json]  read a lane's recorded sessions (crew/show.mjs)
//   crew record-pr <lane> --pr <url>  record a hand-opened PR or repair a missing PR row (crew/record-pr.mjs)
//   crew finish <lane>           report a stopped or ready lane; record a proven dead run (crew/finish.mjs)
//   crew finish <lane> --return <file|->  resume a stopped or ready lane with guidance from a file or stdin (-)
//   crew finish <lane> --accept [--notes <file>]  publish a ready finish run
//   crew finish <lane> --rebase   rebase and update a done lane's open, conflicting PR
//   crew finish <lane> --abandon  end a stopped or ready lane unpublished
//   crew closeout <lane>         remove a quiet merged lane's worktree and branch, archive its lane directory (crew/closeout.mjs)
//   crew closeout <lane> --discard  archive a stopped lane with no PR or a CLOSED PR; delete only its local branch
//                                accepts an accepted lane after its PR closes; refuses OPEN or MERGED PRs
//                                both forms refuse live or uncertain ownership and report the checkpoint ref outcome
//                                discard saves and records a final checkpoint before forcing dirty removal
//                                discards a half-started lane with a journal and start locator but no spec
//                                a quiet lane without a journal can be discarded; unpushed tips are refused
//                                an absent worktree is skipped on retry; use crew finish for other finish records
//   crew lanes [--all] [--json]  list lean lanes from their journals (crew/lanes.mjs)
//   crew inbox [--all] [--json]  list what needs the operator, and running lanes that may be too big, here and on peers (crew/inbox.mjs)
//   crew inbox snooze <id> <duration>  hide an item on this machine for 30m, 2h or 1d, or until it changes
//   crew inbox unsnooze <id>     show a snoozed item again
//   crew ci-checks list | dismiss <id> | accept <id> [--command <text>] [--checkout <dir>]
//                                the CI steps recorded for a project; accept adds one as a local check (crew/ci-checks.mjs)
//   crew wait <lane> [<lane>…]   block until the first named lane is no longer running (crew/wait.mjs)
//   crew leftovers [--since YYYY-MM-DD]  list open points from archived merged lanes (crew/leftovers.mjs)
//   crew steps [--since <ISO date>] [--json]  count lane steps and repeat builder triggers (crew/steps.mjs)
//   crew viz                     serve the visualizer from the crew home
//   crew where                   print the crew home, its branch and its commit
//   crew update [--force]        fast-forward the crew home to origin/main and rebuild what changed
//
// The crew home is the checkout this file lives in, after symlinks resolve
// (~/.local/bin/crew -> ~/Dev/dev-team-stable/bin/crew.mjs), or CREW_HOME when set.
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function crewHome(env = process.env, self = fileURLToPath(import.meta.url)) {
  return env.CREW_HOME ? resolve(env.CREW_HOME) : dirname(dirname(realpathSync(self)))
}

const ENTRY = { onboard: 'crew/onboard.mjs', start: 'crew/start.mjs', show: 'crew/show.mjs', 'record-pr': 'crew/record-pr.mjs', closeout: 'crew/closeout.mjs', finish: 'crew/finish.mjs', pause: 'crew/pause.mjs', lanes: 'crew/lanes.mjs', inbox: 'crew/inbox.mjs', 'ci-checks': 'crew/ci-checks.mjs', wait: 'crew/wait.mjs', leftovers: 'crew/leftovers.mjs', steps: 'crew/steps.mjs' }
const MAX_BUFFER = 16 * 1024 * 1024
const GIT_TIMEOUT_MS = 300_000
const PGREP_TIMEOUT_MS = 10_000

function spawnFailure(error, timeout) {
  if (error.code === 'ENOBUFS') return `output exceeded ${MAX_BUFFER} bytes`
  if (error.code === 'ETIMEDOUT') return `timed out after ${timeout} ms`
  return error.message
}

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (result.error) throw result.error
  return result.status ?? 1
}

function git(home, args) {
  const result = spawnSync('git', ['-C', home, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER })
  if (result.error) throw new Error(`git ${args.join(' ')}: ${spawnFailure(result.error, GIT_TIMEOUT_MS)}`)
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${(result.stderr || '').trim()}`)
  return result.stdout.trim()
}

// Processes started from the home, other than this one and its parent shell:
// lanes, drivers, the daemon and the visualizer all carry the home path in argv.
// The launcher does not count, nor do `crew wait` and `crew inbox`: they only read, with their modules loaded.
const UNCOUNTED = Object.freeze(['bin/crew.mjs', ENTRY.wait, ENTRY.inbox])
function homeProcesses(home, self = [process.pid, process.ppid]) {
  // The paths below need each command line: procps prints only the name for -l, and on macOS -a means something else.
  const flags = process.platform === 'linux' ? '-af' : '-fl'
  const result = spawnSync('pgrep', [flags, `${home}/`], { encoding: 'utf8', timeout: PGREP_TIMEOUT_MS, maxBuffer: MAX_BUFFER })
  if (result.error) throw new Error(`pgrep ${flags} ${home}/: ${spawnFailure(result.error, PGREP_TIMEOUT_MS)}`)
  if (result.status === 1) return []
  if (result.status !== 0) throw new Error(`pgrep ${flags} ${home}/: ${(result.stderr || '').trim() || `exit status ${result.status}`}`)
  return (result.stdout || '').split('\n').filter(Boolean)
    .filter((line) => !self.includes(Number(line.split(' ')[0])))
    .filter((line) => !UNCOUNTED.some((path) => line.includes(`${home}/${path}`)))
}

function changedPaths(home, from, to) {
  if (from === to) return []
  return git(home, ['diff', '--name-only', `${from}..${to}`]).split('\n').filter(Boolean)
}

// What a fast-forward from..to obliges: npm ci when the lockfile moved or node_modules
// is absent, viz:build when the visualizer or its dependencies moved or dist is absent.
export function rebuildPlan(changed, { hasModules, hasDist }) {
  const lock = changed.includes('package-lock.json') || changed.includes('package.json')
  const install = lock || !hasModules
  const build = install || !hasDist || changed.some((path) => path.startsWith('visualizer/web/') || path.startsWith('visualizer/shared/'))
  return { install, build }
}

function where(home) {
  const head = git(home, ['log', '-1', '--format=%h %s'])
  const branch = git(home, ['rev-parse', '--abbrev-ref', 'HEAD'])
  process.stdout.write(`home    ${home}\nbranch  ${branch}\nhead    ${head}\n`)
  return 0
}

function update(home, args) {
  const force = args.includes('--force')
  const branch = git(home, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== 'stable') { process.stderr.write(`crew update: ${home} is on ${branch}, not stable — refusing\n`); return 1 }
  if (git(home, ['status', '--porcelain', '--untracked-files=no'])) { process.stderr.write(`crew update: ${home} has local changes — refusing\n`); return 1 }
  const busy = homeProcesses(home)
  if (busy.length && !force) {
    process.stderr.write(`crew update: ${busy.length} process(es) run from ${home}; updating would change code under them:\n${busy.map((l) => `  ${l}`).join('\n')}\nStop them, or pass --force.\n`)
    return 1
  }
  git(home, ['fetch', '--quiet', 'origin'])
  const from = git(home, ['rev-parse', 'HEAD'])
  git(home, ['merge', '--ff-only', '--quiet', 'origin/main'])
  const to = git(home, ['rev-parse', 'HEAD'])
  const plan = rebuildPlan(changedPaths(home, from, to), {
    hasModules: existsSync(join(home, 'node_modules')),
    hasDist: existsSync(join(home, 'visualizer', 'web', 'dist', 'index.html')),
  })
  process.stdout.write(from === to ? `crew update: already at ${to.slice(0, 8)}\n` : `crew update: ${from.slice(0, 8)}..${to.slice(0, 8)}\n`)
  if (plan.install && run('npm', ['ci', '--silent'], { cwd: home }) !== 0) return 1
  if (plan.build && run('npm', ['run', '-s', 'viz:build'], { cwd: home }) !== 0) return 1
  if (busy.length) process.stdout.write('crew update: --force used; restart the processes listed above to pick up the update\n')
  return 0
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const home = crewHome(env)
  const [verb, ...rest] = argv
  if (verb === 'where' || verb === 'update') {
    if (verb === 'where' ? rest.length !== 0 : !(rest.length === 0 || (rest.length === 1 && rest[0] === '--force'))) {
      process.stderr.write(`usage: crew ${verb}${verb === 'update' ? ' [--force]' : ''}\n`)
      return 2
    }
    try { return verb === 'where' ? where(home) : update(home, rest) } catch (error) {
      process.stderr.write(`crew ${verb}: ${error.message.replace(/\s*\n\s*/g, ' ')}\n`)
      return 1
    }
  }
  if (verb === 'viz') { const vizEnv = env.DEVTEAM_VIZ_CHECKOUT ? env : { ...env, DEVTEAM_VIZ_CHECKOUT: process.cwd() }; return run(process.execPath, ['--env-file-if-exists=.env.local', 'visualizer/server/server.mjs', ...rest], { cwd: home, env: vizEnv }) }
  const entry = Object.hasOwn(ENTRY, verb) ? ENTRY[verb] : null
  if (verb === 'steps') return (await import(pathToFileURL(join(home, entry)).href)).main(rest)
  // The inbox reads DEVTEAM_VIZ_REMOTES from the crew home, like viz; exported values win.
  // Passed only when present: node reports a missing file on stderr, and the inbox may be polled.
  const local = join(home, '.env.local')
  const envFile = verb === 'inbox' && existsSync(local) ? [`--env-file-if-exists=${local}`] : []
  if (entry) return run(process.execPath, [...envFile, join(home, entry), ...rest])
  process.stderr.write(`crew: unknown verb ${JSON.stringify(verb ?? '')}; expected onboard, start, show, record-pr, closeout, finish, pause, lanes, inbox, ci-checks, wait, leftovers, steps, viz, where or update\n`)
  return 2
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
