#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { resolve, join, dirname, basename, sep, relative } from 'node:path'
import { homedir, networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createJournalSource } from './journal-source.mjs'
import { createLeanSource, projectSlug } from '../../crew/lean-source.mjs'
import { proposeAgentEdit } from './agents-edit.mjs'
import { AGENT_ROLES } from '../../crew/protocols.mjs'
import { HEX_OID, LANE } from '../../crew/lane-core.mjs'
import { createAgentLibrary } from './agent-library.mjs'
import { createSkillLibrary } from './skill-library.mjs'
import { LOCAL_ONLY_HEADER, parseRemotes, relayJournals, remoteDetail, remoteSessions } from './remotes.mjs'
import { collectLocal, createClaudeReader, INBOX_VERSION, peerReply } from '../../crew/inbox.mjs'


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROJECT_ROOT = resolve(ROOT, '..')
const DIST = resolve(ROOT, 'web', 'dist')
const schema = 2
const DEFAULT_PORT = 4488

function defaults() {
  return { port: portFromEnv(), host: '127.0.0.1', crewRoot: process.env.DEVTEAM_CREW_ROOT || join(homedir(), '.crew'), checkout: resolve(process.env.DEVTEAM_VIZ_CHECKOUT || process.cwd()) }
}
// A refusal cause, tagged so the CLI guard can map it to exit 2 without
// conflating it with an unexpected internal throw (mapped to 1). Exit codes
// match the scripts/factory convention (make-brief.mjs:9-12): 0 ok,
// 1 unexpected internal error, 2 usage/refusal.
export class ServerUsageError extends Error {
  constructor(message) { super(`viz-serve: ${message}`); this.name = 'ServerUsageError'; this.usage = true }
}

// One port contract, whichever door supplies it (#474). `Number(x) || 4488`
// cannot express "an absent value defaults" without also swallowing 0 — the one
// port a spawned descendant can ask for (#466) — and it let the env door bypass
// the refusal table the flag door has carried since #467.
function parsePort(label, value) {
  const text = value == null ? '' : String(value)
  if (!/^\d+$/.test(text) || Number(text) > 65535) throw new ServerUsageError(`${label} must be an integer between 0 and 65535, found ${text}`)
  return Number(text)
}
function portFromEnv(env = process.env, fallback = DEFAULT_PORT) {
  const raw = env?.DEVTEAM_VIZ_PORT
  if (raw == null || raw === '') return fallback
  return parsePort('DEVTEAM_VIZ_PORT', raw)
}

// The flags this CLI reads, mapped to their config keys. This is the one place
// that decides whether the CLI knows a flag: a misspelled flag is a usage
// refusal (exit 2), not a silently ignored default (#443).
const CLI_FLAGS = Object.freeze({
  '--port': 'port',
  '--host': 'host',
  '--crew-root': 'crewRoot',
  '--checkout': 'checkout',
})

// The query parameters each route reads, mapped from its pathname. One place
// decides whether a route knows a parameter: a misspelling is a refusal that
// NAMES it, not a silently ignored default — the contract CLI_FLAGS has given
// the flag door since #443, on the door a human actually types into (h5 F6).
export const ROUTE_PARAMS = Object.freeze({
  '/api/sessions': ['mode', 'status', 'since', 'until', 'machine'],
  '/api/journal': ['repo_slug', 'task_slug', 'adw_id'],
  '/api/seat-sessions': ['repo_slug', 'task_slug', 'adw_id', 'role'],
  '/api/plugin-write-mode': [],
  '/api/agent-library': [],
  '/api/agent-library/save': [],
  '/api/skill-library': [],
  '/api/skill-library/save': [],
  '/api/skill-rules': [],
  '/api/agents/propose': [],
  '/api/health': [],
  '/api/stream': [],
  '/api/inbox': [],
})

function refuseUnknownParams(url) {
  const allowed = ROUTE_PARAMS[url.pathname]
  if (!allowed) return null
  for (const name of url.searchParams.keys()) {
    if (!allowed.includes(name)) return `unknown query parameter ${name} — ${url.pathname} accepts ${allowed.length ? allowed.join(', ') : 'no query parameters'}`
  }
  return null
}

function remotesFromEnv(env) {
  const { remotes, error } = parseRemotes(env.DEVTEAM_VIZ_REMOTES)
  if (error) throw new ServerUsageError(error)
  return remotes
}

// The colours a project can be given; web/src/lib/theme.css has a token for each. Order decides the fallback.
const PROJECT_PALETTE = Object.freeze(['violet', 'pink', 'teal'])
const PROJECT_ENTRY = /^([^=]+)=([^=:]+):([a-z]+)$/

function projectsFromEnv(env) {
  const projects = new Map(), text = env.DEVTEAM_VIZ_PROJECTS
  if (!text?.trim()) return projects
  for (const entry of text.split(',').map((part) => part.trim())) {
    const [, repo, name, colour] = PROJECT_ENTRY.exec(entry) ?? []
    const slug = projectSlug(repo?.trim())
    if (!slug || !name?.trim() || !PROJECT_PALETTE.includes(colour)) throw new ServerUsageError(`DEVTEAM_VIZ_PROJECTS entry ${JSON.stringify(entry)} must be owner/repo=Name:colour, the colour one of ${PROJECT_PALETTE.join(', ')}`)
    if (projects.has(slug)) throw new ServerUsageError(`DEVTEAM_VIZ_PROJECTS entry ${JSON.stringify(entry)} repeats the project ${slug}`)
    projects.set(slug, { name: name.trim(), colour })
  }
  return projects
}

