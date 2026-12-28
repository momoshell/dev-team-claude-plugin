// What CI taught each project (#2933): the failed steps of red CI that a lane waited for, the operator's
// dismissals, and which steps to suggest as a local check. One small `ci-learning.json` in each project's
// record folder. No model, no raw log. `crew/ci-checks.mjs` accepts and dismisses.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimPidFile } from './run-died.mjs'
import { probeAlive } from './run-pid.mjs'

export const LEARNING_FILE = 'ci-learning.json'
const VERSION = 1
const SUGGEST_LANES = 2
// Past this many rows the history is compacted. No row a suggestion reads is dropped, so it can stay larger.
const KEPT = 200

// The project's identity is its record folder, `.../projects/github.com/<owner>/<repo>`.
export const projectName = (projectDir) => projectDir.split('/').slice(-2).join('/')
export const stepId = (project, { workflow, job, step }) => createHash('sha256').update(JSON.stringify([project, workflow, job, step])).digest('hex').slice(0, 16)

// An accepted step is its own `fastChecks` entry, so one write of `project.json` both installs and marks it.
export const checkScript = (id, at) => `ci-check-${id}-${at}.sh`
export const checkEntry = (script) => `bash {projectDir}/${script}`
export function acceptedSteps(fastChecks) {
  return new Map((Array.isArray(fastChecks) ? fastChecks : []).flatMap((entry) => {
    const match = /^bash \{projectDir\}\/ci-check-([0-9a-f]{16})-(\d+)\.sh$/.exec(entry)
    return match ? [[match[1], Number(match[2])]] : []
  }))
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const namesStep = ({ workflow, jobName, step }) => [workflow, jobName, step].every((name) => typeof name === 'string' && name !== '')

// Only a failure that listed failing tests is left out. One whose log was not read (`tests: null`) listed none.
const qualifies = ({ tests }) => tests !== true

// Drops the oldest rows no suggestion reads. The latest qualifying row of each step and lane stays, so the lane
// count, the count since a decision and the step's latest command and time do not change.
function compact(observations) {
  let excess = observations.length - KEPT
  if (excess <= 0) return observations
  const lanes = new Set(), steps = new Set()
  const marked = observations.toReversed().map((seen) => {
    if (!namesStep(seen) || !qualifies(seen)) return { seen }
    const step = JSON.stringify([seen.workflow, seen.jobName, seen.step]), lane = JSON.stringify([step, seen.lane])
    const needed = !lanes.has(lane), latest = !steps.has(step)
    lanes.add(lane)
    steps.add(step)
    return { seen, needed, latest }
  }).reverse()
  return marked.flatMap(({ seen, needed, latest }) => {
    if (!needed) return excess-- > 0 ? [] : [seen]
    // Only a step's latest command is read.
    return [latest || seen.command === null ? seen : { ...seen, command: null, commandReason: 'compacted' }]
  })
}

// Null when the file is not there. A link or other non-file is refused, never followed.
export function readRecordText(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return null
  if (!entry.isFile()) throw new Error(`${path} is not a regular file`)
  return readFileSync(path, 'utf8')
}

export function readLearning(projectDir) {
  const path = join(projectDir, LEARNING_FILE)
  const text = readRecordText(path)
  if (text === null) return { version: VERSION, observations: [], dismissed: {} }
  let value = null
  try { value = JSON.parse(text) } catch {}
  if (value?.version !== VERSION || !Array.isArray(value.observations) || !value.observations.every(isObject)
    || !isObject(value.dismissed)) throw new Error(`${path} is not a version ${VERSION} learning file`)
  return value
}

// Read, change and replace under a PID-owned claim that does not wait: a lane never queues behind another.
export function withClaim(projectDir, work) {
  const held = (path) => new Error(`${path} is held by another writer`)
  const claim = claimPidFile({ readFileSync, writeFileSync, rmSync, alive: probeAlive }, projectDir, 'ci-learning', held, (error) => error)
  try { return work() } finally { rmSync(claim, { force: true }) }
}

export function replaceFile(dir, name, content, mode = 0o600) {
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, content, { flag: 'wx', mode })
    renameSync(temp, join(dir, name))
  } finally { rmSync(temp, { force: true }) }
}

