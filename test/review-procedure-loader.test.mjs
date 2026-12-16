import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { ROOT, scratchDir } from './helpers.mjs'
import { EMPTY_STATEMENT, loadGuidelines } from '../skills/review-procedure/scripts/load-guidelines.mjs'

const LOADER = join(ROOT, 'skills/review-procedure/scripts/load-guidelines.mjs')
const GUIDELINES = join(ROOT, 'skills/review-procedure/references/do-not-flag.md')
const runLoader = (loader, cwd) => spawnSync(process.execPath, [loader], { cwd, encoding: 'utf8' })

test('the loader prints the repo guidelines byte-for-byte from the repo root', () => {
  const result = runLoader(LOADER, ROOT)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, readFileSync(GUIDELINES, 'utf8'))
  assert.equal(result.stderr, '')
})

test("the loader finds the plugin's guidelines from a directory outside the checkout", () => {
  const outside = scratchDir('b391-outside-')
  const result = runLoader(LOADER, outside)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, readFileSync(GUIDELINES, 'utf8'))
})

test('a copied skill folder still prints its bundled guidelines', () => {
  const copy = join(scratchDir('review-procedure-copy-'), 'review-procedure')
  cpSync(join(ROOT, 'skills/review-procedure'), copy, { recursive: true })
  const result = runLoader(join(copy, 'scripts/load-guidelines.mjs'), scratchDir('review-procedure-cwd-'))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, readFileSync(GUIDELINES, 'utf8'))
})

test("a repository's own guidelines copy takes precedence over the bundled list", () => {
  for (const [marker, contents] of [['package.json', '{}'], ['.git', 'gitdir: ../worktrees/repo\n']]) {
    const repo = scratchDir('review-procedure-repo-')
    mkdirSync(join(repo, 'crew/guidelines'), { recursive: true })
    writeFileSync(join(repo, marker), contents)
    writeFileSync(join(repo, 'crew/guidelines/review-do-not-flag.md'), 'repo list\n')
    const result = runLoader(LOADER, repo)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'repo list\n', marker)
  }
})

test('with no override and no bundled list the loader states an empty list', () => {
  const result = loadGuidelines(scratchDir('review-procedure-none-'), { bundled: join(scratchDir('review-procedure-missing-'), 'absent.md') })
  assert.deepEqual(result, { text: EMPTY_STATEMENT, source: null })
})
