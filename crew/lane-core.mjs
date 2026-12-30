// Shared lane-core helpers (S1-13).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

// What a check script may not hold: any control or format character other than newline and tab.
export const UNSAFE_SCRIPT_CHAR = /[^\P{Cc}\n\t]|[\p{Cf}\u2028\u2029]/u

export const RUN_OPTIONS = Object.freeze({ encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
export const DEFAULT_WAIT_S = 2400
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Proof and outward checks run seats in a detached checkout, `<tmp>/<prefix>XXXXXX/<leaf>`.
export const PROOF_SCRATCH = Object.freeze({ prefix: 'crew-proof-', leaf: 'base' })
export const LANE = /^[a-z0-9][a-z0-9-]{0,62}$/
export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const oneLine = (value) => String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim()
export const terminalLine = (value) => String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()
// A reader that closes the pipe raises its error after the write returns, so the handler stays installed.
const ignoreStdoutError = () => {}
export function guardStdout() {
  if (!process.stdout.listeners('error').includes(ignoreStdoutError)) process.stdout.on('error', ignoreStdoutError)
}
export const openPointLine = (f) => `- ${f.outwardId ? 'outward docs' : f.severity}: ${oneLine(f.summary)} (${oneLine(f.location)})`
export const MAX_OPEN_FINDINGS_TURNS = 3
export const validOpenFindings = (value) => isObject(value) && Number.isSafeInteger(value.turns)
  && value.turns >= 0 && value.turns <= MAX_OPEN_FINDINGS_TURNS && typeof value.boundEnded === 'boolean'
  && (!value.boundEnded || value.turns === MAX_OPEN_FINDINGS_TURNS)
export const openFindingsLine = ({ turns, boundEnded }) => `Open-findings turns: ${turns}.${boundEnded ? ' The three-turn cap ended fixing.' : ''}`
export const reviewFindingKey = (role, id) => `${role}:${id}`

// Compare logical IDs with the open review findings in that seat's feedback.
export function trackOpenFindings(pending, open, role, prior, { findings, closed = [] }, trackNovelty) {
  if (trackNovelty) for (const { id, severity } of findings) {
    const key = reviewFindingKey(role, id)
    if (severity === 'should-fix' && !open.has(key) && !prior.some((f) => f.id === id && f.severity === 'must-fix')) pending.add(key)
  }
  for (const { id } of closed) pending.delete(reviewFindingKey(role, id))
}

// A return from a paused stop goes on with the same pass: it starts no new one.
export const resumesPause = (rows, launchedAt) => rows.slice(0, launchedAt)
  .findLast((row) => row.event === 'finish-ready' || (row.event === 'verdict' && row.status === 'stopped'))?.reason === 'paused'

export const buildHow = ({ summary, details }, prior) => [prior, oneLine(details.summary) || oneLine(summary)].filter(Boolean).join(' — ')
export function parseJournalRows(text, refuse) {
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { refuse('malformed'); continue }
    if (!isObject(row)) { refuse('non-object'); continue }
    rows.push(row)
  }
  return rows
}

export const finishFindingRole = (finding, fallback = 'reviewer') => finding?.role === 'tech-lead' ? 'tech-lead' : fallback

export const techLeadSeedFindings = (shouldFixes = [], passFindings = []) => [...shouldFixes, ...passFindings.filter(({ severity }) => severity === 'should-fix')]

// Seed entries accumulate; only an accepted review replaces that role's considers.
export function mergeReviewFindings(state, role, { findings, closed = [] }, { seed = false, outward } = {}) {
  const { open, consider, closedDocs } = state
  if (!seed && consider) for (const [key, entry] of consider) if (entry.role === role) consider.delete(key)
  for (const entry of closed) if (typeof entry?.id === 'string') {
    open.delete(reviewFindingKey(role, entry.id))
    if (role === 'reviewer' && outward?.docsIds.includes(entry.id) && typeof entry.evidence === 'string' && entry.evidence.trim()) closedDocs.add(entry.id)
  }
  for (const finding of findings) {
    const target = finding?.severity === 'should-fix' ? open : finding?.severity === 'consider' ? consider : null
    // A should-fix or consider re-report replaces the seat's earlier entry for that ID. A must-fix may carry
    // another seat's blocker under the same ID, so it never removes an open point; closure does.
    if (!target) continue
    const key = reviewFindingKey(role, finding.id)
    open.delete(key)
    consider?.delete(key)
    target.set(key, { role, finding, order: state.order++ })
  }
}

export const orderedFindings = (findings, include = () => true) => [...findings.values()].filter(include).sort((a, b) => a.order - b.order)

const outwardReason = ({ reason, detail }) => detail ? `${reason}: ${detail}` : reason

const EARLIER_TREE = 'test passed on an earlier tree, not rerun'
const UNREAD_TREE = 'test passed, published tree not measured'
// A builder's test counts only if code saw it red before the fix and green after it.
export const passedRerun = (check) => check?.repro?.rerun?.state === 'green' && (!check.answer || check.repro.initial?.state === 'red')

function answerState({ answer, reason, repro }, resolved, stale) {
  if (answer === 'left') return `left: ${reason}`
  if (answer === 'untested') return `fixed without a test: ${oneLine(reason)}`
  const { initial, rerun } = repro
  if (!initial) return 'fixed, test not measured yet'
  if (initial.state === 'green') return 'not reproduced, test green before the fix'
  if (initial.state === null) return `test not measured before the fix: ${outwardReason(initial)}`
  return `reproduced, ${resolved ? 'resolved' : stale ? stale : rerun?.state === null ? `rerun not measured: ${outwardReason(rerun)}` : 'not fixed'}`
}

// The report has parallel lists for doc closure IDs and non-doc checks.
// A rerun that names its tree counts only while `tree` is that one, and `tree` may be unread; older reports name none.
export function outwardPoints(report, closedDocs, tree) {
  let doc = 0, nonDoc = 0
  return (report?.items ?? []).map((item) => {
    const id = item.kind === 'docs' ? report.docsIds[doc++] : null
    const check = id === null ? report.checks?.[nonDoc++] : null
    const rerun = check?.repro?.rerun
    const passed = id === null && passedRerun(check)
    const stale = !passed || rerun.tree === undefined || rerun.tree === tree ? null : tree ? EARLIER_TREE : UNREAD_TREE
    const resolved = id === null ? passed && !stale : Boolean(closedDocs?.has(id))
    // An unchecked item with readable checks is one no builder answered, for one when the turn cap ended first.
    const unanswered = id === null && !report.checksUnreadable ? 'not answered by the builder' : null
    const state = !check ? (resolved ? 'resolved' : unanswered) : check.answer ? answerState(check, resolved, stale) : check.verdict === 'refuted' ? 'refuted (not run)'
      : check.verdict === 'unverified' ? `unverified: ${outwardReason(check)}`
        : `reproduced, ${check.repro.writer === null ? 'no writer named' : resolved ? 'resolved' : stale ? stale
          : rerun?.state === null ? `rerun not measured: ${outwardReason(rerun)}` : 'not fixed'}`
    return { item, id, check, resolved, state }
  })
}

export function outwardReportNote({ reason, dropped, checksUnreadable } = {}) {
  if (reason) return `Not measured: ${reason}.`
  const notes = []
  if (dropped) {
    const { count, reasons } = dropped
    notes.push(`${count} ${count === 1 ? 'item' : 'items'} dropped: ${[...new Set(reasons)].join('; ')}.`)
  }
  if (checksUnreadable) notes.push('Outward checks were unreadable; non-doc items are unchecked.')
  return notes.join(' ') || undefined
}

export function lastReviewedPoints(rows, before = rows.length) {
  const reviewed = (row) => row.event === 'verdict' && row.status === 'reviewed'
  const at = rows.slice(0, before).findLastIndex(reviewed)
  const latest = new Map()
  for (let i = at; i >= 0; i--) {
    const row = rows[i]
    if (row.event === 'stage-start' && row.stage === 'build') break
    const role = row.role ?? 'reviewer'
    if (reviewed(row) && !latest.has(role)) latest.set(role, row)
  }
  const reviews = [], findings = []
  let malformed = false
  for (const [role, row] of [...latest].reverse()) {
    const verdict = ['pass', 'changes-needed'].includes(row.verdict) ? row.verdict : null
    const validRole = role === 'reviewer' || role === 'tech-lead'
    const raw = Array.isArray(row.findings) ? row.findings : []
    const valid = validRole ? raw.filter((f) => ['must-fix', 'should-fix', 'consider'].includes(f?.severity)
      && typeof f.location === 'string' && typeof f.summary === 'string') : []
    reviews.push({ role: validRole ? role : 'unknown role', verdict })
    findings.push(...valid.map((finding) => ({ role, finding })))
    malformed ||= !verdict || !Array.isArray(row.findings) || !validRole || raw.length !== valid.length
  }
  return { reviews, findings, malformed }
}

export function reviewLabel({ reviews }) {
  if (!reviews.length) return 'never reviewed'
  const lone = reviews.length === 1
  const label = reviews.map(({ role, verdict }) => `${lone && role === 'reviewer' ? '' : `${role} `}${verdict ?? 'verdict unavailable'}`).join(', ')
  return `last review: ${label}${lone && reviews[0].role !== 'reviewer' ? '; no fresh reviewer verdict' : ''}`
}
export const handReviewLabel = (points) => `hand-finished (${reviewLabel(points)}; findings may have been fixed by hand)`

export function findingLine({ role, finding }, history) {
  const { severity, location, summary } = finding
  return `${severity}: ${terminalLine(location)} — ${terminalLine(summary)}${history ? ` | ${role} | ${history(location)}` : ''}`
}

export function outwardLine({ item, check, state }, history) {
  const { kind, location, other, summary } = item
  const status = state ? ` (${state}${check?.citation ? `: ${terminalLine(check.citation)}` : ''})` : ''
  return `outward ${kind}${status}: ${terminalLine(location)} <> ${terminalLine(other)} — ${terminalLine(summary)}${history ? ` | reviewer | ${history(kind === 'docs' ? other : location)}` : ''}`
}

export function isoTime(value) {
  const date = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value)?.[1]
  // Date.parse accepts dates such as February 30 by rolling into March.
  if (!date || new Date(date).toJSON()?.slice(0, 10) !== date) return NaN
  return Date.parse(value)
}