export function updateLearning(projectDir, change) {
  withClaim(projectDir, () => {
    const record = readLearning(projectDir)
    change(record)
    replaceFile(projectDir, LEARNING_FILE, `${JSON.stringify(record)}\n`)
  })
}

// Returns why nothing was written, or null. Never throws: learning must not touch the lane.
export function recordCiFailures(projectDir, observations) {
  if (!observations.length) return null
  try {
    updateLearning(projectDir, (record) => {
      // A job is recorded once for a lane. A check with no job is told apart by its name, workflow, head, times and link.
      const key = ({ lane, job, jobName, workflow, head, startedAt, completedAt, link }) => JSON.stringify(job ? [lane, job] : [lane, jobName, workflow, head, startedAt, completedAt, link])
      const seen = new Set(record.observations.map(key))
      record.observations = compact([...record.observations, ...observations.filter((row) => !seen.has(key(row)))])
    })
    return null
  } catch (error) { return `CI learning was not recorded: ${error.message}`.slice(0, 500) }
}

// One row for each recorded step. A failure that listed failing tests never counts.
export function learnedSteps(project, record, fastChecks) {
  const accepted = acceptedSteps(fastChecks)
  const steps = new Map()
  for (const seen of record.observations) {
    if (!namesStep(seen)) continue
    const { workflow, jobName, step } = seen
    const identity = { workflow, job: jobName, step }
    const id = stepId(project, identity)
    if (!steps.has(id)) steps.set(id, { id, ...identity, qualifying: [] })
    if (qualifies(seen)) steps.get(id).qualifying.push(seen)
  }
  return [...steps.values()].map(({ qualifying, ...row }) => {
    const latest = qualifying.at(-1)
    const decision = accepted.has(row.id) ? 'accepted' : Object.hasOwn(record.dismissed, row.id) ? 'dismissed' : null
    const decided = accepted.get(row.id) ?? record.dismissed[row.id]
    const lanes = (rows) => new Set(rows.map(({ lane }) => lane)).size
    return {
      ...row, decision, lanes: lanes(qualifying),
      since: decision ? lanes(qualifying.filter(({ at }) => at > decided)) : null,
      suggested: decision === null && lanes(qualifying) >= SUGGEST_LANES,
      // Lanes whose latest qualifying failure has no answer to the test question.
      testsUnknown: [...new Map(qualifying.map(({ lane, tests }) => [lane, tests])).values()].filter((tests) => tests === null).length,
      seconds: latest?.seconds ?? null, secondsReason: latest ? latest.secondsReason ?? null : 'no-qualifying-failure',
      command: latest?.command ?? null, commandReason: latest ? latest.commandReason ?? null : 'no-qualifying-failure',
    }
  })
}

// What `crew inbox` shows: the pending suggestions of this machine's `suiteGate: ci` projects. Reads local
// files only. A project that cannot be read is named with its reason.
export function suggestions(root) {
  const cards = []
  const base = join(root, 'projects', 'github.com')
  const folders = (path) => {
    try { return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort() } catch (error) {
      if (error.code !== 'ENOENT') cards.push({ project: path, error: error.code ?? error.message })
      return []
    }
  }
  for (const owner of folders(base)) for (const repo of folders(join(base, owner))) {
    const project = `${owner}/${repo}`, dir = join(base, owner, repo)
    try {
      if (!lstatSync(join(dir, LEARNING_FILE), { throwIfNoEntry: false })) continue
      const settings = JSON.parse(readRecordText(join(dir, 'project.json')) ?? 'null')
      if (settings?.suiteGate !== 'ci') continue
      for (const { id, workflow, job, step, lanes, testsUnknown, seconds, command, commandReason, suggested } of learnedSteps(project, readLearning(dir), settings.fastChecks)) {
        if (suggested) cards.push({ project, id, workflow, job, step, lanes, testsUnknown, seconds, command, commandReason })
      }
    } catch (error) { cards.push({ project, error: error.message }) }
  }
  return cards
}
