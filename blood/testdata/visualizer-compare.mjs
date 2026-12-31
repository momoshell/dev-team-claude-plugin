// Visualizer API parity: runs the server of a base checkout and this one on the same synthetic crew root
// and archive, and compares every API route, ignoring clocks. Needs the built binary in DEVTEAM_CREW_BIN.
//   node blood/testdata/visualizer-compare.mjs <base checkout>
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const head = resolve(fileURLToPath(import.meta.url), '../../..')
assert.ok(process.argv[2] && process.env.DEVTEAM_CREW_BIN, 'usage: DEVTEAM_CREW_BIN=<crew> node visualizer-compare.mjs <base checkout>')
const scratch = mkdtempSync(join(tmpdir(), 'viz-compare-'))
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
const jsonl = (rows) => rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n'
function lane(root, name, rows) {
  const dir = join(root, `dt-${name}`, name)
  put(join(dir, 'crew.json'), JSON.stringify({ task: name, members: { builder: { agent: 'claude', model: 'm' } } }))
  put(join(dir, 'task', 'lean.json'), JSON.stringify({ id: name, tier: 'build', brief: '# Task\n\nA title\n' }))
  put(join(dir, 'task', 'journal.jsonl'), jsonl(rows))
  put(join(dir, 'task', 'lean', 'builder', 'x.builder.1.jsonl'), '{"a":1}\n')
}
const crewRoot = join(scratch, '.crew'), archiveRoot = join(scratch, '.crew-journal-archive')
// Written anew for each server, so both start from the same lanes and editor state.
function reset() {
  for (const name of ['.crew', '.crew-journal-archive', 'skills', 'agents', 'crew']) rmSync(join(scratch, name), { recursive: true, force: true })
  cpSync(join(head, 'skills'), join(scratch, 'skills'), { recursive: true })
  cpSync(join(head, 'crew/agents'), join(scratch, 'crew/agents'), { recursive: true })
  // Only a git work tree may be edited.
  mkdirSync(join(scratch, '.git'), { recursive: true })
  lane(crewRoot, 'live', [{ event: 'stage-start', stage: 'build', at: 1_700_000_000_000 }, 'not json', { event: 'stage-end', stage: 'build', outcome: { code: 0 }, at: 1_700_000_001_000 }])
  lane(crewRoot, 'stopped', [{ event: 'stage-start', stage: 'ci', at: 1_700_000_000_000 }, { event: 'stage-end', stage: 'ci', outcome: { threw: 'x' }, at: 1_700_000_002_000 }, { event: 'verdict', status: 'stopped', reason: 'round-bound', at: 1_700_000_003_000 }])
  lane(archiveRoot, 'old', [{ event: 'verdict', status: 'done', at: 1_690_000_000_000 }])
  // Dated runs on the two edges of the window: `since` is admitted and `until` is not.
  lane(crewRoot, 'first', [{ event: 'run-start', at: Date.parse(SINCE) }])
  lane(crewRoot, 'next', [{ event: 'run-start', at: Date.parse(UNTIL) }])
}

const SINCE = '2023-11-01T00:00:00.000Z', UNTIL = '2023-12-01T00:00:00.000Z'
const identity = (name) => `repo_slug=dt-${name}&task_slug=${name}&adw_id=lean:${name}`
// One configured peer with fixed answers, the same for both servers.
const peer = createServer((req, res) => {
  if (req.url.startsWith('/api/stream')) return res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n')
  res.end(JSON.stringify({ schema: 2, runs: [{ adw_id: 'lean:far', started_at: null }], sources: { lean: { readable: true } }, rows: [{ event: 'run-start' }], sessions: [] }))
})
const far = 'repo_slug=dt-far&task_slug=far&adw_id=hall~lean:far'
const ROUTES = [
  '/api/sessions', '/api/sessions?status=stopped', `/api/sessions?since=${SINCE}`, `/api/sessions?since=${SINCE}&until=${UNTIL}`, `/api/sessions?until=${UNTIL}`, '/api/sessions?mode=build', '/api/sessions?bogus=1',
  '/api/sessions?machine=hall', `/api/journal?${far}`, `/api/seat-sessions?${far}&role=builder`, '/api/journal?repo_slug=dt-far&task_slug=far&adw_id=nowhere~lean:far',
  // A bare identity, none, and one that names another lane.
  '/api/journal?repo_slug=dt-live&task_slug=live&adw_id=live', '/api/journal?repo_slug=dt-live&task_slug=live', '/api/journal?repo_slug=dt-live&task_slug=live&adw_id=lean:stopped',
  ...['live', 'stopped', 'old', 'none'].flatMap((name) => [`/api/journal?${identity(name)}`, `/api/seat-sessions?${identity(name)}&role=builder`]),
  `/api/seat-sessions?${identity('live')}`, `/api/seat-sessions?${identity('live')}&role=nobody`, '/api/journal?repo_slug=..&task_slug=a', '/api/journal', '/api/seat-sessions',
  '/api/plugin-write-mode', '/api/agent-library', '/api/agent-library/save', '/api/skill-library', '/api/skill-library/save', '/api/skill-rules',
  '/api/agents/propose', '/api/health', '/api/stream', '/api/inbox', ['/api/inbox', { 'x-devteam-viz-local-only': '1' }],
  '/api/sessions?machine=nobody', ['/api/sessions?machine=nobody', { 'x-devteam-viz-local-only': '1' }],
]
const agent = '---\nname: reviewer\ndescription: Reviews changes\n---\nReview the change.\n'
const skill = '---\nname: compared\ndescription: A compared skill\n---\n\nUse it.\n'
// Each body may read the skill library as it stands when it is sent.
const POSTS = [
  ['/api/agent-library/save', () => ({ filename: 'reviewer.md', text: agent, expected_revision: null })],
  ['/api/agent-library/save', () => ({ filename: 'reviewer.md', text: agent, expected_revision: null })],
  ['/api/agent-library/save', () => ({ filename: '../reviewer.md', text: agent, expected_revision: null })],
  ['/api/skill-library/save', () => ({ name: 'compared', text: skill, expected_revision: null })],
  ['/api/skill-library/save', () => ({ name: 'compared', text: skill, expected_revision: null })],
  ['/api/skill-library/save', () => ({ name: 'compared', text: skill, path: '/tmp' })],
  ['/api/skill-rules', (library) => ({ map: library.map, expected_revision: library.map_revision })],
  ['/api/skill-rules', (library) => ({ map: library.map, expected_revision: '0'.repeat(64) })],
  ['/api/skill-rules', (library) => ({ map: {}, expected_revision: library.map_revision })],
  ['/api/skill-rules', (library) => ({ map: { ...library.map, extra: true }, expected_revision: library.map_revision })],
  ['/api/agents/propose', () => ({ role: 'builder', field: 'model', value: 'other' })],
  ['/api/agents/propose', () => ({ role: 'nobody', field: 'model', value: 'other' })],
  ['/api/agents/propose', () => ({ role: 'builder' })],
]
// Routes this checkout adds, which a base server answers with 404: there is nothing to compare.
const ADDED = ['/api/board-inbox']
const CLOCKS = new Set(['duration_ms', 'elapsed_ms'])
// Each server reports its own checkout's commit; that commit reads as HEAD, anything else as itself.
const COMMITS = new Set(['loaded_commit', 'current_commit'])

