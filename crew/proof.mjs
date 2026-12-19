// Red on the old source and green on the build shows that a test depends on the change.
// If the old source writes no report, a new package or opted-in new test file can prove on green alone; neither is a kill proof.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path'
import { literalRelative, runSuite } from './checks.mjs'
import { addSleepCredit } from './host-sleep.mjs'
import { HEX_OID, worktreeRegistered } from './lane-core.mjs'

export function testState(events) {
  const hits = events ?? []
  if (hits.length === 0) return { state: null, reason: 'missing' }
  if (hits.length > 1) return { state: null, reason: 'ambiguous' }
  const [e] = hits
  if (e.skip) return { state: null, reason: 'skipped' }
  if (e.todo) return { state: null, reason: 'todo' }
  if (e.type === 'test:pass') return { state: 'green', reason: null }
  if (e.type === 'test:fail' && e.failureType === 'testCodeFailure') return { state: 'red', reason: null }
  return { state: null, reason: e.failureType === 'hookFailed' ? 'hook-failed' : e.failureType === 'cancelledByParent' ? 'cancelled' : 'not-body-failure' }
}

const xmlChar = (code) => code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)

// ADR-058: projects declare runners that emit JUnit testcase outcomes.
export function junitEvents(xml) {
  if (typeof xml !== 'string') return null
  if (xml.startsWith('\uFEFF')) xml = xml.slice(1)
  // Validate nesting before extracting outcomes; a truncated report must never prove green.
  // This deliberately rejects DTDs rather than resolving external entities.
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/[A-Za-z_:][\w:.-]*\s*>|<[A-Za-z_:][\w:.-]*(?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>/gy
  const validEntities = (text) => !/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(text) && [...text.matchAll(/&#(x[\da-fA-F]+|\d+);/g)].every(([, n]) => {
    const code = n[0] === 'x' ? parseInt(n.slice(1), 16) : Number(n)
    return xmlChar(code)
  })
  for (const char of xml) if (!xmlChar(char.codePointAt(0))) return null
  const stack = [], tags = []
  let pos = 0, roots = 0
  while (pos < xml.length) {
    const next = xml.indexOf('<', pos), text = xml.slice(pos, next < 0 ? xml.length : next)
    if ((!stack.length && text.trim()) || !validEntities(text) || text.includes(']]>')) return null
    if (next < 0) break
    token.lastIndex = next
    const match = token.exec(xml)
    if (!match) return null
    const tag = match[0]
    tags.push(tag)
    if (tag.startsWith('<![CDATA[')) { if (!stack.length) return null }
    else if (tag.startsWith('<!--')) { if (tag.slice(4, -3).includes('--')) return null }
    else if (tag.startsWith('<?')) {
      if (!/^<\?[A-Za-z_:][\w:.-]*(?:\s[\s\S]*?)?\?>$/.test(tag) || (/^<\?xml(?:\s|\?>)/i.test(tag) && (next !== 0 || !/^<\?xml\s+version\s*=\s*(['"])1\.[01]\1(?:\s+encoding\s*=\s*(['"])[A-Za-z][\w.-]*\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*\?>$/.test(tag)))) return null
    } else {
      const name = tag.match(/^<\/?([A-Za-z_:][\w:.-]*)/)[1]
      if (tag.startsWith('</')) { if (stack.pop() !== name) return null }
      else {
        const attr = /\s+([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy, names = new Set()
        attr.lastIndex = name.length + 1
        let a
        while ((a = attr.exec(tag))) {
          if (names.has(a[1]) || !validEntities(a[2] ?? a[3])) return null
          names.add(a[1])
        }
        if (!stack.length && ++roots > 1) return null
        if (!tag.endsWith('/>')) stack.push(name)
      }
    }
    pos = token.lastIndex
  }
  if (stack.length || roots !== 1) return null
  xml = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  if (!/<testsuites?[\s>\/]/.test(xml)) return null
  const decode = (value) => value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (code[0] !== '#') return named[code] ?? entity
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
    return n <= 0x10ffff ? String.fromCodePoint(n) : entity
  })
  return tags.flatMap((tag, i) => {
    if (!/^<testcase(?:\s|\/?>)/.test(tag)) return []
    const attrs = Object.create(null), attr = /\s+([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy
    attr.lastIndex = '<testcase'.length
    let match
    while ((match = attr.exec(tag))) attrs[match[1]] = decode(match[2] ?? match[3])
    const body = []
    if (!tag.endsWith('/>')) {
      let depth = 1
      for (let j = i + 1; j < tags.length; j++) {
        const next = tags[j]
        if (/^<testcase(?:\s|\/?>)/.test(next) && !next.endsWith('/>')) depth++
        if (/^<\/testcase\s*>$/.test(next) && --depth === 0) break
        body.push(next)
      }
    }
    const find = (name) => body.find((part) => new RegExp(`^<${name}(?:\\s|/?>)`).test(part))
    const event = { name: attrs.name ?? '', classname: attrs.classname ?? '' }
    if (find('skipped')) return [{ ...event, skip: true }]
    const error = find('error'), failed = error ?? find('failure')
    if (!failed) return [{ ...event, type: 'test:pass' }]
    attr.lastIndex = error ? '<error'.length : '<failure'.length
    let failureType = error ? 'error' : 'testCodeFailure'
    while ((match = attr.exec(failed))) {
      if (match[1] !== 'type') continue
      const type = decode(match[2] ?? match[3])
      if (type === 'hookFailed' || type === 'cancelledByParent') failureType = type
      break
    }
    return [{ ...event, type: 'test:fail', failureType }]
  })
}

export function readJUnitReport(report) {
  let bytes, xml, events
  try { bytes = readFileSync(report); xml = bytes.toString('utf8'); events = junitEvents(xml) } catch {}
  return { bytes, xml, events }
}

const eventTitles = ({ name, classname }) => classname ? [name, `${classname}.${name}`, `${classname}::${name}`] : [name]
export const titleHits = (events, title) => events?.filter((event) => eventTitles(event).includes(title))

function nearestTitle(candidates, title) {
  let best, bestSuffix = -1, bestDistance = Infinity
  for (const candidate of candidates) {
    let suffix = 0
    while (suffix < title.length && suffix < candidate.length && title[title.length - 1 - suffix] === candidate[candidate.length - 1 - suffix]) suffix++
    let distances = Array.from({ length: title.length + 1 }, (_, i) => i)
    for (let i = 0; i < candidate.length; i++) {
      const next = [i + 1]
      for (let j = 0; j < title.length; j++) next.push(Math.min(next[j] + 1, distances[j + 1] + 1, distances[j] + (candidate[i] === title[j] ? 0 : 1)))
      distances = next
    }
    const distance = distances[title.length]
    if (suffix > bestSuffix || (suffix === bestSuffix && distance < bestDistance)) {
      best = candidate; bestSuffix = suffix; bestDistance = distance
    }
  }
  return best === undefined ? [] : [best]
}

export const nodeTestCommand = (files) => [process.execPath, '--test', `--test-reporter=${new URL('./proof-reporter.mjs', import.meta.url).href}`, '--test-reporter-destination=stdout', ...files.map((file) => file.startsWith('-') ? `./${file}` : file)]
export async function testEvents({ cwd, files, timeoutMs }, deps = {}) {
  const [command, ...args] = nodeTestCommand(files)
  const run = await (deps.runSuite ?? runSuite)({ cwd, command, args, timeoutMs })
  const events = run.stdout.split('\n').flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
  return { status: run.status, reason: run.reason, events, stdout: run.stdout, stderr: run.stderr, ...addSleepCredit({}, run) }
}

// Refuse symlinked parents as well as the final path, including in the checkout.
export function safePath(root, file, required) {
  let path = root
  const parts = file.split('/')
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i])
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st) return !required
    if (i === parts.length - 1 ? !st.isFile() : !st.isDirectory()) return false
  }
  return true
}

export const PROOF_ENTRY_KEYS = Object.freeze(['match', 'run', 'setup', 'build', 'list', 'manifest', 'newTestFile'])
export const validProofEntry = (e) => e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).every((key) => PROOF_ENTRY_KEYS.includes(key)) && typeof e.match === 'string' && e.match.trim() && typeof e.run === 'string' && e.run.trim() && (!Object.hasOwn(e, 'setup') || (typeof e.setup === 'string' && e.setup.trim())) && (!Object.hasOwn(e, 'build') || (typeof e.build === 'string' && e.build.trim() && !e.build.includes('\0'))) && (!Object.hasOwn(e, 'list') || (typeof e.list === 'string' && e.list.trim())) && (!Object.hasOwn(e, 'manifest') || (typeof e.manifest === 'string' && e.manifest.trim() && !/[\/\\\0]/.test(e.manifest) && e.manifest !== '.' && e.manifest !== '..')) && (!Object.hasOwn(e, 'newTestFile') || typeof e.newTestFile === 'boolean')
export const entryCommand = (run, values) => run.trim().split(/\s+/).map((token) => token.replace(/\{(file|title|report|stem|projectDir)\}/g, (literal, key) => values[key] ?? literal))
export const splitCommand = (text, projectDir) => entryCommand(text, { projectDir })
export const entryValues = (file, title, report) => ({ file, title, report, stem: basename(file, extname(file)) })

async function commitAbsent(cwd, base, path, timeoutMs, runCommand) {
  try {
    if (!safePath(cwd, path, true) || realpathSync.native(join(cwd, path)) !== join(realpathSync.native(cwd), path)) return false
    const run = await runCommand({ cwd, command: 'git', args: ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '--full-tree', '--name-only', base, '--', path], timeoutMs })
    return run.status === 'green' && !run.stdout.trim()
  } catch { return false }
}

async function packageAbsent(cwd, base, file, manifest, timeoutMs, runCommand) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const path = dir === '.' ? manifest : `${dir}/${manifest}`
    try {
      if (lstatSync(join(cwd, path), { throwIfNoEntry: false })) {
        return await commitAbsent(cwd, base, path, timeoutMs, runCommand)
      }
    } catch { return false }
    if (dir === '.') return false
  }
}

