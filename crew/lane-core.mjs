// Shared lane-core helpers (S1-13).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

export const RUN_OPTIONS = Object.freeze({ encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
export const DEFAULT_WAIT_S = 2400
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export const LANE = /^[a-z0-9][a-z0-9-]{0,62}$/
export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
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

// Seed entries accumulate; only an accepted review replaces that role's considers.
export function mergeReviewFindings(state, role, { findings, closed = [] }, { seed = false, outward } = {}) {
  const { open, consider, closedDocs } = state
  if (!seed && consider) for (const [key, entry] of consider) if (entry.role === role) consider.delete(key)
  for (const finding of findings) {
    const target = finding?.severity === 'should-fix' ? open : finding?.severity === 'consider' ? consider : null
    if (target) target.set(`${role}:${finding.id}`, { role, finding, order: state.order++ })
  }
  for (const entry of closed) if (typeof entry?.id === 'string') {
    open.delete(`${role}:${entry.id}`)
    if (role === 'reviewer' && outward?.docsIds.includes(entry.id) && typeof entry.evidence === 'string' && entry.evidence.trim()) closedDocs.add(entry.id)
  }
}

export function isoTime(value) {
  const date = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value)?.[1]
  // Date.parse accepts dates such as February 30 by rolling into March.
  if (!date || new Date(date).toJSON()?.slice(0, 10) !== date) return NaN
  return Date.parse(value)
}

export const journalTime = (at) => typeof at === 'string' ? isoTime(at) : Number.isFinite(at) ? new Date(at).getTime() : NaN

// Lexical only; callers can keep a literal descendant prefix instead of normalizing the separator.
export const isInside = (root, path, prefix) => root != null
  && (path === root || path.startsWith(prefix ?? (root.endsWith(sep) ? root : `${root}${sep}`)))

export function within(root, path) {
  try {
    const base = realpathSync(root), real = realpathSync(path)
    return real === base || real.startsWith(`${base}${sep}`)
  } catch { return false }
}

export const githubRepo = (remote) => /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(remote)?.slice(1, 3).join('/').toLowerCase() ?? null

export function resolveCommonDir(text, realpath, onInvalid) {
  const path = text.replace(/\n$/, '')
  if (!isAbsolute(path)) throw onInvalid()
  return realpath(path)
}

export const refMissing = (result) => result?.status === 2 && !result.error && result.stdout === ''
export const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const validOid = (value) => typeof value === 'string' && HEX_OID.test(value)

export function parseWorktrees(text) {
  if (typeof text !== 'string' || !text.endsWith('\0\0')) throw new Error('returned no complete registrations')
  return text.slice(0, -2).split('\0\0').map((entry, index) => {
    const [path, ...fields] = entry.split('\0')
    if (!path.startsWith('worktree ') || !isAbsolute(path.slice(9))) throw new Error('returned an invalid registration')
    return { path: path.slice(9), main: index === 0, head: fields.find((field) => field.startsWith('branch '))?.slice(7),
      locked: fields.some((field) => /^locked(?: |$)/.test(field)), prunable: fields.some((field) => /^prunable(?: |$)/.test(field)) }
  })
}

export function worktreeRegistered(text, path) {
  try { return parseWorktrees(text).some((entry) => entry.path === path) } catch { return null }
}

export const describeError = (error) => ({ code: error?.code ?? null, message: String(error?.message ?? error) })
export const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain=v1', '-z', '--untracked-files=all'])

// Limits: ignored files, outside writes (including the main repo's .git), restored edits,
// index-only changes and writes after unproven teardown escape detection; directories are status-only.
export function gitRepoState(cwd) {
  try {
    const result = spawnSync('git', [...GIT_STATUS_ARGS], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 })
    if (result.status !== 0 || typeof result.stdout !== 'string') return null
    if (result.stdout === '') return ''
    const root = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 })
    if (root.status !== 0 || typeof root.stdout !== 'string' || !root.stdout.endsWith('\n')) return null
    const fields = result.stdout.split('\0')
    const entries = []
    for (let i = 0; i < fields.length; i++) {
      let entry = fields[i]
      if (!entry) continue
      const path = join(root.stdout.slice(0, -1), entry.slice(3))
      if (entry[0] === 'R' || entry[0] === 'C') entry += ` <- ${fields[++i]}`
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
