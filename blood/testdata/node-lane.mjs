// Node's loop over one world of lean-world.mjs, as the oracle for the Blood lane. Each seat is the
// world's own agent, sent the request as its prompt. Argv: SPEC AGENT [beside]. With `beside` the
// spec's own suite runs and seats do not block the loop, so what Node runs side by side overlaps.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runLoop } from '../../crew/loop.mjs'

const [specPath, agent, beside] = process.argv.slice(2)
const { roster, ...spec } = JSON.parse(readFileSync(specPath, 'utf8'))
let clock = Date.now()
// A finish run keeps the suite and budgets its spec was written with.
const finish = spec.shape === 'finish'
// A finish seats a tech lead where its tier, or the tier it is raised to, has one; a null tier unseats it.
const tech = (tier) => finish ? (tier === 'judge' || roster.overrides['tech-lead']) && roster.overrides['tech-lead']?.tiers?.[tier] !== null : beside && roster.overrides['tech-lead']
const roles = ['lead', 'planner', 'builder', 'reviewer']
const sent = (request) => `${JSON.stringify({ method: 'session/prompt', params: { prompt: [{ text: `${request.returnPath}
${JSON.stringify(request)}` }] } })}
`
// The world's checkout is no linked worktree, so Node's own tree measure refuses it. A row that
// compares what is measured on one tree names the tree as Blood does.
const measureTree = async ({ cwd }) => {
  const env = { ...process.env, GIT_INDEX_FILE: `${specPath}.index` }
  const [, , tree] = [['read-tree', 'HEAD'], ['add', '-A'], ['write-tree']].map((args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' }).stdout.trim())
  return tree
}
const result = await runLoop({ ...spec, ...(finish ? { roster } : beside ? {} : { suite: { command: 'true' } }) }, {
  ...(spec.fastChecks?.includes('node ../slow.cjs') ? { measureWorktreeTree: measureTree } : {}),
  ...(beside ? {} : { now: () => clock, sleep: async (ms) => { clock += ms } }),
  resolveAgents: (tier) => ({ seats: Object.fromEntries([...roles, ...(tech(tier) ? ['tech-lead'] : [])].map((role) => [role, roster.overrides[role] ?? roster.overrides.planner])), advisor: null }),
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
