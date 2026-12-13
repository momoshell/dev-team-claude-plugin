import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { byteLength, countLFLines, splitLFLines } from '../text-bounds.mjs'
import { parseGroundLine, redactDelta, redactedWindow, scrubDelta } from './advisor-redaction.ts'

// Past this size only the head of an untracked text file is kept.
const UNTRACKED_READ_CAP_BYTES = 1024 * 1024
// Past the read cap an untracked file's lines are counted by streaming up to this size; beyond it they are unknown.
const UNTRACKED_COUNT_CAP_BYTES = 64 * 1024 * 1024
const UNTRACKED_HEAD_BYTES = 64 * 1024

function readFileHead(path, bytes) {
  const fd = openSync(path, 'r')
  try { const buffer = Buffer.alloc(bytes); return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)) } finally { closeSync(fd) }
}

// Newlines in the file plus a last unterminated line, or null past the cap.
function countFileLines(path, cap) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    const state = {}
    let total = 0, count = 0
    for (;;) {
      const got = readSync(fd, buffer, 0, buffer.length, null)
      if (!got) break
      total += got
      if (total > cap) return null
      count = countLFLines(buffer.subarray(0, got), state)
    }
    return count
  } finally { closeSync(fd) }
}
export const EXCERPT_LINES = 12
// The pre-return consult's own, larger view: the whole working diff, bounded by bytes rather than by entries.
export const PRE_RETURN_DIFF_BUDGET_BYTES = 48 * 1024
// The omitted_files entries that say the window is incomplete in a way names cannot (not file paths).
export const PRE_RETURN_INCOMPLETE = '(working diff over the git output limit: list may be incomplete)'
const GIT_TIMEOUT_MS = 5000
const DIFF_MAX_BUFFER_BYTES = 16 * 1024 * 1024

function gitOverflow(err) {
  const code = String(err?.code || '')
  const message = String(err?.message || err || '')
  return code === 'ENOBUFS' || /maxbuffer|stdout maxBuffer|buffer length/i.test(`${code} ${message}`)
}

const asText = (value) => Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '')
const nulNames = (text) => text.split('\0').filter(Boolean)

function boundedGit(cwd, exec, decode = (value) => value) {
  return (args) => {
    try {
      const output = decode(exec('git', args, {
        cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: DIFF_MAX_BUFFER_BYTES, encoding: null,
        stdio: ['ignore', 'pipe', 'ignore'],
      }))
      return { output, overflow: false }
    } catch (err) {
      return gitOverflow(err) ? { get output() { return err.stdout }, overflow: true } : null
    }
  }
}

const listUntracked = (run) => run(['ls-files', '--others', '--exclude-standard', '-z'])
const saturatedSize = () => ({ bytes: DIFF_MAX_BUFFER_BYTES, truncated: true })

export function gitDiffSize({ cwd, deps = {} } = {}) {
  if (typeof cwd !== 'string' || !cwd) return null
  const run = boundedGit(cwd, deps.execFileSync || execFileSync)
  const statSize = deps.fileSize || ((path) => statSync(path).size)
  const diff = run(['--no-pager', 'diff', 'HEAD'])
  if (!diff) return null
  if (diff.overflow) return saturatedSize()
  const untracked = listUntracked(run)
  if (!untracked) return null
  if (untracked.overflow) return saturatedSize()
  let bytes = Buffer.isBuffer(diff.output) ? diff.output.length : byteLength(diff.output)
  const names = nulNames(asText(untracked.output))
  try {
    for (const name of names) bytes += Number(statSize(resolve(String(cwd || ''), name))) || 0
  } catch { return null }
  return { bytes, truncated: false }
}

