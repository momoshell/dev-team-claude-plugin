import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAcpSeat } from '../crew/acp/seat.mjs'
import { startLane, StartRefusal } from '../crew/start.mjs'
import { parseAgent, parseBrief, SHAPES } from '../crew/protocols.mjs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const body = (path) => {
  const text = read(path)
  assert.match(text, /^---\r?\n[\s\S]*?\r?\n---\r?\n/)
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
}
const flat = (text) => text.replace(/\s+/g, ' ').trim()
const has = (text, expected) => assert.ok(flat(text).includes(flat(expected)), `missing: ${expected}`)
const rungs = [
  '1. Does this need to exist at all? Speculative need: skip it, say so in one line.',
  '2. Already in this codebase? Reuse the helper, util or pattern that lives here.',
  '3. Stdlib does it? Use it.',
  '4. An installed dependency does it? Use it. Never add one for a few lines.',
  '5. Can it be one line? One line.',
  '6. Only then: the minimum code that works.',
]

const boilerplate = charter => {
  has(charter, "no top-level field beyond the example's")
  assert.match(charter, /^Details keys:/m)
}
const insufficient = 'Size or effort is never a reason to return `insufficient`'

// MUTATION: drop the planner's narrow-or-drop sentence.
test('LD2: a builder insufficient goes to the lead, and a planner revision narrows or drops an unmeetable criterion', () => {
  has(body('crew/agents/lead.md'), 'bounce it to `builder` for unfinished work')
  has(body('crew/agents/lead.md'), '`last: true` is the last your bound allows in this phase')
  const builder = body('crew/agents/builder.md')
  has(builder, 'A builder `insufficient` goes to the lead')
  has(body('crew/agents/planner.md'), 'narrow or drop that criterion')
})

// MUTATION: drop the finish targets sentence from the lead charter.
test('LD3: the lead charter says a finish run lists only builder in targets and has no planner to route to', () => {
  has(body('crew/agents/lead.md'), 'a finish run lists only `builder`')
})

test('LD4: lead, builder, planner and README text match the loop for last, continuation, rulings and the file-list route (#2296)', () => {
  const lead = body('crew/agents/lead.md')
  for (const phrase of ['is the last your bound allows in this phase', 'a refunded bounce can reopen consults', 'the loop passes it to the held seat as a `lead-bounce` feedback item', "a file missing from the plan's file list is a `builder` bounce"]) has(lead, phrase)
  const builder = body('crew/agents/builder.md')
  for (const phrase of ["up to the lane's progress cap", "newest first after the turn's other feedback"]) has(builder, phrase)
  has(body('crew/agents/planner.md'), "A `lead-bounce` item in your feedback is the lead's instruction for this turn.")
  has(read('crew/README.md'), 'unless it names no `details.gap` after a turn that changed the worktree')
})

// MUTATION: remove a builder loop rule.
test('CH1: the builder charter keeps the rules the loop depends on', () => {
  const charter = body('crew/agents/builder.md')
  boilerplate(charter)
  for (const text of [insufficient, 'Read every skill granted for the lane', 'Finish every place the change reaches', 'never about the change itself', 'what was verified as against assumed', 'the brief is the plan', 'a mechanical lane requires none', 'your build is discarded', "The plan's file list is context, not a fence"]) has(charter, text)
})

// MUTATION: remove a planner loop rule.
test('CH2: the planner charter keeps the rules the loop depends on', () => {
  const charter = body('crew/agents/planner.md')
  boilerplate(charter)
  for (const text of [insufficient, 'It fences Muse skeleton retrieval, not edits', 'Only Muse can run `skeletonread`', 'ACP startup requires `files_in_scope` for a builder granted `skeletonread` or `advisor`, and `plan_path` for `skeletonread`', 'failing validation runs', '## Criteria', '## Properties', '## Not machine-checked', '## Tasks', 'only changes wording in a charter, skill or doc']) has(charter, text)
  has(charter, 'without a line-range suffix')
  const tail = charter.split('Details keys:')[1]
  const anchors = ['The `subject` is the conventional-commit subject', '`plan_path` is a bare file path', 'Give `tests` as the test of each property', 'Give `files_in_scope` (the repo-relative files', 'If the builder has the advisor arm, give the repository-appropriate check command in `validation_lane`.', 'Optionally give `judge`']
  let previous = -1
  for (const anchor of anchors) { const at = tail.indexOf(anchor); assert.ok(at > previous, anchor); previous = at }
})