export const PROOF_TIMEOUT_DEFAULT_MS = 120_000
export const WORKTREE_SETUP_TIMEOUT_MS = 600_000
export const validWorktreeSetup = (value) => typeof value === 'string' && value.trim() && !value.includes('\0')
export const validProjectDir = (dir) => typeof dir === 'string' && isAbsolute(dir) && !/\s/.test(dir)

const unmeasured = (reason) => ({ status: 'unmeasured', reason })

export const missingProjectSnapshot = (spec) => Object.hasOwn(spec, 'onboarded') && spec.project == null
  ? { ...unmeasured('not-onboarded'), detail: 'no saved project snapshot; restart the lane from its brief' } : null

export function proofConfig(input) {
  const missing = missingProjectSnapshot(input)
  if (missing) return missing
  const { project, projectDir } = input
  if (project === undefined) return { entries: [] }
  if (!Array.isArray(project?.proof) || !project.proof.every(validProofEntry)
    || ['worktreeSetup', 'outwardWarmup'].some((key) => Object.hasOwn(project, key) && !validWorktreeSetup(project[key]))
    || (projectDir !== undefined && !validProjectDir(projectDir))
    || (Object.hasOwn(input, 'onboarded') && projectDir === undefined)) return unmeasured('invalid-project-config')
  return { entries: project.proof, worktreeSetup: project.worktreeSetup, outwardWarmup: project.outwardWarmup, projectDir }
}

