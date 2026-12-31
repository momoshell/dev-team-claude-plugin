// The repository's own pull request form (issue 3044). Crew reads the template from the commit it publishes and
// renders the builder's parts into it; Proof comes only from the loop's proof.
import { issueLines, withoutIssueTokens } from './checks.mjs'

export const TEMPLATE_PATH = '.github/pull_request_template.md'
export const PR_KINDS = Object.freeze(['Fix', 'Feature', 'Internal'])

// The header is one line, so no cell separator may take a line break.
const recognized = (body) => /^\|[ \t]*Where[ \t]*\|[ \t]*Before[ \t]*\|[ \t]*Now[ \t]*\|[ \t]*Proof[ \t]*\|[ \t\r]*$/m.test(body)
  && /^\s*(?:>\s*)?\*\*Needs\b/m.test(body) && /^\s*\*\*Not covered:\*\*/m.test(body)

// 'absent', 'recognized', 'unrecognized' or 'unreadable'. The Git object is read, never the worktree.
export async function readTemplate({ cwd, commit }, run) {
  const git = (args) => run({ cwd, command: 'git', args: ['--no-replace-objects', ...args], timeoutMs: 120_000 })
  try {
    const listed = await git(['ls-tree', '--full-tree', commit, '--', TEMPLATE_PATH])
    if (listed.status !== 'green') return 'unreadable'
    if (listed.stdout === '') return 'absent'
    const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(listed.stdout)?.[1]
    if (!oid) return 'unreadable'
    const blob = await git(['cat-file', 'blob', oid])
    if (blob.status !== 'green') return 'unreadable'
    return recognized(blob.stdout) ? 'recognized' : 'unrecognized'
  } catch { return 'unreadable' }
}

// GitHub refuses a longer pull request title.
export const PR_TITLE_MAX = 256

// NUL cannot be passed to `gh` as an argument, and an unpaired surrogate arrives there as another character.
const sendable = (value) => typeof value === 'string' && !/[\0\p{Surrogate}]/u.test(value)
const text = (value) => sendable(value) && value.trim() !== ''
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const optionalText = (value) => value === undefined || sendable(value)
// What each part of `details.prForm` must be, in the order a defect is named.
const PARTS = Object.freeze({
  title: (v) => text(v) && [...line(v)].length <= PR_TITLE_MAX,
  why: text,
  needs: (v) => v === 'nobody' || (plain(v) && text(v.name) && text(v.question)),
  kind: (v) => PR_KINDS.includes(v),
  live: text,
  rows: (v) => Array.isArray(v) && v.length > 0 && v.every((row) => plain(row) && [row.where, row.before, row.now].every(text)
    && Array.isArray(row.tests) && row.tests.every((test) => plain(test) && text(test.file) && text(test.title))),
  notCovered: text,
  breakingChanges: optionalText,
  uiChanges: optionalText,
  notes: (v) => Array.isArray(v) && v.every((note) => plain(note) && text(note.touch) && text(note.know) && optionalText(note.do) && optionalText(note.left_out)),
})

const clean = (value) => withoutIssueTokens(value).trim()
const line = (value) => clean(value).replace(/\s+/g, ' ')
// A pipe ends a table cell unless an odd number of backslashes precedes it.
const cell = (value) => line(value).replace(/(\\*)\|/g, (_, slashes) => `${slashes}${slashes}\\|`)

// `proved` holds `file\0title` of every test the loop proved for the published build.
function renderForm(parts, proved, closes) {
  const { why, needs, kind, live, rows, notCovered, breakingChanges, uiChanges, notes } = parts
  const proof = (tests) => tests.length && tests.every(({ file, title }) => proved.has(`${file}\0${title}`)) ? 'test' : '**none**'
  const section = (heading, value) => text(value) ? [`${heading}\n\n${clean(value)}`] : []
  // JSON strings are YAML double-quoted scalars, so no value can end the block.
  const yaml = notes.flatMap((note) => ['touch', 'know', 'do', 'left_out'].filter((key) => text(note[key]))
    .map((key, at) => `${at ? '  ' : '- '}${key}: ${JSON.stringify(clean(note[key]))}`))
  return [
    line(why),
    needs === 'nobody' ? '**Needs:** nobody.' : `> [!IMPORTANT]\n> **Needs ${line(needs.name)}:** ${line(needs.question)}`,
    [`**${kind}**`, `Live: ${line(live)}`, ...issueLines(closes, [])].join(' · '),
    ['| Where | Before | Now | Proof |', '| --- | --- | --- | --- |',
      ...rows.map((row) => `| ${cell(row.where)} | ${cell(row.before)} | ${cell(row.now)} | ${proof(row.tests)} |`)].join('\n'),
    `**Not covered:** ${line(notCovered)}`,
    ...section('## Breaking changes', breakingChanges),
    ...section('## UI changes', uiChanges),
    `<details>\n<summary>For agents: ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}</summary>\n\n\`\`\`yaml\n${yaml.join('\n') || '[]'}\n\`\`\`\n\n</details>`,
  ].join('\n\n')
}

// What the publisher is told: nothing without a template, the form, or one line that says why it is not used.
export function prFormFor({ lane, state, parts, asked, proved, closes = [] }) {
  if (state === 'absent') return undefined
  const kept = parts === undefined ? {} : { parts }
  const problem = (why) => ({ lane, problem: withoutIssueTokens(`Crew did not use the repository's pull request template: ${why}.`), ...kept })
  if (state !== 'recognized') return problem(`\`${TEMPLATE_PATH}\` ${state === 'unreadable' ? 'could not be read' : 'is not a form crew recognises'}`)
  if (!plain(parts)) return problem(asked ? 'the builder returned no `prForm`' : 'the builder was not asked for `prForm`')
  const missing = Object.keys(PARTS).find((key) => !PARTS[key](parts[key]))
  if (missing) return problem(`\`prForm.${missing}\` is missing or invalid`)
  const title = line(parts.title)
  return { lane, title, text: renderForm(parts, proved, closes), parts }
}
