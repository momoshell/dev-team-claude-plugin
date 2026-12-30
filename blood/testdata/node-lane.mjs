// Node's loop over one world of lean-world.mjs, as the oracle for the Blood lane. Each seat is the
// world's own agent, sent the request as its prompt. Argv: SPEC AGENT.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runLoop } from '../../crew/loop.mjs'

const [specPath, agent] = process.argv.slice(2)
const { roster, ...spec } = JSON.parse(readFileSync(specPath, 'utf8'))
let clock = Date.now()
const result = await runLoop({ ...spec, suite: { command: 'true' } }, {
  now: () => clock,
  sleep: async (ms) => { clock += ms },
  resolveAgents: () => ({ seats: Object.fromEntries(['lead', 'planner', 'builder', 'reviewer'].map((role) => [role, roster.overrides[role] ?? roster.overrides.planner])), advisor: null }),
  runSeat: async (request) => {
    const prompt = `${request.returnPath}\n${JSON.stringify(request)}`
    spawnSync(agent, [], { cwd: spec.cwd, input: `${JSON.stringify({ method: 'session/prompt', params: { prompt: [{ text: prompt }] } })}\n`, timeout: 30000 })
  },
})
process.stdout.write(`\n${JSON.stringify(result)}\n`)