export function scratchWorktree({ cwd, timeoutMs, runCommand, prefix, leaf, canonical, gitOptions = [], signal, probeAdd }) {
  const run = async (spec, runner = runCommand) => {
    const result = await runner(spec)
    if (result?.cleanup === 'unproven') tree.keep = true
    return result
  }
  const tree = {
    async run(spec, runner) {
      if (signal?.aborted) return unmeasured('cancelled')
      return run({ ...spec, ...(signal ? { signal } : {}) }, runner)
    },
    async add(rev) {
      if (signal?.aborted) return unmeasured('cancelled')
      tree.tmp = mkdtempSync(join(tmpdir(), prefix))
      tree.root = join(canonical ? realpathSync(tree.tmp) : tree.tmp, leaf)
      // Let an in-flight add finish within its deadline. Killing it on abort can leave a registration Git cannot remove.
      const result = await run({ cwd, command: 'git', args: [...gitOptions, 'worktree', 'add', '--detach', '--quiet', tree.root, rev], timeoutMs })
      tree.added = result.status === 'green'
      return result
    },
    async dispose(disposeCommand = runCommand) {
      let path = tree.root
      try {
        if (tree.keep) throw new Error('command cleanup unproven')
        let registered = tree.added
        if (!registered && path) {
          // A failed add can leave an incomplete .git file or a registration without one.
          if (signal || probeAdd) {
            const list = await disposeCommand({ cwd, command: 'git', args: ['worktree', 'list', '--porcelain', '-z'], timeoutMs })
            registered = list?.status === 'green' ? worktreeRegistered(list.stdout, path) : null
            if (registered === null) throw new Error('worktree registration could not be measured')
          } else registered = existsSync(join(path, '.git'))
        }
        // Two forces remove locked worktrees. Never delete under Git if removal failed.
        if (registered) {
          const removed = await disposeCommand({ cwd, command: 'git', args: ['worktree', 'remove', '--force', '--force', path], timeoutMs })
          if (removed?.status !== 'green') throw new Error(removed?.reason ?? removed?.status)
        }
        path = tree.tmp
        if (path) rmSync(path, { recursive: true, force: true })
        return null
      } catch (error) { return { error, kept: path } }
    },
  }
  return tree
}

