// crew ci-checks list | dismiss <id> | accept <id> [--command <text>] [--checkout <dir>] — the failed CI steps
// crew recorded for this project (#2933). The recorded command text comes from a CI log, which a pull request
// can influence: it is never run or stored as a check before the operator reads it and says yes.
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { gitRepoEnv } from './checkpoint.mjs'
import { runSuite } from './checks.mjs'
import { acceptedSteps, checkEntry, checkScript, learnedSteps, projectName, readLearning, replaceFile, updateLearning, withClaim } from './ci-learning.mjs'
import { GIT_STATUS_ARGS, UNSAFE_SCRIPT_CHAR } from './lane-core.mjs'
import { addFastCheck, readRegular, requireOnboarded, resolveProjectDir } from './onboard.mjs'
import { baseWorktree } from './proof.mjs'
import { readLaneSettings } from './start.mjs'

const USAGE = 'usage: crew ci-checks list | dismiss <id> | accept <id> [--command <text>] [--checkout <dir>]\n'
// The default deadline of a fast check in the loop.
const CHECK_TIMEOUT_MS = 120_000
// For printing: nothing from a log or a command reaches the terminal as a control.
const shown = (value) => String(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => `\\u{${char.codePointAt(0).toString(16)}}`)

const unread = (step) => step.testsUnknown ? ` (failing tests unknown in ${step.testsUnknown}: log not read)` : ''

function describeStep(step, fastChecks) {
  const status = step.decision ? `${step.decision}; failed in ${step.since} lane(s) since` : step.suggested ? 'suggested' : 'recorded'
  const masked = step.command?.includes('***') ? ' (holds a masked secret (***); give one without it with --command)' : ''
  const command = step.command === null ? `not recorded (${step.commandReason}); give it with --command` : step.command
  const script = step.decision === 'accepted' ? checkScript(step.id, acceptedSteps(fastChecks).get(step.id)) : null
  return [
    `${step.id}  ${shown(`${step.workflow} / ${step.job} / ${step.step}`)}`,
    `  ${status}; failed in ${step.lanes} lane(s)${unread(step)}; CI time ${step.seconds === null ? `unknown (${step.secondsReason})` : `${step.seconds}s`}`,
    script ? `  check: ${checkEntry(script)}` : `  command: ${shown(command)}${masked}`,
  ].join('\n')
}

// One line from stdin, read after the preview. Anything but yes is no.
function confirm(input, output) {
  output.write('Run it in a scratch checkout and add it if green? [y/N] ')
  return new Promise((done) => {
    const reader = createInterface({ input })
    reader.once('line', (line) => { done(/^y(es)?$/i.test(line.trim())); reader.close() })
    reader.once('close', () => done(false))
  })
}