// The viewing server names and colours every row; what a peer sent for either is replaced.
function withProject(projects, run) {
  const slug = projectSlug(run.project_slug), chosen = projects.get(slug)
  return { ...run, project_slug: slug,
    project_name: chosen?.name ?? slug?.split('/')[1] ?? null,
    project_colour: chosen?.colour ?? (slug ? PROJECT_PALETTE[createHash('sha256').update(slug).digest()[0] % PROJECT_PALETTE.length] : null) }
}

export function parseCliArgs(argv) {
  const out = defaults()
  const vocabulary = Object.keys(CLI_FLAGS).join(', ')
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new ServerUsageError(`unexpected argument ${arg} — this CLI reads flags only: ${vocabulary}`)
    const key = CLI_FLAGS[arg]
    if (!key) throw new ServerUsageError(`unknown flag ${arg} — it accepts ${vocabulary}`)
    const value = argv[i + 1]
    i += 1
    if (value === undefined || value.startsWith('--')) throw new ServerUsageError(`${arg} requires a value`)
    if (arg === '--port') {
      out.port = parsePort(arg, value)
    } else {
      if (value === '') throw new ServerUsageError(`${arg} requires a non-empty value`)
      out[key] = value
    }
  }
  out.remotes = remotesFromEnv(process.env)
  out.projects = projectsFromEnv(process.env)
  return out
}
function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers })
  res.end(body)
}

// #543: a state-writing route must not be reachable as a CORS SIMPLE request.
// Requiring application/json alone forces a preflight the browser will fail;
// the Origin compare is the second lock, for any client that sends one. This is
// NOT authentication and does not cover a local process — see the residuals.
const WRITE_CONTENT_TYPE = 'application/json'
const WRITE_HOSTNAMES = new Set(['127.0.0.1','localhost','::1'])
export function sameOrigin(origin, host) {
  if (typeof host !== 'string' || host === '') return false
  let parsed
  try { parsed = new URL(origin) } catch { return false }
  return parsed.host.toLowerCase() === host.toLowerCase()
}
export function hostGuard(req, label, addressSource = networkInterfaces) {
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return { status: 403, error: `${label} host refused: ${host}` }
  let parsed
  try { parsed = new URL('http://' + host) } catch { return { status: 403, error: `${label} host refused: ${host}` } }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const port = parsed.port === '' ? 80 : Number(parsed.port)
  const authority = /^(?:\[([^\]]+)\]|([^:]+))(?::\d+)?$/.exec(host)
  const literal = authority?.[1] ?? authority?.[2] ?? ''
  let localAddress = false
  if (label === 'read' && isIP(literal)) {
    try {
      localAddress = Object.values(addressSource()).flatMap(entries => entries ?? []).some(({ address }) => {
        const ip = isIP(address)
        if (!ip) return false
        const normalized = new URL('http://' + (ip === 6 ? '[' + address + ']' : address)).hostname.toLowerCase().replace(/^\[|\]$/g, '')
        return normalized === hostname
      })
    } catch {
      // Interface lookup/normalization failure must not widen access.
    }
  }
  if ((!WRITE_HOSTNAMES.has(hostname) && !localAddress) || port !== req.socket?.localPort) return { status: 403, error: `${label} host refused: ${host}` }
  return null
}
function isLoopbackPeer(remoteAddress) { if (typeof remoteAddress !== 'string' || !remoteAddress) return false; let address = remoteAddress.toLowerCase(); if (address === '::1') return true; if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length); const parts = address.split('.'); return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255) && Number(parts[0]) === 127 }
// Loopback host name, loopback peer address and, when sent, a matching Origin.
function loopbackGuard(req, label) {
  const refusal = hostGuard(req, label)
  if (refusal) return refusal
  if (!isLoopbackPeer(req.socket?.remoteAddress)) return { status: 403, error: `${label} peer refused: ${typeof req.socket?.remoteAddress === 'string' && req.socket.remoteAddress ? req.socket.remoteAddress : 'missing remote address'}` }
  const origin = req.headers.origin
  if (origin != null && origin !== '' && !sameOrigin(origin, req.headers.host)) return { status: 403, error: 'cross-origin request refused' }
  return null
}
export function writeGuard(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type !== WRITE_CONTENT_TYPE) return { status: 415, error: 'state-writing requests require content-type: application/json' }
  return loopbackGuard(req, 'write')
}

