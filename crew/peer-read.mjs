// The one bounded GET this repository makes to a peer visualizer, shared by the visualizer's federation and
// `crew inbox`: fixed paths on the loopback origins in DEVTEAM_VIZ_REMOTES. No client header or body is
// forwarded, no proxy is used and no redirect is followed. Builtins only: the visualizer server admits it.
import { request } from 'node:http'
import { isIP } from 'node:net'

export const LOCAL_ONLY_HEADER = 'x-devteam-viz-local-only'

const ENTRY = /^([A-Za-z0-9_-]+)=http:\/\/(localhost|127\.[0-9.]+|\[::1\])(?::([0-9]{1,5}))?\/?$/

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

export function outbound(remote, path, onresponse) {
  return request({ host: remote.host, port: remote.port, path, method: 'GET', agent: false, lookup: loopbackLookup, headers: { [LOCAL_ONLY_HEADER]: '1' } }, onresponse)
}

// One deadline covers connect, headers and the whole body. Settles with { status, value } or { error }.
export function read(remote, path, { timeoutMs, live, maxBytes = Infinity }) {
  return new Promise((done) => {
    let req
    const settle = (result) => { clearTimeout(timer); live.delete(req); done(result) }
    const timer = setTimeout(() => { settle({ error: `no complete reply within ${timeoutMs / 1000} seconds` }); req.destroy() }, timeoutMs)
    req = outbound(remote, path, (res) => {
      const status = res.statusCode, chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size <= maxBytes) return chunks.push(chunk)
        settle({ error: `reply larger than ${maxBytes} bytes` })
        req.destroy()
      })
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

export const MAX_INBOX_BYTES = 4 * 1024 * 1024

// A peer's inbox rows, for `crew inbox`. Settles with { value } of the expected version, or { error }.
export async function remoteInbox(remote, { version, timeoutMs }) {
  const { error, status, value } = await read(remote, '/api/inbox', { timeoutMs, live: new Set(), maxBytes: MAX_INBOX_BYTES })
  if (error) return { error }
  if (status !== 200) return { error: `answered HTTP ${status}${value.error ? `: ${value.error}` : ''}` }
  if (value.inbox !== version) return { error: `reports inbox version ${value.inbox ?? 'none'}, this command uses ${version}` }
  return { value }
}
