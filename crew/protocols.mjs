// The protocols code reads at the agent boundary (ADR-052 section 3). P1, the lane
// brief: markdown opened by a frontmatter block. Code reads BRIEF_FIELDS and checks
// the body shape. P5, the agent definition: the same frontmatter shape,
// one field per line, with JSON for objects and object lists. Import-free, so the new
// path never loads the old one.

export const ISSUE_SOURCE = /^issue ([1-9]\d*)$/
export const BRIEF_FIELDS = Object.freeze(['source', 'closes', 'mechanical', 'shape', 'out_of_scope', 'generated', 'regenerate', 'wave'])
// A sweep's name: the brief field and the PR label `wave:<name>`.
export const WAVE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
export const TIERS = Object.freeze(['mechanical', 'build', 'judge'])

// Shared by lane readers; keep this module import-free at the visualizer boundary.
export function deriveMembers({ members, rows, leanRoles, tier }) {
  const roleName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
  const derived = { ...members }
  const raises = rows.filter((row) => plain(row) && row.event === 'tier-raised')
  let highest = TIERS.indexOf(tier)
  for (const row of raises) {
    highest = Math.max(highest, TIERS.indexOf(row.to))
    if (!plain(row.seats)) continue
    for (const [role, cell] of Object.entries(row.seats)) {
      if (roleName.test(role) && plain(cell) && (cell.agent != null || cell.model != null) && !Object.hasOwn(derived, role)) {
        derived[role] = { agent: cell.agent ?? null, model: cell.model ?? null, transport: 'lean-acp' }
      }
    }
  }
  if (raises.length) for (const role of [...leanRoles].sort()) {
    if (roleName.test(role) && !Object.hasOwn(derived, role)) derived[role] = { agent: null, model: null, transport: 'lean-acp' }
  }
  return { members: derived, tier: highest < 0 ? tier : TIERS[highest] }
}
export const RUN_FIELDS = Object.freeze(['agent', 'model', 'effort', 'advisor', 'wait_s', 'tiers'])
export const SHAPES = Object.freeze(['standard', 'finish'])
export const AGENT_ROLES = Object.freeze(['lead', 'planner', 'builder', 'reviewer', 'tech-lead'])
const ID = /^[A-Za-z][A-Za-z0-9._-]*$/
const AGENTS = Object.freeze(['claude', 'pi', 'muse'])
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
const WRITES = Object.freeze(['none', 'task-dir', 'repo'])
export const EXTENSIONS = Object.freeze(['readgate', 'skeletonread', 'subagent', 'fff'])
const AGENT_FIELDS = Object.freeze(['name', 'description', 'role', 'writes', 'envelope', 'agent', 'model', 'effort', 'skills', 'requires', 'tools', 'extensions', 'advisor', 'memory', 'rounds', 'wait_s', 'tiers'])
const AGENT_REQUIRED = Object.freeze(['name', 'description', 'role', 'agent', 'model', 'effort'])
// A tier may override how a seat runs, never who it is or which tiers exist.
const TIER_OVERRIDES = Object.freeze(AGENT_FIELDS.filter((key) => !['name', 'description', 'role', 'tiers'].includes(key)))
const MODEL = /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/
const TOKEN_LIST = /^\[\s*[A-Za-z][A-Za-z0-9._-]*(\s*,\s*[A-Za-z][A-Za-z0-9._-]*)*\s*\]$/

// One frontmatter value: [a, b] is a list, null is null, digits are an integer,
// anything else is a string with one pair of surrounding quotes removed.
function value(raw) {
  const text = raw.trim()
  if (text.startsWith('[') && text.endsWith(']')) return text.slice(1, -1).split(',').map((item) => value(item)).filter((item) => item !== '')
  if (text === 'null') return null
  if (/^\d+$/.test(text)) return Number(text)
  const quoted = /^(["'])(.*)\1$/.exec(text)
  return quoted ? quoted[2] : text
}

// Crew artifacts use ATX headings. Fenced lines stay in the section but do not start one.
function* markdownSections(body) {
  const lines = body.split('\n')
  let start = null, fence = null
  for (const [index, line] of lines.entries()) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null
    } else if (mark) fence = mark
    else if (/^ {0,3}#{1,2}\s+/.test(line)) {
      if (start !== null) yield { start, lines: lines.slice(start, index), followed: true }
      start = index
    }
  }
  if (start !== null) yield { start, lines: lines.slice(start) }
}

export function markdownSection(body, heading) {
  for (const { lines, followed } of markdownSections(body)) {
    if (lines[0].trim() === heading) return lines.join('\n') + (followed ? '\n' : '')
  }
  return ''
}

function sections(body) {
  const parts = new Map(), repeated = [], askQuotes = new Set()
  for (const { start, lines: [heading, ...lines] } of markdownSections(body)) {
    const key = heading.trim()
    if (parts.has(key)) repeated.push(key)
    else parts.set(key, [])
    for (const [offset, line] of lines.entries()) {
      if (key === '## The ask' && /^ {0,3}>/.test(line)) askQuotes.add(start + 1 + offset)
      parts.get(key).push(line)
    }
  }
  return { parts, repeated, askQuotes }
}