// The 400 has always said ISO-8601 is the contract; Date.parse never enforced
// it — "2026" and "March 3 2026" both validated and then string-compared
// against stored ISO timestamps, silently excluding everything (h5 F4). An
// accepted bound is canonicalised with toISOString so the value the feed
// compares is in the domain it claims to be.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
const ISO_COMPONENTS = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.(?<fraction>\d{1,3}))?(?:Z|[+-]\d{2}:\d{2})$/
function windowBound(label, value) {
  const text = value == null ? '' : String(value)
  const parsed = new Date(text)
  if (!ISO_INSTANT.test(text) || Number.isNaN(parsed.getTime())) return { value: null, error: `${label} must be an ISO-8601 timestamp such as 2026-01-01T00:00:00.000Z, found ${text}` }
  // Date normalises impossible calendar dates (for example 2025-02-29) into a
  // different instant. The strict shape above admits that spelling, so compare
  // the date components before allowing the normalised value through.
  const parts = text.match(ISO_COMPONENTS)
  if (parts) {
    const year = Number(parts.groups.year), month = Number(parts.groups.month), day = Number(parts.groups.day)
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return { value: null, error: `${label} must be an ISO-8601 timestamp such as 2026-01-01T00:00:00.000Z, found ${text}` }
  }
  return { value: parsed.toISOString(), error: null }
}

const BODY_TOO_LARGE = 'body_too_large'
async function body(req, limit = 4096) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(bytes)
    size += bytes.length
    if (size > limit) {
      const error = new Error(`body too large (max ${limit} bytes)`)
      error.code = BODY_TOO_LARGE
      throw error
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
function staticResponse(req, res) {
  if (!existsSync(DIST)) {
    const text = '<!doctype html><meta charset="utf-8"><title>Visualizer</title><p>The app has not been built. Run <code>npm run viz:build</code>.</p>'
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(text); return
  }
  let pathname
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname) } catch { res.writeHead(400); res.end('Bad request'); return }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const candidate = resolve(DIST, relative)
  if (candidate !== DIST && !candidate.startsWith(`${DIST}/`)) { res.writeHead(404); res.end('Not found'); return }
  let target = candidate
  try { if (!statSync(target).isFile()) throw new Error('not file') } catch { target = resolve(DIST, 'index.html') }
  // resolve() is lexical and never follows a symlink, so a link planted in the
  // build output served content from outside the fence (h5 F12). realpath both
  // sides — DIST itself may sit behind a symlinked path component.
  const realDist = realpathOr(DIST)
  const realTarget = realpathOr(target)
  if (realTarget !== realDist && !realTarget.startsWith(`${realDist}/`)) { res.writeHead(404); res.end('Not found'); return }
  try {
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
    const ext = target.slice(target.lastIndexOf('.'))
    const data = readFileSync(target)
    res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'content-length': data.length }); res.end(data)
  } catch { res.writeHead(404); res.end('Not found') }
}

function pathIsUnder(path, dir) {
  if (path === dir) return true
  const prefix = dir.endsWith(sep) ? dir : dir + sep
  return path.startsWith(prefix)
}
function linkMarkerScan({ cacheDir, exists, readFile, realpath, readdir } = {}) {
  const targets = []
  let malformed = false
  const list = (dir) => {
    try {
      const names = readdir(dir)
      return [...names].sort()
    } catch {
      return null
    }
  }
  const top = list(cacheDir)
  if (top === null) return { targets, malformed: false }
  for (const a of top) {
    const second = list(join(cacheDir, a))
    if (second === null) continue
    for (const b of second) {
      const third = list(join(cacheDir, a, b))
      if (third === null) continue
      for (const c of third) {
        const marker = join(cacheDir, a, b, c, '.claude-plugin-link')
        let present = true
        try { present = exists(marker) } catch { present = true }
        if (!present) continue
        try {
          const raw = readFile(marker, 'utf8')
          const parsed = JSON.parse(raw)
          const target = parsed?.target
          if (typeof target !== 'string' || !target.trim()) throw new Error('bad link target')
          targets.push(realpath(resolve(target)))
        } catch {
          malformed = true
        }
      }
    }
  }
  return { targets, malformed }
}
function resolveTargetPath(target, realpath) {
  const lexical = resolve(target)
  let ancestor = lexical
  while (true) {
    try {
      const realAncestor = realpath(ancestor)
      return ancestor === lexical ? realAncestor : join(realAncestor, relative(ancestor, lexical))
    } catch {}
    const parent = dirname(ancestor)
    if (parent === ancestor) return lexical
    ancestor = parent
  }
}
export function pluginWriteMode({ pluginRoot = PROJECT_ROOT, home = homedir(), existsSync: exists = existsSync, realpathSync: realpath = realpathSync, readdirSync: readdir = readdirSync, readFileSync: readFile = readFileSync } = {}) {
  let plugin_root = resolve(pluginRoot)
  const readonly = (basis) => ({ writable:false, reason:'installed-plugin-read-only', basis, plugin_root })
  try { plugin_root = realpath(plugin_root) } catch { return readonly('plugin-root-unresolvable') }
  let realHome
  try { realHome = realpath(resolve(home)) } catch { realHome = resolve(home) }
  const plugins = join(realHome, '.claude', 'plugins')
  let realPlugins = plugins
  try { realPlugins = realpath(plugins) } catch {}
  // A symlinked plugins dir puts the resolved root outside the lexical path, so either spelling refuses.
  if ([plugins, realPlugins].some((dir) => plugin_root === dir || plugin_root.startsWith(dir + sep))) return readonly('under-claude-plugins-dir')
  const linkScan = linkMarkerScan({cacheDir: join(realPlugins, 'cache'), exists, readFile, realpath, readdir})
  if (linkScan.malformed) return readonly('link-mode-marker-unreadable')
  if (linkScan.targets.some((target) => pathIsUnder(plugin_root, target))) return readonly('link-mode-install-target')
  if (!exists(join(plugin_root, '.git'))) return readonly('no-git-work-tree')
  return { writable:true, reason:null, basis:null, plugin_root }
}
export function pluginWriteTargetMode({ target, home = homedir(), existsSync: exists = existsSync, realpathSync: realpath = realpathSync, readdirSync: readdir = readdirSync, readFileSync: readFile = readFileSync } = {}) {
  const lexicalTarget = resolve(target)
  const resolvedTarget = resolveTargetPath(target, realpath)
  const targetReadonly = (basis) => ({ writable:false, reason:'installed-plugin-read-only', basis, plugin_root: resolvedTarget })
  let realHome
  try { realHome = realpath(resolve(home)) } catch { realHome = resolve(home) }
  const plugins = join(realHome, '.claude', 'plugins')
  let realPlugins = plugins
  try { realPlugins = realpath(plugins) } catch {}
  const targetPlugins = [plugins, realPlugins]
  const targetScan = linkMarkerScan({cacheDir: join(realPlugins, 'cache'), exists, readFile, realpath, readdir})
  if (targetScan.malformed) return targetReadonly('link-mode-marker-unreadable')
  if ([lexicalTarget, resolvedTarget].some((candidate) => targetPlugins.some((dir) => pathIsUnder(candidate, dir)))) return targetReadonly('under-claude-plugins-dir')
  if (targetScan.targets.some((targetRoot) => pathIsUnder(lexicalTarget, targetRoot) || pathIsUnder(resolvedTarget, targetRoot))) return targetReadonly('link-mode-install-target')
  return { writable:true, reason:null, basis:null, plugin_root: resolvedTarget }
}

