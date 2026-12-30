// The project board and assignee writes for a lane's issue (#3015).
//
// `board.json` beside `project.json` opts a project in. Every move is bounded, fails open, never throws and
// records one row in `task/board.jsonl`. No move reads other lanes, processes, claims or journals.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { runSuite } from './checks.mjs'
import { guardStdout, isObject as object, terminalLine, UNSAFE_SCRIPT_CHAR } from './lane-core.mjs'
import { ISSUE_SOURCE } from './protocols.mjs'

export const BOARD_FILE = 'board.json'
const BOARD_LOG = 'board.jsonl'
export const BOARD_MOVES = Object.freeze(['started', 'review', 'stopped', 'done'])
// A field's reason is null on success, a skip, or a failure. Only a failure is a warning.
export const BOARD_SKIPS = Object.freeze(['not-this-move', 'no-board', 'no-column', 'issue-closed', 'issue-open', 'card-done', 'card-archived'])
export const BOARD_FAILURES = Object.freeze(['mismatch', 'timeout', 'gh-missing', 'gh-failed', 'bad-answer', 'no-project-scope', 'invalid-config', 'board-missing', 'field-missing', 'column-missing', 'card-missing', 'wrong-issue'])
export const SCOPE_COMMAND = 'gh auth refresh -s project'
const MOVE_BUDGET_MS = 20_000
const ADDED_CARD_SETTLE_MS = 3_000
// shortcut: 20 pages of 50 bounds an issue on 1000 boards; raise it if one is ever on more.
const MAX_PAGES = 20
const PROPOSED = Object.freeze({ started: 'In progress', review: 'In review', stopped: 'Blocked', done: 'Done' })

class BoardFault extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

const text = (v) => typeof v === 'string' && v.trim() !== '' && !/\p{Cc}/u.test(v)
const login = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*(\[bot\])?$/.test(v)
const sameLogin = (a, b) => a.toLowerCase() === b.toLowerCase()

export function parseBoard(source) {
  const config = JSON.parse(source)
  const only = (value, keys, what) => {
    if (!object(value)) throw new Error(`${what} must be an object`)
    const extra = Object.keys(value).find((key) => !keys.includes(key))
    if (extra !== undefined) throw new Error(`unknown key ${terminalLine(extra)} in ${what}`)
  }
  only(config, ['assignee', 'project', 'columns'], BOARD_FILE)
  if (config.assignee !== undefined && config.assignee !== '@me' && !login(config.assignee)) throw new Error('assignee must be a GitHub login or @me')
  if ((config.project === undefined) !== (config.columns === undefined)) throw new Error('project and columns come together or are both absent')
  if (config.project !== undefined) {
    only(config.project, ['owner', 'number', 'field'], 'project')
    if (!login(config.project.owner)) throw new Error('project.owner must be a GitHub login')
    if (!Number.isSafeInteger(config.project.number) || config.project.number <= 0) throw new Error('project.number must be a positive integer')
    if (config.project.field !== undefined && !text(config.project.field)) throw new Error('project.field must be a non-empty string')
    only(config.columns, BOARD_MOVES, 'columns')
    if (!Object.values(config.columns).every(text)) throw new Error('every column must be a non-empty string')
  }
  return config
}

// Reads a regular file without blocking: a named pipe or device is an error, never a hang.
function readRegularFile(path, flags = 0) {
  const flag = constants.O_RDONLY | constants.O_NONBLOCK | flags
  const fd = openSync(path, flag)
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`)
  } finally { closeSync(fd) }
  // Read by path, so whoever watches file reads still sees which one; O_NONBLOCK holds here too.
  return readFileSync(path, { encoding: 'utf8', flag })
}

// Null when there is no file, which is the whole opt-out.
function readBoardFile(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return null
  if (!entry.isFile()) throw new Error(`${path} must be a regular file with no symbolic links`)
  return readRegularFile(path, constants.O_NOFOLLOW)
}

// A second name for the log could be the lane journal, so only a file with one link is appended to.
// O_NONBLOCK keeps a named pipe from hanging the open.
function appendRow(path, line) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${path} is not a regular file with one link`)
    writeFileSync(fd, line)
  } finally { closeSync(fd) }
}

