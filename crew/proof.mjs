// Red on the old source and green on the build shows that a test depends on the change.
// If the old source writes no report, a new package or opted-in new test file can prove on green alone; neither is a kill proof.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, matchesGlob, relative, sep } from 'node:path'
import { literalRelative, runSuite } from './checks.mjs'
import { addSleepCredit } from './host-sleep.mjs'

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

// ADR-058: projects declare runners that emit JUnit testcase outcomes.
export function junitEvents(xml) {
  if (typeof xml !== 'string') return null
  if (xml.startsWith('\uFEFF')) xml = xml.slice(1)
  // Validate nesting before extracting outcomes; a truncated report must never prove green.
  // This deliberately rejects DTDs rather than resolving external entities.
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/[A-Za-z_:][\w:.-]*\s*>|<[A-Za-z_:][\w:.-]*(?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>/gy
  const validEntities = (text) => !/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(text) && [...text.matchAll(/&#(x[\da-fA-F]+|\d+);/g)].every(([, n]) => {
    const code = n[0] === 'x' ? parseInt(n.slice(1), 16) : Number(n)
    return code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)
  })
  for (const char of xml) {
    const code = char.codePointAt(0)
    if (!(code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff))) return null
  }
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

export async function testEvents({ cwd, files, timeoutMs }, deps = {}) {
  const run = await (deps.runSuite ?? runSuite)({ cwd, command: process.execPath, args: ['--test', `--test-reporter=${new URL('./proof-reporter.mjs', import.meta.url).href}`, '--test-reporter-destination=stdout', ...files], timeoutMs })
  const events = run.stdout.split('\n').flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
  return { status: run.status, reason: run.reason, events, stdout: run.stdout, stderr: run.stderr, ...addSleepCredit({}, run) }
}

