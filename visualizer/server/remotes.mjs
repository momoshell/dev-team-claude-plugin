// Read-only federation, and the only place the visualizer makes outbound requests: fixed GETs to the loopback
// origins in DEVTEAM_VIZ_REMOTES. No caller supplies a destination, no client header or body is forwarded,
// no proxy is used and no redirect is followed.
import { request } from 'node:http'
import { isIP } from 'node:net'
import { LANE } from '../../crew/lane-core.mjs'

export const LOCAL_ONLY_HEADER = 'x-devteam-viz-local-only'

const ENTRY = /^([A-Za-z0-9_-]+)=http:\/\/(localhost|127\.[0-9.]+|\[::1\])(?::([0-9]{1,5}))?\/?$/
const MAX_FRAME = 65536

export function parseRemotes(text) {
  const remotes = []
  if (!text?.trim()) return { remotes }
  for (const entry of text.split(',').map((part) => part.trim())) {
    const [, name, host, portText = '80'] = ENTRY.exec(entry) ?? []
    const port = Number(portText)
    if (!name || (host.startsWith('127.') && isIP(host) !== 4) || port < 1 || port > 65535) return { error: `DEVTEAM_VIZ_REMOTES entry ${JSON.stringify(entry)} must be name=http://<loopback host>[:port], the name using letters, digits, - and _` }
    if (remotes.some((remote) => remote.name === name)) return { error: `DEVTEAM_VIZ_REMOTES entry ${JSON.stringify(entry)} repeats the name ${name}` }
    remotes.push({ name, host: host === '[::1]' ? '::1' : host, port })
  }
  return { remotes }
}

// `localhost` never goes to a resolver, which could answer with a non-loopback address.
function loopbackLookup(_host, options, done) {
  if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
  else done(null, '127.0.0.1', 4)
}

function outbound(remote, path, onresponse) {
  return request({ host: remote.host, port: remote.port, path, method: 'GET', agent: false, lookup: loopbackLookup, headers: { [LOCAL_ONLY_HEADER]: '1' } }, onresponse)
}

// One deadline covers connect, headers and the whole body. Settles with { status, value } or { error }.
function read(remote, path, { timeoutMs, live }) {
  return new Promise((done) => {
    let req
    const settle = (result) => { clearTimeout(timer); live.delete(req); done(result) }
    const timer = setTimeout(() => { settle({ error: `no complete reply within ${timeoutMs / 1000} seconds` }); req.destroy() }, timeoutMs)
    req = outbound(remote, path, (res) => {
      const status = res.statusCode, chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', () => settle({ error: 'the reply was cut off' }))
      res.on('end', () => {
        let value = null
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        if (value && typeof value === 'object' && !Array.isArray(value)) settle({ status, value })
        else settle({ error: status === 200 ? 'unreadable reply' : `answered HTTP ${status}` })
      })
    })
    req.on('error', (error) => settle({ error: `request failed: ${error.code ?? error.message}` }))
    live.add(req)
    req.end()
  })
}

const mismatch = (found, schema) => `reports API schema ${found ?? 'none'}, this server uses ${schema}`
const peerRow = (row) => row && typeof row === 'object' && !Array.isArray(row) && typeof row.adw_id === 'string' && row.adw_id !== '' && !row.adw_id.includes('~') && !Object.hasOwn(row, 'machine')

function listProblem({ error, status, value }, schema) {
  if (error) return error
  if (status !== 200) return `answered HTTP ${status}${value.error ? `: ${value.error}` : ''}`
  if (value.schema !== schema) return mismatch(value.schema, schema)
  if (value.sources?.lean?.readable === false) return `its lane list is unreadable${value.sources.lean.absent ? `: ${value.sources.lean.absent}` : ''}`
  if (value.sources?.lean?.readable !== true || !Array.isArray(value.runs) || !value.runs.every(peerRow)) return 'unreadable lane list'
  return null
}

// A peer that cannot be read has a null lane count and a reason, never zero.
export async function remoteSessions(remote, filters, { schema, ...options }) {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value))
  const answer = await read(remote, `/api/sessions?${query}`, options)
  const absent = listProblem(answer, schema)
  const runs = absent ? [] : answer.value.runs.map((run) => ({ ...run, adw_id: `${remote.name}~${run.adw_id}`, machine: remote.name }))
  return { entry: { name: remote.name, readable: !absent, absent, runs: absent ? null : runs.length }, runs }
}

// A journal or seat-session read. `listKey` is the array a successful reply must carry.
export async function remoteDetail(remote, path, query, listKey, { schema, ...options }) {
  const { error, status, value } = await read(remote, `${path}?${new URLSearchParams(query)}`, options)
  const label = (text) => `${remote.name}: ${text}`
  const problem = error
    ?? (value.schema !== schema ? mismatch(value.schema, schema) : null)
    ?? (status === 200 ? Array.isArray(value[listKey]) ? null : 'unreadable reply' : status < 400 ? `answered HTTP ${status}` : null)
  if (problem) return { status: 502, body: { schema, error: label(problem), [listKey]: [] } }
  const body = { ...value }
  if (body.error) body.error = label(body.error)
  if (Array.isArray(body.errors)) body.errors = body.errors.map((item) => ({ ...item, error: label(item?.error) }))
  return { status, body }
}

// Heartbeat comments and anything that is not a journal notice yield null.
function frameLane(frame) {
  const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n')
  try {
    const value = JSON.parse(data)
    return value?.type === 'journal' && typeof value.lane === 'string' && LANE.test(value.lane) ? value.lane : null
  } catch { return null }
}

// Holds one upstream event stream open, reconnecting after refusal, close or silence. Returns its stop function.
// Writes one stderr line per outage, not one per retry.
export function relayJournals(remote, { onLane, connectMs, retryMs, idleMs }) {
  let req, deadline, retry, reason, stopped = false, failed = false
  const give = (why) => { reason ??= why; req.destroy() }
  const arm = (ms, why) => { clearTimeout(deadline); deadline = setTimeout(() => give(why), ms) }
  const silent = `silent for ${idleMs / 1000} seconds`
  function connect() {
    let buffer = ''
    reason = null
    req = outbound(remote, '/api/stream', (res) => {
      if (res.statusCode !== 200) return give(`answered HTTP ${res.statusCode}`)
      if (!String(res.headers['content-type']).startsWith('text/event-stream')) return give('the reply is not an event stream')
      failed = false
      arm(idleMs, silent)
      res.setEncoding('utf8')
      res.on('error', () => {})
      res.on('data', (chunk) => {
        arm(idleMs, silent)
        const frames = (buffer + chunk).split(/\r?\n\r?\n/)
        buffer = frames.pop()
        for (const frame of frames) {
          const lane = frameLane(frame)
          if (lane) onLane(lane)
        }
        if (buffer.length > MAX_FRAME) give('oversized event')
      })
    })
    req.on('error', (error) => { reason ??= `request failed: ${error.code ?? error.message}` })
    req.once('close', () => {
      clearTimeout(deadline)
      if (stopped) return
      if (!failed) process.stderr.write(`visualizer: no live updates from remote ${remote.name}: ${reason ?? 'the stream closed'}\n`)
      failed = true
      retry = setTimeout(connect, retryMs)
    })
    arm(connectMs, `no reply within ${connectMs / 1000} seconds`)
    req.end()
  }
  connect()
  return () => { stopped = true; clearTimeout(retry); clearTimeout(deadline); req.destroy() }
}
