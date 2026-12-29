// Preloaded by hook-compare.mjs into the Node tests (`NODE_OPTIONS=--import`). Each call the tests
// make to the shell checks and the two Claude hooks is answered by Blood at that moment, while the
// test's files still exist. Node sources are rewritten in memory only, and commands are only
// classified as text.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { delimiter } from 'node:path'

const { CREW_RECORD_FILE: file, CREW_RECORD_SOURCE: source, CREW_RECORD_CMP: cmp, CREW_RECORD_BIN: binary, CREW_RECORD_TRIP: tripwire } = process.env

const write = (row) => appendFileSync(file, `${JSON.stringify({ source, ...row })}\n`)
const string = (value) => (typeof value === 'string' ? value : undefined)

function ask(row) {
  const out = spawnSync(cmp, ['row'], { input: JSON.stringify(row), encoding: 'utf8', timeout: 30_000 })
  return out.status === 0 ? { reason: JSON.parse(out.stdout) } : { error: `${out.status} ${out.signal} ${out.stderr}` }
}

function command(kind, text, result, extra) {
  if (typeof text !== 'string') return write({ kind: 'excluded', type: text === null ? 'null' : typeof text })
  const row = { kind, command: text, ...extra }
  write({ ...row, node: result, blood: ask(row) })
}

function hook(name, input, env, node) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key, value]) => typeof value === 'string' && key !== 'NODE_OPTIONS'))
  clean.PATH = `${tripwire}${delimiter}${clean.PATH ?? process.env.PATH}`
  const out = spawnSync(binary, ['hook', name], { input, env: clean, encoding: 'utf8', timeout: 30_000 })
  write({ kind: 'payload', hook: name, input, node, blood: out.stdout, status: out.status, stderr: out.stderr })
}

globalThis.crewRecord = {
  readonly(run, text, options = {}) {
    const result = run(text, options)
    command('readonly', text, result, { seatRoot: string(options.seatRoot), gitRefusal: string(options.gitRefusal) })
    return result
  },
  signal(run, live, text, options = {}) {
    let table
    const processTable = () => (table = (options.processTable ?? live)())
    const result = run(text, { ...options, processTable })
    const root = Number.isSafeInteger(options.root) && options.root >= 0 ? String(options.root) : undefined
    command('signal', text, result, { root, table: string(table), refuseNested: String(options.refuseNested ?? false) })
    return result
  },
  decision(run, payload, env = process.env, deps = {}) {
    const result = run(payload, env, deps)
    // A fixed process table has no input in the binary; its command is a `signal` row instead.
    if (!deps.processTable) hook('readonly', typeof payload === 'string' ? payload : JSON.stringify(payload) ?? '', env, result ? `${JSON.stringify(result)}\n` : '')
    return result
  },
  input(raw) {
    if (!process.argv[1]?.endsWith('/hooks/crew-gates.mjs') || process.argv[2] !== 'pre-tool-use') return raw
    let printed = ''
    const log = console.log
    console.log = (...args) => { printed += `${args.join(' ')}\n`; log(...args) }
    process.on('exit', () => hook('gates', raw, process.env, printed))
    return raw
  },
}

const REWRITES = {
  '/crew/acp-permission.mjs': ['export function readOnlyCommandResult(',
    'export function readOnlyCommandResult(...args) { return globalThis.crewRecord.readonly(unrecorded, ...args) }\nfunction unrecorded('],
  '/crew/acp-signal.mjs': ['export function signalCommandResult(',
    'export function signalCommandResult(...args) { return globalThis.crewRecord.signal(unrecorded, readProcessTable, ...args) }\nfunction unrecorded('],
  '/crew/adapters/claude-readonly.mjs': ['export function readOnlyHookDecision(',
    'export function readOnlyHookDecision(...args) { return globalThis.crewRecord.decision(unrecorded, ...args) }\nfunction unrecorded('],
  '/hooks/hook-helpers.mjs': ["return readFileSync(0, 'utf8')", "return globalThis.crewRecord.input(readFileSync(0, 'utf8'))"],
}
const root = new URL('../../', import.meta.url).href.slice(0, -1)

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context)
    const rewrite = url.startsWith(root) && REWRITES[url.slice(root.length)]
    if (!rewrite) return loaded
    const text = String(loaded.source)
    if (!text.includes(rewrite[0])) throw new Error(`hook-record: ${url} no longer holds ${rewrite[0]}`)
    return { ...loaded, source: text.replace(rewrite[0], rewrite[1]) }
  },
})
