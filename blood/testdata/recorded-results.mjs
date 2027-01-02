// The Node crew's answers, recorded under recorded/ from this lane's base. blood/README.md says how they
// were made, how to check them and how to change one.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Looks up one case of `recorded/<group>.json`; a case without a recording fails. */
export function recorded(group) {
  const all = JSON.parse(readFileSync(new URL(`./recorded/${group}.json`, import.meta.url), 'utf8'))
  return (key) => {
    assert.ok(Object.hasOwn(all, key), `no recorded ${group} case: ${key}`)
    return all[key]
  }
}

/**
 * Another lane's suite, as `node -e` source: takes slot 1 of the repository's suite lock by its file protocol
 * (`suite_lock.blood`), runs argv[2..] and writes `{status, suite_lock_wait_s, queued, released_by}` to argv[1]:
 * whether it had to wait, and the lane whose release gave it the turn. While it waits it keeps `<argv[1]>.queued`.
 */
export const SUITE_HOLDER = `const fs = await import('node:fs'), { execFileSync, spawnSync } = await import('node:child_process'), { hostname } = await import('node:os'), { resolve } = await import('node:path')
const [out, command, ...args] = process.argv.slice(1)
const dir = resolve(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim(), 'crew-suite-lock')
fs.mkdirSync(dir, { recursive: true })
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch {} }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const token = 'holder-' + process.pid, started = performance.now()
let path, queued = false, released_by = null
for (;;) {
  const last = Math.max(0, ...fs.readdirSync(dir).filter((name) => /^[1-9][0-9]*[.]json$/.test(name)).map((name) => parseInt(name, 10)))
  const held = last && read(dir + '/' + last + '.json')
  const released = held && read(dir + '/' + last + '.json.released')?.token === held.token
  if (!held || released || !alive(held.pid)) {
    path = dir + '/' + (last + 1) + '.json'
    try {
      fs.writeFileSync(path, JSON.stringify({ token, pid: process.pid, startedAt: Math.round(performance.timeOrigin), host: hostname(), lane: 'holder' }), { flag: 'wx' })
      if (released) released_by = held.lane
      break
    } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  queued = true
  fs.writeFileSync(out + '.queued', '')
  await new Promise((done) => setTimeout(done, 20))
}
const suite_lock_wait_s = (performance.now() - started) / 1000
const ran = spawnSync(command, args, { stdio: 'inherit' })
fs.writeFileSync(path + '.released', JSON.stringify({ token }), { flag: 'wx' })
fs.writeFileSync(out, JSON.stringify({ status: ran.status === 0 ? 'green' : 'red', suite_lock_wait_s, queued, released_by }))`

// Blood takes a folder for the crew home when it holds bin/crew.mjs, and these worlds need no Node
// launcher: theirs is the checkout's entries beside an empty one.
export function crewHome(dir, checkout) {
  mkdirSync(join(dir, 'bin'), { recursive: true })
  for (const name of readdirSync(checkout)) if (name !== 'bin') symlinkSync(join(checkout, name), join(dir, name))
  writeFileSync(join(dir, 'bin/crew.mjs'), '')
  return dir
}