export function baseWorktree({ cwd, base, timeoutMs, runCommand, disposeCommand = runCommand, onWorktreeSetup, signal, config, canonical, probeAdd = false }) {
  // Use a checkout like the build's, so an environment difference (a missing .git, for one) cannot supply the red.
  const tree = scratchWorktree({ cwd, timeoutMs, runCommand, prefix: 'crew-proof-', leaf: 'base', canonical, gitOptions: ['--no-replace-objects'], signal, probeAdd })
  let disposal
  const run = async (spec, runner) => tree.keep ? { ...unmeasured('cleanup-unproven'), stdout: '' } : tree.run(spec, runner)
  const ready = (async () => {
    const add = await tree.add(base)
    if (!tree.added) return unmeasured(add.reason)
    if (signal?.aborted) return unmeasured('cancelled')
    return { root: tree.root, tmp: tree.tmp, entries: config.entries }
  })().catch(() => unmeasured('runner-threw'))
  const setup = async () => {
    const { worktreeSetup, projectDir } = config
    if (worktreeSetup !== undefined) {
      const [command, ...args] = splitCommand(worktreeSetup, projectDir)
      let setup
      try {
        setup = await run({ cwd: tree.root, command, args, timeoutMs: WORKTREE_SETUP_TIMEOUT_MS })
        if (!setup || !['green', 'red', 'unmeasured', ...(signal ? ['cancelled'] : [])].includes(setup.status) || (setup.status !== 'green' && (typeof setup.reason !== 'string' || !setup.reason))) throw new Error('malformed result')
      } catch { setup = unmeasured('runner-threw') }
      const reason = setup.status === 'green' ? null : setup.reason
      try { await onWorktreeSetup?.({ command: worktreeSetup, status: setup.status, reason }) } catch { /* Instrumentation must not affect the check. */ }
      if (setup.status !== 'green') return { ...unmeasured('setup-failed'), setupReason: reason }
    }
  }
  const dispose = () => disposal ??= ready.then(async () => {
    const failure = await tree.dispose(disposeCommand)
    return failure ? { ...unmeasured('cleanup-unproven'), kept: failure.kept, detail: failure.error?.message } : null
  })
  return { ready, run, setup, dispose, get keep() { return tree.keep }, retire() { tree.keep = true } }
}

async function useBaseWorktree(options, work) {
  const tree = baseWorktree({ ...options, canonical: true, probeAdd: true })
  const ready = await tree.ready
  let result = ready
  if (ready.root) try { result = await work({ ...ready, run: tree.run }, tree.setup) } catch { result = unmeasured('runner-threw') }
  const cleanup = await tree.dispose()
  if (cleanup && !ready.root) return { ...cleanup, cause: ready.reason }
  return cleanup ?? result
}

export function withBaseWorktree(options, work) {
  const config = proofConfig(options)
  return config.status ? Promise.resolve(config) : useBaseWorktree({ ...options, config }, async ({ root, tmp, entries, run }, setup) => await setup() ?? await work(root, tmp, entries, run))
}

// Null until a runner returns that stream: a runner that threw captured nothing, which is not an empty stream.
const proofOutput = () => ({ stdout: null, stderr: null })
function captureProofOutput(output, part) {
  for (const key of ['stdout', 'stderr']) if (typeof part?.[key] === 'string') output[key] = (output[key] ?? '') + part[key]
  addSleepCredit(output, part)
}
const proofCommand = (output, lane, run) => async (spec) => {
  try {
    const result = await run({ ...spec, ...(lane === undefined ? {} : { lane }) })
    captureProofOutput(output, result)
    return result
  } catch (error) {
    addSleepCredit(output, { sleep_credited_s: null })
    throw error
  }
}

