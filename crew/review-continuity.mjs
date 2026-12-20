import { REVIEW_DIFF_FLAGS, validOid } from './lane-core.mjs'

export const validReviewerSnapshot = (value) => validOid(value?.base) && validOid(value?.tree)

function records(out) {
  if (out === '') return []
  if (typeof out !== 'string' || !out.endsWith('\0') || out.includes('\uFFFD')) return null
  return out.slice(0, -1).split('\0')
}

export function reviewNumstat(out) {
  const entries = records(out)
  if (!entries) return null
  const paths = new Map()
  for (const entry of entries) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry)
    if (!match) return null
    const [, a, d, path] = match
    const binary = a === '-'
    const added = binary ? 0 : Number(a), deleted = binary ? 0 : Number(d)
    if (binary !== (d === '-') || paths.has(path) || !Number.isSafeInteger(added + deleted)) return null
    paths.set(path, { path, added, deleted, ...(binary ? { binary } : {}) })
  }
  return paths
}

// --raw and --numstat each name every changed path. Keep modes and object IDs
// as well as weights so an add, delete, binary or mode-only change isn't lost.
function patchStat(out) {
  const entries = records(out)
  if (!entries) return null
  const raw = new Map()
  let i = 0
  for (; entries[i]?.startsWith(':'); i += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) (\w+) (\w+) [ADMT]$/.exec(entries[i])
    const path = entries[i + 1]
    if (!match || !path || raw.has(path) || !validOid(match[3]) || !validOid(match[4])) return null
    const [, oldMode, newMode, oldOid, newOid] = match
    raw.set(path, { oldMode, newMode, oldOid, newOid })
  }
  const stats = reviewNumstat(entries.length === i ? '' : entries.slice(i).join('\0') + '\0')
  if (!stats || stats.size !== raw.size || [...stats.keys()].some((path) => !raw.has(path))) return null
  return new Map([...stats].map(([path, stat]) => [path, { ...stat, ...raw.get(path) }]))
}

// A zero-context range starts at the gap before its first line; an empty
// range already names that gap. Check both payload counts against numstat.
function zeroContext(out, stat) {
  if (!stat || stat.added + stat.deleted === 0) return []
  if (typeof out !== 'string' || !out.startsWith('diff --git ') || !out.endsWith('\n') || out.includes('\uFFFD')) return null
  const hunks = []
  let hunk, last, oldEnd = 0, newEnd = 0, added = 0, deleted = 0
  let files = 0, oldFile = false, newFile = false
  for (const line of out.slice(0, -1).split('\n')) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line)
    if (header) {
      if (!newFile || hunk && (hunk.removed.length !== hunk.oldCount || hunk.inserted.length !== hunk.newCount)) return null
      const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1)
      const oldAt = Number(header[1]) - Number(oldCount !== 0), newAt = Number(header[3]) - Number(newCount !== 0)
      if (!Number.isSafeInteger(oldAt + oldCount) || !Number.isSafeInteger(newAt + newCount)
        || oldAt < oldEnd || newAt < newEnd || oldAt - oldEnd !== newAt - newEnd || oldCount + newCount === 0) return null
      hunks.push(hunk = { oldAt, newAt, oldCount, newCount, removed: [], inserted: [] })
      oldEnd = oldAt + oldCount; newEnd = newAt + newCount; last = null
      added += newCount; deleted += oldCount
    } else if (hunk) {
      if (line === '\\ No newline at end of file' && last) { last[last.length - 1] = last.at(-1).slice(0, -1); last = null }
      else if (line.startsWith('-') && !hunk.inserted.length) (last = hunk.removed).push(line.slice(1) + '\n')
      else if (line.startsWith('+')) (last = hunk.inserted).push(line.slice(1) + '\n')
      else return null
    } else if (line.startsWith('diff --git ') && ++files === 1) continue
    else if (line.startsWith('--- ') && !oldFile) oldFile = true
    else if (line.startsWith('+++ ') && oldFile && !newFile) newFile = true
    else if (oldFile || !/^(index |(?:new file|deleted file|old|new) mode )/.test(line)) return null
  }
  return hunk && hunk.removed.length === hunk.oldCount && hunk.inserted.length === hunk.newCount
    && added === stat.added && deleted === stat.deleted ? hunks : null
}

