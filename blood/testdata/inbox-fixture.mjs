// Loopback peers for the inbox tests. Prints one DEVTEAM_VIZ_REMOTES value, logs each request to argv[2], and serves
// until it is stopped, or for a minute.
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const log = process.argv[2]
const names = process.argv[3].split(',')
const row = (key, group, name, extra = {}) => ({ type: key.split(':')[0], key, group, signature: `sig-${name}`, name, state: 'stopped', need: `look at ${name}\u001b[0m`, reason: null, question: null, summary: null, pr: null, waiting_for: null, raw_state: null, directory: null, pause_requested: false, ambiguous: false, unreadable_rows: 0, ...extra })
const reply = {
  inbox: 1,
  sources: [{ source: 'lanes', readable: true, reason: null }, { source: 'claude', readable: true, reason: null, lane_seats: 2 }],
  rows: [row('lane:far', 'needs_you', 'far'), row('session:s1', 'idle_sessions', 'résumé', { state: 'idle', need: null })],
  ci_learning: [{ project: 'o/r', workflow: 'ci', job: 'test', step: 'run', id: '0123456789abcdef', lanes: 2, seconds: 1.5, tests_unknown: 1, command: 'npm ***\ntest', command_reason: null }],
}
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
let trap
const serve = {
  hall: (res) => json(res, 200, reply),
  mute: () => {},
  moved: (res) => { res.writeHead(302, { location: `http://127.0.0.1:${trap}/api/inbox` }); res.end() },
  old: (res) => json(res, 404, { error: 'not found' }),
  other: (res) => json(res, 200, { ...reply, inbox: 99 }),
  chunked: (res) => { const text = JSON.stringify(reply); res.write(text.slice(0, 40)); setImmediate(() => res.end(text.slice(40))) },
  big: (res) => res.end(Buffer.alloc(4 * 1024 * 1024 + 1, 32)),
  cut: (res) => { res.writeHead(200, { 'content-length': 100 }); res.write('{"inbox":', () => res.destroy()) },
  junk: (res) => res.end('not json'),
  sick: (res) => json(res, 500, { error: 'broken' }),
}
const listen = (name, handler) => new Promise((done) => {
  const server = createServer((req, res) => {
    appendFileSync(log, `${name} ${req.method} ${req.url} ${req.headers['x-devteam-viz-local-only']} ${req.headers.authorization ?? '-'} ${req.headers.cookie ?? '-'}\n`)
    handler(res)
  })
  server.listen(0, '127.0.0.1', () => done(server.address().port))
})
trap = await listen('trap', (res) => json(res, 200, reply))
const remotes = []
for (const name of names) {
  if (name === 'gone') {
    const server = createServer()
    const port = await new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)))
    await new Promise((done) => server.close(done))
    remotes.push(`gone=http://127.0.0.1:${port}`)
  } else remotes.push(`${name}=http://${name === 'hall' ? 'localhost' : '127.0.0.1'}:${await listen(name, serve[name])}`)
}
process.stdout.write(`${remotes.join(',')}\n`)
setTimeout(() => process.exit(0), 60_000)
