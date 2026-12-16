#!/usr/bin/env node
// Prints the reviewer guidelines. The skill is the procedure; this file is the
// loader; the bytes it prints are data. crew/lean.mjs imports loadGuidelines to
// put the same list into reviewer and tech-lead prompts.
//
// Resolution order: a copy at crew/guidelines/review-do-not-flag.md in the
// repository under review overrides the list bundled with this skill
// (references/do-not-flag.md), so a repository can keep its own list. The
// bundled list sits inside the skill folder, so it is found wherever the folder
// is: the plugin checkout, a pi --skill path, or a seat's copied skill folder.
// With neither reachable the loader states an empty list and exits 0; a review
// run without a list is a blind spot, not a broken checkout.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REL = 'crew/guidelines/review-do-not-flag.md'
const BUNDLED = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'do-not-flag.md')
export const EMPTY_STATEMENT = `no reviewer guidelines were loaded: neither ${REL} in the repository under review nor the skill's references/do-not-flag.md was found. Treat the do-not-flag list as empty and state that blind spot in the review; it is never a clear.\n`

// The repo under review: the nearest ancestor of the working directory holding
// the override list and either a .git entry or package.json.
function walkUp(from) {
  let dir = resolve(from)
  for (;;) {
    if (existsSync(join(dir, REL)) && (existsSync(join(dir, '.git')) || existsSync(join(dir, 'package.json')))) return join(dir, REL)
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

// The list for a review run from `cwd`: its text, and the file it came from (null when none was found).
export function loadGuidelines(cwd, { bundled = BUNDLED } = {}) {
  const source = walkUp(cwd) || (existsSync(bundled) ? bundled : null)
  return source ? { text: readFileSync(source, 'utf8'), source } : { text: EMPTY_STATEMENT, source: null }
}

const invoked = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()
if (invoked) process.stdout.write(loadGuidelines(process.cwd()).text)