export const journalTime = (at) => typeof at === 'string' ? isoTime(at) : Number.isFinite(at) ? new Date(at).getTime() : NaN

export function within(root, path) {
  try {
    const base = realpathSync(root), real = realpathSync(path)
    return real === base || real.startsWith(`${base}${sep}`)
  } catch { return false }
}

export const githubRepo = (remote) => /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(remote)?.slice(1, 3).join('/').toLowerCase() ?? null

export const gitLine = (text) => text.replace(/\n$/, '')

export function resolveCommonDir(text, realpath, onInvalid) {
  const path = gitLine(text)
  if (!isAbsolute(path)) throw onInvalid()
  return realpath(path)
}

export function readGitCommonDir(read, { absolute = true, realpath, onInvalid } = {}) {
  const decode = (out) => realpath ? resolveCommonDir(out, realpath, onInvalid) : absolute ? gitLine(out) : out.trim()
  const output = read(['rev-parse', ...(absolute ? ['--path-format=absolute'] : []), '--git-common-dir'])
  return typeof output === 'string' ? decode(output) : output.then(decode)
}

export const refMissing = (result) => result?.status === 1 && !result.error && result.stdout?.length === 0 && !result.stderr?.length
export const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const validOid = (value) => typeof value === 'string' && HEX_OID.test(value)

