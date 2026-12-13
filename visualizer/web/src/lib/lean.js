// Pure presentation for lean lanes (ADR-052). Stage boundaries and checks carry timestamps;
// unrecorded values remain absent with their reason.
import { leanStatus } from './fleet.js'

const parts = (...values) => values.filter((value) => value != null && value !== '').map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' · ')
const progressDetail = (row) => parts(row.id, row.progressTurns != null ? `${row.progressTurns} progress turns` : null) || 'progress not recorded'

function stageEndDetail({ outcome }) {
  if (typeof outcome?.status === 'string' && outcome.status.trim()) return outcome.status
  if (typeof outcome?.code === 'number') return `exit ${outcome.code}`
  if (outcome?.halt) return parts(outcome.halt.status || 'stopped', outcome.halt.reason)
  if (outcome?.held) return parts('held', outcome.held.reason)
  if (outcome?.envelope) return typeof outcome.envelope.status === 'string' && outcome.envelope.status.trim() ? parts(outcome.envelope.role, outcome.envelope.status) : 'envelope records no status'
  if (outcome?.threw) return parts('threw', outcome.threw.message)
  return outcome == null ? 'outcome not recorded' : 'outcome records no status'
}

function prDetail(row) {
  let detail = row.pr?.url ?? (row.pr?.number != null ? `#${row.pr.number}` : 'pull request not recorded')
  if (row.actor === 'operator') detail += ' · recorded by operator · hand-finished'
  return detail
}

const namedDetails = new Map([
  ['scout_nudge', (row) => parts(row.role, row.scout_nudge?.reads != null ? `${row.scout_nudge.reads} reads` : null, row.scout_nudge?.directories != null ? `${row.scout_nudge.directories} directories` : null)],
  ['subagent_usage', (row) => parts(row.role, row.subagent_usage?.agent, row.subagent_usage?.outcome)],
])
const eventDetails = new Map([
  ['envelope', (row) => parts(row.role, row.parsed?.status, ...(Array.isArray(row.defects) ? row.defects : []), row.error?.message ?? row.error) || 'envelope details not recorded'],
  ['seat-turn', (row) => parts(row.role, row.model, row.seconds != null ? `${row.seconds}s` : null, row.tool_calls != null ? `${row.tool_calls} tool calls` : null, row.stop_reason, row.status, row.usage?.totalTokens != null ? `${row.usage.totalTokens} tokens` : row.unmeasured?.usage ?? 'usage not recorded')],
  ['builder-continue', progressDetail],
  ['lead-bound-refund', progressDetail],
  ['tier-raised', (row) => parts(row.from, row.to, row.reason) || 'tier change not recorded'],
  ['roster', (row) => parts(row.tier, ...Object.keys(row.seats ?? {})) || 'roster not recorded'],
  ['commit', (row) => parts(row.head) || 'head not recorded'],
  ['finish-ready', (row) => parts(row.status, row.head) || 'finish details not recorded'],
  ['finish-decision', (row) => parts(row.choice) || 'choice not recorded'],
  ['memory-empty', (row) => parts(row.role, row.reason) || 'memory reason not recorded'],
  ['lane-overlap-decision', (row) => parts(row.choice, Array.isArray(row.mergeOrder) && row.mergeOrder.length ? `merge order: ${row.mergeOrder.join(' → ')}` : row.choice === 'accept' ? 'merge order not recorded' : null) || 'overlap decision not recorded'],
  ['pre-check-base-move', (row) => parts(row.from && `from ${row.from}`, row.onto && `onto ${row.onto}`, row.review && `review: ${row.review}`, typeof row.counted === 'boolean' ? (row.counted ? 'counted' : 'not counted') : null) || 'base move details not recorded'],
  ['recheck-scope', (row) => parts(row.scope && `scope: ${row.scope}`, row.review && `review: ${row.review}`, row.suite && `suite: ${row.suite}`, row.reason) || 'recheck scope not recorded'],
  ['review-reused', (row) => parts(row.role, row.tree && `tree: ${row.tree}`, row.verdict) || 'reused review details not recorded'],
  ['lead-rulings', (row) => Array.isArray(row.rulings) && !row.rulings.length ? 'rulings cleared' : parts(...(Array.isArray(row.rulings) ? row.rulings.map((ruling) => parts(ruling?.id, ruling?.summary)) : [])) || 'lead rulings not recorded'],
  ['worktree-setup', (row) => parts(row.command, row.status, row.reason) || 'worktree setup details not recorded'],
  ['loop-result', (row) => parts(row.status, row.reason) || 'loop result not recorded'],
  ['run-end-command', (row) => parts(row.ending, row.status, row.reason, Number.isFinite(row.code) ? `exit ${row.code}` : null, row.signal, typeof row.timedOut === 'boolean' ? (row.timedOut ? 'timed out' : 'did not time out') : null) || 'run-end command outcome not recorded'],
  ['finish-uncommit', (row) => parts(row.head && `head: ${row.head}`, row.onto && `onto ${row.onto}`, row.committed && `committed: ${row.committed}`) || 'uncommit details not recorded'],
  ['check', (row) => row.check === 'base-ci' ? `base-ci: ${parts(row.state ?? 'Outcome not recorded', row.reason)}` : `${row.check ?? 'check'}: ${leanCheckStatus(row).label}`],
  ['stage-end', stageEndDetail],
  ['verdict', (row) => parts(row.status, row.verdict, row.reason, row.observation) || 'verdict fields not recorded'],
  ['pr', prDetail],
])

