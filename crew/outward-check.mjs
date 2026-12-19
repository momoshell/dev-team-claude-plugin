import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validOutwardReport } from './protocols.mjs'
import { describeError, validOid, within } from './lane-core.mjs'
import { baseWorktree, entryTestCommand, matchedIndex, nodeTestCommand, nodeTitleHits, proofConfig, PROOF_TIMEOUT_DEFAULT_MS, readJUnitReport, safePath, splitCommand, testEvents, testState, titleHits } from './proof.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const missed = (reason) => ({ state: null, reason })
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'"
const gitArgs = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null']
const copy = { mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true }
const failed = (run) => run?.status !== 'green'

// A new finish pass checks a new tree. Keep the original repro evidence, not its rerun.
export function withoutOutwardReruns(report) {
  if (!report?.checks?.some(({ repro }) => repro?.rerun)) return report
  return { ...report, checks: report.checks.map((check) => {
    if (!check.repro?.rerun) return check
    const { rerun: _, ...repro } = check.repro
    return { ...check, repro }
  }) }
}

export function foldOutwardChecks(report, id, update, rerun = false) {
  const { outwardId, checks } = update ?? {}
  if (typeof id !== 'string' || id !== outwardId || !report?.items || Boolean(report.checks) !== rerun) return null
  const next = { ...report, checks }
  if (!validOutwardReport(next)) return null
  if (!rerun) return checks.some(({ repro }) => repro?.rerun) ? null : next
  return checks.every((check, i) => {
    const before = report.checks[i]
    if (!check.repro?.rerun) return isDeepStrictEqual(check, before)
    if (before.repro?.rerun) return false
    const { rerun: _, ...repro } = check.repro
    return isDeepStrictEqual({ ...check, repro }, before)
  }) ? next : null
}

const sameIdentity = (a, b) => b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function fileDigest(path, file, stat, digests) {
  const cached = digests.get(file)
  if (cached && sameIdentity(cached, stat)) return cached.digest
  digests.delete(file)
  const fd = openSync(path, 'r')
  try {
    let stable = false
    try { stable = sameIdentity(stat, fstatSync(fd, { bigint: true })) } catch { /* Use only this pass. */ }
    const digest = hash(readFileSync(fd))
    if (stable) try {
      if (sameIdentity(stat, fstatSync(fd, { bigint: true })) && sameIdentity(stat, lstatSync(path, { bigint: true }))) {
        const { dev, ino, size, mtimeNs, ctimeNs } = stat
        digests.set(file, { dev, ino, size, mtimeNs, ctimeNs, digest })
      }
    } catch { /* Use only this pass. */ }
    return digest
  } finally { closeSync(fd) }
}

// Include ignored inputs as well as tracked files. Never traverse a symlink.
function filesIn(root, digests) {
  const files = new Map()
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      if (!prefix && name === '.git') continue
      const path = join(dir, name), file = prefix + name, stat = lstatSync(path, { bigint: true })
      const mode = stat.mode & 0o777n
      if (stat.isFile()) {
        files.set(file, `file:${mode}:${fileDigest(path, file, stat, digests)}`)
        continue
      }
      digests.delete(file)
      if (stat.isDirectory()) {
        files.set(file, `dir:${mode}`)
        walk(path, `${file}/`)
      } else files.set(file, stat.isSymbolicLink() ? `link:${readlinkSync(path)}` : `special:${stat.mode}`)
    }
  }
  walk(root, '')
  for (const file of digests.keys()) if (!files.has(file)) digests.delete(file)
  return files
}

