// Read-only inventory for a newly accepted plan. Do not use the lane listing: it hides
// invalid live entries and does not measure branch diffs or the repository's open PRs.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { githubRepo, HEX_OID, isObject, LANE, parseJournalRows, readGitCommonDir, REVIEW_DIFF_FLAGS, within } from './lane-core.mjs'
import { journalState } from './lean-source.mjs'
import { validateEnvelope } from './protocols.mjs'

const PRS = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $cursor) {
      totalCount pageInfo { hasNextPage endCursor }
      nodes { number headRefName headRepository { nameWithOwner } }
    }
  }
}`
const FILES = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state changedFiles
      files(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { path } }
    }
  }
}`
const repoName = /^[\w.-]+\/[\w.-]+$/
const prNumber = (n) => Number.isSafeInteger(n) && n > 0
const readRegular = (path, dir) => {
  if (!statSync(path).isFile() || !within(dir, path)) throw new Error('not a regular file inside the lane')
  return readFileSync(path, 'utf8')
}
const relativePath = (name) => {
  if (typeof name !== 'string' || /[\0\uFFFD]/.test(name)) return null
  const path = name.replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  return path && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') ? path : null
}
const jsonFile = (dir, name) => JSON.parse(readRegular(join(dir, name), dir))

function recordedScope(task, lane, rows) {
  const recorded = new Map()
  for (const row of rows) if (row.event === 'envelope' && row.role === 'planner') {
    const id = row.id ?? row.parsed?.id
    const n = Number(/\.planner\.([1-9]\d*)$/.exec(String(id))?.[1])
    if (id !== `${lane}.planner.${n}` || !Number.isSafeInteger(n) || n < 1 || !Array.isArray(row.defects)) throw new Error('invalid planner journal evidence')
    recorded.set(n, row)
  }
  const files = readdirSync(task).flatMap((name) => {
    const n = /^planner-([1-9]\d*)\.json$/.exec(name)?.[1]
    return n ? [Number(n)] : []
  })
  for (const n of [...new Set([...files, ...recorded.keys()])].sort((a, b) => b - a)) {
    const row = recorded.get(n), file = `planner-${n}.json`
    if (!row) throw new Error(`${file} has no planner journal row`)
    if (row.error || row.defects.length || row.parsed?.status !== 'done') continue
    const parsed = jsonFile(task, file)
    if (parsed?.id !== `${lane}.planner.${n}` || !isDeepStrictEqual(row.parsed, parsed)
      || validateEnvelope('planner', parsed, { archived: true }).defects.length) throw new Error(`${file} does not match a valid recorded return`)
    if (!parsed.details.files_in_scope) throw new Error(`${file} records no files_in_scope`)
    return parsed.details.files_in_scope
  }
  return []
}

function pathMatcher(scope, warn) {
  const matches = new Map(), scoped = new Set(scope.map(relativePath))
  if (scoped.delete(null)) warn('accepted plan scope', 'contains a path that is not repo-relative or is not readable as UTF-8')
  const add = (holder, paths, source, pr) => {
    let invalid = false
    for (const path of paths.map(relativePath)) {
      if (path === null) { invalid = true; continue }
      for (const entry of scoped) {
        const shared = path === entry || path.startsWith(`${entry}/`) ? path : entry.startsWith(`${path}/`) ? entry : null
        if (shared) matches.set(JSON.stringify([holder, shared]), { holder, path: shared, ...(pr ? { pr } : {}) })
      }
    }
    if (invalid) warn(source, 'contains an invalid repository path')
  }
  return { matches, add }
}