// Translate a gap between lines. A base insertion can separate its two sides;
// inside a base replacement there is no measured correspondence.
function translatedGap(hunks, at, right) {
  let lo = 0, hi = hunks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (hunks[mid].oldAt <= at) lo = mid + 1
    else hi = mid
  }
  if (!lo) return at
  const { oldAt, newAt, oldCount, newCount } = hunks[lo - 1]
  if (at === oldAt) return newAt + (oldCount === 0 && right ? newCount : 0)
  return at < oldAt + oldCount ? null : at + newAt + newCount - oldAt - oldCount
}

function commonInsertions(a, b) {
  let first = 0, i = a.length, j = b.length
  while (first < i && first < j && a[first] === b[first]) first++
  while (first < i && first < j && a[i - 1] === b[j - 1]) { i--; j-- }
  const edges = first + a.length - i
  // Do not spend quadratic time on large rewrites. Use the full review if
  // neither the edges nor a bounded ordered comparison can measure them.
  if ((i - first) * (j - first) > 1_000_000) return null
  if (i === first || j === first) return edges
  const row = new Uint32Array(j - first + 1)
  for (let x = first; x < i; x++) {
    let diagonal = 0
    for (let y = first; y < j; y++) {
      const col = y - first + 1, above = row[col]
      row[col] = a[x] === b[y] ? diagonal + 1 : Math.max(above, row[col - 1])
      diagonal = above
    }
  }
  return edges + row.at(-1)
}

function laneWeights(before, after, base) {
  let added = 0, deleted = 0
  const removed = new Map(), insertions = after.filter((hunk) => hunk.newCount)
  for (const hunk of after) {
    added += hunk.newCount; deleted += hunk.oldCount
    hunk.removed.forEach((line, i) => removed.set(hunk.oldAt + i, line))
  }
  const matched = new Set()
  let next = 0
  for (const hunk of before) {
    added += hunk.newCount; deleted += hunk.oldCount
    if (hunk.newCount) {
      const start = translatedGap(base, hunk.oldAt, hunk.oldCount !== 0)
      const end = translatedGap(base, hunk.oldAt + hunk.oldCount, hunk.oldCount === 0)
      if (start === null || end === null) return null
      while (next < insertions.length && insertions[next].oldAt + insertions[next].oldCount < start) next++
      let peer
      for (let i = next; i < insertions.length && insertions[i].oldAt <= end; i++) {
        const candidate = insertions[i], left = candidate.oldAt, right = left + candidate.oldCount
        // Touching replacements don't share an anchor. A point insertion can
        // share a boundary, including either side of a new base insertion.
        if (start < end && left < right && (right === start || left === end)) continue
        if (peer || matched.has(candidate) || start !== left && end !== right && !(start === end || left === right)) return null
        if (start !== left && start !== right && end !== left && end !== right) return null
        peer = candidate
      }
      if (peer) {
        const common = commonInsertions(hunk.inserted, peer.inserted)
        if (common === null) return null
        added -= 2 * common
        matched.add(peer)
      }
    }
    for (const [i, line] of hunk.removed.entries()) {
      const at = hunk.oldAt + i
      const start = translatedGap(base, at, true), end = translatedGap(base, at + 1, false)
      if (start !== null && end === start + 1 && removed.get(start) === line) deleted -= 2
    }
  }
  return { added, deleted }
}

const modeChange = (stat) => stat && stat.oldMode !== stat.newMode ? `${stat.oldMode}-${stat.newMode}` : null
const objectChange = (stat) => stat && stat.oldOid !== stat.newOid ? `${stat.oldOid}-${stat.newOid}` : null
const ranges = (hunks) => hunks.map(({ oldAt, oldCount, newAt, newCount }) => [oldAt, oldCount, newAt, newCount])