// Revision resolution is separate from measured proof commands.
async function resolveProofBase(run, cwd, base, timeoutMs) {
  if (HEX_OID.test(base)) return base
  try {
    const result = await run({ cwd, command: 'git', args: ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], timeoutMs })
    const sha = result.stdout?.trim()
    return result.status === 'green' && HEX_OID.test(sha) ? sha : null
  } catch { return null }
}
export const matchedIndex = (file, entries) => entries.findIndex((e) => matchesGlob(file, e.match))
const matchedBuilds = (tests, entries) => new Set(tests.map(({ file }) => matchedIndex(file, entries)).filter((i) => entries[i]?.build))
const testPaths = ({ file, support }) => [file, ...(support ?? [])]
const testKey = (test) => JSON.stringify(testPaths(test))
function pathReason(cwd, root, test, entry) {
  if (!entry && !/\.[cm]?js$/.test(test.file)) return 'unsupported-runner'
  if (!testPaths(test).every((p) => literalRelative(p) && safePath(cwd, p, true) && safePath(root, p, false))) return 'unsafe-path'
  return null
}

async function buildEntry({ job, entry, i, tests, options }) {
  const { signal } = job.controller
  const { cwd, timeoutMs, config: { entries, projectDir } } = options
  const tree = job.tree = baseWorktree({ ...options, signal, canonical: true })
  const checkout = await tree.ready
  if (!checkout.root || signal.aborted) return null
  const rejected = new Map()
  const named = job.tests ?? tests?.filter(({ file }) => matchedIndex(file, entries) === i)
  for (const test of named ?? []) {
    const reason = pathReason(cwd, checkout.root, test, entry)
    if (reason) rejected.set(testKey(test), reason)
  }
  if (named?.every((test) => rejected.has(testKey(test)))) return { ...checkout, unbuilt: true }
  job.activeRoot = checkout.root
  try {
    job.setupFailure = await tree.setup()
    if (!job.setupFailure && !signal.aborted) {
      const [command, ...args] = splitCommand(entry.build, projectDir)
      let result
      try { result = await tree.run({ cwd: checkout.root, command, args, timeoutMs }) } catch { result = unmeasured('runner-threw') }
      const status = ['green', 'red'].includes(result?.status) ? result.status : 'unmeasured'
      job.build = { entry: i, status, reason: status === 'green' ? null : result?.reason ?? 'runner-threw' }
      if (status === 'green') return { ...checkout, run: tree.run, rejected }
    }
  } finally { job.activeRoot = undefined }
  return null
}

export function prepareBaseProof(input, deps = {}) {
  const { cwd, base, lane, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS, tests } = input
  const config = proofConfig(input)
  const run = deps.runSuite ?? runSuite
  const output = proofOutput(), runCommand = proofCommand(output, lane, run)
  const filtered = tests !== undefined
  let consuming, disposal, unproven, cancelled = false
  const pending = new Set()
  const disposeJob = async (job) => {
    const cleanup = await job.tree?.dispose()
    pending.delete(job)
    unproven ??= cleanup
  }
  const jobs = Promise.resolve().then(() => {
    const builds = new Map()
    if (config.status || !HEX_OID.test(base)) return builds
    const { entries } = config
    const requested = filtered ? matchedBuilds(tests, entries) : null
    let previous = Promise.resolve()
    for (const [i, entry] of entries.entries()) {
      if (!entry.build || (requested && !requested.has(i))) continue
      const job = { controller: new AbortController() }
      builds.set(i, job)
      // Compile serially, but never let one entry modify another's artifact checkout.
      job.ready = previous = previous.then(async () => {
        if (cancelled || job.controller.signal.aborted || unproven) return null
        pending.add(job)
        const checkout = await buildEntry({ job, entry, i, tests, options: { cwd, base, timeoutMs, runCommand, onWorktreeSetup: deps.onWorktreeSetup, config } })
        if (!checkout) await disposeJob(job)
        return checkout
      }).catch(async () => {
        job.failure = unmeasured('runner-threw')
        await disposeJob(job)
        return null
      })
    }
    return builds
  }).catch(() => new Map())
  const clean = async (builds) => {
    for (const job of builds.values()) {
      await job.ready
      await disposeJob(job)
    }
    return unproven ?? null
  }
  return {
    cwd, base, config, filtered, output,
    get hasPendingWork() { return pending.size > 0 },
    ...(config.status ? { reason: config.reason, detail: config.detail } : {}),
    consume(selected, namedTests, work) {
      if (disposal || consuming) return undefined
      return consuming = (async () => {
        const builds = await jobs, entries = config.entries ?? []
        for (const [i, job] of builds) if (!selected.has(i)) job.controller.abort()
        let result
        const build = [], failures = new Map()
        try {
          for (const i of selected) {
            const job = builds.get(i)
            if (!job) continue
            job.tests = namedTests.filter(({ file }) => matchedIndex(file, entries) === i)
            // Speculation may already be running when the names arrive.
            if (job.activeRoot && job.tests.every((test) => pathReason(cwd, job.activeRoot, test, entries[i]))) {
              job.discarded = true
              job.controller.abort()
            }
          }
          const checkouts = new Map()
          for (const i of selected) {
            const job = builds.get(i)
            const checkout = await job?.ready
            if (job?.discarded) continue
            if (checkout) checkouts.set(i, checkout)
            if (job?.setupFailure || job?.failure) failures.set(i, job.setupFailure ?? job.failure)
            if (job?.build) build.push(job.build)
            if (!job) build.push({ entry: i, status: 'unmeasured', reason: 'missing-prebuilt-index' })
          }
          result = !unproven ? await work(checkouts, failures) : null
        } catch { result = unmeasured('runner-threw') }
        return { result: await clean(builds) ?? result, build }
      })()
    },
    dispose() {
      return disposal ??= (async () => {
        if (consuming) { await consuming; return unproven ?? null }
        cancelled = true
        const builds = await jobs
        for (const job of builds.values()) job.controller.abort()
        return clean(builds)
      })()
    },
  }
}

