// Red on the old source and green on the build shows that a test depends on the change.
// If the old source writes no report, a new package or opted-in new test file can prove on green alone; neither is a kill proof.
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path'
import { literalRelative, runSuite } from './checks.mjs'
import { addSleepCredit } from './host-sleep.mjs'
import { HEX_OID, PROOF_SCRATCH, worktreeRegistered } from './lane-core.mjs'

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

// XML syntax whitespace. JavaScript's \s and trim() take more.
const XML_SPACE = String.raw`[ \t\r\n]`
const XML_ATTRIBUTE = String.raw`${XML_SPACE}+([A-Za-z_:][\w:.-]*)${XML_SPACE}*=${XML_SPACE}*(?:"([^"]*)"|'([^']*)')`
const xmlTag = (name) => new RegExp(`^<${name}(?:${XML_SPACE}|/?>)`)
const isSuite = (name) => name === 'testsuite' || name === 'testsuites'

// ADR-058: projects declare runners that emit JUnit testcase outcomes.
export function junitEvents(xml) {
  if (typeof xml !== 'string') return null
  if (xml.startsWith('\uFEFF')) xml = xml.slice(1)
  // Validate nesting before extracting outcomes; a truncated report must never prove green.
  // This deliberately rejects DTDs rather than resolving external entities.
  // Titles are read as UTF-8, so a declaration naming another encoding is rejected too.
  const token = new RegExp(String.raw`<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/[A-Za-z_:][\w:.-]*${XML_SPACE}*>|<[A-Za-z_:][\w:.-]*(?:${XML_SPACE}+[A-Za-z_:][\w:.-]*${XML_SPACE}*=${XML_SPACE}*(?:"[^"<]*"|'[^'<]*'))*${XML_SPACE}*\/?>`, 'gy')
  const instruction = new RegExp(String.raw`^<\?[A-Za-z_:][\w:.-]*(?:${XML_SPACE}[\s\S]*?)?\?>$`)
  const declares = new RegExp(String.raw`^<\?xml(?:${XML_SPACE}|\?>)`, 'i')
  // Only XML 1.0: 1.1 has further line ends, which would leave two titles reading as different.
  const declaration = new RegExp(String.raw`^<\?xml${XML_SPACE}+version${XML_SPACE}*=${XML_SPACE}*(['"])1\.0\1(?:${XML_SPACE}+encoding${XML_SPACE}*=${XML_SPACE}*(['"])[Uu][Tt][Ff]-8\2)?(?:${XML_SPACE}+standalone${XML_SPACE}*=${XML_SPACE}*(['"])(?:yes|no)\3)?${XML_SPACE}*\?>$`)
  const validEntities = (text) => !/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(text) && [...text.matchAll(/&#(x[\da-fA-F]+|\d+);/g)].every(([, n]) => {
    const code = n[0] === 'x' ? parseInt(n.slice(1), 16) : Number(n)
    return xmlChar(code)
  })
  for (const char of xml) if (!xmlChar(char.codePointAt(0))) return null
  const stack = [], tags = []
  let pos = 0, roots = 0
  while (pos < xml.length) {
    const next = xml.indexOf('<', pos), text = xml.slice(pos, next < 0 ? xml.length : next)
    if ((!stack.length && /[^ \t\r\n]/.test(text)) || !validEntities(text) || text.includes(']]>')) return null
    if (next < 0) break
    token.lastIndex = next
    const match = token.exec(xml)
    if (!match) return null
    const tag = match[0]
    tags.push(tag)
    if (tag.startsWith('<![CDATA[')) { if (!stack.length) return null }
    // The body and the first hyphen of '-->': a comment may not hold two hyphens, nor end in one.
    else if (tag.startsWith('<!--')) { if (tag.slice(4, -2).includes('--')) return null }
    else if (tag.startsWith('<?')) {
      if (!instruction.test(tag) || (declares.test(tag) && (next !== 0 || !declaration.test(tag)))) return null
    } else {
      const name = tag.match(/^<\/?([A-Za-z_:][\w:.-]*)/)[1]
      if (tag.startsWith('</')) { if (stack.pop() !== name) return null }
      else {
        const attr = new RegExp(XML_ATTRIBUTE, 'gy'), names = new Set()
        attr.lastIndex = name.length + 1
        let a
        while ((a = attr.exec(tag))) {
          if (names.has(a[1]) || !validEntities(a[2] ?? a[3])) return null
          names.add(a[1])
        }
        if (!stack.length && (++roots > 1 || !isSuite(name))) return null
        // Only a suite's own testcase is a result. One anywhere else, in another testcase or in XML pasted into
        // diagnostic output, leaves it unclear what ran.
        if (name === 'testcase' && !stack.every(isSuite)) return null
        // An outcome wrapped in another element would be overlooked, and its testcase would read as a pass.
        if (/^(?:failure|error|skipped)$/.test(name) && stack.includes('testcase') && stack.at(-1) !== 'testcase') return null
        if (!tag.endsWith('/>')) stack.push(name)
      }
    }
    pos = token.lastIndex
  }
  if (stack.length || roots !== 1) return null
  // XML reads a literal line end, tab or newline in an attribute as a space; a referenced one stays itself.
  const decode = (value) => value.replace(/\r\n|[\t\r\n]/g, ' ').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (code[0] !== '#') return named[code] ?? entity
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
    return n <= 0x10ffff ? String.fromCodePoint(n) : entity
  })
  const testcaseEnd = new RegExp(`^</testcase${XML_SPACE}*>$`)
  return tags.flatMap((tag, i) => {
    if (!xmlTag('testcase').test(tag)) return []
    const attrs = Object.create(null), attr = new RegExp(XML_ATTRIBUTE, 'gy')
    attr.lastIndex = '<testcase'.length
    let match
    while ((match = attr.exec(tag))) attrs[match[1]] = decode(match[2] ?? match[3])
    let end = i
    if (!tag.endsWith('/>')) do end++; while (!testcaseEnd.test(tags[end]))
    const body = tags.slice(i + 1, end)
    const find = (name) => body.find((part) => xmlTag(name).test(part))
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

// Only `missing` says no report was written; a read that failed leaves the same three fields undefined.
// Decoding replaces invalid bytes, so such a report gives no events.
export function readJUnitReport(report) {
  let bytes, xml, events, missing = false
  // A dangling link also reads as ENOENT, but the runner did leave something there.
  try { bytes = readFileSync(report) } catch (error) { missing = error.code === 'ENOENT' && !lstatSync(report, { throwIfNoEntry: false }) }
  try { xml = bytes.toString('utf8'); events = isUtf8(bytes) ? junitEvents(xml) : null } catch {}
  return { bytes, xml, events, missing }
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
  let unread = false
  const events = run.stdout.split('\n').flatMap((line) => { try { return [JSON.parse(line)] } catch { unread ||= line.trim() !== ''; return [] } })
  return { status: run.status, reason: run.reason, events, ...(unread ? { unread } : {}), ...(run.refused ? { refused: true } : {}), stdout: run.stdout, stderr: run.stderr, ...addSleepCredit({}, run) }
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
    return run.status === 'green' && !run.stdout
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

export function baseWorktree({ cwd, base, timeoutMs, runCommand, disposeCommand = runCommand, onWorktreeSetup, signal, config, canonical, probeAdd = false, watchPaths = false }) {
  // Use a checkout like the build's, so an environment difference (a missing .git, for one) cannot supply the red.
  const tree = scratchWorktree({ cwd, timeoutMs, runCommand, ...PROOF_SCRATCH, canonical, gitOptions: ['--no-replace-objects'], signal, probeAdd })
  let disposal
  // Set once a command here names a path outside the checkout and projectDir, or too many to show that it does not.
  // Every holder of this checkout sees it.
  const paths = { uncovered: false }
  // A link a command runs through can be gone when a result is stored, so look as it starts and as it ends.
  // crew's own Node run is left out: an absolute command of a project's is refused by its text.
  const look = ({ cwd: dir, command, args }) => {
    if (watchPaths && dir === tree.root && command !== process.execPath && !resolvesInside(tree.root, config.projectDir, [command, ...args])) paths.uncovered = true
  }
  const run = async (spec, runner) => {
    if (tree.keep) return { ...unmeasured('cleanup-unproven'), stdout: '', refused: true }
    look(spec)
    try { return await tree.run(spec, runner) } finally { look(spec) }
  }
  const ready = (async () => {
    const add = await tree.add(base)
    if (!tree.added) return unmeasured(add.reason)
    if (signal?.aborted) return unmeasured('cancelled')
    return { root: tree.root, tmp: tree.tmp, entries: config.entries, paths }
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
      if (setup.status !== 'green' || tree.keep) return { ...unmeasured('setup-failed'), setupReason: reason ?? 'cleanup-unproven' }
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
const proofCommand = (output, lane, run, capture = captureProofOutput) => async (spec) => {
  try {
    const result = await run({ ...spec, ...(lane === undefined ? {} : { lane }) })
    capture(output, result)
    return result
  } catch (error) {
    addSleepCredit(output, { sleep_credited_s: null })
    throw error
  }
}

// Elapsed command time on one side of a proof; the side stays unset until it runs something.
const timed = (spent, side, run) => async (spec) => {
  const started = performance.now()
  try { return await run(spec) } finally { spent[side] = (spent[side] ?? 0) + (performance.now() - started) / 1000 }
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

const digest = (data) => createHash('sha256').update(data).digest('hex')
// Permission bits too: the copy into a checkout and the commands run there both see them.
const fileDigest = (path) => `${statSync(path).mode & 0o7777}:${digest(readFileSync(path))}`

// crew writes these into projectDir itself (crew/ci-learning.mjs); they are its CI history, not project scripts.
const CREW_RECORD = /^(?:ci-learning\.(?:json|claim|reclaim)|\.ci-learning\.json\..+\.tmp)$/

// Every other file under projectDir, so a script's own project-local dependencies count. A symlink or other non-file throws.
function scriptDigest(dir) {
  if (dir === undefined) return null
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory() && !CREW_RECORD.test(relative(dir, join(e.parentPath, e.name)))).map((e) => {
      if (!e.isFile()) throw new Error('not a regular file')
      return join(e.parentPath, e.name)
    })
  return digest(JSON.stringify(files.sort().map((path) => [relative(dir, path), fileDigest(path)])))
}

// Stand-ins for the two arguments only the run knows. No real argument holds NUL, so a title cannot pass for either.
const PROJECT = '\0\x01', REPORT = '\0\x02'
// Name characters continue a path. Whitespace is one: templates split on it, so inside an argument it is only data.
const NAME = String.raw`[\p{L}\p{N}_.\-\s]`
// An expanded argument that cannot be shown to stay inside the checkout or projectDir.
const UNCOVERED = new RegExp([
  String.raw`(?<!${NAME}|[)\]]|\0[\x01\x02])/`, // a / that does not continue a relative path
  String.raw`^-${NAME}*/`, // -I/opt: an option word running into a path
  String.raw`(?<!${NAME})(?:\.\.(?!${NAME})|~)`, // a .. segment, or ~
  String.raw`\0\x01(?!/|$)`, // text joined after projectDir
  String.raw`(?<!^|^-[A-Za-z]|[=:,'"])\0\x01`, // or before it
].join('|'), 'u')

const spelled = (text) => text.normalize('NFC').toLowerCase()
const PATH_START = new RegExp(String.raw`(?<!${NAME}|/)(?:\./)?$`, 'u'), BEFORE_NAME = new RegExp(String.raw`^${NAME}`, 'u')

// Whether an argument spells a link's path, or a path through it. In an option the path can start anywhere.
function namesLink(arg, link) {
  const text = spelled(arg).replace(/\/(?:\.\/)+/g, '/')
  for (let i = text.indexOf(link); i >= 0; i = text.indexOf(link, i + 1)) {
    if ((text.startsWith('-') || PATH_START.test(text.slice(0, i))) && !BEFORE_NAME.test(text.slice(i + link.length))) return true
  }
  return false
}

// Each name costs a filesystem probe, and an option can name one at every pair of its characters.
const MAX_PATH_NAMES = 10_000
// Every directory found is one more place to try every name from, so one check's total is limited too.
const MAX_PATH_LOOKUPS = 10_000

// A link setup installed is in no commit. Every path an argument can name must resolve, in the prepared checkout,
// inside it or projectDir: elsewhere no key holds the bytes. A command can change directory (env -C ui), so each
// directory the arguments name is one to resolve from too.
function resolvesInside(root, projectDir, args) {
  const dirs = [root, projectDir].filter((dir) => dir && existsSync(dir)).map((dir) => realpathSync.native(dir))
  const inside = (path) => {
    try {
      const target = realpathSync.native(path)
      return dirs.some((dir) => target === dir || target.startsWith(dir + sep))
    } catch {}
    // Unresolved is fine only when there is no link to follow.
    try { return !lstatSync(path).isSymbolicLink() } catch (error) { return ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code) }
  }
  const names = new Set()
  for (const arg of args) {
    const starts = [], ends = []
    for (let i = 0; i <= arg.length; i++) {
      if (arg.startsWith('-') || PATH_START.test(arg.slice(0, i))) starts.push(i)
      if (!BEFORE_NAME.test(arg.slice(i))) ends.push(i)
    }
    if (starts.length * ends.length > MAX_PATH_NAMES) return false
    for (const start of starts) for (const end of ends) {
      const path = arg.slice(start, end)
      // Absolute and marked paths are the argument check's to judge.
      if (path && !path.startsWith('/') && !path.includes('\0')) names.add(path)
    }
  }
  // A Set visits what is added while it is walked, so a directory named from another one counts too.
  const from = new Set([root])
  let lookups = 0
  for (const base of from) {
    for (const name of names) {
      if (++lookups > MAX_PATH_LOOKUPS) return false
      const path = join(base, name)
      if (!inside(path)) return false
      try { if (statSync(path).isDirectory()) from.add(realpathSync.native(path)) } catch {}
    }
  }
  return true
}

// A tracked link pins where it points, not the bytes it runs. Null when the commit's links cannot be listed.
async function trackedLinks(cwd, commit, timeoutMs, runCommand) {
  try {
    const run = await runCommand({ cwd, command: 'git', args: ['--no-replace-objects', 'ls-tree', '-r', '--full-tree', '-z', commit], timeoutMs })
    if (run.status !== 'green') return null
    return run.stdout.split('\0').filter((line) => line.startsWith('120000 ')).map((line) => spelled(line.slice(line.indexOf('\t') + 1)))
  } catch { return null }
}

// Everything each test's old-source result depends on by name. When that cannot be read or covered there is no key,
// so the row is measured, and `refused` says why.
function evidenceKeys(tests, { cwd, commit, config }) {
  const { entries, worktreeSetup, projectDir } = config
  // Read once, and only for a row that has a command to run.
  let scripts
  const projectScripts = () => {
    if (scripts === undefined) try { scripts = scriptDigest(projectDir) } catch { scripts = false }
    return scripts
  }
  const rows = tests.map((test) => {
    // A build entry has its own old-source checkout (group); every other row shares one. Worked out before any file
    // access, so an unreadable row keeps it.
    const index = matchedIndex(test.file, entries), entry = entries[index], group = entry?.build ? index : -1
    try {
      if (pathReason(cwd, cwd, test, entry)) return null
      if (!commit) return { refused: 'base-unresolved' }
      return { test, entry, group, files: testPaths(test).map((path) => [path, fileDigest(join(cwd, path))]) }
    } catch { return { group, refused: 'inputs-unreadable' } }
  })
  // An unreadable row may still be copied later, so no key can say what its checkout holds.
  const unreadable = new Set(rows.flatMap((row) => row?.refused === 'inputs-unreadable' ? [row.group] : []))
  return rows.map((row) => {
    if (unreadable.has(row?.group)) return { refused: 'inputs-unreadable' }
    // A rejected row already carries its own reason.
    if (!row?.test) return row ?? {}
    const { test, entry, group, files } = row
    const shared = rows.filter((other) => other?.test && other.group === group)
    // The old source saw every file copied into its checkout and every entry setup run there, not only this row's.
    const overlay = [...new Map(shared.flatMap((other) => other.files))].sort()
    const setups = [...new Set(shared.map((other) => other.entry))].flatMap((other) => other?.setup ?? [])
    const plain = [worktreeSetup, ...setups, entry?.build].filter(Boolean), templated = [entry?.run, entry?.list].filter(Boolean)
    // A shell expands these into paths the arguments do not show.
    if ([...plain, ...templated].some((command) => /[$`]/.test(command))) return { refused: 'command-expands' }
    // Each argument as the real run expands it.
    const place = { projectDir: projectDir === undefined ? undefined : PROJECT }
    const values = { ...entryValues(test.file, test.title, REPORT), ...place }
    const args = [...plain.flatMap((command) => entryCommand(command, place)), ...templated.flatMap((command) => entryCommand(command, values))]
    if (args.some((arg) => UNCOVERED.test(arg))) return { refused: 'path-not-covered' }
    // With no command of the project's to run, nothing under projectDir can reach the result.
    const used = plain.length || templated.length ? projectScripts() : null
    if (used === false) return { refused: 'project-dir-unreadable' }
    const key = JSON.stringify([commit, test.file, test.title, files, overlay, setups, entry ? PROOF_ENTRY_KEYS.map((name) => entry[name] ?? null) : null, worktreeSetup ?? null, projectDir ?? null, used])
    return { key, entry, scripts: used, args }
  })
}

// The one hit classifier, for the proof and for preparing its checkouts.
async function reusableEvidence(cache, tests, { cwd, commit, config, timeoutMs, runCommand, listCommand = runCommand }) {
  const keys = evidenceKeys(tests, { cwd, commit, config })
  const hits = new Map()
  let listing
  for (const [i, test] of tests.entries()) {
    const found = keys[i].key && cache.get(keys[i].key)
    if (!found) continue
    const links = await (listing ??= trackedLinks(cwd, commit, timeoutMs, listCommand))
    if (!links) keys[i].refused = 'links-unlisted'
    else if (keys[i].args.some((arg) => links.some((link) => namesLink(arg, link)))) keys[i].refused = 'tracked-link'
    if (keys[i].refused) continue
    const { reason } = found.base
    // A manifest added since the measurement can change which one the absence is about.
    if ((reason === 'base-package-absent' && !await packageAbsent(cwd, commit, test.file, keys[i].entry.manifest, timeoutMs, runCommand))
      || (reason === 'base-test-absent' && !await commitAbsent(cwd, commit, test.file, timeoutMs, runCommand))) { keys[i].refused = 'absence-unconfirmed'; continue }
    hits.set(i, found)
  }
  return { keys, hits }
}

export async function proofMisses(input, deps = {}) {
  const { cwd, base, tests, lane, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS } = input
  const config = proofConfig(input)
  if (config.status) return tests
  const run = deps.runSuite ?? runSuite
  const commit = await resolveProofBase(run, cwd, base, timeoutMs)
  const { hits } = await reusableEvidence(deps.proofCache, tests, { cwd, commit, config, timeoutMs, runCommand: proofCommand(proofOutput(), lane, run) })
  return tests.filter((_, i) => !hits.has(i))
}

const provedOldSource = ({ state, reason }) => state === 'red' || reason === 'base-package-absent' || reason === 'base-test-absent'

// Accept only what still matches the bytes it was looked up with. proveTests keeps it once the attempt is over.
function rememberEvidence(ctx, fallback, checkoutOf) {
  const { cache, hits, rows, tests, keys, at, unkept, fresh, config: { entries } } = ctx
  if (!cache) return
  let now
  // A build entry's row in the shared checkout put files there that its key does not account for.
  const degraded = !!fallback && rows.some((row) => checkoutOf.get(row) === fallback && entries[matchedIndex(row.file, entries)]?.build)
  for (const [i, row] of rows.entries()) {
    const checkout = checkoutOf.get(row)
    if (hits.has(row) || unkept.has(row) || !keys[i].key || !checkout || !provedOldSource(row.base)) continue
    now ??= evidenceKeys(tests, ctx)
    // Inputs that became unreadable say so; otherwise they changed.
    if (now[i].key !== keys[i].key) { if (now[i].refused) row.oldSourceReason ??= now[i].refused; continue }
    if (degraded && checkout === fallback) { row.oldSourceReason ??= 'prebuild-failed'; continue }
    if (now[i].scripts !== null && ctx.prebuiltScripts !== undefined && ctx.prebuiltScripts !== now[i].scripts) { row.oldSourceReason ??= 'prebuild-scripts-changed'; continue }
    if (checkout.paths.uncovered || !resolvesInside(checkout.root, ctx.config.projectDir, now[i].args)) { row.oldSourceReason ??= 'path-not-covered'; continue }
    fresh.push({ row, key: keys[i].key, evidence: { base: { state: row.base.state, reason: row.base.reason }, at: at.get(row), proofId: ctx.proofId, commit: ctx.commit } })
  }
}

async function buildEntry({ job, entry, i, tests, options }) {
  const { signal } = job.controller
  const { cwd, timeoutMs, config: { entries, projectDir } } = options
  const tree = job.tree = baseWorktree({ ...options, signal, canonical: true, watchPaths: true })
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
      if (status === 'green' && !tree.keep) return { ...checkout, run: tree.run, rejected }
    }
  } finally { job.activeRoot = undefined }
  return null
}

export function prepareBaseProof(input, deps = {}) {
  const { cwd, base, lane, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS, tests } = input
  const config = proofConfig(input)
  const run = deps.runSuite ?? runSuite
  const output = proofOutput(), spent = {}, runCommand = timed(spent, 'base', proofCommand(output, lane, run))
  const filtered = tests !== undefined
  // The scripts these checkouts were prepared with: undefined when there is none to build, and false matches nothing.
  let scripts
  try {
    if (config.entries?.some((entry) => entry.build) && (!filtered || matchedBuilds(tests, config.entries).size)) scripts = scriptDigest(config.projectDir)
  } catch { scripts = false }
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
    cwd, base, config, filtered, output, spent, scripts,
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
          // A speculative job this proof does not wait for can still fail its cleanup while the work runs.
          result = !unproven ? await work(checkouts, failures, () => !!unproven || [...builds.values()].some((job) => job.tree?.keep)) : null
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

// Where a row of each entry lands. A build entry with no miss needs no checkout, and its files stay out of the shared one.
function rowHomes(entries, checkouts, fallback, { rows, hits }) {
  const built = matchedBuilds(rows.filter((row) => !hits.has(row)), entries)
  return (index) => checkouts?.get(index) ?? (entries[index]?.build && !built.has(index) ? undefined : fallback)
}

function copyRowFiles(entries, checkouts, fallback, ctx, bare) {
  const { cwd, rows, tests } = ctx
  const runners = new Map(), setups = new Map(), copiedPaths = new Map(), checkoutOf = new Map()
  const homeOf = rowHomes(entries, checkouts, fallback, ctx)
  for (const [i, row] of rows.entries()) {
    const index = matchedIndex(row.file, entries), entry = entries[index]
    const home = homeOf(index)
    row.reason ??= rejectRow(cwd, tests[i], entry, home ?? { root: cwd })
    if (row.reason) continue
    // An unbuilt checkout runs nothing; only a reused row can be runnable there.
    const checkout = home?.unbuilt ? undefined : home
    if (entry) runners.set(row, { entry, checkout: checkout ?? bare })
    // No old-source checkout: this row reuses its old-source result.
    if (!checkout) continue
    checkoutOf.set(row, checkout)
    // A reused row's setup still runs: a miss in this checkout may depend on it.
    if (entry?.setup) setups.set(entry, checkout)
    if (!copiedPaths.has(checkout)) copiedPaths.set(checkout, new Set())
    for (const p of testPaths(tests[i])) {
      const dest = join(checkout.root, p)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(cwd, p), dest)
      copiedPaths.get(checkout).add(p)
    }
  }
  return { runners, setups, copiedPaths, checkoutOf }
}

function classifyBaseFailure(test, run, copied) {
  const output = [run.stdout, run.stderr]
  const names = (path) => output.some((stream) => typeof stream === 'string' && stream.includes(path))
  if (testPaths(test).some(names)) return 'base-test-uncompilable'
  return [...copied].some(names) ? 'base-does-not-build' : 'base-build-unmeasured'
}

export const entryTestCommand = (entry, { file, title }, report, projectDir) => entryCommand(entry.run, { ...entryValues(file, title, report), projectDir })
// The events that are the named test, and whether one with its title could not be placed in a file.
function titleMatches(events, dir, { file, title }) {
  let unresolved = false
  const hits = events.filter((e) => {
    if (e?.name !== title || typeof e.file !== 'string') return false
    let root, path
    try { root = realpathSync(dir) } catch { unresolved = true; return false }
    try { path = realpathSync(e.file) } catch (error) { unresolved ||= !['ENOENT', 'ENOTDIR'].includes(error.code); return false }
    return relative(root, path).split(sep).join('/') === file
  })
  return { hits, unresolved }
}
export const nodeTitleHits = (events, dir, test) => titleMatches(events, dir, test).hits

// A cancelled run, like an unmeasured one, was not heard to the end.
const finished = (run) => run.status === 'green' || run.status === 'red'

async function runnerSide(row, side, { entry, checkout, report, test, copied }, { cwd, baseRef, timeoutMs, sides, projectDir, unkept, cache }) {
  const { root, run: runInTree } = checkout, dir = side === 'base' ? root : cwd, runCommand = sides[side]
  const values = { ...entryValues(row.file, row.title, report), projectDir }
  const [command, ...args] = entryTestCommand(entry, row, report, projectDir)
  const run = await runInTree({ cwd: dir, command, args, timeoutMs }, runCommand)
  // A retired checkout refuses without running: the row keeps that failure, but its old source was not measured.
  if (side === 'base' && cache && run.refused) row.oldSource = 'not-run'
  if (!finished(run)) { row[side] = { state: null, reason: run.reason }; row.reason ??= run.reason; return }
  const { bytes, xml, events, missing } = readJUnitReport(report)
  if (side === 'base' && run.status === 'green' && xml !== undefined && events === null) {
    row.base = { state: null, reason: 'base-report-malformed', reportBytes: bytes.length, reportHead: xml.match(/^.{0,500}/su)[0] }
    return
  }
  const hits = titleHits(events, row.title)
  let listing
  if ((xml === undefined || events?.length === 0) && entry.list) {
    const [command, ...args] = entryCommand(entry.list, values)
    listing = await runInTree({ cwd: dir, command, args, timeoutMs }, runCommand)
    // What the listing would have said is unknown, so no verdict that rests on it is kept.
    if (side === 'base' && !finished(listing)) unkept.add(row)
  }
  const candidates = events?.length ? events.flatMap(eventTitles) : (listing?.status === 'green' ? listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [])
  row[side] = hits?.length ? testState(hits)
    : events || (xml === undefined && (run.status === 'green' || (run.status === 'red' && listing?.status === 'green')))
      ? { state: null, reason: 'title-unmatched', nearest: nearestTitle(candidates, row.title) }
      : { state: null, reason: side === 'base' ? 'base-does-not-build' : 'no-report' }
  if (side === 'base' && row.base.reason === 'base-does-not-build') {
    if (missing && entry.manifest && await packageAbsent(cwd, baseRef, row.file, entry.manifest, timeoutMs, runCommand)) row.base.reason = 'base-package-absent'
    else if (missing && entry.newTestFile === true && await commitAbsent(cwd, baseRef, row.file, timeoutMs, runCommand)) row.base.reason = 'base-test-absent'
    else row.base.reason = classifyBaseFailure(test, run, copied)
  }
}

async function nodeTestRows(rows, runTracked, root, { cwd, timeoutMs, sides, hits, at, cache }) {
  for (const [file, fileRows] of Map.groupBy(rows, (row) => row.file)) {
    const measured = fileRows.filter((row) => !hits.has(row)), built = new Map()
    for (const [side, targets, places] of [['base', measured, at], ['build', fileRows, built]]) {
      if (!targets.length) continue
      const dir = side === 'base' ? root : cwd
      const run = await testEvents({ cwd: dir, files: [file], timeoutMs }, { runSuite: (spec) => runTracked(spec, sides[side]) })
      if (!finished(run)) {
        for (const row of targets) { row[side] = { state: null, reason: run.reason }; row.reason ??= run.reason }
        if (side === 'base' && cache && run.refused) for (const row of targets) row.oldSource = 'not-run'
        continue
      }
      for (const row of targets) {
        const { hits: found, unresolved } = titleMatches(run.events, dir, row)
        // A lost line or an unplaced event may be a second match.
        if (unresolved || run.unread) { row[side] = { state: null, reason: 'ambiguous' }; continue }
        row[side] = testState(found)
        if (found.length === 1) places.set(row, { line: found[0].line, column: found[0].column })
      }
    }
    for (const row of fileRows) {
      if (row.reason) continue
      const a = at.get(row), b = built.get(row)
      const identity = !!a && !!b && Number.isInteger(a.line) && Number.isInteger(a.column) && a.line === b.line && a.column === b.column
      row.proven = row.base.state === 'red' && row.build.state === 'green' && identity
      row.reason = row.proven ? null : row.base.state !== 'red' ? 'proof-not-red-on-base' : 'proof-not-green'
    }
  }
}

async function measure(entries, checkouts, fallback, ctx) {
  const { rows, tests, timeoutMs, sides, projectDir, hits, at } = ctx
  for (const [row, found] of hits) {
    Object.assign(row, { base: { ...found.base }, oldSource: 'reused', measuredBy: found.proofId })
    at.set(row, found.at)
  }
  // Every setup, test and list command starts here. Both checkouts' build sides run in the lane, so once one command
  // cannot be cleaned up, none follows on either side or in any checkout.
  let unproven = false
  const tracked = (checkout) => async (spec, runner) => {
    if (unproven || ctx.prebuildUnproven?.()) return { ...unmeasured('cleanup-unproven'), stdout: '', refused: true }
    const result = await checkout.run(spec, runner)
    if (result?.cleanup === 'unproven') unproven = true
    return result
  }
  // Rows with no old-source checkout run their build side here. Their reports stay only if one of these, not some
  // other checkout's command, could not be cleaned up.
  let bareUnproven = false
  const bare = { run: async (spec, runner) => {
    const result = await runner(spec)
    if (result?.cleanup === 'unproven') bareUnproven = true
    return result
  } }
  const { runners, setups, copiedPaths, checkoutOf } = copyRowFiles(entries, checkouts, fallback, ctx, bare)
  for (const [entry, checkout] of setups) {
    const [command, ...args] = splitCommand(entry.setup, projectDir)
    const setup = await tracked(checkout)({ cwd: checkout.root, command, args, timeoutMs }, sides.base)
    if (setup.status !== 'green') return unmeasured(setup.status === 'red' ? 'setup-failed' : setup.reason)
  }
  const reports = new Map()
  try {
    for (const [i, row] of rows.entries()) {
      if (!runners.has(row) || row.reason) continue
      const { entry, checkout } = runners.get(row)
      if (!reports.has(checkout)) reports.set(checkout, mkdtempSync(checkout.tmp ? join(checkout.tmp, 'reports-') : join(tmpdir(), 'crew-proof-reports-')))
      for (const side of hits.has(row) ? ['build'] : ['base', 'build']) {
        const report = join(reports.get(checkout), `report-${i}-${side}.xml`)
        await runnerSide(row, side, { entry, checkout: { root: checkout.root, run: tracked(checkout) }, report, test: tests[i], copied: copiedPaths.get(checkout) }, ctx)
      }
      if (row.reason) continue
      const baseProven = provedOldSource(row.base)
      row.proven = baseProven && row.build.state === 'green'
      row.reason = row.proven ? null : !baseProven ? 'proof-not-red-on-base' : 'proof-not-green'
    }
  } finally {
    // Decided before the Node rows run: they write no report here.
    if (reports.has(bare) && !bareUnproven) {
      rmSync(reports.get(bare), { recursive: true, force: true })
      reports.delete(bare)
    }
  }
  await nodeTestRows(rows.filter((r) => !r.reason && !runners.has(r)), tracked(fallback ?? bare), fallback?.root, ctx)
  rememberEvidence(ctx, fallback, checkoutOf)
  if (unproven) return { ...unmeasured('cleanup-unproven'), kept: reports.get(bare), detail: 'command cleanup unproven' }
  return rows.every((r) => r.proven) ? { status: 'green', reason: null } : { status: 'red', reason: 'proof-unproven' }
}

async function usePreparedBase(commit, input, config, deps, ctx, cold, recordBuild) {
  const { cwd, rows, timeoutMs, output, hits, spent } = ctx
  // Only rows without a reusable result need an old-source checkout.
  const tests = ctx.tests.filter((_, i) => !hits.has(rows[i]))
  const use = async (warm) => {
    const { entries } = config
    const selected = matchedBuilds(tests, entries)
    if (!selected.size) {
      const cleanup = await warm.dispose()
      captureProofOutput(output, warm.output)
      return cleanup
    }
    let failures
    ctx.prebuiltScripts = warm.scripts
    const consumed = await warm.consume(selected, tests, (checkouts, failed, unproven) => {
      failures = failed
      ctx.prebuildUnproven = unproven
      // Names can change after filtered preparation. Never run a newly runnable row on an unbuilt tree.
      for (const test of tests) {
        const index = matchedIndex(test.file, entries), checkout = checkouts.get(index)
        if (checkout?.unbuilt && !rejectRow(cwd, test, entries[index], checkout)) checkouts.delete(index)
      }
      if (!checkouts.size) return null
      if (tests.every(({ file }) => checkouts.has(matchedIndex(file, entries)))) return measure(entries, checkouts, undefined, ctx)
      return cold(checkouts, failures)
    })
    captureProofOutput(output, warm.output)
    if (!consumed) return undefined
    if (warm.spent?.base !== undefined) spent.base = (spent.base ?? 0) + warm.spent.base
    recordBuild(consumed.build)
    return consumed.result ?? await cold(null, failures)
  }
  const prepared = deps.preparedBase
  const matching = prepared && prepared.cwd === cwd && prepared.base === commit && JSON.stringify(prepared.config) === JSON.stringify(config)
  const result = prepared ? (matching ? await use(prepared) : await prepared.dispose()) : undefined
  if (commit && (matching ? result === undefined : !result)) {
    return use(prepareBaseProof({ ...input, tests, base: commit, timeoutMs }, deps))
  }
  return result
}

export async function proveTests(input = {}, deps = {}) {
  const output = proofOutput(), fresh = []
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
    // Without a caller's cache every row is measured and nothing is kept.
    const cache = deps.proofCache, spent = deps.spent ?? {}
    // The link listing names every file of the commit, so it stays out of the captured output.
    const listCommand = proofCommand(output, input.lane, run, addSleepCredit)
    const known = cache ? await reusableEvidence(cache, tests, { cwd, commit, config, timeoutMs, runCommand, listCommand }) : { keys: [], hits: new Map() }
    const hits = new Map([...known.hits].map(([i, found]) => [rows[i], found]))
    known.keys.forEach(({ refused }, i) => { if (refused) rows[i].oldSourceReason = refused })
    const misses = tests.filter((_, i) => !hits.has(rows[i]))
    const sides = { base: timed(spent, 'base', runCommand), build: timed(spent, 'build', runCommand) }
    const ctx = { cwd, rows, tests, commit, config, baseRef, timeoutMs, sides, output, spent, hits, at: new Map(), unkept: new Set(), fresh, keys: known.keys, cache, proofId: deps.proofId, projectDir: config.projectDir }
    const cold = (checkouts, failures) => useBaseWorktree({ cwd, base: baseRef, timeoutMs, runCommand: sides.base, onWorktreeSetup: deps.onWorktreeSetup, config, watchPaths: true }, async (fallback, setup) => {
      const { entries } = fallback
      // A runnable build miss keeps the cold fallback; a rejected row does not discard another entry's build.
      const buildMiss = misses.some((test) => {
        const index = matchedIndex(test.file, entries)
        return entries[index]?.build && !checkouts?.has(index) && !rejectRow(cwd, test, entries[index], fallback)
      })
      if (buildMiss) checkouts = null
      const homeOf = rowHomes(entries, checkouts, fallback, ctx)
      // Its files then share the fallback, which no reused result there was measured beside: measure those rows again.
      if (buildMiss) for (const row of rows) if (homeOf(matchedIndex(row.file, entries)) === fallback && ctx.hits.delete(row)) row.oldSourceReason ??= 'prebuild-failed'
      let needsSetup = false, failedSetup
      for (const [i, row] of rows.entries()) {
        const index = matchedIndex(row.file, entries), home = homeOf(index)
        row.reason = rejectRow(cwd, tests[i], entries[index], home ?? fallback)
        // Every row copied into the shared checkout needs it set up, reused or not.
        if (!row.reason && home === fallback) {
          needsSetup = true
          failedSetup ??= failures?.get(index)
        }
      }
      if (needsSetup) {
        const failed = failedSetup ?? (ctx.prebuildUnproven?.() ? unmeasured('cleanup-unproven') : await setup())
        if (failed) return failed
      }
      return measure(entries, checkouts, fallback, ctx)
    })
    if (!misses.length) {
      result = await deps.preparedBase?.dispose() ?? await measure(config.entries, null, undefined, ctx)
    } else {
      result = await usePreparedBase(commit, input, config, deps, ctx, cold, (entries) => { build = entries })
      result ??= await cold()
    }
  } catch { result = unmeasured('runner-threw') }
  // Only now is the attempt's sleep credit final, prebuild and cleanup included. A result measured across host
  // sleep, or with no clock to tell, is not kept: the sleep re-run measures it again.
  for (const { row, key, evidence } of fresh) {
    if (output.sleep_credited_s !== undefined) row.oldSourceReason ??= 'sleep-credited'
    else if (result.status === 'green' || result.status === 'red') deps.proofCache.set(key, evidence)
  }
  if (deps.proofCache) for (const row of rows) row.oldSource ??= row.base.reason === 'not-run' ? 'not-run' : 'measured'
  const { stdout, stderr, ...credit } = output
  return { ...result, rows, ...(build.length ? { build } : {}), ...(result.status === 'green' ? {} : { stdout, stderr }), ...credit }
}