export async function measureReviewContinuity(git, previous, current) {
  const full = (reason) => ({ scope: 'full', reason, current })
  const unmeasured = () => full('comparison-unmeasured')
  if (!previous) return full('no-snapshot')
  const read = async (args) => {
    const result = await git(args)
    return result?.status === 'green' && typeof result.stdout === 'string' ? result.stdout : null
  }
  for (const [oid, type] of new Map([[previous.base, 'commit'], [previous.tree, 'tree'], [current.base, 'commit'], [current.tree, 'tree']])) {
    const object = await git(['cat-file', '-t', oid])
    if (object?.status === 'green') {
      if (object.stdout === `${type}\n`) continue
      if (/^(?:blob|commit|tag|tree)\n$/.test(object.stdout)) return full('object-unreadable')
    } else if (object?.status === 'red' && object.reason === 'exit-nonzero'
      && object.stderr === 'fatal: git cat-file: could not get object info\n') return full('object-unreadable')
    return unmeasured()
  }
  const diff = (from, to, flags, path) => read(['--literal-pathspecs', 'diff', ...REVIEW_DIFF_FLAGS,
    '--submodule=short', '--diff-algorithm=myers', '--no-indent-heuristic', ...flags, from, to, '--', ...(path === undefined ? [] : [path])])
  const stat = async (from, to) => reviewNumstat(await diff(from, to, ['--numstat', '-z']))
  const scope = { scope: 'continuity', previous, current }
  if (previous.base === current.base) {
    const paths = await stat(previous.tree, current.tree)
    return paths ? { ...scope, paths: [...paths.values()] } : unmeasured()
  }
  const log = await read(['log', '--no-color', '--no-show-signature', '--format=%H', `${previous.base}..${current.base}`, '--'])
  if (log === null || log !== '' && !log.endsWith('\n')) return unmeasured()
  const baseCommits = log === '' ? [] : log.slice(0, -1).split('\n')
  if (!baseCommits.every(validOid)) return unmeasured()
  const operands = [[previous.base, previous.tree], [current.base, current.tree], [previous.base, current.base]]
  const patches = []
  for (const [from, to] of operands) {
    const patch = patchStat(await diff(from, to, ['--raw', '--no-abbrev', '--numstat', '-z']))
    if (!patch) return unmeasured()
    patches.push(patch)
  }
  const [oldLane, newLane, base] = patches
  const paths = []
  let direct
  for (const path of new Set([...oldLane.keys(), ...newLane.keys()])) {
    const oldEdit = oldLane.get(path), newEdit = newLane.get(path), baseEdit = base.get(path)
    if (!baseEdit) {
      if (oldEdit && newEdit && oldEdit.newMode === newEdit.newMode && oldEdit.newOid === newEdit.newOid) continue
      direct ??= await stat(previous.tree, current.tree)
      if (!direct?.has(path)) return unmeasured()
      paths.push(direct.get(path))
      continue
    }
    const mode = modeChange(oldEdit) !== modeChange(newEdit)
    if ([oldEdit, newEdit, baseEdit].some((edit) => edit?.binary)) {
      if ([oldEdit, newEdit].some((edit) => edit && edit.added + edit.deleted > 0)) return unmeasured()
      if (mode || objectChange(oldEdit) !== objectChange(newEdit)) paths.push({ path, added: 0, deleted: 0, binary: true, mode })
      continue
    }
    const hunks = []
    for (const [i, edit] of [oldEdit, newEdit, baseEdit].entries()) {
      const patch = edit && edit.added + edit.deleted > 0
        ? await diff(...operands[i], ['--patch', '--unified=0', '--inter-hunk-context=0', '--no-color', '--line-prefix=', '--output-indicator-new=+', '--output-indicator-old=-'], path) : ''
      const measured = zeroContext(patch, edit)
      if (!measured) return unmeasured()
      hunks.push(measured)
    }
    const weights = laneWeights(...hunks)
    if (!weights) return unmeasured()
    if (mode || weights.added || weights.deleted) {
      const [before, after, upstream] = hunks.map(ranges)
      paths.push({ path, ...weights, mode, before, after, upstream })
    }
  }
  return { ...scope, paths, baseCommits }
}