const rejectRow = (cwd, test, entry, checkout) => checkout.rejected?.get(testKey(test)) ?? pathReason(cwd, checkout.root, test, entry)

function copyRowFiles(entries, checkouts, fallback, { cwd, rows, tests }) {
  const runners = new Map(), setups = new Map(), copiedPaths = new Map()
  for (const [i, row] of rows.entries()) {
    const index = matchedIndex(row.file, entries), entry = entries[index]
    const checkout = checkouts?.get(index) ?? fallback
    row.reason ??= rejectRow(cwd, tests[i], entry, checkout)
    if (row.reason) continue
    if (entry) runners.set(row, { entry, checkout })
    if (entry?.setup) setups.set(entry, checkout)
    if (!copiedPaths.has(checkout)) copiedPaths.set(checkout, new Set())
    for (const p of testPaths(tests[i])) {
      const dest = join(checkout.root, p)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(cwd, p), dest)
      copiedPaths.get(checkout).add(p)
    }
  }
  return { runners, setups, copiedPaths }
}

function classifyBaseFailure(test, run, copied) {
  const output = [run.stdout, run.stderr]
  const names = (path) => output.some((stream) => typeof stream === 'string' && stream.includes(path))
  if (testPaths(test).some(names)) return 'base-test-uncompilable'
  return [...copied].some(names) ? 'base-does-not-build' : 'base-build-unmeasured'
}

export const entryTestCommand = (entry, { file, title }, report, projectDir) => entryCommand(entry.run, { ...entryValues(file, title, report), projectDir })
export const nodeTitleHits = (events, dir, { file, title }) => events.filter((e) => {
  if (e?.name !== title || typeof e.file !== 'string') return false
  try { return relative(realpathSync(dir), realpathSync(e.file)).split(sep).join('/') === file } catch { return false }
})