export function fileHistory(run, { cwd, repo = [], env } = {}) {
  const git = (args) => {
    try {
      const out = run('git', [...repo, '--no-replace-objects', ...args], { cwd, env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' } })
      if (out?.status === 0 && !out.error && !out.stderr && typeof out.stdout === 'string') return out.stdout.trim()
    } catch { /* history unavailable */ }
  }
  let defaultHead, measured = false
  const heads = new Map()
  return (head, location) => {
    const file = location.replace(/:\d+(?::\d+|-\d+)?$/, '').replace(/^(\.\/)+/, '')
    if ((!cwd && !repo.length) || !validOid(head) || /[\\\p{Cc}\uFFFD]/u.test(file)
      || file.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return 'unknown'
    if (!measured) {
      measured = true
      const ref = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
      if (ref?.startsWith('refs/remotes/origin/')) defaultHead = git(['rev-parse', '--verify', `${ref}^{commit}`])
    }
    if (!validOid(defaultHead)) return 'unknown'
    if (!heads.has(head)) heads.set(head, git(['rev-parse', '--verify', `${head}^{commit}`]) === head)
    if (!heads.get(head) || git(['cat-file', '-e', `${head}:${file}`]) === undefined) return 'unknown'
    const hit = git(['log', '--no-show-signature', '-1', '--format=%H', `${head}..${defaultHead}`, '--', `:(top,literal)${file}`])
    return hit === '' ? 'unchanged' : validOid(hit) ? 'changed since' : 'unknown'
  }
}

export function parseWorktrees(text, separator = '\0') {
  const end = separator.repeat(2), paths = new Set()
  if (typeof text !== 'string' || !text.endsWith(end)) throw new Error('returned no complete registrations')
  return text.slice(0, -end.length).split(end).map((entry, index) => {
    const [label, ...fields] = entry.split(separator), path = label.slice(9)
    const invalidPath = !label.startsWith('worktree ') || !isAbsolute(path)
    if (separator === '\n') {
      // Older Git can print unquoted paths or reasons. Refuse unexpected lines rather than ignore them.
      const [head, branch, ...flags] = fields
      const bare = index === 0 && head === 'bare' && fields.length === 1
      const complete = head?.startsWith('HEAD ') && validOid(head.slice(5))
        && (branch === 'detached' || /^branch refs\/[^\x00-\x20\x7f]+$/.test(branch ?? ''))
        && /^(?:locked(?: [^\n\0]*)?(?:\n|$))?(?:prunable(?: [^\n\0]*)?)?$/.test(flags.join('\n'))
      if (invalidPath || (!bare && !complete) || /[\p{Cc}\uFFFD]/u.test(path) || paths.has(path)) {
        throw new Error(`returned an invalid registration for ${JSON.stringify(path)}`)
      }
      paths.add(path)
    } else if (invalidPath) throw new Error('returned an invalid registration')
    return { path, main: index === 0, head: fields.find((field) => field.startsWith('branch '))?.slice(7),
      locked: fields.some((field) => /^locked(?: |$)/.test(field)), prunable: fields.some((field) => /^prunable(?: |$)/.test(field)) }
  })
}

export function worktreeRegistered(text, path) {
  try { return parseWorktrees(text).some((entry) => entry.path === path) } catch { return null }
}

export const describeError = (error) => ({ code: error?.code ?? null, message: String(error?.message ?? error) })
export const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
export const REVIEW_DIFF_FLAGS = Object.freeze(['--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--ignore-submodules=none'])
export const REPO_VIOLATIONS = Object.freeze(['acp-seat-wrote-repo', 'acp-seat-repo-unmeasured', 'acp-seat-wrote-record', 'acp-seat-record-unmeasured'])

export function parseStatus(stdout) {
  const parts = stdout.split('\0')
  if (parts.at(-1) === '') parts.pop()
  const entries = []
  for (let at = 0; at < parts.length; at++) {
    const record = parts[at]
    if (record.length < 4 || record[2] !== ' ') return null
    const [x, y] = record
    let from = null
    if ('RC'.includes(x) || 'RC'.includes(y)) {
      from = parts[++at]
      if (from === undefined || from === '') return null
    }
    entries.push({ x, y, path: record.slice(3), from })
  }
  return entries
}

// Limits: ignored files, outside writes (including the main repo's .git), restored edits,
// index-only changes and writes after unproven teardown escape detection; directories are status-only.
export function gitRepoState(cwd) {
  try {
    const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...GIT_STATUS_ARGS], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 })
    if (result.status !== 0 || typeof result.stdout !== 'string') return null
    if (result.stdout === '') return ''
    const root = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 })
    if (root.status !== 0 || typeof root.stdout !== 'string' || !root.stdout.endsWith('\n')) return null
    const parsed = result.stdout.endsWith('\0') ? parseStatus(result.stdout) : null
    if (!parsed) return null
    const entries = []
    for (const { x, y, path: name, from } of parsed) {
      const path = join(root.stdout.slice(0, -1), name)
      const entry = `${x}${y} ${name}${from === null ? '' : ` <- ${from}`}`
      let digest
      try {
        const stat = lstatSync(path)
        if (stat.isFile()) digest = `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
        else if (stat.isSymbolicLink()) digest = `link:${readlinkSync(path)}`
        else if (stat.isDirectory()) digest = 'dir'
        else return null
      } catch (error) {
        if (error?.code !== 'ENOENT') return null
        digest = 'missing'
      }
      entries.push(`${entry} ${digest}\0`)
    }
    return entries.join('')
  } catch { return null }
}
