import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const MAP_SCHEMA_REPAIR = 'Repair skills/skill-map.json in the checkout. Remove delivery keys and change dev-team:<name>#<reference> entries to dev-team:<name>.'

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const validGlob = (g) => typeof g === 'string' && g.length > 0 && !g.startsWith('/') && !g.endsWith('/') && !g.includes('\\') && !g.includes('?') && g.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..' && (!s.includes('**') || s === '**'))
const keySet = (o, keys) => object(o) && Object.keys(o).every((k) => keys.includes(k))

// Strict loads also require the selected SKILL.md files to be readable.
function skillPath(entry) {
  const name = typeof entry === 'string' && /^dev-team:([a-z0-9][a-z0-9-]*)$/.exec(entry)?.[1]
  return name ? `skills/${name}/SKILL.md` : null
}
export function validateMap(map, root = process.cwd(), { requireSkillFiles = true } = {}) {
  if (!keySet(map, ['version', 'exempt', 'rules']) || map.version !== 1 || !Array.isArray(map.exempt) || !map.exempt.length || !map.exempt.every(validGlob) || !Array.isArray(map.rules) || !map.rules.length) return false
  return map.rules.every((rule) => {
    if (!keySet(rule, ['when', 'skills']) || !keySet(rule.when, ['paths', 'roles']) || (!Object.hasOwn(rule.when, 'paths') && !Object.hasOwn(rule.when, 'roles')) || !Array.isArray(rule.skills) || !rule.skills.length) return false
    if (Object.hasOwn(rule.when, 'paths') && (!Array.isArray(rule.when.paths) || !rule.when.paths.length || !rule.when.paths.every(validGlob))) return false
    if (Object.hasOwn(rule.when, 'roles') && (!Array.isArray(rule.when.roles) || !rule.when.roles.length || !rule.when.roles.every((r) => typeof r === 'string' && r.length))) return false
    return rule.skills.every((s) => {
      const path = skillPath(s)
      if (!path) return false
      if (!requireSkillFiles) return true
      try { return !!readFileSync(join(root, path)) } catch { return false }
    })
  })
}

export function loadMap(root, { requireSkillFiles = true } = {}) {
  let text
  try { text = readFileSync(join(root, 'skills', 'skill-map.json'), 'utf8') } catch (e) { return { ok: false, reason: 'map-unreadable' } }
  let map
  try { map = JSON.parse(text) } catch { return { ok: false, reason: 'map-unparseable' } }
  if (!validateMap(map, root, { requireSkillFiles })) return { ok: false, reason: 'map-schema' }
  return { ok: true, map }
}

export function matchGlob(glob, path) {
  if (!validGlob(glob) || typeof path !== 'string' || path.startsWith('/') || path.split('/').includes('..')) return false
  const p = path.split('/')
  const g = glob.split('/')
  const memo = new Map()
  const segmentMatches = (pattern, value) => {
    let source = '^'
    for (const char of pattern) source += char === '*' ? '.*' : ('\\^$.*+?()[]{}|'.includes(char) ? `\\${char}` : char)
    return new RegExp(`${source}$`).test(value)
  }
  const match = (i, j) => {
    const k = `${i}:${j}`
    if (memo.has(k)) return memo.get(k)
    let result
    if (i === g.length) result = j === p.length
    else if (g[i] === '**') result = match(i + 1, j) || (j < p.length && match(i, j + 1))
    else result = j < p.length && segmentMatches(g[i], p[j]) && match(i + 1, j + 1)
    memo.set(k, result)
    return result
  }
  return match(0, 0)
}

export function resolveSeatSkills({ map, role, files }) {
  const roleRules = map.rules.filter((rule) => !Object.hasOwn(rule.when, 'paths') && rule.when.roles?.includes(role))
  const pathRules = files === null ? [] : map.rules.filter((rule) => (!Object.hasOwn(rule.when, 'roles') || rule.when.roles.includes(role)) && rule.when.paths?.some((glob) => files.some((file) => !map.exempt.some((exempt) => matchGlob(exempt, file)) && matchGlob(glob, file))))
  const skills = new Set()
  for (const rule of [...roleRules, ...pathRules]) for (const entry of rule.skills) {
    const path = skillPath(entry)
    if (path) skills.add(path)
  }
  return { skills: [...skills] }
}