export function outwardCheckTree({ cwd, taskDir, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS, runCommand, runTest = runCommand, onUnmeasuredTest, disposeCommand, onWorktreeSetup, ...policy }) {
  const config = proofConfig(policy), { entries, projectDir } = config
  const digests = new Map()
  let tree, root, tmp, taskRoot, laneRoot, gitFile, baseline, snapshot, checked, parent, unavailable
  const git = (dir, args, run = runCommand) => run({ cwd: dir, command: 'git', args: [...gitArgs, ...args], timeoutMs })
  const oid = async (dir, args, run) => {
    const result = await git(dir, args, run)
    if (result?.cleanup === 'unproven') {
      tree?.retire()
      unavailable = { reason: 'cleanup-unproven' }
    }
    const value = typeof result?.stdout === 'string' ? result.stdout.trim() : null
    if (keep() || unavailable || failed(result) || !validOid(value)) {
      const reason = failed(result) ? result?.reason : 'invalid-object-id'
      throw Object.assign(new Error('scratch Git state unmeasured'), { reason, code: result?.code })
    }
    return value
  }
  const guardedRoot = () => {
    try {
      return realpathSync(root) === root && safePath(root, '.git', true) && hash(readFileSync(join(root, '.git'))) === gitFile
    } catch { return false }
  }
  const gitState = async () => {
    if (!guardedRoot()) throw new Error('scratch checkout changed')
    const head = await oid(root, ['rev-parse', 'HEAD'], tree.run)
    const index = await oid(root, ['write-tree'], tree.run)
    return { head, index }
  }
  const state = async () => ({ ...await gitState(), files: filesIn(root, digests) })
  const ignoredPaths = async () => {
    const result = await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], tree.run)
    const output = result?.stdout
    return !failed(result) && typeof output === 'string' && (output === '' || output.endsWith('\0')) ? output.split('\0').filter(Boolean) : null
  }
  const sameGit = (a, b) => a.head === b.head && a.index === b.index
  const differences = (current) => ({
    added: [...current.files.keys()].filter((path) => !baseline.files.has(path)),
    changed: [...baseline.files.keys()].filter((path) => baseline.files.get(path) !== current.files.get(path)),
  })
  const keep = () => tree?.keep === true
  const setupFailure = (phase, result) => {
    if (keep()) return { reason: 'cleanup-unproven' }
    const { code, reason } = result ?? {}
    const cause = [reason, code].find((value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(value))
      ?? (Number.isSafeInteger(code) && code > 0 ? `exit ${code}` : null)
    return { reason: 'setup-failed', detail: cause ? `${phase}: ${cause}` : phase }
  }

  async function prepare(checkedTree, buildBase, rerun) {
    // The builder may have tried the repro in scratch. Never rerun on those files.
    const same = checked === checkedTree && parent === buildBase
    if (checked && (rerun || !same)) await restore()
    if (keep()) return { reason: 'cleanup-unproven' }
    if (unavailable) return unavailable
    if (same) return null
    let phase = 'git commit-tree'
    try {
      if (config.status) return unavailable = setupFailure('proof config', config)
      const commit = await oid(cwd, ['-c', 'user.name=crew', '-c', 'user.email=crew@localhost', 'commit-tree', checkedTree, '-p', buildBase, '--no-gpg-sign', '-m', 'crew outward check'])
      if (!tree) {
        phase = 'read lane and task roots'
        laneRoot = realpathSync(cwd)
        taskRoot = realpathSync(taskDir)
        if (taskRoot === laneRoot || within(laneRoot, taskRoot)) return unavailable = { reason: 'unsafe-path' }
        phase = 'git worktree add'
        tree = baseWorktree({ cwd, base: commit, timeoutMs, runCommand, disposeCommand, onWorktreeSetup, config, canonical: true, probeAdd: true })
        const ready = await tree.ready
        root = ready.root
        if (!root || keep()) return unavailable = setupFailure(phase, ready)
        phase = 'read scratch checkout guard'
        if (realpathSync(root) !== root || !safePath(root, '.git', true) || root === laneRoot || within(laneRoot, root) || within(root, laneRoot) || within(root, taskRoot)) return unavailable = { reason: 'unsafe-path' }
        tmp = realpathSync(ready.tmp)
        gitFile = hash(readFileSync(join(root, '.git')))
        phase = 'worktree setup'
        const setup = await tree.setup()
        if (setup || keep()) return unavailable = setupFailure(phase, { reason: setup?.setupReason })
      } else {
        if (!guardedRoot()) return unavailable = setupFailure('scratch checkout guard changed')
        phase = 'git checkout'
        const checkout = await git(root, ['checkout', '--quiet', '--detach', commit], tree.run)
        if (failed(checkout) || keep()) return unavailable = setupFailure(phase, checkout)
      }
      phase = 'read scratch state'
      baseline = await state()
      if (keep() || baseline.head !== commit) return unavailable = setupFailure('scratch HEAD differs from prepared commit')
      if (baseline.index !== checkedTree) return unavailable = setupFailure('scratch index differs from checked tree')
      phase = 'read scratch ignored paths'
      baseline.ignored = await ignoredPaths()
      if (keep()) return unavailable = { reason: 'cleanup-unproven' }
      // Save setup products once per checked snapshot so a rejected turn cannot damage the next turn's inputs.
      phase = 'snapshot scratch inputs'
      snapshot ??= join(tmp, 'inputs')
      rmSync(snapshot, { recursive: true, force: true })
      cpSync(root, snapshot, { ...copy, recursive: true, filter: (src) => src !== join(root, '.git') })
      checked = checkedTree
      parent = buildBase
      return null
    } catch (error) { return unavailable ??= setupFailure(phase, error) }
  }

  async function restore() {
    if (keep() || unavailable) return
    try {
      const current = await state()
      if (keep()) return
      const { added, changed } = differences(current)
      for (const file of added.reverse()) rmSync(join(root, file), { recursive: true, force: true })
      for (const file of changed) {
        const dest = join(root, file), saved = baseline.files.get(file)
        const mode = saved.startsWith('dir:') ? Number(saved.slice(4)) : null
        if (mode !== null && current.files.get(file)?.startsWith('dir:')) { chmodSync(dest, mode); continue }
        rmSync(dest, { recursive: true, force: true })
        if (mode !== null) mkdirSync(dest, { mode })
        else cpSync(join(snapshot, file), dest, copy)
      }
      // --no-deref never resets a branch, even if the checker attached HEAD.
      if (current.head !== baseline.head && failed(await git(root, ['update-ref', '--no-deref', 'HEAD', baseline.head], tree.run))) throw new Error('scratch HEAD restore failed')
      if (current.index !== baseline.index && failed(await git(root, ['read-tree', baseline.index], tree.run))) throw new Error('scratch index restore failed')
      const restored = await state(), diff = differences(restored)
      if (!sameGit(restored, baseline) || diff.added.length || diff.changed.length) throw new Error('scratch restore did not match')
    } catch { unavailable = { reason: keep() ? 'cleanup-unproven' : 'unsafe-path' } }
  }

  function artifactBytes(repro) {
    const path = join(taskRoot, repro.artifact)
    if (realpathSync(taskDir) !== taskRoot || !safePath(taskRoot, repro.artifact, true) || lstatSync(path).nlink !== 1) throw new Error('unsafe artifact')
    const bytes = readFileSync(path)
    if (hash(bytes) !== repro.sha256) throw new Error('artifact changed')
    return bytes
  }

  async function execute(repro) {
    const entry = entries[matchedIndex(repro.file, entries)]
    if (!entry && !/\.[cm]?js$/.test(repro.file)) return missed('unsupported-runner')
    let bytes
    try { bytes = artifactBytes(repro) } catch { return missed('artifact-failed') }
    const dest = join(root, repro.file)
    const safeTarget = () => guardedRoot() && safePath(root, repro.file, false) && !lstatSync(dest, { throwIfNoEntry: false })
    const runSetup = async (phase, line) => {
      try {
        const [command, ...args] = splitCommand(line, projectDir)
        const result = await tree.run({ cwd: root, command, args, timeoutMs })
        if (failed(result) || keep()) return { state: null, ...setupFailure(phase, result) }
      } catch (error) { return { state: null, ...setupFailure(phase, error) } }
    }
    let testInput, testRun, testReason
    const runRepro = async (input) => {
      testInput = input
      try { return testRun = await tree.run(input, runTest) } catch (error) {
        testRun = { status: 'unmeasured', reason: 'runner-threw', error: describeError(error) }
        throw error
      }
    }
    const measure = async () => {
      if (!safeTarget()) return missed('unsafe-path')
      const buildFailure = entry?.build && await runSetup('repro build', entry.build)
      if (buildFailure) return buildFailure
      if (!safeTarget()) return missed('unsafe-path')
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes, { flag: 'wx' })
      const failedSetup = entry?.setup && await runSetup('repro setup', entry.setup)
      if (failedSetup) return failedSetup
      if (keep()) return missed('cleanup-unproven')
      if (!guardedRoot() || !safePath(root, repro.file, true) || lstatSync(dest).nlink !== 1 || hash(readFileSync(dest)) !== repro.sha256) return missed('artifact-failed')
      let result, hits
      if (entry) {
        const reports = mkdtempSync(join(tmp, 'reports-')), report = join(reports, 'repro.xml')
        const [command, ...args] = entryTestCommand(entry, repro, report, projectDir)
        result = await runRepro({ cwd: root, command, args, timeoutMs })
        if (keep()) return missed('cleanup-unproven')
        const events = realpathSync(reports) === reports && safePath(reports, 'repro.xml', true) ? readJUnitReport(report).events : null
        if (!events && ['green', 'red'].includes(result?.status)) return missed('no-report')
        hits = titleHits(events, repro.title)
      } else {
        result = await testEvents({ cwd: root, files: [repro.file], timeoutMs }, { runSuite: runRepro })
        if (keep()) return missed('cleanup-unproven')
        hits = nodeTitleHits(result.events, root, repro)
      }
      if (!['green', 'red'].includes(result?.status)) return missed('runner-failed')
      const namedTest = testState(hits)
      testReason = namedTest.reason
      return namedTest.state ? namedTest : missed('named-test-unmeasured')
    }
    const measurement = await measure().catch(() => missed(keep() ? 'cleanup-unproven' : 'runner-failed'))
    if (testInput && measurement.state === null) await onUnmeasuredTest?.(testInput, testRun, measurement.reason, testReason)
    return measurement
  }

  return {
    prepare, keep, restore, retire: () => tree.retire(),
    get cwd() { return root },
    runner: () => JSON.stringify({ proof: entries, projectDir, instructions: 'Run from the checkout root. Choose a new test file for the first matching proof entry. Run build before adding the file, then setup and run, if configured. Split each command on whitespace before substituting {file}, {title}, {stem}, {report} (a fresh JUnit file outside the checkout), and {projectDir}. For an unmatched .js, .cjs or .mjs file use node --test -- <file>. Other than the new test file, only Git-ignored build output may change.' }),
    async confirm(details, turnId) {
      let check = details, repro
      if (details.verdict === 'reproduced') try {
        const current = await state(), { added, changed } = differences(current)
        current.ignored = await ignoredPaths()
        if (!baseline.ignored || !current.ignored || keep()) throw new Error('scratch ignored paths unmeasured')
        // A directory summary only describes the paths present when Git listed it.
        const ignoredIn = (path, { files, ignored }) => files.has(path) && ignored.some((entry) =>
          entry.endsWith('/') ? path === entry.slice(0, -1) || path.startsWith(entry) : path === entry)
        const unignored = (path) => !ignoredIn(path, baseline) && !ignoredIn(path, current)
        const file = details.file
        if (!sameGit(current, baseline) || !added.includes(file) || changed.some(unignored)
          || added.some((path) => path !== file && !current.files.get(path).startsWith('dir:') && unignored(path))) {
          check = { verdict: 'unverified', reason: 'extra-changes', evidence: details.evidence }
        } else {
          if (!safePath(root, file, true) || lstatSync(join(root, file)).nlink !== 1) check = { verdict: 'unverified', reason: 'unsafe-path', evidence: details.evidence }
          else {
            const { verdict, evidence, ...test } = details
            const artifact = `outward-repro-${turnId.split('.').at(-1)}.bin`, bytes = readFileSync(join(root, file))
            const sha256 = hash(bytes)
            try {
              if (taskRoot !== realpathSync(taskDir) || !safePath(taskRoot, artifact, false)) throw new Error('unsafe task artifact')
              writeFileSync(join(taskRoot, artifact), bytes, { flag: 'wx' })
              repro = { ...test, artifact, sha256 }
            } catch { check = { verdict: 'unverified', reason: 'artifact-failed', evidence } }
            if (repro) {
              await restore()
              const initial = keep() ? missed('cleanup-unproven') : unavailable ? { state: null, ...unavailable } : await execute(repro)
              check = { verdict: initial.state === 'red' ? 'reproduced' : 'unverified', evidence, repro: { ...repro, initial },
                ...(initial.state === 'red' ? {} : { reason: initial.state === 'green' ? 'test-passed' : initial.reason }),
                ...(initial.detail ? { detail: initial.detail } : {}) }
            }
          }
        }
      } catch { check = { verdict: 'unverified', reason: keep() ? 'cleanup-unproven' : 'unsafe-path', ...(details.evidence ? { evidence: details.evidence } : {}) } }
      await restore()
      // A runner with live descendants cannot confirm a red, even if it wrote a report first.
      if (keep() && check.reason !== 'cleanup-unproven') {
        return { verdict: 'unverified', reason: 'cleanup-unproven', ...(check.evidence ? { evidence: check.evidence } : {}),
          ...(check.repro ? { repro: { ...check.repro, initial: missed('cleanup-unproven') } } : {}) }
      }
      return check
    },
    async rerun(repro) {
      const result = keep() ? missed('cleanup-unproven') : unavailable ? { state: null, ...unavailable } : await execute(repro)
      await restore()
      return keep() ? missed('cleanup-unproven') : result
    },
    feedback(repro) {
      const entry = entries[matchedIndex(repro.file, entries)]
      // The fix turn may use the prepared checkout only while it is safe to reuse. A runner command
      // can also be used in another disposable checkout, never in the lane or a retired checkout.
      const banned = [laneRoot ?? realpathSync(cwd), ...(root && (keep() || unavailable) ? [root] : [])].map((dir) => `${quote(dir)}|${quote(dir)}/*`).join('|')
      const artifact = join(taskRoot ?? realpathSync(taskDir), repro.artifact), file = `./${repro.file}`
      const place = `test ! -e ${quote(file)} && test ! -L ${quote(file)} && mkdir -p ${quote(dirname(file))} && cp ${quote(artifact)} ${quote(file)}`
      const runnerCommand = (argv) => argv.map((arg) => arg.split(reportArg).map(quote).join('"$CREW_REPRO_REPORT"')).join(' ')
      // A configured runner gets a fresh report path outside the temporary test's directory.
      const reportArg = '${CREW_REPRO_REPORT}'
      const args = entry ? entryTestCommand(entry, repro, reportArg, projectDir) : nodeTestCommand([repro.file])
      const command = `case "$(pwd -P)" in ${banned}) exit 1;; esac; `
        + (entry ? 'crew_report_dir=$(mktemp -d) && CREW_REPRO_REPORT="$crew_report_dir/repro.xml" && ' : '')
        + [entry?.build && runnerCommand(splitCommand(entry.build, projectDir)), place,
          entry?.setup && runnerCommand(splitCommand(entry.setup, projectDir)), runnerCommand(args)].filter(Boolean).join(' && ')
      return { artifact, file: repro.file, title: repro.title, input: repro.input, writer: repro.writer, checkout: keep() || unavailable ? null : root ?? null, command: `( ${command} )` }
    },
    async dispose() { digests.clear(); return tree?.dispose() },
  }
}
