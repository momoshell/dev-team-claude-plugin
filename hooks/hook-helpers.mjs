import { readFileSync, realpathSync } from 'node:fs'
import { basename, sep } from 'node:path'

// Lexical only; callers can keep a literal descendant prefix instead of normalizing the separator.
export const isInside = (root, path, prefix) => root != null
  && (path === root || path.startsWith(prefix ?? (root.endsWith(sep) ? root : `${root}${sep}`)))

export function hookDeny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

export function readHookInput() {
  return readFileSync(0, 'utf8')
}

// A resolution failure must not skip the check for an unverifiable direct invocation.
export function invokedDirectly(selfPath) {
  const entry = process.argv[1]
  if (!entry) return false
  try { return realpathSync(entry) === realpathSync(selfPath) } catch {
    return entry === selfPath || basename(entry) === basename(selfPath)
  }
}