// Refuse symlinked parents as well as the final path, including in the checkout.
function safePath(root, file, required) {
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

export const validProofEntry = (e) => e && typeof e === 'object' && !Array.isArray(e) && typeof e.match === 'string' && e.match.trim() && typeof e.run === 'string' && e.run.trim() && (!Object.hasOwn(e, 'setup') || (typeof e.setup === 'string' && e.setup.trim())) && (!Object.hasOwn(e, 'build') || (typeof e.build === 'string' && e.build.trim() && !e.build.includes('\0'))) && (!Object.hasOwn(e, 'list') || (typeof e.list === 'string' && e.list.trim())) && (!Object.hasOwn(e, 'manifest') || (typeof e.manifest === 'string' && e.manifest.trim() && !/[\/\\\0]/.test(e.manifest) && e.manifest !== '.' && e.manifest !== '..')) && (!Object.hasOwn(e, 'newTestFile') || typeof e.newTestFile === 'boolean')
export const entryCommand = (run, values) => run.trim().split(/\s+/).map((token) => token.replace(/\{(file|title|report|stem)\}/g, (_, key) => values[key]))

async function commitAbsent(cwd, base, path, timeoutMs, runCommand) {
  try {
    if (!safePath(cwd, path, true) || realpathSync.native(join(cwd, path)) !== join(realpathSync.native(cwd), path)) return false
    const run = await runCommand({ cwd, command: 'git', args: ['--literal-pathspecs', 'ls-tree', '--full-tree', '--name-only', base, '--', path], timeoutMs })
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
export const validWorktreeSetup = (config) => !Object.hasOwn(config, 'worktreeSetup') || (typeof config.worktreeSetup === 'string' && config.worktreeSetup.trim() && !config.worktreeSetup.includes('\0'))

const unmeasured = (reason) => ({ status: 'unmeasured', reason })

const PROJECT_PATH = '.crew/project.json'
function proofConfig(bytes) {
  const config = JSON.parse(bytes)
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid config')
  const entries = Object.hasOwn(config, 'proof') ? config.proof : []
  if (!Array.isArray(entries) || !entries.every(validProofEntry) || !validWorktreeSetup(config)) throw new Error('invalid proof config')
  return { entries, worktreeSetup: config.worktreeSetup }
}

function baseWorktree({ cwd, base, timeoutMs, runCommand, onWorktreeSetup, signal, expectedConfig }) {
  let tmp, root, added = false, adding = false, disposal, keep = false
  const run = async (spec) => {
    if (signal?.aborted) return unmeasured('cancelled')
    const result = await runCommand({ ...spec, ...(signal ? { signal } : {}) })
    if (signal && result?.cleanup === 'unproven') keep = true
    return result
  }
  const ready = (async () => {
    tmp = mkdtempSync(join(tmpdir(), 'crew-proof-'))
    // Use a checkout like the build's, so an environment difference (a missing .git, for one) cannot supply the red.
    root = join(expectedConfig === undefined ? tmp : realpathSync(tmp), 'base')
    adding = !signal?.aborted
    const add = await run({ cwd, command: 'git', args: [...(expectedConfig === undefined ? [] : ['--no-replace-objects']), 'worktree', 'add', '--detach', '--quiet', root, base], timeoutMs })
    if (add.status !== 'green') return unmeasured(add.reason)
    added = true
    let entries = [], worktreeSetup
    try {
      if (!safePath(root, PROJECT_PATH, false)) throw new Error('unsafe config')
      const path = join(root, PROJECT_PATH)
      const bytes = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path, 'utf8') : null
      if (bytes !== null) ({ entries, worktreeSetup } = proofConfig(bytes))
      if (expectedConfig !== undefined && JSON.stringify({ entries, worktreeSetup }) !== JSON.stringify(expectedConfig)) throw new Error('config differs from commit')
    } catch { return unmeasured('invalid-project-config') }
    if (worktreeSetup !== undefined) {
      const [command, ...args] = worktreeSetup.trim().split(/\s+/)
      let setup
      try {
        setup = await run({ cwd: root, command, args, timeoutMs: WORKTREE_SETUP_TIMEOUT_MS })
        if (!setup || !['green', 'red', 'unmeasured', ...(signal ? ['cancelled'] : [])].includes(setup.status) || (setup.status !== 'green' && (typeof setup.reason !== 'string' || !setup.reason))) throw new Error('malformed result')
      } catch { setup = unmeasured('runner-threw') }
      const reason = setup.status === 'green' ? null : setup.reason
      try { await onWorktreeSetup?.({ command: worktreeSetup, status: setup.status, reason }) } catch { /* Instrumentation must not affect the check. */ }
      if (setup.status !== 'green') return unmeasured(setup.status === 'red' ? 'setup-failed' : reason)
    }
    return { root, tmp, entries }
  })().catch(() => unmeasured('runner-threw'))
  const dispose = () => disposal ??= ready.then(async () => {
    // Two forces remove locked worktrees. Never delete under Git if removal failed, or under a possibly live command.
    let registered = added || (root && existsSync(join(root, '.git')))
    if (signal && adding && !registered && !keep) {
      // An interrupted add can leave a registration even before writing the checkout's .git file.
      try {
        const list = await runCommand({ cwd, command: 'git', args: ['worktree', 'list', '--porcelain', '-z'], timeoutMs })
        if (list?.status === 'green' && typeof list.stdout === 'string') registered = list.stdout.split('\0').includes(`worktree ${root}`)
        else keep = true
      } catch { keep = true }
    }
    if (!keep && registered) {
      try {
        const removed = await runCommand({ cwd, command: 'git', args: ['worktree', 'remove', '--force', '--force', root], timeoutMs })
        keep = removed?.status !== 'green'
      } catch { keep = true }
    }
    if (keep) return { ...unmeasured('cleanup-unproven'), kept: root }
    if (tmp) try { rmSync(tmp, { recursive: true, force: true }) } catch { return { ...unmeasured('cleanup-unproven'), kept: tmp } }
    return null
  })
  return { ready, run, dispose }
}

export async function withBaseWorktree(options, work) {
  const tree = baseWorktree(options)
  const ready = await tree.ready
  let result = ready
  if (ready.root) try { result = await work(ready.root, ready.tmp, ready.entries) } catch { result = unmeasured('runner-threw') }
  return await tree.dispose() ?? result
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

// Discovery is separate from measured proof commands; never include config bytes in proof output.
const proofGit = (cwd, timeoutMs, args, signal) => runSuite({ cwd, command: 'git', args: ['--no-replace-objects', ...args], timeoutMs, signal })
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
async function resolveProofBase(cwd, base, timeoutMs) {
  if (oid.test(base)) return base
  const result = await proofGit(cwd, timeoutMs, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])
  const sha = result.stdout?.trim()
  return result.status === 'green' && oid.test(sha) ? sha : null
}
const matchedEntry = (file, entries) => entries.find((e) => matchesGlob(file, e.match))
const matchedBuilds = (tests, entries) => new Set(tests.map(({ file }) => matchedEntry(file, entries)).filter((e) => e?.build))

export function prepareBaseProof({ cwd, base, lane, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS, tests }, deps = {}) {
  const controller = new AbortController(), { signal } = controller
  const output = proofOutput(), runCommand = proofCommand(output, lane, deps.runSuite ?? runSuite)
  let tree, consuming, disposal, unproven
  const ready = (async () => {
    if (!oid.test(base)) return null
    const entry = await proofGit(cwd, timeoutMs, ['ls-tree', base, '--', PROJECT_PATH], signal)
    const blob = /^100(?:644|755) blob ([0-9a-f]+)\t\.crew\/project\.json\n$/.exec(entry.stdout)?.[1]
    if (entry.status !== 'green' || !blob || signal.aborted) return null
    const config = await proofGit(cwd, timeoutMs, ['cat-file', 'blob', blob], signal)
    if (config.status !== 'green' || signal.aborted) return null
    const expectedConfig = proofConfig(config.stdout), { entries } = expectedConfig
    if (!(tests ? matchedBuilds(tests, entries).size : entries.some((e) => e.build))) return null
    tree = baseWorktree({ cwd, base, timeoutMs, runCommand, onWorktreeSetup: deps.onWorktreeSetup, signal, expectedConfig })
    const checkout = await tree.ready
    if (!checkout.root || signal.aborted) return null
    const selected = tests ? matchedBuilds(tests, checkout.entries) : new Set(checkout.entries.filter((e) => e.build))
    const builds = new Map()
    for (const entry of checkout.entries) {
      if (signal.aborted) return null
      if (!selected.has(entry)) continue
      const [command, ...args] = entry.build.trim().split(/\s+/)
      let result
      try { result = await tree.run({ cwd: checkout.root, command, args, timeoutMs }) } catch { result = unmeasured('runner-threw') }
      builds.set(entry, result?.status === 'green')
      if (result?.cleanup === 'unproven') return null
    }
    return { ...checkout, builds }
  })().catch(() => null)
  const clean = async () => unproven = await tree?.dispose() ?? null
  return {
    cwd, base, output,
    consume(work) {
      if (disposal || consuming) return undefined
      return consuming = (async () => {
        let result
        try {
          const checkout = await ready
          result = disposal ? null : await work(checkout)
        } catch { result = unmeasured('runner-threw') }
        return await clean() ?? result
      })()
    },
    dispose() {
      return disposal ??= (async () => {
        controller.abort()
        if (consuming) { await consuming; return unproven }
        await ready
        return clean()
      })()
    },
  }
}

export async function proveTests(input = {}, deps = {}) {
  const output = proofOutput()
  const runCommand = proofCommand(output, input?.lane, deps.runSuite ?? runSuite)
  let result, rows = []
  try {
    const { cwd, base = 'HEAD', tests, timeoutMs = PROOF_TIMEOUT_DEFAULT_MS } = input ?? {}
    if (typeof cwd !== 'string' || !cwd || typeof base !== 'string' || !/^[^-\s]\S*$/.test(base) || !Array.isArray(tests) || !tests.length || !tests.every((t) => t && typeof t.file === 'string' && t.file && typeof t.title === 'string' && t.title && (!Object.hasOwn(t, 'support') || (Array.isArray(t.support) && t.support.length > 0 && t.support.every((p) => typeof p === 'string' && p))))) return { ...unmeasured('invalid-input'), rows, ...output }
    const commit = await resolveProofBase(cwd, base, timeoutMs)
    const notRun = () => ({ state: null, reason: 'not-run' })
    rows = tests.map(({ file, title }) => ({ file, title, base: notRun(), build: notRun(), proven: false, reason: null }))
    const measure = async (root, tmp, entries) => {
      const runners = new Map()
      const copiedPaths = new Set()
      for (const [i, row] of rows.entries()) {
        const paths = [row.file, ...(tests[i].support ?? [])]
        const entry = matchedEntry(row.file, entries)
        if (entry) runners.set(row, entry)
        if (!entry && !/\.[cm]?js$/.test(row.file)) row.reason = 'unsupported-runner'
        else if (!paths.every((p) => literalRelative(p) && safePath(cwd, p, true) && safePath(root, p, false))) row.reason = 'unsafe-path'
        else for (const p of paths) {
          const dest = join(root, p)
          mkdirSync(dirname(dest), { recursive: true })
          copyFileSync(join(cwd, p), dest)
          copiedPaths.add(p)
        }
      }
      for (const entry of new Set([...runners].filter(([row]) => !row.reason).map(([, entry]) => entry))) {
        if (!entry.setup) continue
        const [command, ...args] = entry.setup.trim().split(/\s+/)
        const setup = await runCommand({ cwd: root, command, args, timeoutMs })
        if (setup.status !== 'green') return unmeasured(setup.status === 'red' ? 'setup-failed' : setup.reason)
      }
      let reports
      for (const [i, row] of rows.entries()) {
        const entry = runners.get(row)
        if (!entry || row.reason) continue
        for (const [side, dir] of [['base', root], ['build', cwd]]) {
          const report = join(reports ??= mkdtempSync(join(tmp, 'reports-')), `report-${i}-${side}.xml`)
          const values = { file: row.file, title: row.title, report, stem: basename(row.file, extname(row.file)) }
          const [command, ...args] = entryCommand(entry.run, values)
          const run = await runCommand({ cwd: dir, command, args, timeoutMs })
          if (run.status === 'unmeasured') { row[side] = { state: null, reason: run.reason }; row.reason = run.reason; break }
          let bytes, xml, events
          try { bytes = readFileSync(report); xml = bytes.toString('utf8'); events = junitEvents(xml) } catch {}
          if (side === 'base' && run.status === 'green' && xml !== undefined && events === null) {
            row.base = { state: null, reason: 'base-report-malformed', reportBytes: bytes.length, reportHead: xml.match(/^.{0,500}/su)[0] }
            continue
          }
          const hits = events?.filter((e) => row.title === e.name || (e.classname && (row.title === `${e.classname}.${e.name}` || row.title === `${e.classname}::${e.name}`)))
          let listing
          if ((xml === undefined || events?.length === 0) && entry.list) {
            const [command, ...args] = entryCommand(entry.list, values)
            listing = await runCommand({ cwd: dir, command, args, timeoutMs })
          }
          const candidates = events?.length ? events.flatMap((e) => e.classname ? [e.name, `${e.classname}.${e.name}`, `${e.classname}::${e.name}`] : [e.name]) : (listing?.status === 'green' ? listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [])
          row[side] = hits?.length ? testState(hits) : events || (xml === undefined && (run.status === 'green' || (run.status === 'red' && listing?.status === 'green'))) ? { state: null, reason: 'title-unmatched', nearest: nearestTitle(candidates, row.title) } : { state: null, reason: side === 'base' ? 'base-does-not-build' : 'no-report' }
          if (side === 'base' && commit && xml === undefined && row.base.reason === 'base-does-not-build' && entry.manifest && await packageAbsent(cwd, commit, row.file, entry.manifest, timeoutMs, runCommand)) row.base.reason = 'base-package-absent'
          if (side === 'base' && commit && xml === undefined && row.base.reason === 'base-does-not-build' && entry.newTestFile === true && await commitAbsent(cwd, commit, row.file, timeoutMs, runCommand)) row.base.reason = 'base-test-absent'
          if (side === 'base' && row.base.reason === 'base-does-not-build') {
            const output = [run.stdout, run.stderr]
            const names = (path) => output.some((stream) => typeof stream === 'string' && stream.includes(path))
            if ([row.file, ...(tests[i].support ?? [])].some(names)) row.base.reason = 'base-test-uncompilable'
            else if (![...copiedPaths].some(names)) row.base.reason = 'base-build-unmeasured'
          }
        }
        if (row.reason) continue
        const baseProven = row.base.state === 'red' || row.base.reason === 'base-package-absent' || row.base.reason === 'base-test-absent'
        row.proven = baseProven && row.build.state === 'green'
        row.reason = row.proven ? null : !baseProven ? 'proof-not-red-on-base' : 'proof-not-green'
      }
      const files = [...new Set(rows.filter((r) => !r.reason && !runners.has(r)).map((r) => r.file))]
      for (const file of files) {
        const fileRows = rows.filter((r) => !r.reason && !runners.has(r) && r.file === file)
        const hits = (events, dir, row) => events.filter((e) => {
          if (e?.name !== row.title || typeof e.file !== 'string') return false
          try { return relative(realpathSync(dir), realpathSync(e.file)).split(sep).join('/') === row.file } catch { return false }
        })
        const runs = {}
        for (const [side, dir] of [['base', root], ['build', cwd]]) {
          const run = await testEvents({ cwd: dir, files: [file], timeoutMs }, { runSuite: runCommand })
          if (run.status === 'unmeasured') {
            for (const row of fileRows) { row[side] = { state: null, reason: run.reason }; row.reason = run.reason }
            break
          }
          runs[side] = run.events
          for (const row of fileRows) row[side] = testState(hits(run.events, dir, row))
        }
        if (!runs.build) continue
        for (const row of fileRows) {
          const a = hits(runs.base, root, row), b = hits(runs.build, cwd, row)
          const identity = a.length === 1 && b.length === 1 && Number.isInteger(a[0].line) && Number.isInteger(a[0].column) && a[0].line === b[0].line && a[0].column === b[0].column
          row.proven = row.base.state === 'red' && row.build.state === 'green' && identity
          row.reason = row.proven ? null : row.base.state !== 'red' ? 'proof-not-red-on-base' : 'proof-not-green'
        }
      }
      return rows.every((r) => r.proven) ? { status: 'green', reason: null } : { status: 'red', reason: 'proof-unproven' }
    }
    const prepared = deps.preparedBase
    const use = async (warm) => {
      if (!warm) return null
      const consumption = warm.consume(async (checkout) => {
        if (!checkout) return null
        const { root, tmp, entries, builds } = checkout
        const selected = matchedBuilds(tests, entries)
        // A failure may have changed shared files. Discard the entire tree before trying selected runners alone.
        if (!selected.size || [...selected].some((e) => builds.get(e) !== true)) return null
        if ([...builds.values()].includes(false)) return undefined // Reprepare only the selected builds.
        return measure(root, tmp, entries)
      })
      if (!consumption) return undefined
      const result = await consumption
      captureProofOutput(output, warm.output)
      return result
    }
    const matching = prepared && prepared.cwd === cwd && prepared.base === commit
    if (prepared) result = matching ? await use(prepared) : await prepared.dispose()
    if (commit && (matching ? result === undefined : !result)) {
      result = await use(prepareBaseProof({ cwd, base: commit, lane: input.lane, timeoutMs, tests }, deps))
    }
    result ??= await withBaseWorktree({ cwd, base: commit ?? base, timeoutMs, runCommand, onWorktreeSetup: deps.onWorktreeSetup }, measure)
  } catch { result = unmeasured('runner-threw') }
  const { stdout, stderr, ...credit } = output
  return { ...result, rows, ...(result.status === 'green' ? {} : { stdout, stderr }), ...credit }
}
