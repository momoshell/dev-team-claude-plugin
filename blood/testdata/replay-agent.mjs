// Test double for an ACP agent: replays one recorded fixture over stdio.
// Usage: node replay-agent.mjs <fixture.ndjson>
// For each client->agent row it waits for one LF-terminated line on stdin and
// exits 3 if the method differs from the recording. For each agent->client row
// it writes the recorded frame. Recorded delays are not replayed.
import { readFileSync } from 'node:fs'

const rows = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
let pending = ''
const waiters = []
const lines = []
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8')
  for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
    const line = pending.slice(0, at)
    pending = pending.slice(at + 1)
    const waiter = waiters.shift()
    if (waiter) waiter(line); else lines.push(line)
  }
})
const nextLine = () => lines.length > 0 ? Promise.resolve(lines.shift()) : new Promise((resolve) => waiters.push(resolve))

for (const row of rows) {
  if (row.dir === 'client->agent') {
    const got = JSON.parse(await nextLine())
    if (got.method !== row.frame.method) {
      process.stderr.write(`replay-agent: expected ${row.frame.method}, got ${got.method}\n`)
      process.exit(3)
    }
  } else if (row.dir === 'agent->client') {
    process.stdout.write(`${JSON.stringify(row.frame)}\n`)
  }
}
process.exit(0)
