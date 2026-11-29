import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { failedAction } from './checks.mjs'

const exec = promisify(execFile)
const runCommand = async (file, args, options) => ({
  status: 0,
  ...await exec(file, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL', ...options }),
})

export function failedBaseRun({ status, conclusion }) {
  return status === 'completed' && failedAction(conclusion)
}

export async function readBaseCi(checkout, base, baseCommit, run = runCommand) {
  let repository = null
  const observation = { base, baseCommit }
  const unmeasured = (reason, runs = []) => ({ ...observation, repository, state: 'unmeasured', reason, runs })
  try {
    // Accept URL and scp-style remotes, but keep only the host and owner/repo.
    const remote = await run('git', ['-C', checkout, 'remote', 'get-url', 'origin'])
    const origin = remote.status === 0 ? String(remote.stdout).trim() : ''
    const url = new URL(origin.includes('://') ? origin : origin.replace(/^(?:[^@/:]+@)?([\w.-]+):(?=[^/])/, 'ssh://$1/'))
    const path = url.pathname.replace(/\/$/, '').replace(/\.git$/i, '')
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !/^[\w.-]+$/.test(url.hostname)
      || !/^\/[\w.-]+\/[\w.-]+$/.test(path)) return unmeasured('read-failed')
    repository = `${url.hostname}${path}`.toLowerCase()
    // GitHub caps filtered lists at 1,000. At the cap, completeness is unknown.
    const limit = 1000
    const result = await run('gh', ['run', 'list', '--repo', repository, '--commit', baseCommit,
      '--branch', base, '--event', 'push', '--all', '--limit', String(limit),
      '--json', 'workflowName,databaseId,attempt,status,conclusion,url,headSha'], { cwd: checkout, timeout: 30_000, killSignal: 'SIGKILL' })
    if (result.error || result.status !== 0) return unmeasured('read-failed')
    const rows = JSON.parse(result.stdout)
    if (!Array.isArray(rows) || rows.some((row) => row?.headSha !== baseCommit || typeof row.workflowName !== 'string'
      || !Number.isSafeInteger(row.databaseId) || row.databaseId < 1 || !Number.isSafeInteger(row.attempt) || row.attempt < 1
      || typeof row.status !== 'string' || !row.status.trim() || typeof row.conclusion !== 'string'
      || typeof row.url !== 'string' || row.url.toLowerCase() !== `https://${repository}/actions/runs/${row.databaseId}`)
      || new Set(rows.map((row) => row.databaseId)).size !== rows.length) return unmeasured('read-failed')
    const runs = rows.map(({ workflowName: workflow, databaseId: id, attempt, status, conclusion, url: link }) => ({ workflow, id, attempt, status, conclusion, link }))
    const measured = { ...observation, repository, runs }
    if (runs.some(failedBaseRun)) return { ...measured, state: 'red' }
    if (runs.length >= limit) return unmeasured('read-failed', runs)
    if (!runs.length) return unmeasured('no-runs')
    if (runs.some(({ status }) => status !== 'completed')) return { ...measured, state: 'running' }
    return runs.every(({ conclusion }) => ['success', 'skipped', 'neutral'].includes(conclusion))
      ? { ...measured, state: 'green' } : unmeasured('not-green', runs)
  } catch { return unmeasured('read-failed') }
}