function parseUnifiedDiff(text) {
  let lines = 0
  const files = new Map()
  let current = null
  let removed = null
  let header = false
  let newLine = 0
  let oldLine = 0
  const keep = (name, text) => {
    if (!files.has(name)) files.set(name, [])
    files.get(name).push(text)
  }
  for (const row of text.split('\n')) {
    // '--- ' and '+++ ' are file headers only before a file's first hunk; inside a hunk they are content.
    if (row.startsWith('diff --git ')) { current = null; removed = null; header = true; continue }
    if (header && row.startsWith('+++ ')) {
      const name = row.slice(4).replace(/\t.*$/, '')
      if (name !== '/dev/null') { current = name.replace(/^b\//, ''); if (!files.has(current)) files.set(current, []) }
      continue
    }
    // A removed line is grounded at its old path and line, so a deletion-only change can still be reviewed.
    if (header && row.startsWith('--- ')) {
      const name = row.slice(4).replace(/\t.*$/, '')
      removed = name === '/dev/null' ? null : name.replace(/^a\//, '')
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) { header = false; oldLine = Number(hunk[1]); newLine = Number(hunk[2]); continue }
    if (header) continue
    if (row.startsWith('+')) {
      lines += 1
      const kept = current === null ? null : files.get(current)
      if (kept) kept.push(`${current}:${newLine}: ${row.slice(1)}`)
      newLine += 1
    } else if (row.startsWith('-')) {
      lines += 1
      if (removed !== null) keep(removed, `${removed}:${oldLine}: (removed) ${row.slice(1)}`)
      oldLine += 1
    }
  }
  // Keep all available grounded lines for pre-return. The growth window scrubs
  // each file before taking its first EXCERPT_LINES.
  return { lines, files: [...files].filter(([, kept]) => kept.length).map(([path, kept]) => ({ path, lines: kept })) }
}

function readUntracked(names, { cwd, statSize, head, read, countLines }) {
  let lines = 0, unknown = false
  const files = [], partialFiles = []
  try {
    for (const name of names) {
      const absolute = resolve(String(cwd), name)
      const size = Number(statSize(absolute)) || 0
      // Past the read cap only the head is kept; the line count is streamed up to the count cap, then unknown.
      const large = size > UNTRACKED_READ_CAP_BYTES
      const buffer = large ? head(absolute, UNTRACKED_HEAD_BYTES) : read(absolute)
      const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''))
      if (bytes.includes(0)) continue
      const text = bytes.toString('utf8')
      if (!text) continue
      if (large) partialFiles.push(name)
      const rows = splitLFLines(text)
      const counted = large ? countLines(absolute, UNTRACKED_COUNT_CAP_BYTES) : rows.length
      if (counted === null) unknown = true
      else lines += counted
      const grounded = rows.map((item, index) => `${name}:${index + 1}: ${item}`)
      files.push({ path: name, lines: grounded })
    }
  } catch { return null }
  return { lines, files, partialFiles, unknown }
}

// The lane checkout's working diff against HEAD, untracked files included, as a line count (added plus removed)
// and as scrubbed, grounded `path:line: text` entries (one per changed file), with aligned redaction counts.
// An incomplete measurement has null lines; a git failure other than overflow returns null.
export function gitDiffLines({ cwd, deps = {} } = {}) {
  if (typeof cwd !== 'string' || !cwd) return null
  const run = boundedGit(cwd, deps.execFileSync || execFileSync, asText)
  const read = deps.readFileBytes || ((path) => readFileSync(path))
  const statSize = deps.fileSize || ((path) => statSync(path).size)
  const head = deps.readFileHead || readFileHead
  const countLines = deps.countFileLines || countFileLines

  const diff = run(['-c', 'core.quotepath=off', '--no-pager', 'diff', '--no-color', '--no-ext-diff', '-U0', 'HEAD'])
  if (!diff) return null
  if (diff.overflow) {
    // Past the output cap the hunks are not read at all. Failed name listings contribute nothing.
    const names = new Set()
    for (const list of [() => run(['-c', 'core.quotepath=off', '--no-pager', 'diff', '--name-only', '-z', 'HEAD']), () => listUntracked(run)]) {
      try {
        const result = list()
        if (result && !result.overflow) for (const name of nulNames(result.output)) names.add(name)
      } catch { /* unnamed */ }
    }
    return { lines: null, text: '', entries: [], entry_redactions: [], files: [], truncated: true, unread_files: [...names] }
  }
  const listing = listUntracked(run)
  if (!listing) return null
  // The tracked hunks are already available. From an incomplete listing,
  // keep only names terminated by NUL and do not read or count those files.
  const unreadFiles = listing.overflow ? asText(listing.output).split('\0').slice(0, -1).filter(Boolean) : []
  const tracked = parseUnifiedDiff(diff.output)
  const untracked = readUntracked(listing.overflow ? [] : nulNames(listing.output), { cwd, statSize, head, read, countLines })
  if (!untracked) return null
  const unknown = listing.overflow || untracked.unknown
  const allFiles = [...tracked.files, ...untracked.files]
  // Baseline checks only read the count; pre-return packs the full files.
  let window
  const excerpts = () => {
    if (!window) {
      const scrubbed = allFiles.map((file) => redactDelta(file.lines.join('\n'), { grounded: true, end: EXCERPT_LINES }))
      window = { entries: scrubbed.map((entry) => entry.text), redactions: scrubbed.map((entry) => entry.counts) }
    }
    return window
  }
  return { lines: unknown ? null : tracked.lines + untracked.lines, get text() { return excerpts().entries.join('\n') },
    get entries() { return excerpts().entries }, get entry_redactions() { return excerpts().redactions },
    files: allFiles, partial_files: untracked.partialFiles,
    ...(unreadFiles.length ? { unread_files: unreadFiles } : {}), truncated: unknown }
}

function takeWithinBudget(lines, budgetBytes, bytes, hasPreviousLine) {
  let taken = 0
  // Spend the budget on scrubbed lines, which can be longer than the original.
  for (const line of lines) {
    const cost = byteLength(line) + (hasPreviousLine || taken ? 1 : 0)
    if (bytes + cost > budgetBytes) break
    bytes += cost
    taken++
  }
  return { taken, bytes }
}

// The pre-return consult's view of the working diff: every grounded line in order, packed into `budgetBytes`
// (UTF-8 bytes of the entries joined by newlines). A file with any line left out is named once in `omitted_files`,
// a partly shown file included, so the consult is told what it did not see. Null when git cannot say.
export function preReturnDiff({ cwd, deps = {}, budgetBytes = PRE_RETURN_DIFF_BUDGET_BYTES } = {}) {
  const diff = (deps.diffLines || ((path) => gitDiffLines({ cwd: path, deps })))(cwd)
  if (!diff || typeof diff !== 'object') return null
  let files
  if (Array.isArray(diff.files)) files = diff.files.map((file) => ({ path: String(file?.path ?? ''), lines: (file?.lines || []).map(String) }))
  else {
    const entries = Array.isArray(diff.entries) ? diff.entries.map(String) : [String(diff.text ?? '')]
    files = entries.filter(Boolean).map((entry) => {
      const lines = entry.split('\n')
      return { path: parseGroundLine(lines[0], { allowEmptyPath: false })?.path ?? '', lines }
    })
  }
  const entries = []
  const entryRedactions = []
  const omittedFiles = []
  const redactions = {}
  let bytes = 0
  let count = 0
  // A file git could not give hunks for (output over the cap) or gave only the head of is left out, by name.
  for (const name of [...(Array.isArray(diff.unread_files) ? diff.unread_files : []), ...(Array.isArray(diff.partial_files) ? diff.partial_files : [])]) {
    if (!omittedFiles.includes(String(name))) omittedFiles.push(String(name))
  }
  // An incomplete read is stated, never passed off as a whole diff, even when no file could be named.
  if (diff.truncated === true) omittedFiles.push(PRE_RETURN_INCOMPLETE)
  for (const file of files) {
    if (!file.lines.length) continue
    const scrubbed = scrubDelta(file.lines.join('\n'), { grounded: true })
    const packed = takeWithinBudget(scrubbed.lines, budgetBytes, bytes, count > 0)
    const { taken } = packed
    if (taken) {
      const { text, counts } = redactedWindow(scrubbed, { end: taken })
      bytes = packed.bytes
      count += taken
      entries.push(text)
      entryRedactions.push(counts)
      for (const [kind, n] of Object.entries(counts)) redactions[kind] = (redactions[kind] || 0) + n
    }
    if (taken < file.lines.length && !omittedFiles.includes(file.path)) omittedFiles.push(file.path)
  }
  return { entries, entry_redactions: entryRedactions, bytes, omitted_files: omittedFiles, lines: count, redactions }
}