async function answers(checkout) {
  const { startServer, ROUTE_PARAMS } = await import(pathToFileURL(join(checkout, 'visualizer/server/server.mjs')))
  const missed = Object.keys(ROUTE_PARAMS).filter((route) => !ADDED.includes(route) && !ROUTES.some((entry) => [entry].flat()[0].split('?')[0] === route))
  assert.deepEqual(missed, [], 'a route is not compared')
  // Both serve one copy of the skills and agents, so a path in an answer is the same.
  const { server } = startServer({ port: 0, host: '127.0.0.1', crewRoot, leanArchiveRoot: archiveRoot, home: scratch, checkout: scratch, skillRoot: scratch, pluginRoot: scratch, env: { PATH: '', HOME: scratch, DEVTEAM_CREW_BIN: process.env.DEVTEAM_CREW_BIN, DEVTEAM_VIZ_REMOTES: `hall=http://127.0.0.1:${peer.address().port}` } })
  await new Promise((ok) => server.once('listening', ok))
  const port = server.address().port, origin = `http://127.0.0.1:${port}`
  const commit = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const parsed = (text) => JSON.parse(text, (key, value) => (CLOCKS.has(key) ? undefined : COMMITS.has(key) && value === commit ? 'HEAD' : value))
  const send = (path, headers = {}, body) => new Promise((ok, no) => request({ host: '127.0.0.1', port, path, headers, method: body === undefined ? 'GET' : 'POST' }, (res) => {
    let text = ''
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => ok([path, res.statusCode, parsed(text)]))
  }).on('error', no).end(body))
  // The stream up to its first journal notice, caused by a row appended once it is connected.
  const stream = () => new Promise((ok, no) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream' }, (res) => {
      let text = '', appended = false
      const limit = setTimeout(() => { req.destroy(); no(new Error(`no journal notice on the stream: ${text}`)) }, 5000)
      res.on('data', (chunk) => {
        text += chunk
        if (!appended) { appended = true; appendFileSync(join(crewRoot, 'dt-live/live/task/journal.jsonl'), '{"event":"stage-start","stage":"ci","at":1700000004000}\n') }
        const notice = /^data: .*"journal".*$/m.exec(text)
        if (!notice) return
        clearTimeout(limit)
        req.destroy()
        ok(['/api/stream', res.statusCode, res.headers['content-type'], text.startsWith(': connected\n\n'), notice[0]])
      })
    }).on('error', no)
    req.end()
  })
  const out = []
  try {
    for (const entry of ROUTES) {
      const [path, headers] = [entry].flat()
      out.push(path === '/api/stream' ? await stream() : await send(path, headers))
    }
    for (const [path, body] of POSTS) {
      const [, , library] = await send('/api/skill-library')
      const answer = await send(path, { origin, 'content-type': 'application/json' }, JSON.stringify(body(library)))
      out.push([`POST ${path}`, ...answer.slice(1)])
    }
    out.push(await send('/api/skill-library'), await send('/api/agent-library'))
  } finally {
    server.closeAllConnections()
    await new Promise((ok) => server.close(ok))
  }
  return out
}

process.env.HOME = scratch
await new Promise((ok) => peer.listen(0, '127.0.0.1', ok))
try {
  reset()
  const before = await answers(resolve(process.argv[2]))
  reset()
  const after = await answers(head)
  let different = 0
  for (const [i, expected] of before.entries()) {
    try { assert.deepStrictEqual(after[i], expected) } catch (error) { different += 1; console.log(`${expected[0]}: ${error.message.slice(0, 1500)}`) }
  }
  if (process.env.COMPARE_SHOW) for (const [path, status] of after) console.log(status, path)
  console.log(`visualizer API parity: ${before.length - different} of ${before.length} requests match`)
  process.exitCode = different ? 1 : 0
} finally {
  peer.closeAllConnections()
  peer.close()
  rmSync(scratch, { recursive: true, force: true })
}
