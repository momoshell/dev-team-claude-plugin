import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main } from './wait.mjs'

// MUTATION: print only the first settled lane and beta is in neither list, so the next wait misses it.
test('crew wait prints every lane that settled in one poll and names the rest', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'crew-wait-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const journal = (lane, ...rows) => {
    const task = join(root, `dt-${lane}`, lane, 'task')
    mkdirSync(task, { recursive: true })
    writeFileSync(join(task, '..', 'crew.json'), JSON.stringify({ members: { planner: { agent: 'pi' } } }))
    writeFileSync(join(task, 'lean.json'), JSON.stringify({ id: lane, cwd: join(root, 'checkouts', lane) }))
    writeFileSync(join(task, 'journal.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''))
  }
  const open = { event: 'stage-start', stage: 'build' }
  const stopped = { event: 'verdict', stage: 'build', status: 'stopped', reason: 'needs-guidance', observation: { question: 'Which port?' } }
  for (const lane of ['alpha', 'beta', 'gamma']) journal(lane, open)
  let polls = 0, out = ''
  const sleep = async () => { polls++; journal('alpha', open, stopped); journal('beta', open, stopped) }
  assert.equal(await main(['alpha', 'beta', 'gamma'], { root, archiveRoot: join(root, 'archive'), sleep, stdout: (text) => { out += text } }), 0)
  assert.equal(polls, 1)
  assert.deepEqual(out.trim().split('\n').map((line) => line.split(' | ')[0]), ['alpha', 'question: Which port?', 'beta', 'question: Which port?', 'Still running: gamma'])
})