// MUTATION: remove a reviewer loop rule.
test('CH3: the reviewer charter keeps the rules the loop depends on', () => {
  const charter = body('crew/agents/reviewer.md')
  boilerplate(charter)
  for (const text of ['Read every skill granted for the lane', 'read every listed untracked file directly', 'no unmet requirement', 'incomplete review is never a pass', 'Read the `## Builder report`', 'A new test in the diff that the plan does not name', 'Raise a missing-test finding only when an exception applies (use the reader definition above for format changes) and no existing test covers the path', 'Do not flag a missing or weak test for a property that only changes wording in a charter, skill or doc, unless code reads that text or the wording fixes a measured seat failure.']) has(charter, text)
})

// MUTATION: restore a reviewer sentence in the tech-lead charter.
test('CH4: the tech-lead charter is a delta over the reviewer charter', () => {
  const charter = body('crew/agents/tech-lead.md')
  const reviewer = body('crew/agents/reviewer.md')
  for (const text of ['](./reviewer.md)', 'beside the reviewer after a green suite', 'scout']) has(charter, text)
  assert.ok(flat(charter).length < flat(reviewer).length / 2)
  assert.doesNotMatch(charter, /Restate the brief's ask as `requirements`/)
  const sentences = new Set(flat(reviewer).split(/(?<=\.)\s+/))
  for (const sentence of flat(charter).split(/(?<=\.)\s+/)) {
    if (sentences.has(sentence)) assert.ok([
      'Your writes: task-dir permits the return and any requested task artifacts, never repo edits.',
      'These keys are for `done`; `insufficient` and `escalate` carry `summary` and a `details` object, which may be empty (`{}`), plus `details.question` for `escalate`.',
      'If `details.question` is absent or invalid, `summary` carries the question.',
    ].includes(sentence), sentence)
  }
})

// MUTATION: remove a lead decision rule.
test('CH5: the lead charter keeps the rules the loop depends on', () => {
  const charter = body('crew/agents/lead.md')
  boilerplate(charter)
  for (const text of ['an `accept` is a bounce to that seat', 'No decision bypasses the per-test proof']) has(charter, text)
  has(charter, 'If a decided or issue-recorded rule says “every X” or “all Y” and the brief\'s list disagrees with the current base, follow the rule, not the list.')
  has(charter, 'Require the check itself to derive the set from its source on the current base at run time and fail for any member without evidence; do not use a list written once.')
  has(charter, 'Escalate if the rule leaves membership ambiguous. If covering a new member requires a mechanism the base lacks, apply the base-gap rule below.')
})

// MUTATION: remove an old-source proof rule from either document.
test('CH6: planner and test-economy require named tests to compile on the old source', () => {
  for (const path of ['crew/agents/planner.md', 'skills/test-economy/SKILL.md']) {
    const text = body(path)
    for (const phrase of ['must compile against the old source', 'a surface it already has', 'a route, a registered name or an existing public function']) has(text, phrase)
  }
})

// MUTATION: remove the plan-named new test file exception from either document.
test('CH7: builder and test-economy let a plan-named new test file override the extend-existing rule', () => {
  for (const path of ['crew/agents/builder.md', 'skills/test-economy/SKILL.md']) {
    has(body(path), 'add an assertion or table row to an existing test that already drives the path before writing a new test, unless the plan names a new test or file')
  }
})

// MUTATION: drop the regression-lock sentence from a charter.
test('CH8: planner, builder and lead charters keep suite regression locks out of the old-source proof', () => {
  for (const [path, phrases] of [
    ['crew/agents/planner.md', ['passes on the old source by design', 'suite regression lock']],
    ['crew/agents/builder.md', ['suite regression lock', 'not held to the old-source red rule', 'hand mutation']],
    ['crew/agents/lead.md', ['Never make a test red on the old source through a file the build adds']],
  ]) {
    const charter = body(path)
    for (const phrase of phrases) has(charter, phrase)
  }
})

test('planner and builder charters tell a named test to list the added files it reads as support', () => {
  for (const path of ['crew/agents/planner.md', 'crew/agents/builder.md']) {
    has(body(path), "A named test that reads a file the build adds, such as a fixture or golden, lists its repo-relative path in the `support` list of `{file, title, support}`, so the loop copies it to the old source and the test's red there comes from the old source.")
  }
})

test('S1-10: planner and builder charters keep code out of support', () => {
  for (const path of ['crew/agents/planner.md', 'crew/agents/builder.md']) {
    assert.ok(body(path).includes('`support` is for fixtures and goldens, never code.'), path)
  }
})

// MUTATION: remove a ladder rung or restore the obsolete shared-charter reference.
test('SC4: the delivered skill owns the ladder and its references', () => {
  const skill = read('skills/code-less/SKILL.md')
  const ladder = body('skills/code-less/SKILL.md').split('## The ladder (before any new code)')[1]?.split('\n## ')[0]
  assert.ok(ladder)
  assert.deepEqual([...ladder.matchAll(/^\d+\.\s+[^\r\n]+/gm)].map((m) => flat(m[0])), rungs)
  for (const text of ['the code it touches', 'callers, tests, fixtures, config and exports', 'fix the shared function once']) has(ladder, text)
  assert.doesNotMatch(skill, /_shared\.md|ladder is in your shared charter/i)
  for (const path of ['skills/pr-review/SKILL.md', 'skills/pr-review/references/falsification.md']) {
    assert.doesNotMatch(read(path), /_shared\.md|ladder is in your shared charter/i)
    has(read(path), 'skills/code-less/SKILL.md')
  }
  has(skill, 'Derived from ponytail v5 by Dietrich Gebert (MIT)')
  const notice = read('THIRD-PARTY-NOTICES.md').split('## ponytail (MIT)')[1]?.split('\n## ')[0]
  assert.ok(notice)
  for (const text of ['skills/code-less/SKILL.md', 'crew/agents/builder.md', 'e3ba2aa6f1e6f0bc4d69eb09c9f0d0a93af56156', '01cbf81', 'df9e89941d50419fd5bcf1de41e28097f1db49b2', 'skills/pr-review/SKILL.md', 'docs/licenses/ponytail-MIT.txt', 'Copyright (c) 2026 DietrichGebert', 'THE SOFTWARE IS PROVIDED "AS IS"']) has(notice, text)
  assert.doesNotMatch(notice, /_shared\.md|compiled into every role prompt/)
})

// MUTATION: remove prose-plain from the builder base skills list.
test('PP1: lean builder and reviewer deliver their skills through the ACP launch and prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-delivery-'))
  try {
    for (const role of ['builder', 'reviewer']) {
      const { fields, body: prompt, defects } = parseAgent(read(`crew/agents/${role}.md`))
      assert.deepEqual(defects, [])
      const skills = role === 'builder' ? ['code-less', 'prose-plain'] : ['code-less']
      assert.deepEqual(fields.skills, skills)
      assert.match(prompt, /Read the granted `code-less` skill before (working|reviewing)/)
      let launch, sent
      const result = await runAcpSeat({
        // Context arms are exercised by lean's integration test; isolate the skill transport here.
        definition: { role, agent: fields.agent, model: fields.model, effort: fields.effort, writes: fields.writes, skills: fields.skills },
        cwd: dir, prompt, sessionFile: join(dir, `${role}.jsonl`), binaries: { pi: process.execPath },
        deps: { runtimeRoot: dir, clientFactory: (input) => {
          launch = input.launch
          return { start() {}, initialize() {}, newSession() {}, beginPrompt(blocks) { sent = blocks; return 1 }, pollPrompt() { return { stopReason: 'end_turn' } }, close() { return { outcome: 'proven' } } }
        } },
      })
      assert.equal(result.stopReason, 'end_turn')
      const path = fileURLToPath(new URL('../skills/code-less/SKILL.md', import.meta.url))
      const skillArgs = ['--no-skills', ...skills.flatMap((skill) => ['--skill', fileURLToPath(new URL(`../skills/${skill}/SKILL.md`, import.meta.url))])]
      assert.deepEqual(launch.args.slice(-skillArgs.length), skillArgs)
      assert.deepEqual(sent, [{ type: 'text', text: prompt }])
      has(readFileSync(path, 'utf8'), 'keeps its error handling and validation')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// MUTATION: drop error handling or validation from the preservation rule.
test('SC5: moved or merged code retains protections', () => {
  const skill = body('skills/code-less/SKILL.md')
  has(skill, 'Code you move or merge keeps its error handling and validation.')
  has(skill, '// shortcut:')
  assert.doesNotMatch(skill, /\/\/ lean:/)
})

async function probe(shape) {
  const briefPath = `/virtual/shape-${shape}.md`
  const brief = `---
source: operator request
closes: null
shape: ${shape}
out_of_scope: everything else
---
## The ask

> Check shape support.

## Context

- \`crew/start.mjs\`
`
  assert.deepEqual(parseBrief(brief).defects, [])
  const effects = []
  let resolutions = 0
  const forbidden = (name) => () => { effects.push(name); throw new Error(`unexpected effect: ${name}`) }
  const deps = {
    transcriptRoot: '/virtual/no-transcripts', crewRoot: '/virtual/crew',
    readFileSync: (file) => {
      if (file === briefPath) return brief
      if (file.endsWith('/agents.json')) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      assert.equal(file, '/virtual/crew/projects/github.com/o/r/project.json')
      return JSON.stringify({ suite: 'npm test', proof: [], onboarded: { hash: createHash('sha256').update(JSON.stringify(['npm test', []])).digest('hex') } })
    },
    resolveAgents: () => { resolutions++; return { seats: {}, advisor: null } },
    realpathSync: (path) => path,
    existsSync: () => true, mkdirSync: forbidden('mkdirSync'),
    writeFileSync: forbidden('writeFileSync'), openSync: forbidden('openSync'),
    closeSync: forbidden('closeSync'), spawnSync: (file, args) => {
      assert.deepEqual([file, ...args], ['git', '-C', '/virtual/checkout', 'remote', 'get-url', 'origin'])
      return { status: 0, stdout: 'git@github.com:o/r.git' }
    },
    spawnDetached: forbidden('spawnDetached'), log: () => {},
  }
  let result, error
  try { result = await startLane({ briefPath, checkout: '/virtual/checkout', deps }) } catch (caught) { error = caught }
  return { result, error, effects, resolutions }
}

// MUTATION: offer stepped in the shape field although start refuses it.
test('SH1: brief shape offerings and examples match public start behaviour', async () => {
  assert.deepEqual(SHAPES, ['standard', 'finish'])
  const accepted = []
  for (const shape of SHAPES) {
    const { result, error, effects, resolutions } = await probe(shape)
    assert.deepEqual(effects, [])
    if (shape === 'standard') {
      assert.ok(error instanceof StartRefusal)
      assert.match(error.message, /already exists/)
      assert.equal(result, undefined)
      assert.equal(resolutions, 1)
      accepted.push(shape)
    } else {
      assert.ok(error instanceof StartRefusal)
      assert.equal(result, undefined)
      assert.equal(resolutions, 0)
    }
  }
  const skill = read('skills/lane-brief/SKILL.md')
  assert.match(skill, /new lane uses `shape: standard`/)
  const examples = [...skill.matchAll(/^shape:\s*(\S+)/gm)].map((m) => m[1])
  assert.ok(examples.length)
  assert.ok(examples.every((shape) => accepted.includes(shape)))
})

// MUTATION: advertise stepped in the finish refusal.
test('SH2: finish refusal names only standard and has no effects', async () => {
  const { result, error, effects, resolutions } = await probe('finish')
  assert.equal(result, undefined)
  assert.ok(error instanceof StartRefusal)
  assert.equal(error.message, 'shape finish starts from an escalated lane, not a new brief; crew start runs standard only')
  assert.deepEqual(effects, [])
  assert.equal(resolutions, 0)
})