// Journal rows → recorded-order lines. No time is read or invented.
function journalLines(rows = []) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const stage = row.stage ?? '—'
    const named = !row.event ? Object.keys(row).find((key) => key.startsWith('advisor_') || namedDetails.has(key)) : null
    const event = row.event ?? named ?? 'unknown'
    const detail = named ? namedDetails.get(named)?.(row) ?? row.role ?? '' : eventDetails.get(event)?.(row) ?? ''
    return { index: row.index, event, stage, detail }
  })
}

export function leanLatestStage(run = {}) {
  return run.open_stages?.length ? run.open_stages.join(' · ') : run.latest_stage ?? null
}

export function leanView(run = {}, journal = null) {
  const stage = leanLatestStage(run)
  return {
    lane: run.goal ?? null, status: leanStatus(run), stage,
    stageReason: stage ? null : 'no stage recorded',
    seats: Array.isArray(run.seats) ? run.seats : [],
    lines: journalLines(journal?.rows),
    pr: run.pr ?? null,
    pending: Object.entries(run.pending ?? {}).map(([field, reason]) => ({ field, reason })),
  }
}

const displayName = value => typeof value === 'string' && value ? value.replaceAll(/[_-]/g, ' ') : 'Not recorded'
export function leanStageStatus(value) {
  if (value==='green') return {label:'Checks passed',tone:'ok'}
  if (value==='red') return {label:'Checks failed',tone:'fail'}
  if (value==='done') return {label:'Stage ended',tone:'ok'}
  if (['ok','pass','passed','done','completed','success','reviewed'].includes(value)) return { label: displayName(value), tone:'ok' }
  if (['failed','fail','error'].includes(value)) return { label:displayName(value),tone:'fail' }
  if (['stopped','blocked','escalated','changes-needed'].includes(value)) return {label:displayName(value),tone:'attention'}
  if (value==='escalate') return {label:'Escalated',tone:'attention'}
  if (value==='bounce') return {label:'Bounced',tone:'attention'}
  if (value==='accept') return {label:'Accepted',tone:'ok'}
  if (value==='held') return {label:'Held',tone:'attention'}
  if (value==='insufficient') return {label:'Insufficient',tone:'attention'}
  if (value==='unmeasured') return {label:'Unmeasured',tone:'quiet'}
  if (value==='unknown') return {label:'Outcome unknown',tone:'quiet'}
  if (value==='running') return {label:'No stage-end record',tone:'quiet'}
  if (value==='skipped') return {label:'Skipped',tone:'quiet'}
  return {label:value ? displayName(value) : 'Outcome not recorded',tone:'quiet'}
}
const ciStops = Object.freeze({
  'ci-red': 'Required CI checks failed',
  'ci-base-red': 'CI stopped: main fails the same check',
  'ci-timeout': 'CI timed out',
  'ci-unmeasured': 'CI could not be verified',
  'ci-no-required-checks': 'No required CI checks reported',
  'red-after-environment-rerun': 'CI still failed after rerunning failed jobs',
})

export function leanCiLabel(ci) {
  if (ci?.state === 'waiting') return 'Waiting on CI'
  if (ci?.state === 'repair') return `Repairing CI failure, round ${ci.repair_round} of ${ci.max_repairs}`
  if (ci?.state === 'green') return 'CI green'
  if (ci?.state === 'red') return 'CI checks failed'
  return Object.hasOwn(ciStops, ci?.state) ? ciStops[ci.state] : null
}

export function leanCiCounts(checks) {
  if (!checks?.length) return null
  const count = (bucket) => checks.filter((check) => check.bucket === bucket).length
  return `${count('pass')} passed · ${count('pending')} pending · ${count('fail')} failed`
}

export function leanCiPresentation(run) {
  const ci = run.ci
  if (!run.running || !ci) return null
  // A repair still carries the failed checks that triggered it.
  if (ci.state === 'repair') {
    const headline = 'repairing CI'
    const detail = `round ${ci.repair_round ?? 'not recorded'} of ${ci.max_repairs ?? 'not recorded'}`
    return { headline, detail, label: `${headline} · ${detail}`, tone: 'busy' }
  }
  const checks = Array.isArray(ci.checks) ? ci.checks : null
  const failed = checks?.find((check) => check.bucket === 'fail')
  if (failed) {
    const name = typeof failed.name === 'string' ? failed.name.trim() : ''
    const href = leanHttpUrl(failed.link)
    return { label: `CI failed: ${name || 'check name not recorded'}`, tone: 'fail', failed: { name, href } }
  }
  if (ci.state === 'waiting') {
    const total = checks?.length
    const passed = checks?.filter((check) => check.bucket === 'pass').length
    const absent = total === 0 ? 'no required checks reported yet' : 'checks not yet measured'
    const headline = 'waiting on CI'
    const detail = total ? `${passed} of ${total} passed` : absent
    return {
      headline,
      detail,
      label: `${headline} · ${detail}`,
      compact: `Waiting on CI · ${total ? `${passed}/${total}` : absent}`,
      tone: 'waiting',
    }
  }
  const label = leanCiLabel(ci)
  return label ? { label, tone: ci.state === 'green' ? 'ok' : ci.state === 'red' ? 'fail' : 'quiet' } : null
}