async function runnerSide(row, side, { entry, checkout, report, test, copied }, { cwd, baseRef, timeoutMs, runCommand, projectDir }) {
  const { root, run: runInTree } = checkout, dir = side === 'base' ? root : cwd
  const values = { ...entryValues(row.file, row.title, report), projectDir }
  const [command, ...args] = entryTestCommand(entry, row, report, projectDir)
  const run = await runInTree({ cwd: dir, command, args, timeoutMs }, runCommand)
  if (run.status === 'unmeasured') { row[side] = { state: null, reason: run.reason }; row.reason = run.reason; return false }
  const { bytes, xml, events } = readJUnitReport(report)
  if (side === 'base' && run.status === 'green' && xml !== undefined && events === null) {
    row.base = { state: null, reason: 'base-report-malformed', reportBytes: bytes.length, reportHead: xml.match(/^.{0,500}/su)[0] }
    return true
  }
  const hits = titleHits(events, row.title)
  let listing
  if ((xml === undefined || events?.length === 0) && entry.list) {
    const [command, ...args] = entryCommand(entry.list, values)
    listing = await runInTree({ cwd: dir, command, args, timeoutMs }, runCommand)
  }
  const candidates = events?.length ? events.flatMap(eventTitles) : (listing?.status === 'green' ? listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [])
  row[side] = hits?.length ? testState(hits)
    : events || (xml === undefined && (run.status === 'green' || (run.status === 'red' && listing?.status === 'green')))
      ? { state: null, reason: 'title-unmatched', nearest: nearestTitle(candidates, row.title) }
      : { state: null, reason: side === 'base' ? 'base-does-not-build' : 'no-report' }
  if (side === 'base' && row.base.reason === 'base-does-not-build') {
    if (xml === undefined && entry.manifest && await packageAbsent(cwd, baseRef, row.file, entry.manifest, timeoutMs, runCommand)) row.base.reason = 'base-package-absent'
    else if (xml === undefined && entry.newTestFile === true && await commitAbsent(cwd, baseRef, row.file, timeoutMs, runCommand)) row.base.reason = 'base-test-absent'
    else row.base.reason = classifyBaseFailure(test, run, copied)
  }
  return true
}

async function nodeTestRows(rows, fallback, { cwd, timeoutMs, runCommand }) {
  for (const [file, fileRows] of Map.groupBy(rows, (row) => row.file)) {
    const { root, run: runBase } = fallback
    const runs = {}
    for (const [side, dir] of [['base', root], ['build', cwd]]) {
      const commandRunner = side === 'base' ? (spec) => runBase(spec, runCommand) : runCommand
      const run = await testEvents({ cwd: dir, files: [file], timeoutMs }, { runSuite: commandRunner })
      if (run.status === 'unmeasured') {
        for (const row of fileRows) { row[side] = { state: null, reason: run.reason }; row.reason = run.reason }
        break
      }
      runs[side] = run.events
      for (const row of fileRows) row[side] = testState(nodeTitleHits(run.events, dir, row))
    }
    if (!runs.build) continue
    for (const row of fileRows) {
      const a = nodeTitleHits(runs.base, root, row), b = nodeTitleHits(runs.build, cwd, row)
      const identity = a.length === 1 && b.length === 1 && Number.isInteger(a[0].line) && Number.isInteger(a[0].column) && a[0].line === b[0].line && a[0].column === b[0].column
      row.proven = row.base.state === 'red' && row.build.state === 'green' && identity
      row.reason = row.proven ? null : row.base.state !== 'red' ? 'proof-not-red-on-base' : 'proof-not-green'
    }
  }
}

async function measure(entries, checkouts, fallback, ctx) {
  const { rows, tests, timeoutMs, runCommand, projectDir } = ctx
  const { runners, setups, copiedPaths } = copyRowFiles(entries, checkouts, fallback, ctx)
  for (const [entry, { root, run }] of setups) {
    const [command, ...args] = splitCommand(entry.setup, projectDir)
    const setup = await run({ cwd: root, command, args, timeoutMs }, runCommand)
    if (setup.status !== 'green') return unmeasured(setup.status === 'red' ? 'setup-failed' : setup.reason)
  }
  const reports = new Map()
  for (const [i, row] of rows.entries()) {
    if (!runners.has(row) || row.reason) continue
    const { entry, checkout } = runners.get(row)
    if (!reports.has(checkout)) reports.set(checkout, mkdtempSync(join(checkout.tmp, 'reports-')))
    for (const side of ['base', 'build']) {
      const report = join(reports.get(checkout), `report-${i}-${side}.xml`)
      const canContinue = await runnerSide(row, side, { entry, checkout, report, test: tests[i], copied: copiedPaths.get(checkout) }, ctx)
      if (!canContinue) break
    }
    if (row.reason) continue
    const baseProven = row.base.state === 'red' || row.base.reason === 'base-package-absent' || row.base.reason === 'base-test-absent'
    row.proven = baseProven && row.build.state === 'green'
    row.reason = row.proven ? null : !baseProven ? 'proof-not-red-on-base' : 'proof-not-green'
  }
  await nodeTestRows(rows.filter((r) => !r.reason && !runners.has(r)), fallback, ctx)
  return rows.every((r) => r.proven) ? { status: 'green', reason: null } : { status: 'red', reason: 'proof-unproven' }
}

