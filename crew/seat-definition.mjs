import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withRunOverride } from './agents.mjs'
import { AGENT_ROLES, parseAgent } from './protocols.mjs'
import { loadMap, MAP_SCHEMA_REPAIR, resolveSeatSkills } from '../hooks/skill-gate.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHARTER_LINK = /\]\((\.\.?\/[^)\s]+\.md)\)/g

// The definition one turn runs: the file's fields with the tier override applied, then the
// received cell's agent, effort and model, which the loop resolved from the same definitions.
export function definitionFor({ role, seat, filesInScope, outwardReview, outwardCheck }, tier, d, overrides) {
  if (!AGENT_ROLES.includes(role)) throw new Error(`unknown role ${JSON.stringify(role)}`)
  const source = join(HERE, 'agents', `${role}.md`)
  const parsed = parseAgent(d.readFileSync(source, 'utf8'))
  const { defects } = parsed
  if (defects.length) throw new Error(`agent definition ${source} is refused:\n- ${defects.join('\n- ')}`)
  const fields = withRunOverride(parsed.fields, Object.hasOwn(overrides ?? {}, role) ? overrides[role] : undefined)
  const override = fields.tiers?.[tier]
  if (override === null) throw new Error(`role ${role} is unseated at tier ${tier}`)
  const effective = { ...fields, ...override }
  const laneRole = !outwardCheck && ['builder', 'reviewer', 'tech-lead'].includes(role)
  let skills = effective.skills ?? []
  if (laneRole) {
    const loaded = loadMap(dirname(HERE), { requireSkillFiles: false })
    if (!loaded.ok) throw new Error(`skill map: ${loaded.reason}${loaded.reason === 'map-schema' ? `. ${MAP_SCHEMA_REPAIR}` : ''}`)
    const selected = resolveSeatSkills({ map: loaded.map, role, files: filesInScope ?? null })
    skills = [...new Set([...skills, ...selected.skills.map((path) => path.split('/')[1])])]
  }
  const outward = role === 'reviewer' && outwardReview
  const charter = outwardCheck ? join(HERE, 'agents', 'charters', 'disprove.md') : outward ? join(HERE, 'agents', 'charters', 'outward.md') : source
  const body = charter !== source ? d.readFileSync(charter, 'utf8') : parsed.body
  const charters = [...body.matchAll(CHARTER_LINK)].map((link) => resolve(dirname(charter), link[1]))
  return {
    definition: { role, agent: seat.agent, model: `${seat.provider}/${seat.id}`, effort: seat.effort, writes: effective.writes ?? 'none', skills, requires: effective.requires ?? [],
      tools: effective.tools,
      extensions: effective.extensions, advisor: effective.advisor,
      wait_s: effective.wait_s,
      body, ...(outwardCheck ? { writes: 'repo', skills: [], requires: [], extensions: [], advisor: null } : {}) },
    source: charter, charters, memory: !outwardCheck && effective.memory,
  }
}
