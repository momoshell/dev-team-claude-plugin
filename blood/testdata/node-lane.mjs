// Node's loop over one world of lean-world.mjs, as the oracle for the Blood lane. Each seat is the
// world's own agent, sent the request as its prompt. Argv: SPEC AGENT [beside]. With `beside` the
// spec's own suite runs and seats do not block the loop, so what Node runs side by side overlaps.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runLoop } from '../../crew/loop.mjs'

const [specPath, agent, beside] = process.argv.slice(2)
const { roster, ...spec } = JSON.parse(readFileSync(specPath, 'utf8'))
let clock = Date.now()
const roles = ['lead', 'planner', 'builder', 'reviewer', ...(beside && roster.overrides['tech-lead'] ? ['tech-lead'] : [])]
const sent = (request) => `${JSON.stringify({ method: 'session/prompt', params: { prompt: [{ text: `${request.returnPath}\n${JSON.stringify(request)}` }] } })}\n`
const result = await runLoop({ ...spec, ...(beside ? {} : { suite: { command: 'true' } }) }, {
  ...(beside ? {} : { now: () => clock, sleep: async (ms) => { clock += ms } }),
  resolveAgents: () => ({ seats: Object.fromEntries(roles.map((role) => [role, roster.overrides[role] ?? roster.overrides.planner])), advisor: null }),
  runSeat: async (request) => {
    if (!beside) return void spawnSync(agent, [], { cwd: spec.cwd, input: sent(request), timeout: 30000 })
    await new Promise((done) => {
      const child = spawn(agent, [], { cwd: spec.cwd, stdio: ['pipe', 'ignore', 'ignore'], timeout: 60000 })
      child.on('close', done)
      child.stdin.end(sent(request))
    })
  },
})
process.stdout.write(`\n${JSON.stringify(result)}\n`)