export const readLog = (path) => readRegularFile(path, constants.O_NOFOLLOW)

const runGh = (args, { cwd, env, timeoutMs, signal }) => runSuite({ cwd, env, command: 'gh', args, timeoutMs, signal })

const parseJson = (source) => { try { return JSON.parse(source) } catch { return undefined } }

// All gh calls of one operation share one deadline. Nothing starts after it, and a late answer is dropped.
// GH_REPO names the lane's repository for every call: a GraphQL call names none, and a `gh` wrapper may pick the account by it.
function ghClient({ cwd, repo, deps, budgetMs }) {
  const now = deps.now ?? (() => performance.now())
  const deadline = now() + budgetMs
  const controller = new AbortController()
  let timer, expire
  const expired = new Promise((_, reject) => { expire = () => { controller.abort(); reject(new BoardFault('timeout')) } })
  expired.catch(() => {})
  timer = setTimeout(expire, Math.max(0, budgetMs))
  const remaining = () => {
    const left = Math.ceil(deadline - now())
    if (controller.signal.aborted || left <= 0) throw new BoardFault('timeout')
    return left
  }
  const bounded = async (work) => {
    const value = await Promise.race([work, expired])
    remaining()
    return value
  }
  const run = async (args) => {
    const timeoutMs = remaining()
    let result
    try { result = await bounded((deps.runGh ?? runGh)(args, { cwd, env: { GH_REPO: repo }, timeoutMs, signal: controller.signal })) } catch (error) {
      if (error instanceof BoardFault) throw error
      throw new BoardFault(error?.code === 'ENOENT' ? 'gh-missing' : 'gh-failed')
    }
    if (result?.status === 'unmeasured' && result.reason === 'timeout') throw new BoardFault('timeout')
    if (result?.status === 'unmeasured' && result.reason === 'spawn-error') throw new BoardFault('gh-missing')
    return result ?? {}
  }
  const hostname = ['api', '--hostname', 'github.com']
  return {
    run: (args) => run([...hostname, ...args]),
    async rest(args) {
      const result = await run([...hostname, ...args])
      if (result.status !== 'green') throw new BoardFault('gh-failed')
      const body = parseJson(result.stdout)
      if (!object(body)) throw new BoardFault('bad-answer')
      return body
    },
    // GraphQL reports its errors on stdout, beside a nonzero exit.
    async graphql(query, variables) {
      const fields = Object.entries(variables).flatMap(([key, value]) => value === undefined ? []
        : [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`])
      const result = await run([...hostname, 'graphql', '-f', `query=${query}`, ...fields])
      const body = parseJson(result.stdout)
      if (Array.isArray(body?.errors) && body.errors.length) {
        if (body.errors.some((error) => error?.type === 'INSUFFICIENT_SCOPES')) throw new BoardFault('no-project-scope')
        // A denied write says only FORBIDDEN, which has other causes: the account's scopes must show it.
        if (body.errors.some((error) => error?.type === 'FORBIDDEN')) {
          const access = await readAccess(this).catch((error) => { if (error.reason === 'timeout') throw error })
          if (access?.write === 'no') {
            this.denied = access.login
            throw new BoardFault('no-project-scope')
          }
        }
        throw new BoardFault(body.errors.every((error) => error?.type === 'NOT_FOUND') ? 'board-missing' : 'gh-failed')
      }
      if (result.status !== 'green') throw new BoardFault('gh-failed')
      if (!object(body?.data)) throw new BoardFault('bad-answer')
      return body.data
    },
    wait: (ms) => bounded((deps.delay ?? ((duration, signal) => sleep(duration, undefined, { signal })))(ms, controller.signal)),
    close: () => clearTimeout(timer),
  }
}

async function readAccount(gh) {
  const user = await gh.rest(['user'])
  if (!login(user.login)) throw new BoardFault('bad-answer')
  return user.login
}

const sameRepo = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

// A transfer redirects the lookup to another issue, and the issues endpoint also answers for a pull request.
// Nothing is written unless this is the lane's own issue.
async function readIssue(gh, repo, issue) {
  const body = await gh.rest([`repos/${repo}/issues/${issue}`])
  if (!['open', 'closed'].includes(body.state) || !Array.isArray(body.assignees) || !text(body.node_id)) throw new BoardFault('bad-answer')
  const home = /\/repos\/([^/]+\/[^/]+)$/.exec(body.repository_url ?? '')?.[1]
  if (!home || !Number.isSafeInteger(body.number)) throw new BoardFault('bad-answer')
  // A renamed repository redirects too, and GitHub then answers with its new name under the old one.
  if (body.pull_request || body.number !== issue || (!sameRepo(home, repo) && !sameRepo((await gh.rest([`repos/${repo}`])).full_name, home))) throw new BoardFault('wrong-issue')
  return { state: body.state, id: body.node_id, assignees: body.assignees.map((user) => String(user?.login ?? '')) }
}

const BOARD_QUERY = `query($owner:String!,$number:Int!,$field:String!){repositoryOwner(login:$owner){... on ProjectV2Owner{projectV2(number:$number){id field(name:$field){... on ProjectV2SingleSelectField{id options{id name}}}}}}}`
const CARD_QUERY = `query($issue:ID!,$field:String!,$after:String){node(id:$issue){... on Issue{state projectItems(first:50,includeArchived:true,after:$after){pageInfo{hasNextPage endCursor} nodes{id isArchived project{id} fieldValueByName(name:$field){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}`
const ADD_CARD = `mutation($project:ID!,$content:ID!){addProjectV2ItemById(input:{projectId:$project,contentId:$content}){item{id}}}`
const SET_COLUMN = `mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,value:{singleSelectOptionId:$option}}){projectV2Item{id}}}`

// Each page of a connection, in order. A page that cannot be followed fails the whole read.
async function* pages(read) {
  let after
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = await read(after)
    if (!Array.isArray(found?.nodes)) throw new BoardFault('bad-answer')
    yield found.nodes
    if (found.pageInfo?.hasNextPage === false) return
    after = found.pageInfo?.endCursor
    if (found.pageInfo?.hasNextPage !== true || typeof after !== 'string') throw new BoardFault('bad-answer')
  }
  throw new BoardFault('bad-answer')
}

// The issue's state and its card on this board, from one answer. A partial one is never read as "safe to write".
async function readCard(gh, { issue, project, field }) {
  let state, unnamed = false
  const items = pages(async (after) => {
    const node = (await gh.graphql(CARD_QUERY, { issue, field, after })).node
    if (!['OPEN', 'CLOSED'].includes(node?.state)) throw new BoardFault('bad-answer')
    state = node.state.toLowerCase()
    return node.projectItems
  })
  for await (const nodes of items) {
    const item = nodes.find((entry) => entry?.project?.id === project)
    if (item) {
      // A null value is an unset column; anything short of a name is not measured.
      const value = item.fieldValueByName
      if (!text(item.id) || typeof item.isArchived !== 'boolean' || (value !== null && !(typeof value?.name === 'string' && value.name))) throw new BoardFault('bad-answer')
      return { state, card: { id: item.id, archived: item.isArchived, column: value?.name ?? null } }
    }
    unnamed ||= nodes.some((entry) => typeof entry?.project?.id !== 'string')
  }
  // A node that does not name its project may be the card, so it cannot be called absent.
  if (unnamed) throw new BoardFault('bad-answer')
  return { state, card: null }
}

async function assign(gh, { repo, issue, record, account }) {
  if (record.wanted === '@me') record.wanted = await account()
  await readIssue(gh, repo, issue)
  await gh.rest(['-X', 'POST', `repos/${repo}/issues/${issue}/assignees`, '-f', `assignees[]=${record.wanted}`])
  const { assignees } = await readIssue(gh, repo, issue)
  record.read = assignees
  record.reason = assignees.some((name) => sameLogin(name, record.wanted)) ? null : 'mismatch'
}

const inDone = (config, card) => config.columns.done !== undefined && card?.column === config.columns.done

async function moveCard(gh, { move, repo, issue, config, record, deps }) {
  const stateSkip = (state) => move === 'done' ? (state === 'closed' ? null : 'issue-open') : (state === 'closed' ? 'issue-closed' : null)
  const found = await readIssue(gh, repo, issue)
  if (stateSkip(found.state)) { record.reason = stateSkip(found.state); return }
  const field = config.project.field ?? 'Status'
  const data = await gh.graphql(BOARD_QUERY, { owner: config.project.owner, number: config.project.number, field })
  const board = data.repositoryOwner?.projectV2
  if (!board?.id) throw new BoardFault('board-missing')
  if (!board.field?.id || !Array.isArray(board.field.options)) throw new BoardFault('field-missing')
  const option = board.field.options.find((entry) => entry?.name === record.wanted)
  if (!option) throw new BoardFault('column-missing')
  const read = () => readCard(gh, { issue: found.id, project: board.id, field })
  // The one check in front of every column write, on what GitHub says now.
  const held = ({ state, card }) => {
    const reason = stateSkip(state)
      ?? (card?.archived ? 'card-archived'
        : (move === 'review' || move === 'stopped') && inDone(config, card) ? 'card-done' : null)
    if (!reason) return false
    record.read = card?.column ?? null
    record.reason = reason
    return true
  }
  const write = ({ card }) => gh.graphql(SET_COLUMN, { project: board.id, item: card.id, field: board.field.id, option: option.id })
  let seen = await read()
  if (held(seen)) return
  const added = !seen.card
  if (added) {
    if (!(await gh.graphql(ADD_CARD, { project: board.id, content: found.id })).addProjectV2ItemById?.item?.id) throw new BoardFault('bad-answer')
    // A board workflow may already have changed the new card.
    seen = await read()
    if (held(seen)) return
    if (!seen.card) throw new BoardFault('card-missing')
  }
  await write(seen)
  if (added) await gh.wait(deps.addedCardSettleMs ?? ADDED_CARD_SETTLE_MS)
  seen = await read()
  if (seen.card && seen.card.column !== record.wanted) {
    if (held(seen)) return
    await write(seen)
    seen = await read()
  }
  record.read = seen.card?.column ?? null
  record.reason = !seen.card ? 'card-missing' : seen.card.column === record.wanted ? null : 'mismatch'
}

// The assignment and the column of one row, each failing on its own.
async function perform(gh, { move, repo, issue, config, row, deps }) {
  const { assignment, column } = row
  let me
  const account = async () => (me ??= gh.denied ?? await readAccount(gh))
  const attempt = async (record, work) => {
    try { await work() } catch (error) { record.reason = error instanceof BoardFault ? error.reason : 'gh-failed' }
  }
  if (move === 'started') await attempt(assignment, () => assign(gh, { repo, issue, record: assignment, account }))
  if (!config.project) column.reason = 'no-board'
  else if (column.wanted === null) column.reason = 'no-column'
  else await attempt(column, () => moveCard(gh, { move, repo, issue, config, record: column, deps }))
  if (column.reason === 'no-project-scope' || assignment.reason === 'no-project-scope') {
    try { row.account = await account() } catch { row.account = null }
  }
}

// The lane's own repository is the one its project directory names, never a PR URL or the board's owner.
function repoOf(projectDir) {
  if (typeof projectDir !== 'string' || basename(dirname(dirname(projectDir))) !== 'github.com') return null
  return `${basename(dirname(projectDir))}/${basename(projectDir)}`
}

export function boardIssue(spec, move) {
  const closes = spec?.closes?.[0]
  if (Number.isSafeInteger(closes) && closes > 0) return closes
  if (move !== 'started') return null
  const source = Number(ISSUE_SOURCE.exec(spec?.source ?? '')?.[1])
  return Number.isSafeInteger(source) && source > 0 ? source : null
}

const failed = (field) => BOARD_FAILURES.includes(field?.reason)
export const boardFailed = (row) => failed(row?.assignment) || failed(row?.column)

export function boardLine(row) {
  const warning = boardFailed(row)
  const parts = [['assignee', row.assignment], ['column', row.column]].flatMap(([label, field]) => {
    if (!field || field.reason === 'not-this-move' || field.reason === 'no-board') return []
    const read = Array.isArray(field.read) ? field.read.join(', ') || 'nobody' : field.read ?? 'nothing'
    if (field.reason === null) return [`${label} ${read}`]
    if (field.reason === 'mismatch') return [`${label}: wanted ${field.wanted}, GitHub shows ${read}`]
    if (field.reason === 'no-project-scope') return [`${label}: account ${row.account ?? '(unmeasured)'} has no project permission; run ${SCOPE_COMMAND}`]
    return [failed(field) ? `${label}: ${field.reason}${field.wanted ? ` (wanted ${field.wanted})` : ''}` : `${label} not changed (${field.reason})`]
  })
  return terminalLine(`board: ${warning ? 'warning: ' : ''}issue #${row.issue}${warning ? ` ${row.move}` : ''}: ${parts.join('; ')}`)
}

// One move. Returns the row it recorded, or null when this project or event has nothing to do.
export async function moveBoard(move, spec, { log, deps = {} } = {}) {
  // The 20 seconds run from here, so a slow board file spends them too.
  const now = deps.now ?? (() => performance.now())
  const entered = now()
  const say = (line) => { try { guardStdout(); log?.(line) } catch { /* Printing is best-effort. */ } }
  try {
    const repo = repoOf(spec?.projectDir), issue = boardIssue(spec, move)
    if (!repo || !issue) return null
    let config = null
    try {
      const source = (deps.readConfig ?? readBoardFile)(join(spec.projectDir, BOARD_FILE))
      if (source === null) return null
      config = parseBoard(source)
    } catch { /* recorded below as invalid-config */ }
    const wanted = config?.columns?.[move]
    if (config && move !== 'started' && wanted === undefined) return null
    const assignment = move === 'started'
      ? { wanted: config ? config.assignee ?? '@me' : null, read: null, reason: null }
      : { wanted: null, read: null, reason: 'not-this-move' }
    const column = { wanted: wanted ?? null, read: null, reason: null }
    const row = { at: (deps.at ?? Date.now)(), lane: spec.id, move, issue, assignment, column }
    if (!config) {
      column.reason = 'invalid-config'
      if (move === 'started') assignment.reason = 'invalid-config'
    } else {
      // The project directory exists, and GH_REPO makes any working directory do.
      const gh = ghClient({ cwd: spec.projectDir, repo, deps, budgetMs: (deps.moveBudgetMs ?? MOVE_BUDGET_MS) - (now() - entered) })
      try { await perform(gh, { move, repo, issue, config, row, deps }) } finally { gh.close() }
    }
    let unrecorded = false
    try { (deps.appendRow ?? appendRow)(join(spec.taskDir, BOARD_LOG), `${JSON.stringify(row)}\n`) } catch { unrecorded = true }
    const line = boardLine(row)
    say(!unrecorded ? line : `${line.startsWith('board: warning: ') ? line : line.replace('board: ', 'board: warning: ')}; cannot record the attempt in ${BOARD_LOG}`)
    return row
  } catch { return null }
}

// The warning `crew show` prints while the lane's latest attempt failed.
export function boardWarning(source) {
  // The latest attempt by the time it started, the later line on a tie: a slow one can be appended last.
  let latest
  for (const line of String(source ?? '').split('\n')) {
    const row = parseJson(line)
    if (object(row) && Number.isFinite(row.at) && object(row.assignment) && object(row.column) && !(row.at < latest?.at)) latest = row
  }
  return latest && boardFailed(latest) ? boardLine(latest) : null
}

// A lane's spec, pointed at where its task directory is now (an archive moves it).
export function laneSpec(taskDir) {
  try {
    const spec = JSON.parse(readRegularFile(join(taskDir, 'lean.json')))
    return object(spec) ? { ...spec, taskDir } : null
  } catch { return null }
}

// --- Setup: `crew onboard --boards` and `crew onboard --board <draft.json>`. ---

const FIELDS = `fields(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{... on ProjectV2SingleSelectField{name options{name}}}}`
const LINKED_QUERY = `query($owner:String!,$repo:String!,$after:String){repository(owner:$owner,name:$repo){projectsV2(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{id number title closed owner{... on Organization{login} ... on User{login}}}}}}`
const FIELDS_QUERY = `query($project:ID!,$after:String){node(id:$project){... on ProjectV2{${FIELDS}}}}`

// The signed-in account and whether its token may write boards. Only a token that lists scopes can be measured.
async function readAccess(gh) {
  const result = await gh.run(['-i', 'user'])
  if (result.status !== 'green') throw new BoardFault('gh-failed')
  const [head, ...rest] = String(result.stdout).split(/\r?\n\r?\n/)
  const user = parseJson(rest.join('\n\n'))
  if (!login(user?.login)) throw new BoardFault('bad-answer')
  const scopes = /^x-oauth-scopes:(.*)$/im.exec(head)?.[1]
  return { login: user.login, write: scopes === undefined ? 'unmeasured' : scopes.split(',').some((scope) => scope.trim() === 'project') ? 'yes' : 'no' }
}

async function allPages(read) {
  const all = []
  for await (const nodes of pages(read)) all.push(...nodes)
  return all
}

// Shows each linked board as its fields are read, and returns how many are linked. One board that cannot be
// read does not hide the next; the list then fails as incomplete.
async function linkedBoards(gh, repo, show, skip) {
  const [owner, name] = repo.split('/')
  const projects = await allPages(async (after) => (await gh.graphql(LINKED_QUERY, { owner, repo: name, after })).repository?.projectsV2)
  let missed
  for (const node of projects) {
    try {
      if (!node?.owner?.login) throw new BoardFault('bad-answer')
      const fields = await allPages(async (after) => (await gh.graphql(FIELDS_QUERY, { project: node.id, after })).node?.fields)
      show({ owner: node.owner.login, number: node.number, title: terminalLine(node.title), closed: node.closed === true,
        fields: fields.filter((field) => field?.name && Array.isArray(field.options)).map((field) => ({ name: field.name, options: field.options.map((option) => option.name) })) })
    } catch (error) {
      if (!(error instanceof BoardFault)) throw error
      missed = error
      skip(`board ${terminalLine(node?.owner?.login ?? '(unknown owner)')} #${node?.number} ${terminalLine(node?.title)}: cannot read its fields: ${error.reason}`)
      // Nothing more can be read without time or permission.
      if (error.reason === 'timeout' || error.reason === 'no-project-scope') break
    }
  }
  if (missed) throw missed
  return projects.length
}

// JSON that is safe on a terminal and parses back to the same names, so an operator can copy it into a draft.
const printable = (value, indent) => JSON.stringify(value, null, indent).replace(new RegExp(UNSAFE_SCRIPT_CHAR, 'gu'),
  (char) => char.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''))
const names = (list) => list.map((name) => printable(name)).join(' | ')

const describeBoard = (board) => [`board ${board.owner} #${board.number} ${board.title}${board.closed ? ' (closed)' : ''}`,
  ...board.fields.map((field) => `  ${printable(field.name)}: ${names(field.options)}`)]

function proposal(board) {
  const field = board.fields.find((entry) => entry.name.toLowerCase() === 'status')
  if (!field) return { assignee: '@me' }
  const columns = Object.fromEntries(Object.entries(PROPOSED).flatMap(([move, wanted]) => {
    const match = field.options.find((option) => option.toLowerCase() === wanted.toLowerCase())
    return match === undefined ? [] : [[move, match]]
  }))
  return { assignee: '@me', project: { owner: board.owner, number: board.number, field: field.name }, columns }
}

async function setup(projectDir, deps, work) {
  const repo = repoOf(projectDir)
  // A missing project directory cannot be a working directory.
  const gh = ghClient({ cwd: existsSync(projectDir) ? projectDir : process.cwd(), repo, deps, budgetMs: deps.moveBudgetMs ?? MOVE_BUDGET_MS })
  try { return await work(gh, repo) } finally { gh.close() }
}

const permission = (access, write) => {
  write(`account ${access.login}; board write permission: ${access.write}${access.write === 'no' ? ` (run ${SCOPE_COMMAND})` : ''}\n`)
}

// Reads only.
export function listBoards({ projectDir, write, deps = {} }) {
  return setup(projectDir, deps, async (gh, repo) => {
    try {
      const access = await readAccess(gh)
      permission(access, write)
      const proposed = (draft) => `proposed ${BOARD_FILE}:\n${printable(draft, 2)}\n`
      let open = 0
      const linked = await linkedBoards(gh, repo, (board) => {
        if (!board.closed) open++
        write(`${describeBoard(board).join('\n')}\n${board.closed ? '' : proposed(proposal(board))}`)
      }, (line) => write(`${line}\n`))
      if (!open) write(`${linked ? '' : `no board is linked to ${repo}\n`}${proposed({ assignee: '@me' })}`)
      return 0
    } catch (error) {
      if (!(error instanceof BoardFault)) throw error
      write(`cannot list every board of ${repo}: ${error.reason}${error.reason === 'no-project-scope' ? `; run ${SCOPE_COMMAND}` : ''}\n`)
      return 1
    }
  })
}

async function checkDraft(gh, repo, config, write) {
  const access = await readAccess(gh)
  permission(access, write)
  const assignee = config.assignee === undefined || config.assignee === '@me' ? access.login : config.assignee
  const assignable = await gh.run([`repos/${repo}/assignees/${assignee}`])
  if (assignable.status !== 'green') {
    throw new Error(/HTTP 404/.test(`${assignable.stderr}${assignable.stdout}`) ? `${assignee} cannot be assigned in ${repo}` : `cannot check that ${assignee} can be assigned in ${repo}`)
  }
  if (!config.project) return
  if (access.write === 'no') throw new Error(`account ${access.login} has no project permission; run ${SCOPE_COMMAND}`)
  const { owner, number } = config.project, field = config.project.field ?? 'Status'
  let board
  try { board = (await gh.graphql(BOARD_QUERY, { owner, number, field })).repositoryOwner?.projectV2 } catch (error) {
    if (error.reason !== 'board-missing') throw error
  }
  const option = (name) => board?.field?.options?.some((entry) => entry?.name === name)
  if (board?.field?.id && Object.values(config.columns).every(option)) return
  const lines = []
  const linked = await linkedBoards(gh, repo, (found) => lines.push(...describeBoard(found)), (line) => lines.push(line))
    .then(() => lines.join('\n') || 'no linked board', (error) => [...lines, `could not be listed in full (${error.reason})`].join('\n'))
  if (!board) throw new Error(`board ${owner} #${number} does not exist; linked boards:\n${linked}`)
  if (!board.field?.id) throw new Error(`board ${owner} #${number} has no single-select field ${printable(field)}; linked boards:\n${linked}`)
  const missing = Object.values(config.columns).filter((name) => !option(name))
  throw new Error(`field ${printable(field)} has no column ${names(missing)}; it has ${names(board.field.options.map((entry) => entry.name))}`)
}

// Checks the draft against GitHub, then replaces `board.json` in one step.
export function installBoard({ projectDir, draft, write, deps = {} }) {
  return setup(projectDir, deps, async (gh, repo) => {
    const target = join(projectDir, BOARD_FILE)
    try {
      const config = parseBoard(readFileSync(draft, 'utf8'))
      readBoardFile(target)
      await checkDraft(gh, repo, config, write)
      mkdirSync(projectDir, { recursive: true })
      const staged = join(projectDir, `.board-${randomUUID()}`)
      try {
        writeFileSync(staged, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
        renameSync(staged, target)
      } finally { rmSync(staged, { force: true }) }
      write(`wrote ${target}\n`)
      return 0
    } catch (error) {
      write(`refused: ${error instanceof BoardFault ? `${error.reason}${error.reason === 'no-project-scope' ? `; run ${SCOPE_COMMAND}` : ''}` : error.message}; nothing was written\n`)
      return 1
    }
  })
}