function overlapReaders(cwd, run, warn) {
  const command = async (cwd, name, args) => {
    const result = await run({ cwd, command: name, args, timeoutMs: 30_000 })
    if (result?.status !== 'green' || typeof result.stdout !== 'string') {
      throw new Error(`${name} ${args[name === 'git' ? 1 : 0]}: ${result?.error?.message ?? (String(result?.stderr ?? '').trim().slice(0, 512) || result?.reason || 'unreadable reply')}`)
    }
    return result.stdout
  }
  const git = (cwd, args) => command(cwd, 'git', ['--no-optional-locks', ...args])
  const repository = async (cwd) => {
    const repo = githubRepo((await git(cwd, ['remote', 'get-url', 'origin'])).trim())
    if (!repo || !repoName.test(repo)) throw new Error('origin does not identify a github.com repository')
    return repo
  }
  const pages = async (repo, source, query, fields, connection, record) => {
    const [owner, name] = repo.split('/')
    const cursors = new Set(), seen = new Set()
    let cursor, count, defect
    try {
      do {
        const text = await command(cwd, 'gh', ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
          '-f', `owner=${owner}`, '-f', `name=${name}`, ...fields, ...(cursor ? ['-f', `cursor=${cursor}`] : [])])
        const reply = JSON.parse(text)
        if (reply?.errors?.length) throw new Error(reply.errors[0]?.message ?? 'GraphQL returned errors')
        const { nodes, pageInfo, totalCount } = connection(reply?.data?.repository) ?? {}
        if (!Array.isArray(nodes)) throw new Error('missing page of results')
        for (const node of nodes) {
          const key = record(node, seen)
          if (key === null || seen.has(key)) defect ??= 'invalid or repeated entries'
          else seen.add(key)
        }
        if (!Number.isSafeInteger(totalCount) || totalCount < 0 || (count !== undefined && count !== totalCount)) defect ??= 'missing or changing entry count'
        count = totalCount
        if (pageInfo?.hasNextPage === false) break
        cursor = pageInfo?.endCursor
        if (pageInfo?.hasNextPage !== true || typeof cursor !== 'string' || !cursor || cursors.has(cursor) || nodes.length === 0) throw new Error('missing or repeated pagination cursor')
        cursors.add(cursor)
      } while (true)
      if (defect || seen.size !== count) throw new Error(`incomplete results: ${defect ?? `${seen.size} distinct entries, expected ${count}`}`)
      return true
    } catch (error) { warn(source, error); return false }
  }
  return { git, repository, pages }
}

async function collectOpenPrs(cwd, { repository, pages }, warn) {
  let repo
  try { repo = await repository(cwd) } catch (error) { warn('open PR list', error) }
  const prs = new Map()
  const complete = repo && await pages(repo, 'open PR list', PRS, [], (repo) => repo?.pullRequests, (node, seen) => {
    const { number, headRefName: branch, headRepository } = node ?? {}
    const headRepo = headRepository?.nameWithOwner
    if (!prNumber(number) || typeof branch !== 'string' || !branch || (headRepository !== null && (typeof headRepo !== 'string' || !repoName.test(headRepo)))) return null
    if (!seen.has(number)) prs.set(number, { number, branch, headRepo: headRepo?.toLowerCase() })
    return number
  })
  return { repo, prs, complete }
}