function pluginHead() {
  // An explicit git dir accepts worktree gitfiles without discovering an unrelated parent repository.
  const read = spawnSync('git', [`--git-dir=${join(PROJECT_ROOT, '.git')}`, 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 1000 })
  const head = read.stdout?.trim()
  return read.status === 0 && HEX_OID.test(head) ? head : null
}

function journalStream(crewRoot, archiveRoot, watchPath = watch, relays = []) {
  const root = resolve(crewRoot)
  const roots = [root, resolve(archiveRoot ?? join(dirname(root), '.crew-journal-archive'))]
  const clients = new Set(), watchers = new Map(), pending = new Set()
  // Ordinary clients also get peers' notices; a local-only subscriber is a peer server and never does.
  const ordinary = new Set()
  let relaying = []
  function unrelay() { for (const end of relaying) end(); relaying = [] }
  let previous = new Map(), batch, scanLive = false, keepAlive, catchUp
  function send(frame, to = clients) {
    for (const res of to) {
      if (res.writableNeedDrain) res.destroy()
      else res.write(frame)
    }
  }
  const laneOf = (outer, archive) => outer.startsWith('dt-') ? (archive ? outer.replace(/\.archive-[1-9]\d*$/, '') : outer).slice(3) : ''
  const laneName = (entry, lane) => entry === lane || entry.startsWith(`${lane}.archive-`)
  function dirs(path) {
    try { return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) } catch { return [] }
  }
  function liveSnapshot() {
    const next = new Map(), base = realpathOr(root)
    for (const outer of dirs(base)) {
      const lane = laneOf(outer, false)
      if (!LANE.test(lane)) continue
      const outerDir = join(base, outer)
      for (const entry of dirs(outerDir).filter((entry) => laneName(entry, lane))) {
        const task = join(outerDir, entry, 'task')
        try {
          if (!lstatSync(task).isDirectory()) continue
          const path = join(task, 'journal.jsonl'), stat = lstatSync(path, { bigint: true })
          if (stat.isFile()) next.set(path, { lane, key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` })
        } catch { /* A lane may not have its journal yet. */ }
      }
    }
    return next
  }
  function changed() {
    batch ??= setTimeout(() => {
      batch = undefined
      if (scanLive) {
        scanLive = false
        const next = liveSnapshot()
        for (const [path, { lane, key }] of next) if (previous.get(path)?.key !== key) pending.add(lane)
        for (const [path, { lane }] of previous) if (!next.has(path)) pending.add(lane)
        previous = next
      }
      if (pending.size) send([...pending].map((lane) => `data: ${JSON.stringify({ type: 'journal', lane })}\n\n`).join(''))
      pending.clear()
    }, 250)
  }
  function watchRoot(configuredRoot, index) {
    function install(path, recursive, notify) {
      try {
        const watcher = watchPath(path, { recursive }, (_, name) => {
          if (watchers.get(index) === watcher) notify(name)
        })
        watcher.on('error', (error) => {
          if (watchers.get(index) !== watcher) return
          watchers.delete(index)
          watcher.close()
          process.stderr.write(`visualizer: journal watch error at ${JSON.stringify(path)}: ${error?.code ?? error?.message}\n`)
          if (clients.size) {
            watchRoot(configuredRoot, index)
            if (index === 0) { scanLive = true; changed() }
          }
        })
        watchers.get(index)?.close()
        watchers.set(index, watcher)
        return true
      } catch (error) {
        // The page still polls if neither watch can be installed.
        process.stderr.write(`visualizer: cannot install ${recursive ? 'recursive ' : ''}journal watch at ${JSON.stringify(path)}: ${error?.code ?? error?.message}\n`)
        return false
      }
    }
    function promote() {
      let base
      try {
        base = realpathSync(configuredRoot)
        if (!statSync(base).isDirectory()) return false
      } catch { return false }
      return install(base, true, (name) => {
        if (name == null) { scanLive = true; changed(); return }
        const [outer, inner, task, file, extra] = name.split(sep)
        if (extra !== undefined || task !== 'task' || file !== 'journal.jsonl') return
        const lane = laneOf(outer, index === 1)
        if (LANE.test(lane) && laneName(inner, lane)) { pending.add(lane); changed() }
      })
    }
    if (promote()) return
    // Watch for root creation (e.g. the first closeout) without walking the parent.
    const parent = realpathOr(dirname(configuredRoot)), basenameOfRoot = basename(configuredRoot)
    if (install(parent, false, (name) => {
      if (name != null && name !== basenameOfRoot) return
      const appeared = promote()
      if (name == null || (appeared && index === 0)) { scanLive = true; changed() }
    })) promote() // Catch creation between the first check and the parent watch.
  }
  function stop() {
    clearTimeout(batch); batch = undefined
    clearTimeout(catchUp)
    clearInterval(keepAlive)
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear(); previous.clear(); pending.clear(); scanLive = false
  }
  return {
    subscribe(res, localOnly) {
      if (!clients.size) {
        roots.forEach(watchRoot)
        previous = liveSnapshot()
        // The OS watch can miss a write just after subscription.
        catchUp = setTimeout(() => { scanLive = true; changed() }, 1000)
        keepAlive = setInterval(() => send(': keep-alive\n\n'), 25_000)
      }
      clients.add(res)
      if (!localOnly) {
        if (!ordinary.size) relaying = relays.map((relay) => relay((frame) => send(frame, ordinary)))
        ordinary.add(res)
      }
      res.once('close', () => {
        clients.delete(res)
        if (ordinary.delete(res) && !ordinary.size) unrelay()
        if (!clients.size) stop()
      })
      res.write(': connected\n\n')
    },
    close() { for (const res of clients) res.end(); clients.clear(); ordinary.clear(); unrelay(); stop() },
  }
}

const PLUGIN_WRITE_NOTICE = 'This plugin runs from an installed, version-pinned copy whose edits the next plugin update would overwrite.'

function proposeAgentResponse(checkout, input) {
  if (typeof input.role !== 'string' || typeof input.field !== 'string') return { status: 400, error: 'role and field are required strings' }
  if (!Object.hasOwn(input, 'value')) return { status: 400, error: 'value is required: only an explicit null clears a tier override' }
  const tier = input.tier ?? null, value = input.value ?? null
  if (tier !== null && typeof tier !== 'string') return { status: 400, error: 'tier must be a string or null' }
  if (value !== null && typeof value !== 'string') return { status: 400, error: 'value must be a string or null' }
  let agentText = null, readError = null
  const agentPath = join(checkout, 'crew/agents', `${input.role}.md`)
  if (AGENT_ROLES.includes(input.role)) {
    try { agentText = readFileSync(agentPath, 'utf8') } catch (err) { readError = `unable to read agent definition: ${err.code || err.message || 'unknown read error'}, at ${agentPath}` }
  }
  const edit = proposeAgentEdit({ agentText, agentPath, readError, role: input.role, tier, field: input.field, value })
  const { afterText, ...editResponse } = edit
  return { proposal: 'agent-edit', agent_path: `crew/agents/${input.role}.md`, applyable_with: 'git apply / patch -p1', ...editResponse }
}

function sessionFilters(params) {
  const filters = { mode: params.get('mode') || '', status: params.get('status') || '', since: '', until: '' }
  for (const label of ['since', 'until']) {
    // An empty string is ABSENT, not malformed: api.js:7 sends all four names on
    // every load and App.svelte:26 initialises them to ''.
    const raw = params.get(label)
    if (raw == null || raw === '') continue
    const bound = windowBound(label, raw)
    if (bound.error) return { error: bound.error }
    filters[label] = bound.value
  }
  if (filters.since && filters.until && Date.parse(filters.until) <= Date.parse(filters.since)) return { error: 'until must be later than since' }
  return { filters }
}

function newestFirst(a, b) {
  if (a.started_at == null || b.started_at == null) return Number(a.started_at == null) - Number(b.started_at == null)
  return Date.parse(b.started_at) - Date.parse(a.started_at)
}

function sessionsResponse(lean, filters) {
  // Lean lanes are journals on disk; a lane only the ledger knew is not listed. A lean read that throws is
  // unreadable, not "no lean lanes": its run count is null with the reason, never a zero.
  let runs = []
  let leanSource = { readable: true, absent: null }
  try {
    runs = lean.listRuns(filters).slice().sort(newestFirst)
  } catch (err) { leanSource = { readable: false, absent: err?.message || String(err) } }
  const sources = { lean: { ...leanSource, runs: leanSource.readable ? runs.length : null } }
  return { schema, runs, sources, degraded: !leanSource.readable }
}

function requestHandler(config, { lean, journal, stream, writeMode, loaded_commit, agentTarget, agentLibrary, skillTarget, skillLibrary, remotes, remoteRead, projects, readSessions }) {
  const decorate = (runs) => runs.map((run) => withProject(projects, run))
  const remoteByName = new Map(remotes.map((remote) => [remote.name, remote]))
  // A peer's own reads carry this header: it gets local lanes only, so remotes are never followed.
  const localOnly = (req) => req.headers[LOCAL_ONLY_HEADER] === '1'
  // `<machine>~<id>` names a peer's lane; without remotes every id is local, as before.
  function peerLane(params) {
    const id = params.get('adw_id') || '', cut = id.indexOf('~')
    return remotes.length && cut >= 0 ? { machine: id.slice(0, cut), adw_id: id.slice(cut + 1) } : null
  }
  async function forward(req, res, { machine, adw_id }, path, query, listKey) {
    const remote = remoteByName.get(machine)
    if (!remote || !adw_id || adw_id.includes('~') || localOnly(req)) return json(res, 404, { schema, error: `unknown machine or lane: ${machine}~${adw_id}`, [listKey]: [] })
    const { status, body } = await remoteDetail(remote, path, { ...query, adw_id }, listKey, remoteRead)
    return json(res, status, body)
  }
  const pluginWriteRefusal = { schema, error:PLUGIN_WRITE_NOTICE, reason:writeMode.reason, basis:writeMode.basis, plugin_root:writeMode.plugin_root }
  const saveLimit = 1572864
  const skillWrite = { target: skillTarget, limit: saveLimit, preserveBodyError: true }
  const writeRoutes = {
    '/api/skill-library/save': { ...skillWrite, fields: ['name', 'text', 'expected_revision'], run: skillLibrary.save },
    '/api/skill-rules': { ...skillWrite, fields: ['map', 'expected_revision'], run: skillLibrary.saveRules },
    '/api/agent-library/save': {
      target: agentTarget, limit: saveLimit, targetRefusal: { schema, error: PLUGIN_WRITE_NOTICE },
      fields: ['filename', 'text', 'expected_revision'], run: agentLibrary.save,
    },
    '/api/agents/propose': {
      fields: ['role', 'tier', 'field', 'value'],
      requiredError: (input) => Object.hasOwn(input, 'field') ? null : 'field is required: only a crew/agents frontmatter edit is proposed',
      run: (input) => proposeAgentResponse(config.checkout, input),
    },
  }
  async function dispatchWrite(req, res, { target, targetRefusal = pluginWriteRefusal, limit, preserveBodyError, requiredError, fields, run }) {
    const refusal = writeGuard(req)
    if (refusal) return json(res, refusal.status, { schema, error: refusal.error })
    if (target) {
      if (!writeMode.writable) return json(res, 409, pluginWriteRefusal)
      if (!pluginWriteTargetMode({ target, home: config.home ?? homedir() }).writable) return json(res, 409, targetRefusal)
    }
    let input
    try { input = await body(req, limit) } catch (err) {
      return json(res, 400, { schema, error: preserveBodyError ? err.message : err.message || 'invalid json' })
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { schema, error: 'request body must be an object' })
    const missing = requiredError?.(input)
    if (missing) return json(res, 400, { schema, error: missing })
    const unknown = Object.keys(input).find((key) => !fields.includes(key))
    if (unknown) return json(res, 400, { schema, error: `unknown field ${unknown}` })
    const { status, ...result } = run(input)
    return json(res, status || 200, { schema, ...result })
  }
  const readRoutes = {
    async '/api/sessions'(req, res, params) {
      const { filters, error } = sessionFilters(params)
      if (error) return json(res, 400, { schema, error })
      const machine = params.get('machine')
      if (machine != null && !localOnly(req)) {
        const remote = remoteByName.get(machine)
        if (!remote) return json(res, 400, { schema, error: `unknown machine ${machine}` })
        const peer = await remoteSessions(remote, filters, remoteRead)
        return json(res, 200, { schema, runs: decorate(peer.runs.sort(newestFirst)), remotes: [peer.entry] })
      }
      const local = sessionsResponse(lean, filters)
      local.runs = decorate(local.runs)
      if (!remotes.length) return json(res, 200, local)
      // Local rows at once; each peer is pending (null), not empty.
      if (localOnly(req)) return json(res, 200, { ...local, remotes: remotes.map(({ name }) => ({ name, readable: null, absent: null, runs: null })) })
      const peers = await Promise.all(remotes.map((remote) => remoteSessions(remote, filters, remoteRead)))
      return json(res, 200, { ...local, runs: [...local.runs, ...decorate(peers.flatMap((peer) => peer.runs))].sort(newestFirst), remotes: peers.map((peer) => peer.entry) })
    },
    '/api/journal'(req, res, params) {
      const journalRepo = params.get('repo_slug'), journalTask = params.get('task_slug')
      if (!journalRepo || !journalTask) return json(res, 400, { schema, error: 'repo_slug and task_slug are required' })
      const peer = peerLane(params)
      if (peer) return forward(req, res, peer, '/api/journal', { repo_slug: journalRepo, task_slug: journalTask }, 'rows')
      const result = journal.readJournal({ repo_slug: journalRepo, task_slug: journalTask, adw_id: params.get('adw_id') || '' })
      return json(res, 200, { schema, ...result })
    },
    '/api/seat-sessions'(req, res, params) {
      const repo_slug = params.get('repo_slug'), task_slug = params.get('task_slug')
      if (!repo_slug || !task_slug) return json(res, 400, { schema, error: 'repo_slug and task_slug are required' })
      const peer = peerLane(params)
      if (peer) return forward(req, res, peer, '/api/seat-sessions', { repo_slug, task_slug, role: params.get('role') ?? '' }, 'sessions')
      const identity = lean.identify({ repo_slug, task_slug, adw_id: params.get('adw_id') || '' })
      if (!identity.lean) return json(res, 404, { schema, error: 'not a lean lane', sessions: [] })
      if (identity.error) return json(res, 404, { schema, error: identity.error, sessions: [] })
      const { status, ...body } = lean.readSeatSessions(identity.lane, params.get('role'))
      return json(res, status, { schema, ...body, ...(status === 200 ? {} : { sessions: [] }) })
    },
    // This machine's `crew inbox` rows, for a peer's `crew inbox`. It reads no peer and no snooze.
    async '/api/inbox'(req, res) {
      if (!localOnly(req)) return json(res, 403, { schema, error: `inbox requires the ${LOCAL_ONLY_HEADER} header` })
      const refusal = loopbackGuard(req, 'inbox')
      if (refusal) return json(res, refusal.status, { schema, error: refusal.error })
      return json(res, 200, peerReply({ schema, inbox: INBOX_VERSION, ...await collectLocal({ root: config.crewRoot, readSessions }) }))
    },
    '/api/plugin-write-mode': (_req, res) => json(res, 200, { schema, ...writeMode, notice: writeMode.writable ? null : PLUGIN_WRITE_NOTICE }),
    '/api/skill-library': (_req, res) => json(res, 200, { schema, ...skillLibrary.read() }),
    '/api/agent-library': (_req, res) => json(res, 200, { schema, ...agentLibrary.read() }),
    '/api/health': (_req, res) => json(res, 200, { schema, ...journal.health(), readonly: false, writes: SERVER_WRITES, loaded_commit, current_commit: pluginHead() }),
    '/api/stream'(req, res) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' })
      return req.method === 'HEAD' ? res.end() : stream.subscribe(res, localOnly(req))
    },
  }
  return async (req, res) => {
    // #544: the request target and the Host header are both attacker-chosen, and
    // an unparseable one threw ABOVE this handler's try — an unhandled rejection
    // that exits the process and drops every in-flight keep-alive client.
    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    } catch {
      return json(res, 400, { schema, error: 'invalid request target or Host header' })
    }
    try {
      // RFC 9110 requires HEAD wherever GET is implemented; the static route already
      // does it and every API route answered 405, so a proxy or health-checker that
      // probes with HEAD read a live board as broken (h5 F13). The Allow VALUES do
      // not change: visualizer-trajectory.test.mjs:196 pins `allow: 'GET'` on
      // /api/journal verbatim and sits outside this lane's fence.
      if (url.pathname.startsWith('/api/')) {
        const refusal = hostGuard(req, 'read')
        if (refusal) return json(res, refusal.status, { schema, error: refusal.error })
      }
      const method = req.method === 'HEAD' ? 'GET' : req.method
      const unknown = refuseUnknownParams(url)
      if (unknown) {
        return json(res, 400, { schema, error: unknown })
      }
      if (Object.hasOwn(ROUTE_PARAMS, url.pathname)) {
        const route = writeRoutes[url.pathname]
        const allow = route ? 'POST' : 'GET'
        if (method !== allow) return json(res, 405, { schema, error: 'method not allowed' }, { allow })
        if (route) return await dispatchWrite(req, res, route)
        if (Object.hasOwn(readRoutes, url.pathname)) return await readRoutes[url.pathname](req, res, url.searchParams)
      }
      if (url.pathname.startsWith('/api/')) return method === 'GET' ? json(res, 404, { schema, error: 'not found' }) : json(res, 405, { schema, error: 'not found' }, { allow: 'GET' })
      if (method !== 'GET' && method !== 'HEAD') return res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return staticResponse(req, res)
    } catch (err) { return json(res, 500, { schema, error: err.message || 'internal error' }) }
  }
}

// DEVTEAM_VIZ_LINK: the operator's own command, such as an SSH tunnel to a remote, kept running with the board.
// It gets its own process group, so stopping it reaches every process under its shell. SIGTERM, because a shell's
// background jobs ignore SIGINT. Returns the stop, which signals once.
function startLink(command) {
  const child = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ }
  }
  const ended = (reason) => { process.off('exit', stop); if (reason) process.stderr.write(`visualizer: DEVTEAM_VIZ_LINK command ${reason}\n`) }
  child.once('error', (error) => ended(`did not start: ${error.message}`))
  child.once('exit', (code, signal) => ended(stopped || code === 0 ? null : `ended with ${signal ?? `exit ${code}`}`))
  child.unref()
  process.once('exit', stop)
  return stop
}

export function startServer(options = {}) {
  const config = { ...defaults(), ...options }
  config.checkout = resolve(config.checkout || process.cwd())
  const env = config.env ?? process.env
  const remotes = config.remotes ?? remotesFromEnv(env)
  const projects = config.projects ?? projectsFromEnv(env)
  const remoteRead = { schema, timeoutMs: config.remoteTimeoutMs ?? 10_000, live: new Set() }
  const relays = remotes.map((remote) => (emit) => relayJournals(remote, {
    onLane: (lane) => emit(`data: ${JSON.stringify({ type: 'journal', lane, machine: remote.name })}\n\n`),
    connectMs: remoteRead.timeoutMs, retryMs: config.remoteRetryMs ?? 1000, idleMs: config.remoteStreamIdleMs ?? 60_000,
  }))
  const loaded_commit = pluginHead()
  const stream = journalStream(config.crewRoot, config.leanArchiveRoot, config.watch, relays)
  const writeMode = pluginWriteMode({ pluginRoot:config.pluginRoot ?? PROJECT_ROOT, home:config.home ?? homedir() })
  const lean = config.lean || createLeanSource({ crewRoot: config.crewRoot, archiveRoot: config.leanArchiveRoot, includeStopText: true, visualizerDetail: true })
  const journal = config.journal || createJournalSource({ crewRoot: config.crewRoot, lean })
  const agentTarget = join(config.checkout, 'agents')
  const agentLibrary = createAgentLibrary({ codingAgentsPath:config.codingAgentsPath ?? join(PROJECT_ROOT,'visualizer/coding-agents.json'), checkout:config.checkout, home:config.home ?? homedir(), env, writable:writeMode.writable && pluginWriteTargetMode({target:agentTarget,home:config.home ?? homedir()}).writable })
  const skillRoot = config.skillRoot ?? config.pluginRoot ?? PROJECT_ROOT
  const skillTarget = join(skillRoot, 'skills')
  const skillLibrary = createSkillLibrary({root:skillRoot,writable:writeMode.writable && pluginWriteTargetMode({target:skillTarget,home:config.home ?? homedir()}).writable})
  const readSessions = createClaudeReader({ env })
  const server = createServer(requestHandler(config, { lean, journal, stream, writeMode, loaded_commit, agentTarget, agentLibrary, skillTarget, skillLibrary, remotes, remoteRead, projects, readSessions }))
  // server.close() alone lets one in-flight request hold the process open with no
  // timeout (h5 F11). This closes THIS server's own sockets and signals only its own link command.
  // The link stops first: npm forwards a Ctrl-C the terminal already sent, and the second one kills this process.
  let stopLink = null
  const close = () => { stopLink?.(); stream.close(); server.close(); server.closeIdleConnections(); server.closeAllConnections() }
  const link = env.DEVTEAM_VIZ_LINK?.trim()
  // A closed terminal sends SIGHUP to the board but not to the link's own process group.
  const signals = link ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : ['SIGTERM', 'SIGINT']
  for (const signal of signals) process.once(signal, close)
  server.once('close', () => {
    stream.close()
    for (const req of remoteRead.live) req.destroy()
    for (const signal of signals) process.off(signal, close)
  })
  server.listen(config.port, config.host, () => {
    const address = server.address()
    process.stdout.write(`${JSON.stringify({ listening: true, port: address.port, crew_root: config.crewRoot, readonly: false, writes: SERVER_WRITES })}\n`)
    if (link) stopLink = startLink(link)
  })
  return { server }
}

const SERVER_WRITES = ['project agent definition files when Save agent is explicitly requested', 'skill definitions and selection rules when explicitly saved']

// For the dist fence above: a path that cannot be realpathed is compared as written.
function realpathOr(path) {
  try { return realpathSync(path) } catch { return path }
}
const invokedDirectly = import.meta.main
if (invokedDirectly) {
  // process.exitCode, not process.exit: the refusal happens BEFORE
  // startServer, so nothing is bound, no ledger is opened and no state is
  // written on this path. A non-usage throw keeps exit 1, and an async
  // failure (EADDRINUSE) still surfaces as the uncaught-error exit 1 it is
  // today — exit 1 stays the code for a genuine internal error.
  let options
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    if (err instanceof ServerUsageError) {
      process.stderr.write(`${err.message}\n`)
      process.exitCode = 2
    } else {
      process.stderr.write(`${err && err.stack}\n`)
      process.exitCode = 1
    }
  }
  if (options) startServer(options)
}