export function leanOutcome(run = {}) {
  const ci = run.ci, headline = leanCiLabel(ci)
  if (run.status === 'stopped' && ci && ci.state === run.reason && Object.hasOwn(ciStops, ci.state)) {
    const budget = ci.state === 'ci-timeout' && ci.timeout_ms != null ? `The wait budget was ${ci.timeout_ms / 1000} seconds of awake time. ` : ''
    return { headline, next: `${budget}The PR stays open and crew finish refuses it. Fix the branch by hand, then run crew closeout after merge.`, tone: 'attention', icon: 'pause' }
  }
  if (run.running && headline) {
    const next = ci.state !== 'waiting' ? null : leanCiCounts(ci.checks)
      ?? (ci.checks?.length === 0 ? 'No required checks reported yet.' : 'Required checks not yet measured.')
    return { headline, next, tone: ci.state === 'red' ? 'fail' : 'quiet', icon: 'info' }
  }
  if (run.status === 'done' && ci?.state === 'green') return { headline, next: 'Review the recorded pull request. Merge status is not recorded here.', tone: 'ok', icon: 'check' }
  if (run.status==='ready-for-operator') return {headline:'Ready for an operator decision',next:'Use crew finish <lane> to accept, return or abandon.',tone:'attention',icon:'alert'}
  if (run.status==='returned') return {headline:'Returned; no new run recorded',next:'Inspect the recorded decision before continuing.',tone:'attention',icon:'alert'}
  if (run.status==='abandoned') return {headline:'Task abandoned by an operator',next:'Inspect the recorded decision; the lane stays in Needs attention until it is archived.',tone:'attention',icon:'alert'}
  if (run.status==='done') return {headline:run.hand_finished?'Task finished by an operator':'Task finished',next:run.pr?'Review the recorded pull request and its checks. Merge status is not recorded here.':'Inspect the recorded stages and outputs before accepting the result.',tone:'ok',icon:'check'}
  if (run.status==='stopped') return {headline:'Task stopped',next:'Inspect the recorded reason and latest checks before deciding how to continue.',tone:'attention',icon:'pause'}
  if (run.status==='running' || run.status==='reviewed') return {headline:run.status==='reviewed'?'Review recorded; task still open':'No terminal outcome recorded',next:'Inspect the last recorded stage. This journal does not establish whether agents are still active.',tone:'quiet',icon:'info'}
  return {headline:'Outcome not recorded',next:'Refresh the journal or inspect the recorded sessions for more evidence.',tone:'quiet',icon:'info'}
}
export function leanHttpUrl(value) {
  try {const url=new URL(value);return ['https:','http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null}catch{return null}
}
export const leanPullRequestUrl = (pr) => leanHttpUrl(pr?.url)
export const leanLabel = (value) => value === 'ci' ? 'CI' : value === 'ci-repair' ? 'CI repair' : displayName(value)

const budget = (value) => Number.isSafeInteger(value) && value > 0

export function leanCheckStatus(check = {}) {
  const result=check.result
  if(result?.accepted===true){const state=leanStageStatus(result.result?.status);return {label:`Baseline accepted · ${state.label.toLowerCase()}`,tone:state.tone==='fail'?'attention':state.tone}}
  if(result?.accepted===false)return {label:'Baseline rejected',tone:'fail'}
  if (result?.status === 'green' && ['rerun', 'base-comparison'].includes(check.action)) return { label: 'Completed', tone: 'quiet' }
  const state = result?.status ? leanStageStatus(result.status)
    : Number.isFinite(result?.code) ? { label: `Exit code ${result.code} recorded`, tone: result.code === 0 ? 'quiet' : 'fail' }
      : { label: 'Outcome not recorded', tone: 'quiet' }
  const hasBudget = budget(check.timeoutMs)
  const timedOut = result?.status === 'unmeasured'
    && ((check.check === 'proof' && result.reason === 'proof-timeout') || (check.check === 'fast-check' && result.reason === 'timeout'))
  if (timedOut) state.label += ` · timed out${check.check === 'proof' && hasBudget ? ` (${check.timeoutMs} ms budget)` : ''}`
  if (check.check === 'proof' && budget(check.retryOfTimeoutMs)) {
    state.label += ` · retry after ${check.retryOfTimeoutMs} ms budget · ${hasBudget ? `new budget ${check.timeoutMs} ms` : 'new budget not recorded'}`
  }
  if (check.check === 'fast-check' && check.retry === true) state.label += ' · retry'
  return state
}