async function usePreparedBase(commit, input, config, deps, ctx, cold, recordBuild) {
  const { cwd, tests, rows, timeoutMs, output } = ctx
  const use = async (warm) => {
    const { entries } = config
    const selected = matchedBuilds(tests, entries)
    if (!selected.size) {
      const cleanup = await warm.dispose()
      captureProofOutput(output, warm.output)
      return cleanup
    }
    let failures
    const consumed = await warm.consume(selected, tests, (checkouts, failed) => {
      failures = failed
      // Names can change after filtered preparation. Never run a newly runnable row on an unbuilt tree.
      for (const test of tests) {
        const index = matchedIndex(test.file, entries), checkout = checkouts.get(index)
        if (checkout?.unbuilt && !rejectRow(cwd, test, entries[index], checkout)) checkouts.delete(index)
      }
      if (!checkouts.size) return null
      if (rows.every(({ file }) => checkouts.has(matchedIndex(file, entries)))) return measure(entries, checkouts, undefined, ctx)
      return cold(checkouts, failures)
    })
    captureProofOutput(output, warm.output)
    if (!consumed) return undefined
    recordBuild(consumed.build)
    return consumed.result ?? await cold(null, failures)
  }
  const prepared = deps.preparedBase
  const matching = prepared && prepared.cwd === cwd && prepared.base === commit && JSON.stringify(prepared.config) === JSON.stringify(config)
  const result = prepared ? (matching ? await use(prepared) : await prepared.dispose()) : undefined
  if (commit && (matching ? result === undefined : !result)) {
    return use(prepareBaseProof({ ...input, base: commit, timeoutMs }, deps))
  }
  return result
}

export async function proveTests(input = {}, deps = {}) {
  const output = proofOutput()
  const run = deps.runSuite ?? runSuite
  const runCommand = proofCommand(output, input?.lane, run)
  let result, rows = [], build = []
  try {
    const config = proofConfig(input ?? {})
    if (config.status) return { ...config, rows, ...output }
    const { cwd, base = 'HEAD', tests, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS } = input ?? {}
    if (typeof cwd !== 'string' || !cwd || typeof base !== 'string' || !/^[^-\s]\S*$/.test(base) || !Array.isArray(tests) || !tests.length || !tests.every((t) => t && typeof t.file === 'string' && t.file && typeof t.title === 'string' && t.title && (!Object.hasOwn(t, 'support') || (Array.isArray(t.support) && t.support.length > 0 && t.support.every((p) => typeof p === 'string' && p))))) return { ...unmeasured('invalid-input'), rows, ...output }
    const commit = await resolveProofBase(run, cwd, base, timeoutMs), baseRef = commit ?? base
    const notRun = () => ({ state: null, reason: 'not-run' })
    rows = tests.map(({ file, title }) => ({ file, title, base: notRun(), build: notRun(), proven: false, reason: null }))
    const ctx = { cwd, rows, tests, baseRef, timeoutMs, runCommand, output, projectDir: config.projectDir }
    const cold = (checkouts, failures) => useBaseWorktree({ cwd, base: baseRef, timeoutMs, runCommand, onWorktreeSetup: deps.onWorktreeSetup, config }, async (fallback, setup) => {
      const { entries } = fallback
      // A runnable build miss keeps the cold fallback; a rejected row does not discard another entry's build.
      if (checkouts?.size && tests.some((test) => {
        const index = matchedIndex(test.file, entries)
        return entries[index]?.build && !checkouts.has(index) && !rejectRow(cwd, test, entries[index], fallback)
      })) checkouts = null
      let needsSetup = false, failedSetup
      for (const [i, row] of rows.entries()) {
        const index = matchedIndex(row.file, entries), checkout = checkouts?.get(index) ?? fallback
        row.reason = rejectRow(cwd, tests[i], entries[index], checkout)
        if (!row.reason && checkout === fallback) {
          needsSetup = true
          failedSetup ??= failures?.get(index)
        }
      }
      if (needsSetup) {
        const failed = failedSetup ?? await setup()
        if (failed) return failed
      }
      return measure(entries, checkouts, fallback, ctx)
    })
    result = await usePreparedBase(commit, input, config, deps, ctx, cold, (entries) => { build = entries })
    result ??= await cold()
  } catch { result = unmeasured('runner-threw') }
  const { stdout, stderr, ...credit } = output
  return { ...result, rows, ...(build.length ? { build } : {}), ...(result.status === 'green' ? {} : { stdout, stderr }), ...credit }
}
