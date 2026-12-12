import { basename, dirname, join } from 'node:path'

export function skillDirName(source) {
  const base = basename(String(source))
  if (base === 'SKILL.md') return basename(dirname(String(source)))
  return base.endsWith('.md') ? base.slice(0, -3) : base
}

// Verify the whole grant before writing anything. Case collisions would share a
// destination on case-insensitive filesystems.
export function preflightSeatSkills(skills, { stat, sourcePath = (source) => source, invalid, unreadable = invalid, duplicate, validName }) {
  const seen = new Map()
  return skills.map((source) => {
    const name = skillDirName(source)
    const path = sourcePath(source)
    let info
    try { info = stat(path) } catch (error) { throw unreadable(path, error) }
    if (!info.isFile() || (validName && !validName(name))) throw invalid(path)
    const key = name.toLowerCase()
    if (seen.has(key)) throw duplicate?.(name, seen.get(key)) ?? invalid(path)
    seen.set(key, name)
    return { path, name }
  })
}

export function copySeatSkill({ path }, dest, cp) {
  if (basename(String(path)) === 'SKILL.md') cp(dirname(path), dest, { recursive: true })
  else cp(path, join(dest, 'SKILL.md'))
}