async function collectPeerHolders(spec, { repo, prs, complete }, { git, repository }, add, warn) {
  const holders = new Map()
  let common
  const commonDir = (cwd) => readGitCommonDir((args) => git(cwd, args), {
    realpath: realpathSync, onInvalid: () => new Error('Git common directory is not absolute'),
  })
  const prUrl = (number) => `https://github.com/${repo}/pull/${number}`
  const root = resolve(spec.taskDir, '../../..')
  let entries = []
  try { entries = readdirSync(root).sort() } catch (error) { warn('live lane enumeration', error) }
  for (const entry of entries) {
    const lane = entry.slice(3)
    if (!entry.startsWith('dt-') || !LANE.test(lane) || lane === spec.id) continue
    const dir = join(root, entry, lane), task = join(dir, 'task'), holder = `lane:${lane}`
    let peer
    try {
      // An outer directory without its live lane can just hold archived siblings.
      const live = statSync(dir, { throwIfNoEntry: false })
      if (!live) continue
      if (!live.isDirectory() || !within(root, dir) || !within(dir, task)) throw new Error('invalid live lane directory')
      peer = jsonFile(task, 'lean.json')
      if (peer?.id !== lane || typeof peer.cwd !== 'string' || !isAbsolute(peer.cwd)) throw new Error('missing or invalid lane identity in lean.json')
    } catch (error) { warn(`${holder} identity`, error); continue }
    let rows = [], journalError
    try {
      rows = parseJournalRows(readRegular(join(task, 'journal.jsonl'), dir), () => { journalError = 'invalid journal row' })
    } catch (error) { journalError = error }
    const { status } = journalState(rows)
    if (!journalError && status === 'abandoned') continue
    const recorded = rows.findLast((row) => row.event === 'pr')?.pr
    const known = repo && prNumber(recorded?.number) && typeof recorded.url === 'string' && recorded.url.toLowerCase() === prUrl(recorded.number) ? recorded.number : null
    if (!journalError && status === 'done') {
      if (known && prs.has(known)) holders.set(known, holder)
      continue
    }
    try {
      const peerRepo = repo ? await repository(peer.cwd).catch(() => null) : null
      if (peerRepo) {
        if (peerRepo !== repo) continue
      } else if (!known) {
        // A missing GitHub origin does not blind checks against another worktree of this checkout.
        const current = await (common ??= commonDir(spec.cwd))
        const locator = rows.find((row) => row.event === 'start-locator')
        if (locator?.commonDir !== current) {
          if (await commonDir(peer.cwd) !== current) throw new Error('neither a shared Git common directory nor a canonical GitHub origin could be established')
        }
      }
    } catch (error) { warn(`${holder} repository identity`, error); continue }
    if (known && complete && !prs.has(known)) continue // Its recorded PR is no longer open.
    const byHead = [...prs.values()].filter((pr) => pr.headRepo === repo && pr.branch === peer.branch)
    const pr = known && prs.has(known) ? known : !known && byHead.length === 1 ? byHead[0].number : null
    if (pr) holders.set(pr, holder)

    const planSource = `${holder} recorded plan`
    if (journalError) warn(planSource, journalError)
    else try { add(holder, recordedScope(task, lane, rows), planSource, pr) } catch (error) { warn(planSource, error) }
    const diffSource = `${holder} branch diff`
    try {
      const oid = async (prefix, ref) => {
        if (typeof ref !== 'string' || !ref) throw new Error('missing recorded base or branch')
        const full = `${prefix}${ref}`
        await git(peer.cwd, ['check-ref-format', full])
        const found = (await git(peer.cwd, ['rev-parse', '--verify', '--end-of-options', `${full}^{commit}`])).trim()
        if (!HEX_OID.test(found)) throw new Error(`no commit for ${full}`)
        return found
      }
      const base = await oid('refs/remotes/origin/', peer.base), branch = await oid('refs/heads/', peer.branch)
      // Peer path discovery leaves submodule handling to Git's configuration.
      const flags = REVIEW_DIFF_FLAGS.filter((flag) => flag !== '--ignore-submodules=none')
      const diff = await git(peer.cwd, ['diff', ...flags, '--name-only', '-z', `${base}...${branch}`, '--'])
      if (diff && !diff.endsWith('\0')) warn(diffSource, 'truncated name-only output')
      add(holder, diff.split('\0').slice(0, -1), diffSource, pr)
    } catch (error) { warn(diffSource, error) }
  }

  return holders
}

async function collectPrFiles(branch, { repo, prs }, holders, pages, add) {
  for (const pr of prs.values()) {
    if (pr.headRepo === repo && pr.branch === branch) continue
    const holder = holders.get(pr.number) ?? `pr:${pr.number}`, source = `PR #${pr.number} files`
    await pages(repo, source, FILES, ['-F', `number=${pr.number}`], (repo) => {
      const pull = repo?.pullRequest
      return pull?.state === 'OPEN' && isObject(pull.files) ? { ...pull.files, totalCount: pull.changedFiles } : null
    }, (node) => {
      const path = relativePath(node?.path)
      if (path !== null) add(holder, [path], source, pr.number)
      return path
    })
  }
}

export async function readLaneOverlap(spec, scope, { run }) {
  const unreadable = []
  const warn = (source, error) => unreadable.push({ source, reason: String(error?.message ?? error) })
  const { matches, add } = pathMatcher(scope, warn)
  const readers = overlapReaders(spec.cwd, run, warn)
  const open = await collectOpenPrs(spec.cwd, readers, warn)
  const holders = await collectPeerHolders(spec, open, readers, add, warn)
  await collectPrFiles(spec.branch, open, holders, readers.pages, add)
  return { matches: [...matches.values()].sort((a, b) => a.holder.localeCompare(b.holder) || a.path.localeCompare(b.path)), unreadable }
}