function briefFrontmatter(lines) {
  if (lines[0]?.trim() !== '---') return { fields: null, end: -1, defects: ['the brief does not open with a --- frontmatter block'] }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return { fields: null, end, defects: ['the frontmatter block is never closed with ---'] }
  const fields = {}
  const defects = []
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue
    const pair = /^([a-z_]+):(.*)$/.exec(line)
    if (!pair) { defects.push(`frontmatter line is not key: value: ${JSON.stringify(line)}`); continue }
    // ADR-055 §1: the planner, not the brief, writes criteria.
    if (pair[1] === 'acceptance') { defects.push('acceptance is not a brief field: the planner writes the criteria (ADR-055 §1)'); continue }
    if (pair[1] === 'tier') { defects.push('tier is not a brief field: use mechanical: true for a mechanical lane (ADR-055 §1)'); continue }
    if (pair[1] === 'suite') { defects.push('suite is not a brief field: the suite lives in the external project record; run crew onboard (ADR-057)'); continue }
    if (!BRIEF_FIELDS.includes(pair[1])) { defects.push(`unknown field ${pair[1]}; the fields are ${BRIEF_FIELDS.join(', ')}`); continue }
    // A wave is its exact text: `0042` and `null` are names, not a number or nothing.
    fields[pair[1]] = pair[1] === 'wave' ? pair[2].trim() : value(pair[2])
    if (pair[1] === 'wave' && !WAVE_NAME.test(fields.wave)) defects.push('wave is 1 to 40 lowercase letters, digits and hyphens, starting with a letter or digit')
  }
  for (const key of BRIEF_FIELDS) if (!['out_of_scope', 'mechanical', 'generated', 'regenerate', 'wave'].includes(key) && !Object.hasOwn(fields, key)) defects.push(`missing field ${key}`)
  if (typeof fields.source !== 'string' || !fields.source) defects.push('source names the issue or operator command the lane starts from')
  if (fields.closes !== null && !(Number.isSafeInteger(fields.closes) && fields.closes > 0)) defects.push('closes is null or one issue number')
  if (Object.hasOwn(fields, 'mechanical')) {
    if (fields.mechanical === 'true') fields.mechanical = true
    else defects.push('mechanical is true, or the field is absent')
  }
  if (!SHAPES.includes(fields.shape)) defects.push(`shape is one of ${SHAPES.join(', ')}`)
  if (Object.hasOwn(fields, 'out_of_scope') && (typeof fields.out_of_scope !== 'string' || !fields.out_of_scope)) defects.push('out_of_scope says what the lane must not change')
  if (Object.hasOwn(fields, 'generated') !== Object.hasOwn(fields, 'regenerate')) defects.push('generated and regenerate must be declared together')
  if (Object.hasOwn(fields, 'generated') && !(Array.isArray(fields.generated) && fields.generated.length > 0 && fields.generated.every((path) => {
    if (typeof path !== 'string') return false
    const file = path.endsWith('/') ? path.slice(0, -1) : path
    return file !== '' && !file.startsWith('/') && !/[\\\0*?\[\]]/.test(file) && file.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  }))) defects.push('generated is a nonempty list of literal repo-relative paths')
  if (Object.hasOwn(fields, 'regenerate') && (typeof fields.regenerate !== 'string' || fields.regenerate.trim() === '' || fields.regenerate.includes('\0'))) defects.push('regenerate is a nonempty command line')
  for (const key of ['regenerate']) {
    if (typeof fields[key] === 'string' && /["'\\]/.test(fields[key])) defects.push(`${key} is split on whitespace and run without a shell: quotes and backslashes are refused`)
  }
  return { fields, defects, end }
}

function briefBody(body, fields) {
  const defects = [], lines = body.split('\n')
  const { parts, repeated, askQuotes } = sections(body)
  if (repeated.length) defects.push(`the body repeats ${[...new Set(repeated)].join(', ')}; the driver reads only the first`)
  for (const line of lines) {
    if (/^ {0,3}#{1,2}\s+/.test(line)) break
    if (line.trim()) defects.push(`the body holds only ## The ask and ## Context: ${line}`)
  }
  for (const heading of parts.keys()) {
    if (!['## The ask', '## Context'].includes(heading)) defects.push(`the body holds only ## The ask and ## Context: ${lines.find((line) => line.trim() === heading)}`)
  }
  const issue = typeof fields.source === 'string' && ISSUE_SOURCE.test(fields.source)
  if (typeof fields.source === 'string' && fields.source.startsWith('issue') && !issue) defects.push("source is issue N, or the operator's request")
  const ask = parts.get('## The ask')
  if (issue && ask) defects.push('an issue brief has no ## The ask: crew start takes the issue body as the ask')
  if (!issue) {
    // Quote markers alone (`> >`) carry no ask: a quoted line counts once a letter or digit is left.
    if (!ask?.some((line) => /[\p{L}\p{N}]/u.test(line.replace(/^ {0,3}>[ \t]?/, '')))) defects.push("the body has no ## The ask; quote the operator's words there")
    for (const line of ask ?? []) if (line.trim() && !/^ {0,3}>/.test(line)) defects.push(`## The ask quotes the source: every line starts with >: ${line}`)
  }
  const context = parts.get('## Context') ?? []
  let hasItem = false
  const paths = new Set()
  const issues = new Set()
  for (const line of context) {
    if (!line.trim()) continue
    if (/^ {0,3}[-*] +/.test(line)) hasItem = true
    if (!/^ {0,3}[-*] +(?:`[^`]+`|(?:issue|PR) [1-9]\d*)(?:[ \t]+(?:`[^`]+`|(?:issue|PR) [1-9]\d*))*[ \t]*$/.test(line)) defects.push(`## Context holds only bare pointers: each item is one or more code spans, issue N or PR N, with no other text: ${line}`)
    for (const match of line.replace(/`[^`]+`/g, '').matchAll(/\bissue ([1-9]\d*)\b/g)) issues.add(match[1])
    const spans = [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1])
    for (const [index, span] of spans.entries()) {
      if (/^(?:[\/~]|[A-Za-z][A-Za-z0-9+.-]*:)/.test(span) || span.split('/').includes('..')) defects.push(`## Context points only inside the checkout (ADR-056 Amendment 1): ${span}`)
      if (index === 0 || span.includes('/')) paths.add(span)
    }
  }
  if (!hasItem) defects.push('the body has no ## Context with at least one pointer')
  // Quoted ask lines are the source's words and bind nothing; only `closes` reaches the bound-issue slot.
  const stray = lines.flatMap((line, index) => askQuotes.has(index) ? [] : (line.match(/#\d+/g) ?? []))
  if (stray.length) defects.push(`the body names ${stray.join(', ')}; write "issue N" or "PR N", because closes is the only issue binding`)
  const blocks = []
  let previous = -2
  for (const i of askQuotes) {
    const text = lines[i].replace(/^ {0,3}>[ \t]?/, '')
    if (i === previous + 1) blocks.at(-1).text += `\n${text}`
    else blocks.push({ line: i + 1, text })
    previous = i
  }
  return { ask: blocks.filter(({ text }) => /[\p{L}\p{N}]/u.test(text)), paths: [...paths], issues: [...issues], defects }
}

// Returns { fields, body, ask, paths, issues, defects }. An empty defects list is a brief code can start.
export function parseBrief(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const { fields, defects, end } = briefFrontmatter(lines)
  if (!fields) return { fields, body: null, ask: [], paths: [], issues: [], defects }
  const body = lines.slice(end + 1).join('\n')
  const parsed = briefBody(body, fields)
  for (const quote of parsed.ask) quote.line += end + 1
  return { fields, body, ...parsed, defects: [...defects, ...parsed.defects] }
}

const nonempty = (v) => typeof v === 'string' && v !== ''
const list = (v) => Array.isArray(v) && v.every(nonempty)
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const AGENT_RULES = {
  name: [(v) => nonempty(v) && ID.test(v), 'is an identifier: a letter then letters, digits, . _ or -'],
  description: [nonempty, 'is a nonempty string'],
  role: [(v) => AGENT_ROLES.includes(v), `is one of ${AGENT_ROLES.join(', ')}`],
  writes: [(v) => WRITES.includes(v), `is one of ${WRITES.join(', ')}`],
  envelope: [nonempty, 'is a nonempty string'],
  agent: [(v) => AGENTS.includes(v), `is one of ${AGENTS.join(', ')}`],
  model: [(v) => typeof v === 'string' && MODEL.test(v), 'is provider/id: provider [a-z0-9-]+, id [A-Za-z0-9._-]+'],
  effort: [(v) => EFFORTS.includes(v), `is one of ${EFFORTS.join(', ')}`],
  skills: [list, 'is a list of nonempty strings'],
  requires: [list, 'is a list of nonempty strings'],
  tools: [list, 'is a list of nonempty strings'],
  extensions: [(v) => Array.isArray(v) && v.every((item) => EXTENSIONS.includes(item)), `is a list drawn from ${EXTENSIONS.join(', ')}`],
  memory: [(v) => typeof v === 'boolean', 'is true or false'],
  rounds: [(v) => Number.isSafeInteger(v) && v > 0, 'is a positive safe integer'],
  wait_s: [(v) => Number.isSafeInteger(v) && v > 0, 'is a positive safe integer'],
}

// One P5 value: scalars as P1 reads them plus true/false; { and [ open JSON. The one
// non-JSON form is the ADR's bare list [plan, qa-test-writing], flat identifier tokens only.
function agentValue(raw) {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return { value: JSON.parse(trimmed) } } catch (error) {
      if (TOKEN_LIST.test(trimmed)) return { value: trimmed.slice(1, -1).split(',').map((item) => item.trim()) }
      return { error: `is not valid JSON (${error.message})` }
    }
  }
  if (trimmed === 'null') return { value: null }
  if (trimmed === 'true' || trimmed === 'false') return { value: trimmed === 'true' }
  if (/^-?\d+$/.test(trimmed)) return { value: Number(trimmed) }
  const quoted = /^(["'])(.*)\1$/.exec(trimmed)
  return { value: quoted ? quoted[2] : trimmed }
}

// An object with exactly the named keys: `required` must be present, `optional` may be.
function entryDefects(entry, path, required, optional = []) {
  if (!plain(entry)) return [`${path} is an object with ${required.join(', ')}`]
  const out = []
  for (const key of Object.keys(entry)) {
    if (![...required, ...optional].includes(key)) out.push(`${path}.${key} is not a field of ${path}`)
    else if (!AGENT_RULES[key][0](entry[key])) out.push(`${path}.${key} ${AGENT_RULES[key][1]}`)
  }
  for (const key of required) if (!Object.hasOwn(entry, key)) out.push(`${path}.${key} is required`)
  return out
}

// Type and vocabulary defects for the fields present; `prefix` locates a tier override.
function validateAgentFields(fields, prefix = '') {
  const out = []
  for (const [key, v] of Object.entries(fields)) {
    if (Object.hasOwn(AGENT_RULES, key)) { if (!AGENT_RULES[key][0](v)) out.push(`${prefix}${key} ${AGENT_RULES[key][1]}`) }
    else if (key === 'advisor' && v !== null) out.push(...entryDefects(v, `${prefix}advisor`, ['agent', 'model', 'effort']))
  }
  return out
}

export function runOverrideDefects(role, entry) {
  if (!plain(entry)) return [`${role} is an object`]
  const out = []
  for (const key of Object.keys(entry)) if (!RUN_FIELDS.includes(key)) out.push(`${role}.${key} is not a run field`)
  out.push(...validateAgentFields(entry, `${role}.`))
  if (Object.hasOwn(entry, 'tiers')) {
    if (!plain(entry.tiers)) out.push(`${role}.tiers is an object`)
    else for (const [tier, value] of Object.entries(entry.tiers)) {
      const path = `${role}.tiers.${tier}`
      if (!TIERS.includes(tier)) out.push(`${path} is not a tier`)
      if (value === null) continue
      if (!plain(value)) { out.push(`${path} is an object or null`); continue }
      for (const key of Object.keys(value)) if (key === 'tiers' || !RUN_FIELDS.includes(key)) out.push(`${path}.${key} is not a run field`)
      out.push(...validateAgentFields(value, `${path}.`))
    }
  }
  return out
}

function extensionPairDefects({ agent, extensions }, prefix = '') {
  return agent === 'pi' && Array.isArray(extensions) && extensions.includes('skeletonread')
    ? [`${prefix}extensions cannot grant skeletonread to pi`] : []
}

// Returns { fields, body, defects }. An empty defects list is an agent definition code can seat.
export function parseAgent(text) {
  const lines = String(text ?? '').split('\n')
  if (lines[0]?.trim() !== '---') return { fields: null, body: null, defects: ['the agent definition does not open with a --- frontmatter block'] }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return { fields: null, body: null, defects: ['the frontmatter block is never closed with ---'] }
  const fields = {}
  const agentDefects = []
  for (const line of lines.slice(1, end).map((item) => item.replace(/\r$/, ''))) {
    if (!line.trim()) continue
    const pair = /^([a-z_]+):(.*)$/.exec(line)
    if (!pair) { agentDefects.push(`frontmatter line is not key: value: ${JSON.stringify(line)}`); continue }
    const [, key, raw] = pair
    if (!AGENT_FIELDS.includes(key)) { agentDefects.push(`unknown field ${key}; the fields are ${AGENT_FIELDS.join(', ')}`); continue }
    if (Object.hasOwn(fields, key)) { agentDefects.push(`duplicate field ${key}`); continue }
    const parsed = agentValue(raw)
    if (parsed.error) agentDefects.push(`${key} ${parsed.error}`)
    else fields[key] = parsed.value
  }
  for (const key of AGENT_REQUIRED) if (!Object.hasOwn(fields, key)) agentDefects.push(`missing field ${key}`)
  agentDefects.push(...validateAgentFields(fields), ...extensionPairDefects(fields))
  if (Object.hasOwn(fields, 'tiers')) {
    if (!plain(fields.tiers)) agentDefects.push(`tiers is an object keyed by ${TIERS.join(', ')}`)
    else for (const [tier, override] of Object.entries(fields.tiers)) {
      const path = `tiers.${tier}`
      if (!TIERS.includes(tier)) { agentDefects.push(`${path} is not a tier; the tiers are ${TIERS.join(', ')}`); continue }
      if (override === null) continue
      if (!plain(override)) { agentDefects.push(`${path} is null (unseated) or an object of overrides`); continue }
      for (const key of Object.keys(override)) if (!TIER_OVERRIDES.includes(key)) agentDefects.push(`${path}.${key} cannot be overridden; the overrides are ${TIER_OVERRIDES.join(', ')}`)
      const allowed = Object.fromEntries(Object.entries(override).filter(([key]) => TIER_OVERRIDES.includes(key)))
      agentDefects.push(...validateAgentFields(allowed, `${path}.`), ...extensionPairDefects({ ...fields, ...allowed }, `${path}.`))
    }
  }
  const body = lines.slice(end + 1).join('\n')
  return { fields, body, defects: agentDefects }
}

// P2, the seat envelope: JSON per role, validated as a parsed value. Paths in it declare
// artifacts; nothing here reads or runs them.
export const ENVELOPE_FIELDS = Object.freeze(['role', 'id', 'status', 'summary', 'details'])
export const ENVELOPE_STATUSES = Object.freeze(['done', 'insufficient', 'escalate'])
export const REVIEW_VERDICTS = Object.freeze(['pass', 'changes-needed'])
export const REQUIREMENT_STATUSES = Object.freeze(['met', 'unmet', 'human-verify'])
export const LEAD_DECISIONS = Object.freeze(['bounce', 'accept', 'escalate'])
export const FINDING_SEVERITIES = Object.freeze(['must-fix', 'should-fix', 'consider'])
export const FINDING_DISPOSITIONS = Object.freeze(['auto-fix', 'ask-user', 'no-op'])
export const FINDING_ID = /^[A-Za-z0-9_-]{1,64}$/
const OUTWARD_KINDS = Object.freeze(['entry-point', 'reader', 'silent', 'order', 'docs'])
const OUTWARD_FIELDS = Object.freeze(['id', 'kind', 'location', 'other', 'summary', 'fix'])
export const MAX_OUTWARD_CHECKS = 5
const OUTWARD_REASONS = Object.freeze(['turn-failed', 'turn-refused', 'turn-timeout', 'authentication-failed', 'integrity-check-failed', 'return-unreadable', 'return-empty', 'return-invalid-json', 'return-wrong-id', 'return-not-done', 'report-refused'])
const citation = (value, outward = false) => {
  const match = /^([^\r\n]+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(value)
  return Boolean(match?.[1].trim() && (!outward || !/[\x00-\x1f\x7f]/.test(match[1]))
    && (match[3] === undefined || BigInt(match[2]) <= BigInt(match[3])))
}
const OUTWARD_ITEM_DEFECTS = Object.freeze({
  fields: 'item must have exactly six nonblank string fields',
  kind: 'kind is not supported',
  location: 'location is not path:line',
  other: 'other is not path:line',
})
function outwardItemDefect(item) {
  if (!plain(item) || Object.keys(item).length !== OUTWARD_FIELDS.length || !OUTWARD_FIELDS.every((key) => nonempty(item[key]) && item[key].trim())) return OUTWARD_ITEM_DEFECTS.fields
  if (!OUTWARD_KINDS.includes(item.kind)) return OUTWARD_ITEM_DEFECTS.kind
  if (!citation(item.location, true)) return OUTWARD_ITEM_DEFECTS.location
  if (!citation(item.other, true)) return OUTWARD_ITEM_DEFECTS.other
}

// A literal repo-relative path: no absolute, backslash, NUL, empty, dot, dotdot or .git segment.
export function literalRelative(file) {
  if (file === '' || file.startsWith('/') || /[\\\0]/.test(file)) return false
  return file.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

const nonblank = (v) => nonempty(v) && Boolean(v.trim())
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
const pathLine = (v) => nonblank(v) && /:[1-9]\d*$/.test(v) && citation(v, true)
const reproFields = ['file', 'title', 'input', 'writer']
const validRepro = (v) => [v.file, v.title, v.input].every(nonblank) && literalRelative(v.file) && !/[\x00-\x1f\x7f\uFFFD]/.test(v.file) && !v.title.includes('\0')
  && (v.writer === null || pathLine(v.writer))
// The builder's answer for each outward item it was sent, by the ID the loop issued.
const LEFT_REASONS = Object.freeze(['no-writer', 'item-wrong', 'unreachable-by-test'])
const ANSWER_FIELDS = Object.freeze({
  fixed: ['id', 'result', ...reproFields],
  untested: ['id', 'result', 'reason', 'writer'],
  left: ['id', 'result', 'reason', 'citation'],
})
function outwardAnswerDefects(answers, ids) {
  if (!Array.isArray(answers)) return [`details.outwardAnswers is required: one entry for each of ${ids.join(', ')}`]
  const defects = []
  answers.forEach((answer, i) => {
    const path = `details.outwardAnswers[${i}]`
    const result = plain(answer) && Object.hasOwn(ANSWER_FIELDS, answer.result) ? answer.result : null
    if (!result || !exact(answer, ANSWER_FIELDS[result]) || !ANSWER_FIELDS[result].every((key) => nonblank(answer[key]))) {
      defects.push(`${path} is one of ${Object.entries(ANSWER_FIELDS).map(([name, keys]) => `{${keys.join(', ')}} with result ${name}`).join('; ')}, all nonblank strings`)
    } else if (result === 'fixed' && !validRepro(answer)) defects.push(`${path} has a repo-relative file, a title, an input and a path:line writer`)
    else if (result === 'untested' && !pathLine(answer.writer)) defects.push(`${path}.writer is path:line`)
    else if (result === 'left' && !LEFT_REASONS.includes(answer.reason)) defects.push(`${path}.reason is one of ${LEFT_REASONS.join(', ')}`)
    else if (result === 'left' && !pathLine(answer.citation)) defects.push(`${path}.citation is path:line`)
  })
  for (const id of ids) if (answers.filter((answer) => answer?.id === id).length !== 1) defects.push(`details.outwardAnswers answers ${id} exactly once`)
  if (answers.some((answer) => plain(answer) && !ids.includes(answer.id))) defects.push(`details.outwardAnswers answers only ${ids.join(', ')}`)
  return defects
}

const OUTWARD_RUN_REASONS = Object.freeze(['cleanup-unproven', 'unsupported-runner', 'unsafe-path', 'setup-failed', 'runner-failed', 'no-report', 'named-test-unmeasured', 'artifact-failed', 'pre-fix-tree-unknown'])
const OUTWARD_CHECK_REASONS = Object.freeze([...OUTWARD_REASONS, ...OUTWARD_RUN_REASONS, 'over-limit', 'not-reached', 'extra-changes', 'test-passed'])
const validSetupDetail = ({ reason, detail }) => reason === 'setup-failed' && nonblank(detail) && detail.length <= 160 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(detail)
const validRun = (v) => plain(v) && exact(v, ['state', 'reason', ...(Object.hasOwn(v, 'detail') ? ['detail'] : [])])
  && (!Object.hasOwn(v, 'detail') || validSetupDetail(v))
  && (v.state === null ? OUTWARD_RUN_REASONS.includes(v.reason) : ['red', 'green'].includes(v.state) && v.reason === null)
// A rerun names the tree it ran on; reports written before that name none.
const validRerun = (v) => {
  if (!plain(v) || !Object.hasOwn(v, 'tree')) return validRun(v)
  const { tree, ...run } = v
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) && validRun(run)
}
// A builder's answer as the report keeps it. A saved test carries the pre-fix tree it must be red on.
function validOutwardAnswer(check) {
  const { answer, turnId, reason, writer, citation, repro } = check
  if (!nonblank(turnId) || !/\.builder\.[1-9]\d*$/.test(turnId)) return false
  if (answer === 'left') return exact(check, ['answer', 'turnId', 'reason', 'citation']) && LEFT_REASONS.includes(reason) && pathLine(citation)
  if (answer === 'untested') return exact(check, ['answer', 'turnId', 'reason', 'writer']) && nonblank(reason) && pathLine(writer)
  if (answer !== 'fixed' || !exact(check, ['answer', 'turnId', 'repro']) || !plain(repro)) return false
  const has = (key) => Object.hasOwn(repro, key)
  // A saved test names no pre-fix tree only where that tree is not known.
  const treeless = repro?.initial?.reason === 'pre-fix-tree-unknown'
  const keys = [...reproFields, ...(has('artifact') ? ['artifact', 'sha256', ...(treeless ? [] : ['tree', 'base'])] : []), ...(has('initial') ? ['initial'] : []), ...(has('rerun') ? ['rerun'] : [])]
  return exact(repro, keys) && validRepro(repro) && repro.writer !== null
    && (!has('artifact') || (/^outward-repro-[1-9]\d*-[1-9]\d*\.bin$/.test(repro.artifact) && /^[a-f0-9]{64}$/.test(repro.sha256) && (treeless || [repro.tree, repro.base].every((oid) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)))))
    && (!has('initial') || validRun(repro.initial)) && (!has('rerun') || (has('artifact') && has('initial') && validRerun(repro.rerun)))
}
function validOutwardCheck(check) {
  if (!plain(check)) return false
  if (Object.hasOwn(check, 'answer')) return validOutwardAnswer(check)
  const { verdict, turnId, evidence, repro, reason } = check
  const issued = Object.hasOwn(check, 'turnId')
  if (issued && (!nonblank(turnId) || !/\.reviewer\.[1-9]\d*$/.test(turnId))) return false
  const keys = ['verdict', ...(issued ? ['turnId'] : [])]
  if (verdict === 'refuted') return issued && exact(check, [...keys, 'citation', 'evidence']) && pathLine(check.citation) && nonblank(evidence)
  const reproduced = verdict === 'reproduced', ran = Object.hasOwn(check, 'repro'), cited = Object.hasOwn(check, 'evidence')
  const detailed = Object.hasOwn(check, 'detail')
  if (!exact(check, [...keys, ...(reproduced ? [] : ['reason']), ...(cited ? ['evidence'] : []), ...(ran ? ['repro'] : []), ...(detailed ? ['detail'] : [])])
    || (detailed && (reproduced || !validSetupDetail(check)))) return false
  if (cited && (!issued || !nonblank(evidence))) return false
  if (ran) {
    const reran = plain(repro) && Object.hasOwn(repro, 'rerun')
    if (!issued || !cited || !exact(repro, [...reproFields, 'artifact', 'sha256', 'initial', ...(reran ? ['rerun'] : [])]) || !validRepro(repro)
      || repro.artifact !== `outward-repro-${turnId.split('.').at(-1)}.bin` || typeof repro.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(repro.sha256) || !validRun(repro.initial)
      || (reran && !(reproduced && repro.writer !== null && validRerun(repro.rerun)))) return false
  }
  if (reproduced) return ran && repro.initial.state === 'red'
  return verdict === 'unverified' && OUTWARD_CHECK_REASONS.includes(reason)
    && (ran ? repro.initial.state !== 'red' && reason === (repro.initial.state === 'green' ? 'test-passed' : repro.initial.reason) && check.detail === repro.initial.detail
      : !['test-passed', 'no-report', 'named-test-unmeasured'].includes(reason))
    && (reason !== 'over-limit' || !issued)
}

// The journal records closure IDs and check results separately from the report's original items.
export function validOutwardReport(report) {
  if (!plain(report) || !Array.isArray(report.docsIds)) return false
  const partial = Object.hasOwn(report, 'dropped')
  const checked = Object.hasOwn(report, 'checks'), unreadable = Object.hasOwn(report, 'checksUnreadable')
  if (Object.keys(report).length !== 3 + Number(partial) + Number(checked) + Number(unreadable)) return false
  if (unreadable && (checked || report.checksUnreadable !== true)) return false
  const { items, reason, docsIds, dropped, checks } = report
  if (items === null) return !partial && !checked && !unreadable && OUTWARD_REASONS.includes(reason) && docsIds.length === 0
  if (partial && (!plain(dropped) || Object.keys(dropped).length !== 2 || !Number.isSafeInteger(dropped.count) || dropped.count <= 0
    || !Array.isArray(dropped.reasons) || dropped.reasons.length !== dropped.count || !dropped.reasons.every((why) => Object.values(OUTWARD_ITEM_DEFECTS).includes(why)) || !items?.length)) return false
  return reason === null && Array.isArray(items) && items.every((item) => !outwardItemDefect(item))
    && docsIds.length === items.filter(({ kind }) => kind === 'docs').length
    && (!checked || (Array.isArray(checks) && checks.length === items.length - docsIds.length && checks.every(validOutwardCheck)
      // Only the retired checker seats had one turn each and a cap; one builder turn answers many items.
      && (checks.every((check) => check.answer) || (checks.every((check) => !check.answer)
        && new Set(checks.flatMap(({ turnId }) => turnId ? [turnId] : [])).size === checks.filter(({ turnId }) => turnId).length
        && checks.filter(({ turnId }) => turnId).length <= MAX_OUTWARD_CHECKS))))
    && new Set(docsIds).size === docsIds.length && docsIds.every((id) => typeof id === 'string' && /^outward-doc-[1-9]\d*$/.test(id) && FINDING_ID.test(id))
}
const QUALITY_CLASSES = Object.freeze(['reuse', 'shape'])
const REVIEW_KEYS = Object.freeze(['verdict', 'findings', 'quality', 'requirements', 'failure_modes', 'coverage'])
const DETAIL_KEYS = Object.freeze({
  planner: ['subject', 'plan_path', 'tests', 'files_in_scope'],
  builder: ['summary'],
  reviewer: REVIEW_KEYS,
  'tech-lead': REVIEW_KEYS,
  lead: ['decision'],
})
// Fields a role may carry beyond its required ones. A planner states the context the builder's arms read.
const OPTIONAL_DETAIL_KEYS = Object.freeze({
  planner: ['validation_lane', 'judge', 'question'],
  builder: ['tests', 'notes', 'question', 'subject', 'gap', 'outwardAnswers', 'prForm'],
  reviewer: ['question', 'closed', 'findings_omitted'],
  'tech-lead': ['question', 'closed', 'findings_omitted'],
  lead: ['question', 'target', 'instructions'],
})
const ARCHIVED_REVIEW_OPTIONAL = Object.freeze(['quality', 'requirements', 'failure_modes', 'coverage'])
const ARCHIVED_OPTIONAL = Object.freeze({ planner: ['tests', 'files_in_scope'], reviewer: ARCHIVED_REVIEW_OPTIONAL, 'tech-lead': ARCHIVED_REVIEW_OPTIONAL })
// ADR-055 §8: archived planner returns still carry these fields.
const LEGACY_DETAIL_KEYS = Object.freeze({
  planner: ['acceptance', 'gate_path', 'gate_cmd', 'mutations'],
})
const SUBJECT_TYPES = Object.freeze(['chore', 'ci', 'crew', 'docs', 'feat', 'fix', 'merge', 'perf', 'refactor', 'revert', 'spike', 'test', 'wip', 'workflow'])
const SUBJECT_PATTERN = new RegExp(String.raw`^(?:${SUBJECT_TYPES.join('|')})(?:\([A-Za-z0-9][A-Za-z0-9._/-]*\))?!?: \S(?:.*\S)?$`)
export function validQualityItem(item) {
  if (!plain(item) || !QUALITY_CLASSES.includes(item.class)
    || ![item.id, item.location, item.summary, item.better].every((field) => nonempty(field) && field.trim())) return false
  if (item.class !== 'reuse') return Object.keys(item).length === 5
  return Object.keys(item).length === 6 && nonempty(item.existing) && citation(item.existing)
}

export function mergeQuality(quality, role, items) {
  for (const item of items) quality.set(JSON.stringify([item.class, item.location]), { role, item })
}

const DETAIL_RULES = {
  subject: [(v) => typeof v === 'string' && v.length <= 72 && !/[\x00-\x1f\x7f]/.test(v)
    && SUBJECT_PATTERN.test(v),
  `is a conventional-commit subject of at most 72 characters: type(scope): summary, type one of ${SUBJECT_TYPES.join(', ')}`],
  plan_path: [nonempty, 'is a nonempty string'],
  files_in_scope: [(v) => Array.isArray(v) && v.length > 0 && v.every(nonempty), 'is a nonempty list of nonempty strings'],
  validation_lane: [nonempty, 'is a nonempty string'],
  judge: [(v) => nonempty(v) && !/[\x00-\x1f\x7f]/.test(v), 'is a one-line reason the lane needs judge review'],
  summary: [nonempty, 'is a nonempty string'],
  verdict: [(v) => REVIEW_VERDICTS.includes(v), `is one of ${REVIEW_VERDICTS.join(', ')}`],
  quality: [(v) => Array.isArray(v) && v.length <= 3 && v.every(validQualityItem),
  `is a list of at most three {id, class, location, summary, better} with nonblank strings, class one of ${QUALITY_CLASSES.join(', ')}, and existing as path:line or path:start-end with positive lines and start <= end for reuse only`],
  decision: [(v) => LEAD_DECISIONS.includes(v), `is one of ${LEAD_DECISIONS.join(', ')}`],
  tests: [(v) => Array.isArray(v) && v.every((t) => plain(t) && Object.keys(t).every((k) => ['file', 'title', 'support'].includes(k)) && nonempty(t.file) && nonempty(t.title) && (!Object.hasOwn(t, 'support') || (Array.isArray(t.support) && t.support.length > 0 && t.support.every(nonempty)))), 'is a list of {file, title, support?} with nonempty strings and optional nonempty support list'],
  notes: [nonempty, 'is a nonempty string'],
  gap: [nonempty, 'is a nonempty string'],
  question: [nonempty, 'is a nonempty string'],
  instructions: [nonempty, 'is a nonempty string'],
  target: [(v) => ['builder', 'planner'].includes(v), 'is one of builder, planner'],
  requirements: [(v) => Array.isArray(v) && v.length > 0 && v.every((r) => plain(r) && Object.keys(r).length === 3 && nonempty(r.requirement) && REQUIREMENT_STATUSES.includes(r.status) && nonempty(r.evidence)), 'is a nonempty list of {requirement, status, evidence}'],
  failure_modes: [(v) => Array.isArray(v) && v.length <= 3 && v.every((f) => plain(f) && Object.keys(f).length === 5 && nonempty(f.breaks) && nonempty(f.where) && nonempty(f.trigger) && typeof f.tested === 'boolean' && typeof f.covered === 'boolean'), 'is a list of at most three {breaks, where, trigger, tested, covered}'],
  coverage: [(v) => plain(v) && Object.keys(v).length === 2 && list(v.read) && v.read.length > 0 && typeof v.complete === 'boolean', 'is {read, complete} with a nonempty read list and a boolean'],
  findings_omitted: [(v) => Number.isSafeInteger(v) && v >= 0, 'is a non-negative safe integer'],
  closed: [(v) => Array.isArray(v) && v.every((c) => plain(c) && Object.keys(c).length === 2 && typeof c.id === 'string' && FINDING_ID.test(c.id) && nonempty(c.evidence)), 'is a list of {id, evidence}'],
}
const FINDING_REQUIRED = Object.freeze(['id', 'severity', 'location', 'summary'])
const FINDING_RULES = {
  id: [(v) => typeof v === 'string' && FINDING_ID.test(v), 'is 1-64 letters, digits, _ or -'],
  severity: [(v) => FINDING_SEVERITIES.includes(v), `is one of ${FINDING_SEVERITIES.join(', ')}`],
  location: [nonempty, 'is a nonempty string'],
  summary: [nonempty, 'is a nonempty string'],
  disposition: [(v) => FINDING_DISPOSITIONS.includes(v), `is one of ${FINDING_DISPOSITIONS.join(', ')}`],
  patch: [nonempty, 'is a nonempty string'],
  trigger: [nonempty, 'is a nonempty string'],
  uncertain: [nonempty, 'is a nonempty string'],
  start_line: [(v) => Number.isSafeInteger(v) && v > 0, 'is a positive safe integer'],
  end_line: [(v) => Number.isSafeInteger(v) && v > 0, 'is a positive safe integer'],
}

// Returns { envelope, defects, dropped?, outwardDrops? }. An empty defects list is an envelope the loop can act on;
// a refused object root is still returned, a non-object root is null.
export function validateEnvelope(role, envelope, { archived = false, prior = [], outwardReview = false, outwardIds = null } = {}) {
  if (!plain(envelope)) return { envelope: null, defects: ['envelope is a JSON object'] }
  const defects = []
  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_FIELDS.includes(key)) defects.push(`unknown field ${key}`)
  }
  for (const key of ENVELOPE_FIELDS) if (!Object.hasOwn(envelope, key)) defects.push(`missing field ${key}`)
  if (!AGENT_ROLES.includes(envelope.role)) defects.push(`role is one of ${AGENT_ROLES.join(', ')}`)
  if (envelope.role !== role) defects.push('role must match the expected role')
  if (!nonempty(envelope.id)) defects.push('id is a nonempty string')
  if (!ENVELOPE_STATUSES.includes(envelope.status)) defects.push(`status is one of ${ENVELOPE_STATUSES.join(', ')}`)
  if (!nonempty(envelope.summary)) defects.push('summary is a nonempty string')
  if (outwardReview) {
    if (role !== 'reviewer') defects.push('outward review requires the reviewer role')
    if (nonempty(envelope.summary) && !envelope.summary.trim()) defects.push('outward review summary is nonblank')
    if (envelope.status !== 'done') defects.push('outward review status must be done')
    if (!plain(envelope.details) || Object.keys(envelope.details).length !== 1 || !Array.isArray(envelope.details.items)) defects.push('details must contain only items as a list')
    if (defects.length) return { envelope, defects }
    const items = [], reasons = []
    for (const item of envelope.details.items) {
      const defect = outwardItemDefect(item)
      if (defect) reasons.push(defect)
      else items.push(item)
    }
    if (!reasons.length) return { envelope, defects }
    if (!items.length) return { envelope, defects: ['details.items has no valid items'] }
    return { envelope: { ...envelope, details: { items } }, defects, outwardDrops: { count: reasons.length, reasons } }
  }
  const required = AGENT_ROLES.includes(role) ? DETAIL_KEYS[role] : null
  const tolerant = ['planner', 'reviewer', 'tech-lead', 'lead'].includes(role) && ['insufficient', 'escalate'].includes(envelope.status)
  const dropped = []
  if (tolerant && plain(envelope.details)) envelope = { ...envelope, details: { ...envelope.details } }
  const details = envelope.details
  if (required && Object.hasOwn(envelope, 'details')) {
    if (!plain(details)) defects.push(`details is an object with ${required.join(', ')}`)
    else {
      const optional = OPTIONAL_DETAIL_KEYS[role] ?? []
      for (const key of Object.keys(details)) {
        const unknown = !optional.includes(key) && !required.includes(key) && !(archived && (LEGACY_DETAIL_KEYS[role] ?? []).includes(key))
        const v = details[key]
        const empty = v === '' || (Array.isArray(v) && v.length === 0) || (plain(v) && Object.keys(v).length === 0)
        if (tolerant && !(role === 'lead' && key === 'decision') && (unknown || empty)) { delete details[key]; dropped.push(key) }
        else if (unknown) defects.push(`details.${key} is not a field of ${role} details`)
      }
      for (const key of [...required, ...optional.filter((key) => Object.hasOwn(details, key))]) {
        if (!Object.hasOwn(details, key)) { if ((!tolerant || key === 'decision') && (!archived || !(ARCHIVED_OPTIONAL[role] ?? []).includes(key))) defects.push(`details.${key} is required`); continue }
        const start = defects.length
        const v = details[key]
        if (Object.hasOwn(DETAIL_RULES, key)) { if (!DETAIL_RULES[key][0](v)) defects.push(`details.${key} ${DETAIL_RULES[key][1]}`) }
        else if (key === 'findings' && !Array.isArray(v)) defects.push('details.findings is a list of findings')
        else if (key === 'findings') {
          const seen = new Set()
          if (['reviewer', 'tech-lead'].includes(role) && !archived && !tolerant && v.filter((finding) => ['should-fix', 'consider'].includes(finding?.severity)).length > 5) defects.push('details.findings is limited to five should-fix and consider findings together, beside every must-fix; count only the omitted should-fix and consider findings in details.findings_omitted')
          v.forEach((finding, index) => {
            const path = `details.findings[${index}]`
            if (!plain(finding)) { defects.push(`${path} is an object with ${FINDING_REQUIRED.join(', ')}`); return }
            for (const key of Object.keys(finding)) {
              if (!Object.hasOwn(FINDING_RULES, key)) defects.push(`${path}.${key} is not a finding field`)
              else if (!FINDING_RULES[key][0](finding[key])) defects.push(`${path}.${key} ${FINDING_RULES[key][1]}`)
            }
            for (const key of FINDING_REQUIRED) if (!Object.hasOwn(finding, key)) defects.push(`${path}.${key} is required`)
            if (FINDING_RULES.id[0](finding.id)) {
              if (seen.has(finding.id)) defects.push(`${path}.id repeats ${finding.id}`)
              seen.add(finding.id)
            }
            if (['reviewer', 'tech-lead'].includes(role) && !archived && finding.severity === 'must-fix' && !Object.hasOwn(finding, 'trigger')) defects.push(`${path}.trigger is required for a must-fix`)
            const hasPatch = Object.hasOwn(finding, 'patch')
            if (finding.disposition === 'auto-fix' && !hasPatch) defects.push(`${path}.patch is required for disposition auto-fix`)
            if (hasPatch && finding.disposition !== 'auto-fix') defects.push(`${path}.patch is only allowed with disposition auto-fix`)
          })
          if (!tolerant && details.verdict === 'pass' && v.some((finding) => plain(finding) && finding.severity === 'must-fix')) defects.push('details.verdict is pass but the findings include a must-fix')
        }
        if (tolerant && !(role === 'lead' && key === 'decision') && defects.length > start) {
          defects.splice(start)
          delete details[key]
          dropped.push(key)
        }
      }
      if (!tolerant && ['reviewer', 'tech-lead'].includes(role)) {
        if (!archived && envelope.status === 'done' && details.verdict === 'changes-needed' && Array.isArray(details.findings) && !details.findings.some((f) => plain(f) && f.severity === 'must-fix')) defects.push('details.verdict is changes-needed but no finding is must-fix')
        if (details.verdict === 'pass' && Array.isArray(details.requirements) && details.requirements.some((r) => r?.status === 'unmet')) defects.push('details.verdict is pass but a requirement is unmet')
        if (details.verdict === 'pass' && Object.hasOwn(details, 'coverage') && details.coverage?.complete !== true) defects.push('details.verdict is pass but coverage is incomplete')
        if (!archived && (envelope.status === 'done' || Object.hasOwn(details, 'findings')) && Array.isArray(prior)) for (const id of prior) {
          if (typeof id === 'string' && FINDING_ID.test(id) && !(Array.isArray(details.findings) && details.findings.some((f) => f?.id === id)) && !(Array.isArray(details.closed) && details.closed.some((c) => c?.id === id))) defects.push(`details must carry or close prior finding ${id}`)
        }
      }
      if (!tolerant && role === 'lead' && details.decision === 'bounce' && !Object.hasOwn(details, 'target')) defects.push('details.target is required for a bounce: builder or planner')
    }
  }
  if (outwardIds && role === 'builder' && envelope.status === 'done' && plain(envelope.details)) defects.push(...outwardAnswerDefects(envelope.details.outwardAnswers, outwardIds))
  return { envelope, defects, ...(tolerant ? { dropped } : {}) }
}
