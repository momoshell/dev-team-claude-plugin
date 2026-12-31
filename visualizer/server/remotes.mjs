// Read-only federation, and the only place the visualizer makes outbound requests: fixed GETs
// to the loopback origins in DEVTEAM_VIZ_REMOTES. No caller supplies a destination, no client header or body is
// forwarded, no proxy is used and no redirect is followed.
import { LANE } from './crew-values.mjs'
import { LOCAL_ONLY_HEADER, MAX_INBOX_BYTES, outbound, parseRemotes, read } from './peer-read.mjs'

export { LOCAL_ONLY_HEADER, parseRemotes }

const MAX_FRAME = 65536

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

// A machine the board's inbox section could not read: the reason, never an empty inbox.
export const unreadInbox = (name, reason) => ({ name, sessions: [], checks: [], problems: [{ source: 'inbox', project: null, reason }] })

// A peer's `/api/inbox` reply, as `crew inbox` reads it, shown by the binary. The machine's name is the
// configured one, never one the peer sent.
export async function remoteInbox(remote, crew, { timeoutMs, live }) {
  const { error, status, value } = await read(remote, '/api/inbox', { timeoutMs, live, maxBytes: MAX_INBOX_BYTES })
  if (error) return unreadInbox(remote.name, error)
  try {
    // The reply travels as text, so one the binary cannot parse is this machine's problem and not a broken request.
    return await crew.call('boardPeerInbox', { name: remote.name, status, body: JSON.stringify(value) })
  } catch (err) { return unreadInbox(remote.name, `this machine could not read its reply: ${err.message}`) }
}

// A journal notice, or the peer's own crew binary going or coming back. Comments and anything else yield null.
function frameEvent(frame) {
  const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n')
  try {
    const value = JSON.parse(data)
    if (value?.type === 'journal') return typeof value.lane === 'string' && LANE.test(value.lane) ? { type: 'journal', lane: value.lane } : null
    if (value?.type === 'outage') return typeof value.reason === 'string' ? { type: 'outage', reason: value.reason } : null
    return value?.type === 'recovered' ? { type: 'recovered' } : null
  } catch { return null }
}

// Holds one upstream event stream open, reconnecting after refusal, close or silence. Returns its stop function.
// Writes one stderr line per outage, not one per retry.
export function relayJournals(remote, { onEvent, connectMs, retryMs, idleMs }) {
  let req, deadline, retry, reason, stopped = false, failed = false, down = false
  // A new stream names only an outage still in force: its greeting alone ends the one last told.
  const hear = (frame) => {
    const event = down && frame === ': connected' ? { type: 'recovered' } : frameEvent(frame)
    if (!event) return
    if (event.type !== 'journal') down = event.type === 'outage'
    onEvent({ ...event, machine: remote.name })
  }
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
        for (const frame of frames) hear(frame)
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
