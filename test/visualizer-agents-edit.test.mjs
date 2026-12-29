import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { proposeAgentEdit as propose } from '../visualizer/server/agents-edit.mjs'
import { createCrewBridge } from '../visualizer/server/crew-bridge.mjs'
import { ROOT, scratchDir } from './helpers.mjs'
import { parseAgent } from '../crew/protocols.mjs'
import { resolveAgents } from '../crew/agents.mjs'

const crew = createCrewBridge({ crewRoot: scratchDir('agents-edit-crew-') })
after(() => crew.close())
// The answer of the crew binary, which must be the one of the Node parser.
const proposeAgentEdit = (input) => propose({ ...input, parseAgent: async (text) => {
  const answer = await crew.call('parseAgent', { text }), node = parseAgent(text)
  assert.deepEqual(answer, { fields: node.fields ?? {}, defects: node.defects })
  return answer
} })

const PATH = 'crew/agents/planner.md'
const text = readFileSync(PATH, 'utf8')
const changed = (diff, sign) => diff.split('\n').filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))

test('an override on an unseated (null) tier reseats that tier only; clearing it is a no-op', async () => {
  const lead = readFileSync(join(ROOT, 'crew/agents/lead.md'), 'utf8')
  const scratch = scratchDir('agents-edit-')
  try {
    cpSync(join(ROOT, 'crew/agents'), scratch, { recursive: true })
    const base = resolveAgents('build', scratch)
    const r = await proposeAgentEdit({ agentText: lead, role: 'lead', tier: 'mechanical', field: 'effort', value: 'max' })
    assert.equal(r.ok, true, JSON.stringify(r.refusals))
    assert.equal(changed(r.diff, '-').length, 1)
    assert.deepEqual(parseAgent(r.afterText).defects, [])
    writeFileSync(join(scratch, 'lead.md'), r.afterText)
    assert.equal(resolveAgents('mechanical', scratch).seats.lead.effort, 'max')
    assert.deepEqual(resolveAgents('build', scratch), base)
    const none = await proposeAgentEdit({ agentText: lead, role: 'lead', tier: 'mechanical', field: 'effort', value: null })
    assert.equal(none.ok, true)
    assert.equal(none.diff, '')
    assert.equal(none.afterText, lead)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('parser-refused values return the defect text and a null diff', async () => {
  const cases = [
    [{ role: 'planner', field: 'effort', value: 'extreme' }, /effort is one of/],
    [{ role: 'planner', field: 'model', value: 'badmodel' }, /model is provider\/id/],
    [{ role: 'planner', tier: 'ultra', field: 'effort', value: 'max' }, /tiers\.ultra is not a tier/],
    [{ role: 'nobody', field: 'effort', value: 'max' }, /role is one of/],
    [{ role: 'planner', field: 'effort', value: 'max\nmodel: x/y' }, /single-line/],
    [{ role: 'planner', field: 'name', value: 'x' }, /editable fields/],
  ]
  for (const [input, pattern] of cases) {
    const r = await proposeAgentEdit({ agentText: text, ...input })
    assert.equal(r.ok, false)
    assert.equal(r.diff, null)
    assert.match(r.refusals.map((x) => x.message).join(' '), pattern)
  }
})

test('clearing an unknown tier is refused with the parser defect, with or without a tiers line', async () => {
  const noTiers = text.split('\n').filter((l) => !l.startsWith('tiers:')).join('\n')
  assert.equal(parseAgent(noTiers).fields.tiers, undefined)
  for (const agentText of [text, noTiers]) {
    for (const field of ['effort', 'model']) {
      const r = await proposeAgentEdit({ agentText, role: 'planner', tier: 'ultra', field, value: null })
      assert.equal(r.ok, false)
      assert.equal(r.diff, null)
      assert.match(r.refusals.map((x) => x.message).join(' '), /tiers\.ultra is not a tier/)
    }
  }
  const known = await proposeAgentEdit({ agentText: noTiers, role: 'planner', tier: 'build', field: 'effort', value: null })
  assert.equal(known.ok, true)
  assert.equal(known.diff, '')
})

test('an unreadable agent file is a named null, not an empty diff', async () => {
  const r = await proposeAgentEdit({ agentText: null, readError: 'unable to read agent definition: ENOENT, at crew/agents/planner.md', role: 'planner', field: 'model', value: 'a/b' })
  assert.equal(r.ok, false)
  assert.equal(r.diff, null)
  assert.equal(r.afterText, null)
  assert.match(r.refusals[0].message, /ENOENT.*planner\.md/)
  assert.match((await proposeAgentEdit({ agentText: null, role: 'planner', field: 'model', value: 'a/b' })).refusals[0].message, /crew\/agents\/planner\.md/)
})