// Green only when the command passed in a checkout of `head`, left it as it was and that checkout is gone again.
async function validate({ checkout, head, script, project, projectDir }) {
  const tree = baseWorktree({ cwd: checkout, base: head, timeoutMs: CHECK_TIMEOUT_MS, runCommand: runSuite, canonical: true, probeAdd: true,
    config: { worktreeSetup: project.worktreeSetup, projectDir } })
  let failure = null, seconds = null
  try {
    const ready = await tree.ready
    if (!ready.root) return { failure: `the scratch checkout could not be made: ${ready.reason}`, seconds }
    const setup = await tree.setup()
    if (setup) failure = `worktreeSetup did not pass: ${setup.setupReason}`
    else {
      // Beside the checkout, not in it: the command sees a clean tree.
      const path = join(ready.tmp, 'ci-check.sh')
      writeFileSync(path, script, { flag: 'wx' })
      // The loop reads status and HEAD after a fast check: what a command writes would become part of a lane.
      // shortcut: ignored files are not seen, nor a rewrite (worktree or index) of a file `worktreeSetup` had already
      // left changed that keeps its status; compare tree snapshots if that matters.
      const state = async () => {
        const reads = []
        for (const args of [['rev-parse', 'HEAD'], GIT_STATUS_ARGS]) {
          const read = await tree.run({ cwd: ready.root, command: 'git', args: [...args], timeoutMs: CHECK_TIMEOUT_MS })
          if (read.status !== 'green') throw new Error(`cannot read the scratch checkout: ${read.reason}`)
          reads.push(read.stdout)
        }
        return reads
      }
      const [head0, status0] = await state()
      // The operator approved a run at `head`: a setup that left another commit checked out proves nothing about it.
      if (head0.trim() !== head) return { failure: `worktreeSetup moved HEAD off ${head}, so the command was not run`, seconds }
      const started = Date.now()
      const result = await tree.run({ cwd: ready.root, command: 'bash', args: [path], timeoutMs: project.fastChecksTimeoutMs ?? CHECK_TIMEOUT_MS })
      seconds = (Date.now() - started) / 1000
      if (result.status !== 'green') {
        const tail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd().split('\n').slice(-20).map(shown).join('\n')
        failure = `the command did not pass: ${result.reason}${result.code ? ` (exit ${result.code})` : ''}${tail ? `\n${tail}` : ''}`
      } else {
        const [head1, status1] = await state()
        // The bytes decide. The list only says what differs, and can be empty when setup's leftovers were removed.
        const entries = (status) => status.split('\0').filter(Boolean)
        const before = entries(status0), after = entries(status1)
        const differs = [...after.filter((entry) => !before.includes(entry)), ...before.filter((entry) => !after.includes(entry)).map((entry) => `gone: ${entry}`)]
        const changed = [...(head1 === head0 ? [] : ['HEAD moved']), ...(status1 === status0 ? [] : differs.length ? differs.slice(0, 20) : ['git status changed'])]
        if (changed.length) failure = `the command changed the scratch checkout, so in a lane it would change the lane's files or HEAD: ${changed.map(shown).join(', ')}`
      }
    }
  } catch (error) { failure = shown(error.message) } finally {
    const cleanup = await tree.dispose()
    if (cleanup) failure ??= `the scratch checkout could not be removed: ${shown(cleanup.kept)}`
  }
  return { failure, seconds }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const refuse = (why) => { stderr.write(`crew ci-checks: ${why}\n`); return 1 }
  // Every command this verb starts inherits the environment: none may point Git at a repository other than the checkout.
  const env = gitRepoEnv()
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key]
  const flags = {}, words = []
  let bad = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag.startsWith('-')) words.push(flag)
    else if (['--checkout', '--command'].includes(flag) && argv[i + 1] !== undefined && flags[flag] === undefined) flags[flag] = argv[++i]
    else bad = true
  }
  const [verb, id] = words
  const arity = { list: 1, dismiss: 2, accept: 2 }
  if (bad || !Object.hasOwn(arity, verb) || words.length !== arity[verb] || (flags['--command'] !== undefined && verb !== 'accept')) {
    stderr.write(USAGE)
    return 2
  }
  try {
    let checkout = flags['--checkout'] && resolve(flags['--checkout'])
    if (!checkout) {
      const git = await runSuite({ cwd: process.cwd(), command: 'git', args: ['rev-parse', '--show-toplevel'] })
      if (git.status !== 'green') return refuse('not inside a git checkout; pass --checkout <dir>')
      checkout = git.stdout.trim()
    }
    const crewRoot = resolve(deps.crewRoot ?? join(homedir(), '.crew'))
    const projectDir = resolveProjectDir(checkout, crewRoot)
    // One read: the bytes that were validated are the bytes `addFastCheck` expects to replace.
    let text
    const project = requireOnboarded(projectDir, (path, encoding) => (text = readRegular(path, encoding)))
    const name = projectName(projectDir)
    const steps = learnedSteps(name, readLearning(projectDir), project.fastChecks)
    if (verb === 'list') {
      stdout.write(`${steps.length ? steps.map((step) => describeStep(step, project.fastChecks)).join('\n') : `no CI step is recorded for ${name}`}\n`)
      if (project.suiteGate !== 'ci') stdout.write('Crew records CI failures only for a project with suiteGate "ci".\n')
      // The personal override `crew start` applies.
      else if (readLaneSettings({ crewRoot, readFileSync }, project).suiteGate !== 'ci') stdout.write(`${join(crewRoot, 'settings.json')} sets suiteGate "lane", so lanes started on this machine record nothing.\n`)
      return 0
    }
    const step = steps.find((entry) => entry.id === id)
    if (!step) return refuse(`no recorded step ${shown(id)} for ${name}; run crew ci-checks list`)
    if (step.decision === 'accepted') return refuse(`${id} is already accepted`)
    if (verb === 'dismiss') {
      updateLearning(projectDir, (record) => { record.dismissed[id] = Date.now() })
      stdout.write(`dismissed ${id}; it will not be suggested again\n`)
      return 0
    }

    const command = flags['--command'] ?? step.command
    if (command === null) return refuse(`no command was recorded (${step.commandReason}); give it with --command`)
    if (!command.trim()) return refuse('the command is empty')
    if (command.includes('***')) return refuse('the command holds a masked secret (***); give one without it with --command')
    if (UNSAFE_SCRIPT_CHAR.test(command)) return refuse(`the command holds control characters; give it with --command: ${shown(command)}`)
    const head = await runSuite({ cwd: checkout, command: 'git', args: ['rev-parse', 'HEAD'] })
    if (head.status !== 'green') return refuse('cannot read the checkout HEAD')

    // These bytes are shown, run and installed. `-e` and `pipefail` stop a failed line from passing.
    // A red check's output names its step first. The names come from CI, so they are quoted for the shell.
    const label = `CI step: ${step.workflow} / ${step.job} / ${step.step}`.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replaceAll("'", "'\\''")
    const script = `set -eo pipefail\nprintf '%s\\n' '${label}'\n${command}\n`
    stdout.write(`${shown(`${step.workflow} / ${step.job} / ${step.step}`)}\nThe script, exactly:\n${script.slice(0, -1).split('\n').map((line) => `  | ${line.split('\t').map(shown).join('\t')}`).join('\n')}\nIt runs as \`bash <script>\` at HEAD ${head.stdout.trim()}.\nLanes run it on uncommitted changes: a step that compares with git (for example git diff --exit-code) needs a --command that does not.\n`)
    const confirmed = await confirm(deps.stdin ?? process.stdin, stdout)
    stdout.write('\n')
    if (!confirmed) return refuse('not confirmed; nothing was run or changed')

    const { failure, seconds } = await validate({ checkout, head: head.stdout.trim(), script, project, projectDir })
    const took = seconds === null ? 'the command time is unavailable: it did not run' : `the command took ${seconds.toFixed(1)}s`
    if (failure) return refuse(`${failure}\n${took}; nothing was changed`)

    const file = checkScript(id, Date.now())
    try {
      withClaim(projectDir, () => {
        if (learnedSteps(name, readLearning(projectDir), project.fastChecks).find((entry) => entry.id === id)?.decision !== step.decision) throw new Error(`${id} was decided while the check ran`)
        replaceFile(projectDir, file, script)
        // The record goes last: a script with no entry never runs.
        try { addFastCheck(projectDir, text, checkEntry(file)) } catch (error) {
          rmSync(join(projectDir, file), { force: true })
          throw error
        }
      })
    } catch (error) { return refuse(`${shown(error.message)}\n${took}; nothing was changed`) }
    stdout.write(`green; ${took}\nadded to fastChecks: ${checkEntry(file)}\nLanes started from now on run it.\n`)
    return 0
  } catch (error) { return refuse(shown(error.message)) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main()
