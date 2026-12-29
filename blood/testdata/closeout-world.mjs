// Runs Node's and Blood's `crew closeout` on equal synthetic lanes and compares stdout, stderr, exit code, files,
// refs and journal rows:
//   node closeout-world.mjs <crew binary, or - to build one> <empty folder> [case]
// A case is numbered by its place in crew/closeout.test.mjs; without one, every case runs.
// Every lane, repository and process is made here; `gh` is a stand-in script on PATH.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

let [binary, scratchArg, only] = process.argv.slice(2)
// One build serves every case of one source tree.
if (binary === '-') {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const hash = createHash('sha256')
  for (const name of readdirSync(root).filter((name) => name.endsWith('.blood')).sort()) hash.update(name).update(readFileSync(join(root, name)))
  binary = join(tmpdir(), `crew-closeout-${hash.digest('hex').slice(0, 24)}`)
  if (!existsSync(binary)) {
    const made = `${binary}.${process.pid}`
    execFileSync(process.env.BLOOD_BIN ?? 'blood', ['build', 'crew.main', '-o', made], { cwd: root, env: { ...process.env, PATH: `${process.env.PATH}:${process.env.HOME}/.blood/bin` }, stdio: 'ignore' })
    renameSync(made, binary)
  }
}
mkdirSync(scratchArg, { recursive: true })
const scratch = realpathSync(scratchArg)
const crew = resolve(dirname(fileURLToPath(import.meta.url)), '../../bin/crew.mjs')
const home = join(scratch, 'home'), lane = 'one'
const checkout = join(home, 'checkout'), tree = join(home, `dt-${lane}`)
const laneDir = join(home, '.crew', `dt-${lane}`), task = join(laneDir, lane, 'task')
const archive = join(home, '.crew-journal-archive')
const url = 'https://github.com/o/r/pull/7'
const env = {
  HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CREW_NO_NODE: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_AUTHOR_DATE: '2026-12-29T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-29T00:00:00Z',
}
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const rows = (...list) => write(join(task, 'journal.jsonl'), list.map((row) => `${JSON.stringify(row)}\n`).join(''))
const pr = { event: 'pr', lane, at: 1, pr: { number: 7, url } }
const done = { event: 'verdict', lane, at: 2, status: 'done' }
const stopped = { event: 'verdict', lane, at: 2, status: 'stopped', reason: 'x' }
const gh = (view, code = 0) => { write(join(home, 'gh.out'), typeof view === 'string' ? view : JSON.stringify(view)); write(join(home, 'gh.code'), String(code)) }
const head = () => git(checkout, 'rev-parse', `refs/heads/${lane}`)
const deadPid = spawnSync('true').pid
// macOS proves this process by its start time.
const selfStarted = Math.floor(Date.now() - process.uptime() * 1000)
const owned = []

function build() {
  if (existsSync(join(home, '.crew'))) chmodSync(join(home, '.crew'), 0o755)
  rmSync(home, { recursive: true, force: true })
  write(join(home, 'bin/gh'), `#!/bin/sh\necho "$*" >> '${home}/gh.log'\ncat '${home}/gh.out'\nexit $(cat '${home}/gh.code')\n`)
  chmodSync(join(home, 'bin/gh'), 0o755)
  mkdirSync(checkout, { recursive: true })
  git(checkout, 'init', '-q', '-b', 'main')
  git(checkout, 'remote', 'add', 'origin', 'https://github.com/O/R.git')
  write(join(checkout, 'a.txt'), 'a\n')
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'one')
  write(join(checkout, '.git/info/exclude'), 'ignored*\n')
  git(checkout, 'worktree', 'add', '-q', '-b', lane, tree)
  write(join(tree, 'b.txt'), 'b\n'); git(tree, 'add', '.'); git(tree, 'commit', '-qm', 'two')
  git(checkout, 'update-ref', `refs/remotes/origin/${lane}`, head())
  write(join(task, 'lean.json'), JSON.stringify({ id: lane, cwd: tree, branch: lane, base: 'main', tier: 'build' }))
  write(join(laneDir, lane, 'crew.json'), JSON.stringify({ members: { builder: {} } }))
  rows(pr, done)
  gh({ state: 'MERGED', headRefOid: head() })
}

function files(dir, at = '') {
  if (!existsSync(join(dir, at)) || !statSync(join(dir, at)).isDirectory()) return []
  return readdirSync(join(dir, at), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const path = join(at, entry.name)
    if (entry.isDirectory()) return [`${path}/`, ...files(dir, path)]
    return [entry.isFile() ? `${path}: ${readFileSync(join(dir, path), 'utf8')}` : `${path} (special)`]
  })
}

const quiet = (cwd, ...args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' }).stdout ?? ''

function observe(result) {
  const state = {
    code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
    live: files(join(home, '.crew')), archive: files(archive), tree: files(tree).filter((name) => !name.startsWith('.git:')),
    refs: quiet(checkout, 'for-each-ref', '--format=%(refname) %(objectname)'),
    worktrees: quiet(checkout, 'worktree', 'list', '--porcelain'),
    gh: existsSync(join(home, 'gh.log')) ? readFileSync(join(home, 'gh.log'), 'utf8') : '',
  }
  let text = JSON.stringify(state, null, 1)
  // A checkpoint commit carries a random token: check what it holds, then name it.
  const saved = [...new Set([...result.stdout.matchAll(/^checkpoint ([0-9a-f]{40}):/gm)].map((match) => match[1]))]
  const contents = saved.map((oid) => [quiet(checkout, 'rev-parse', `${oid}^{tree}`), quiet(checkout, 'rev-parse', `${oid}^`)])
  saved.forEach((oid, index) => { text = text.replaceAll(oid, `<checkpoint ${index}>`) })
  return { ...JSON.parse(text.replace(/(\\*"(?:at|unattributedMs)\\*": ?)\d{6,}/g, '$1<now>').replace(/(PID|pgid) \d+/g, '$1 <n>')), contents }
}

// `setup` returns, when it starts processes, a function that reports what became of them.
function compare(name, setup = () => {}, args = [lane], expect = null) {
  const seen = [[process.execPath, [crew, 'closeout']], [binary, ['closeout']]].map(([program, first]) => {
    build()
    const after = setup()
    const result = spawnSync(program, [...first, ...args], { cwd: scratch, env, encoding: 'utf8', timeout: 30000 })
    const processes = typeof after === 'function' ? after() : undefined
    return { ...observe(result), processes }
  })
  assert.deepEqual(seen[1], seen[0], name)
  if (expect) assert.match(`${seen[0].code} ${seen[0].stdout}${seen[0].stderr}`, expect, name)
  return seen[0]
}

const discard = [lane, '--discard']
const closed = () => gh({ state: 'CLOSED' })
const journal = (...list) => () => rows(...list)
const note = (name, text) => write(join(task, name), text)
const gone = () => rmSync(tree, { recursive: true })
const unpush = () => git(checkout, 'update-ref', '-d', `refs/remotes/origin/${lane}`)
const earlier = (...names) => () => names.forEach((name) => write(join(archive, name, 'kept'), name))
const then = (...steps) => () => { let after; for (const step of steps) { const made = step(); if (typeof made === 'function') after = made } return after }
// A `git` that fails one probe and passes everything else on.
const brokenGit = (pattern, status = 128) => () => {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  write(join(home, 'bin/git'), `#!/bin/sh\ncase "$*" in ${pattern}) echo 'bad config' >&2; exit ${status};; esac\nexec '${real}' "$@"\n`)
  chmodSync(join(home, 'bin/git'), 0o755)
}
// Deleting the branch leaves the live folder read-only, so only the move that follows fails.
const lockedLate = () => {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  write(join(home, 'bin/git'), `#!/bin/sh\n'${real}' "$@"\ncode=$?\ncase "$*" in *"branch -D"*) chmod 555 '${home}/.crew';; esac\nexit $code\n`)
  chmodSync(join(home, 'bin/git'), 0o755)
}
const sibling = (name, origin) => () => {
  mkdirSync(join(home, name)); git(join(home, name), 'init', '-q', '-b', 'main')
  if (origin) git(join(home, name), 'remote', 'add', 'origin', origin)
}

// The seat cases observe a process, so they run on Linux only.
function seated(setup, expect, alive, args = [lane]) {
  if (process.platform !== 'linux') return
  assert.equal(compare('seat', setup, args, expect).processes, alive)
}

const locator = (change = {}) => ({ event: 'start-locator', lane, worktree: tree, commonDir: join(checkout, '.git'), base: 'main', pid: deadPid, startedAt: 1, at: 1, ...change })
const bare = () => { rmSync(join(task, 'lean.json')); rmSync(join(laneDir, lane, 'crew.json')) }
const orphaned = () => { git(checkout, 'worktree', 'remove', tree); git(checkout, 'branch', '-qD', lane) }

const review = (findings) => ({ event: 'verdict', status: 'reviewed', verdict: 'pass', findings })
const found = [{ id: 'a', severity: 'should-fix', location: 'a.txt:1', summary: 'one\u001b[31m' }, { id: 'b', severity: 'consider', location: 'b', summary: 'two' }]
const dirty = () => { rows(stopped); write(join(tree, 'new.txt'), 'n\n'); write(join(tree, 'b.txt'), 'changed\n') }
const refused = () => chmodSync(join(home, '.crew'), 0o555)

// Seats and processes this script starts, each reparented so that its exit is seen.
const alive = (pid) => { try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')) } catch { return false } }
const start = (command, args) => {
  const pid = Number(execFileSync('sh', ['-c', 'setsid "$0" "$@" >/dev/null 2>&1 & echo $!', command, ...args], { env, cwd: scratch, encoding: 'utf8' }))
  owned.push(pid)
  spawnSync('sleep', ['0.2'])
  return pid
}
const seat = (change = {}, argument, code = 'setInterval(() => {}, 1000)') => () => {
  const acp = join(laneDir, lane, 'seat-runtime/acp-seat-x/acp'), file = join(acp, 'builder/pgid')
  const pid = start(process.execPath, ['-e', code, argument ?? file])
  const at = Date.now()
  write(file, `${pid}\n`)
  write(join(acp, '.builder.active.json'), JSON.stringify({ evidence: { kind: 'pgid', file }, pid, phase: 'running', dir: dirname(file), owner: { pid: deadPid, startedAt: at }, startedAt: at, at, ...change }))
  return () => {
    const after = alive(pid)
    if (after) process.kill(pid, 'SIGKILL')
    // The marker differs between the two runs by its PID and times.
    for (const root of [laneDir, join(archive, `dt-${lane}`)]) rmSync(join(root, lane, 'seat-runtime'), { recursive: true, force: true })
    return after
  }
}
const cases = {
  1() {
    compare('malformed', () => note('journal.jsonl', '{\n'), [lane], /malformed row/)
    compare('scalar', () => note('journal.jsonl', '1\n'), discard, /non-object row/)
    compare('missing', () => rmSync(join(task, 'journal.jsonl')), [lane], /missing or resolves outside/)
    compare('special', () => { rmSync(join(task, 'journal.jsonl')); symlinkSync('/dev/null', join(task, 'journal.jsonl')) }, [lane], /not a contained regular file/)
  },
  2() { compare('reused claim', () => { rows(stopped, pr); closed(); note('finish-1.claim', `${process.pid} ${1000} linux=00000000-0000-0000-0000-000000000000:0\n`) }, discard, /^0 discarded/) },
  3() {
    compare('review stop', journal({ event: 'run-start' }, { event: 'stage-start', stage: 'suite' }, { event: 'stage-start', stage: 'review' }, { event: 'verdict', stage: 'review', status: 'stopped', reason: 'seat-unmeasured' }, { event: 'stage-end', stage: 'review' }, { event: 'stage-end', stage: 'suite' }), discard, /^0 discarded/)
    compare('advisor row', journal({ event: 'run-start' }, { event: 'verdict', stage: 'review', status: 'stopped' }, { at: 1, role: 'builder', advisor_usage: {} }), discard, /^0 discarded/)
  },
  4() { for (const state of ['CLOSED', 'OPEN', 'MERGED', undefined]) compare(`accepted ${state}`, () => { rows(stopped, { event: 'finish-ready' }, pr); gh({ state }) }, discard) },
  5() { compare('other tip', () => { gone(); gh({ state: 'MERGED', headRefOid: 'a'.repeat(40) }) }, [lane], /restore the worktree/) },
  6() { compare('absent', gone, [lane], /already absent; deleted branch/) },
  7() { compare('no checkout', () => { gone(); git(checkout, 'remote', 'set-url', 'origin', 'https://github.com/o/x.git') }, [lane], /no checkout of o\/r/) },
  8() { compare('origin-less sibling', then(sibling('aaa'), gone), [lane], /deleted branch/) },
  9() { compare('failed probe', then(sibling('aaa', 'git@github.com:o/r.git'), gone, brokenGit(`*"${checkout} remote"*`)), [lane], /could not check origin/) },
  10() {
    // The first run removes the worktree and branch and cannot move the lane; the second finishes, unless the
    // checkpoint ref cannot be looked up.
    const ref = `refs/crew/${lane}/checkpoint`
    const saved = () => note('checkpoint-repo.json', JSON.stringify({ commonDir: join(checkout, '.git') }))
    for (const [outcome, setup, between, expect] of [
      ['deleted', saved, () => git(checkout, 'update-ref', ref, 'HEAD'), /checkpoint ref deleted/],
      ['none', saved, () => {}, /checkpoint ref none/],
      ['not checked', () => {}, () => {}, /checkpoint ref not checked/],
      ['lookup failed', saved, brokenGit(`*"rev-parse --verify --quiet ${ref}"*`, 1), /could not check checkpoint ref/],
    ]) {
      const [node, blood] = [[process.execPath, [crew, 'closeout']], [binary, ['closeout']]].map(([program, first]) => {
        build(); setup(); lockedLate()
        const one = spawnSync(program, [...first, lane], { cwd: scratch, env, encoding: 'utf8' })
        chmodSync(join(home, '.crew'), 0o755)
        between()
        const two = spawnSync(program, [...first, lane], { cwd: scratch, env, encoding: 'utf8' })
        return [one.status, one.stderr, two.status, two.stdout, two.stderr, quiet(checkout, 'for-each-ref', '--format=%(refname)'), files(archive), files(join(home, '.crew'))]
      })
      assert.deepEqual(blood, node, outcome)
      assert.match(node[1], /could not move/, outcome)
      assert.match(node[3] + node[4], expect, outcome)
    }
    compare('absent, open', () => { git(checkout, 'worktree', 'remove', tree); gh({ state: 'OPEN' }) }, [lane], /is not merged/)
  },
  11() {
    for (const pid of [null, deadPid, process.pid]) compare(`no journal ${pid}`, () => { rmSync(join(task, 'journal.jsonl')); rmSync(join(task, 'lean.json')); if (pid) note('run.pid', `${pid}\n`) }, discard)
  },
  12() {
    const row = { event: 'check', check: 'base-ci', lane, at: 1, base: 'main', baseCommit: 'a'.repeat(40), repository: 'github.com/o/r', state: 'unmeasured', reason: 'no-runs', runs: [] }
    for (const pid of [null, deadPid, process.pid]) compare(`base-ci ${pid}`, () => { rows(row); if (pid) note('run.pid', `${pid}\n`) }, discard)
  },
  13() {
    compare('no locator', () => { bare(); rows({ event: 'worktree-setup' }) }, discard, /remove '<lane-worktree>'/)
    compare('orphan', () => { bare(); rows(locator()); orphaned() }, discard, /already absent/)
    compare('starter alive', () => { bare(); rows(locator({ pid: process.pid, startedAt: selfStarted })); orphaned() }, discard, /may still be starting/)
    compare('pending', () => { bare(); rows(locator()); orphaned(); note('launch.pending', '') }, discard)
    compare('registered', () => { bare(); rows(locator()); git(checkout, 'update-ref', `refs/remotes/origin/${lane}`, head()) }, discard, /^0 discarded/)
    compare('branch only', () => { bare(); rows(locator()); git(checkout, 'worktree', 'remove', tree) }, discard)
  },
  14() { compare('unpushed', () => { rows(stopped); unpush() }, discard, /neither a remote-tracking ref/) },
  15() { compare('plan stop', journal({ event: 'stage-start', stage: 'plan' }, { event: 'verdict', stage: 'plan', status: 'stopped', reason: 'x' }), discard, /^0 discarded/) },
  16() {
    compare('finish record', journal(stopped, { event: 'finish-ready' }), discard, /use crew finish one --abandon/)
    compare('abandoned', journal(stopped, { event: 'finish-ready' }, { event: 'finish-decision', choice: 'abandon' }), discard, /^0 discarded/)
  },
  17() { compare('dead finish, abandoned', () => { rows(stopped, { event: 'finish-ready' }, { event: 'stage-start', stage: 'finish' }, { event: 'finish-decision', choice: 'abandon' }); note('run.pid', `${deadPid}\n`) }, discard) },
  18() {
    for (const content of [`${process.pid}\n`, 'invalid']) compare(`run.pid ${content}`, () => note('run.pid', content), [lane], /is not stopped/)
    for (const file of ['finish-3.claim', 'finish-3.reclaim']) compare(file, () => { rows(stopped, pr); closed(); note(file, `${process.pid}\n`) }, discard)
    compare('unreadable claim', () => note('finish-9.claim', 'junk'), [lane], /is not stopped/)
    compare('stale claim', () => note('finish-9.claim', `${deadPid}\n`), [lane], /^0 closed out/)
    compare('open run', journal(pr, { event: 'stage-start', stage: 'build' }), [lane], /open run/)
    compare('pending launch', () => note('launch.pending', ''), [lane], /launch\.pending remains/)
  },
  19() { for (const row of [stopped, done]) compare(`closed ${row.status}`, () => { rows(pr, row); closed() }, discard, /^0 discarded/) },
  20() { for (const state of ['OPEN', 'MERGED', 'UNKNOWN']) compare(`discard ${state}`, () => { rows(stopped, pr); gh({ state }) }, discard, /recorded a pull request/) },
  21() {
    compare('gh fails', () => { rows(stopped, pr); gh('', 1) }, discard, /gh pr view failed/)
    compare('gh garbage', () => { rows(stopped, pr); gh('{') }, discard, /unparseable/)
    compare('gh null', () => { rows(stopped, pr); gh('null') }, discard)
  },
  22() {
    compare('closed, finish record', () => { rows(stopped, { event: 'finish-ready' }, pr); closed() }, discard)
    compare('closed, running', () => { rows(pr, { event: 'stage-start', stage: 'build' }); closed() }, discard)
  },
  23() { compare('dead run', () => { rows({ event: 'stage-start', stage: 'build', at: 1 }); note('run.pid', `${deadPid}\n`) }, discard, /^0 discarded/) },
  24() { seated(then(journal(stopped), seat()), /stopped seat builder/, false, discard) },
  25() { seated(seat({}, 'elsewhere'), /not proven stopped/, true) },
  26() {
    compare('unreadable runtime', () => symlinkSync('/nowhere', join(laneDir, lane, 'seat-runtime')), [lane], /not proven/)
    compare('unreadable pgid', () => mkdirSync(join(laneDir, lane, 'seat-runtime/acp-seat-x/acp/builder/pgid'), { recursive: true }), [lane], /not proven/)
  },
  27() {
    seated(seat({ pid: deadPid }), /not proven stopped/, true)
    // One group named by two seats, one of them without a marker.
    seated(() => {
      const after = seat()(), acp = join(laneDir, lane, 'seat-runtime/acp-seat-x/acp')
      write(join(acp, 'planner/pgid'), readFileSync(join(acp, 'builder/pgid'), 'utf8'))
      return after
    }, /not proven stopped/, true)
    seated(seat({ evidence: { kind: 'pgid', file: '/other' } }), /not proven stopped/, true)
    seated(seat({ phase: 'reserved' }), /not proven stopped/, true)
  },
  28() {
    seated(seat(), /stopped seat builder/, false)
    seated(seat({}, undefined, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'), /stopped seat builder/, false)
    // A seat that started just before the clocks went back, as `ps` prints it in local time.
    env.TZ = 'Europe/Budapest'
    const at = Date.parse('2026-10-24T23:30:00Z')
    seated(then(() => {
      write(join(home, 'bin/ps'), `#!/bin/sh\necho "$5 $5 Sun Oct 25 01:30:00 2026 ${join(laneDir, lane, 'seat-runtime/acp-seat-x/acp/builder/pgid')}"\n`)
      chmodSync(join(home, 'bin/ps'), 0o755)
    }, seat({ startedAt: at, at, owner: { pid: deadPid, startedAt: at } })), /stopped seat builder/, false)
    env.TZ = 'UTC'
  },
  29() { seated(seat({ owner: { pid: process.pid, startedAt: 1 } }), /not proven stopped/, true) },
  30() {
    seated(seat({ startedAt: 1, at: 2, owner: { pid: deadPid, startedAt: 1 } }), /not proven stopped/, true)
    const later = Date.now() + 3600000
    seated(seat({ startedAt: later, at: later, owner: { pid: deadPid, startedAt: later } }), /not proven stopped/, true)
  },
  31() { compare('live pid', () => { rows(stopped); note('run.pid', `${process.pid}\n`) }, discard, /is not stopped/) },
  32() {
    compare('dirty', dirty, discard, /recover with git branch/)
    compare('dirty, no newline', () => { dirty(); note('journal.jsonl', JSON.stringify(stopped)) }, discard, /recover with git branch/)
    compare('files in a gitlink', () => { rows(stopped); git(tree, 'update-index', '--add', '--cacheinfo', `160000,${head()},sub`); write(join(tree, 'sub/inside'), 'x') }, discard, /cannot save files inside/)
    if (process.platform !== 'linux') return
    const processes = () => {
      const program = join(tree, 'ignored-sleep')
      copyFileSync(realpathSync('/bin/sleep'), program); chmodSync(program, 0o755)
      const inside = start(program, ['30'])
      // A program that ignores TERM, and one in a folder whose name only starts like the worktree's.
      const stubborn = join(tree, 'ignored-node'), beside = `${tree}-other/sleep`
      copyFileSync(process.execPath, stubborn); chmodSync(stubborn, 0o755)
      mkdirSync(dirname(beside)); copyFileSync(program, beside); chmodSync(beside, 0o755)
      const deaf = start(stubborn, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)']), other = start(beside, ['30'])
      const visitor = Number(execFileSync('sh', ['-c', 'cd "$0" && { setsid sleep 30 >/dev/null 2>&1 & echo $!; }', tree], { encoding: 'utf8' }))
      owned.push(visitor); spawnSync('sleep', ['0.2'])
      return () => {
        const after = [inside, visitor, deaf, other].map(alive)
        for (const pid of [visitor, other]) if (alive(pid)) process.kill(pid, 'SIGKILL')
        return after
      }
    }
    assert.deepEqual(compare('worktree processes', processes, [lane], /cwd only, left running/).processes, [false, true, false, true])
  },
  33() { compare('other worktree, discard', () => { rows(stopped); note('lean.json', JSON.stringify({ id: lane, cwd: checkout })) }, discard, /is not dt-one/) },
  34() { for (const args of [[], ['--discard'], [lane, '--force'], [lane, '--discard', 'x']]) compare(`usage ${args}`, undefined, args, /^2 usage: crew closeout/) },
  35() {
    compare('run-died', () => { rows({ event: 'stage-start', stage: 'build', at: 1 }); note('run.pid', `${deadPid}\n`) }, [lane], /run-died/)
    compare('unrecorded publication', journal({ event: 'stage-end', stage: 'publish', outcome: { status: 'green', pr: { url, number: 7 } } }), discard, /did not record it/)
  },
  36() {
    const listed = (seen) => seen.stdout.split('\n').filter((line) => line.startsWith('should-fix:'))
    const prior = { id: 'RV1-1', severity: 'should-fix', location: 'src/old.mjs:1', summary: 'Old finding' }
    const repair = { id: 'RV2-1', severity: 'should-fix', location: 'src/repair.mjs:1', summary: 'Repair finding' }
    const next = { ...repair, id: 'RV3-1' }
    const reviewed = { event: 'verdict', status: 'reviewed', verdict: 'pass' }
    const repaired = (finding, closed) => [{ event: 'stage-start', stage: 'ci-repair' },
      { event: 'stage-end', stage: 'review', outcome: { envelope: { status: 'done',
        details: { verdict: 'pass', findings: [finding], closed: [{ id: closed, evidence: 'Fixed' }] },
      } } },
      { ...reviewed, findings: [finding] }]
    const push = (status, reason = null) => ({ event: 'check', check: 'push', result: { status, reason } })
    const wait = (status, reason = null) => ({ event: 'check', check: 'ci', action: 'wait', result: { status, reason } })
    const halt = (reason) => ({ event: 'verdict', status: 'stopped', reason })
    const start = { event: 'run-start', lane }
    const first = [start, { ...reviewed, findings: [prior] }]
    const pushed = [...first, { ...pr, awaitingCi: true }, ...repaired(repair, prior.id), push('green')]
    for (const [name, list, expected = 'should-fix: src/repair.mjs:1 — Repair finding'] of [
      ['green', [...pushed, wait('green'), done]],
      ['stopped', [...pushed, wait('unmeasured', 'ci-unmeasured'), halt('ci-unmeasured')]],
      ['later push failed', [...pushed, wait('red', 'ci-red'), ...repaired({ ...next, summary: 'Unpushed finding' }, repair.id), push('unmeasured', 'push-unmeasured'), halt('push-unmeasured')]],
      ['two pushes then ci-red', [...pushed, wait('red', 'ci-red'), ...repaired({ ...next, summary: 'Second repair finding' }, repair.id), push('green'), wait('red', 'ci-red'), halt('ci-red')], 'should-fix: src/repair.mjs:1 — Second repair finding'],
      ['died', [...pushed, { event: 'stage-start', stage: 'ci' }]],
      ['republished', [...first, pr, start, { event: 'stage-start', stage: 'republish-checkout' }, first[1], { ...pr, rebased: true }], 'should-fix: src/old.mjs:1 — Old finding'],
    ]) {
      const seen = compare(name, () => { rows(...list); if (name === 'died') note('run.pid', `${deadPid}\n`) }, [lane], /^0 closed out/)
      assert.deepEqual(listed(seen), [expected], name)
    }
    assert.deepEqual(listed(compare('open points', journal(review(found), pr, done), [lane], /Open considers: 1/)).length, 1)
    compare('hand finished', journal(review(found), { event: 'finish-ready' }, { ...pr, actor: 'operator', stage: 'operator' }), [lane], /hand-finished[\s\S]*should-fix: a\.txt:1/)
  },
  37() {
    compare('clean', undefined, [lane], /^0 closed out one: removed .*checkpoint ref none/)
    compare('checkpoint ref', () => git(checkout, 'update-ref', `refs/crew/${lane}/checkpoint`, head()), [lane], /checkpoint ref deleted/)
    compare('behind', ahead, [lane], /^0 closed out/)
    compare('behind and dirty', () => { ahead(); write(join(tree, 'new.txt'), 'n\n') }, [lane], /not the merged head/)
  },
  38() { compare('archived before', earlier('dt-one'), [lane], /dt-one\.archive-2;/) },
  39() { compare('older times', () => { earlier('dt-one', 'dt-one.archive-2')(); utimesSync(join(archive, 'dt-one'), 1, 1) }, [lane], /dt-one\.archive-3;/) },
  40() { compare('discard archived before', () => { rows(stopped); earlier('dt-one')() }, discard, /dt-one\.archive-2;/) },
  41() { compare('third', earlier('dt-one', 'dt-one.archive-3'), [lane], /dt-one\.archive-2;/) },
  42() {
    compare('failing move', refused, [lane], /^1 /)
    chmodSync(join(home, '.crew'), 0o755)
    compare('archive inside the lane', () => symlinkSync(join(laneDir, lane), archive), [lane], /outside the lane/)
    compare('archive is a file', () => write(archive, ''), [lane], /could not inspect/)
    compare('already archived', () => { mkdirSync(archive, { recursive: true }); renameSync(laneDir, join(archive, `dt-${lane}`)) }, [lane], /already archived/)
  },
  43() { for (const state of ['OPEN', 'CLOSED']) compare(`plain ${state}`, () => gh({ state }), [lane], /is not merged/) },
  44() { seated(then(() => gh({ state: 'OPEN' }), seat()), /is not merged/, true) },
  45() {
    compare('dirty', () => write(join(tree, 'new.txt'), 'n\n'), [lane], /uncommitted changes/)
    compare('wrong branch', () => git(tree, 'checkout', '-q', '-b', 'other'), [lane], /is on refs\/heads\/other/)
    // Node reports the failed git call, not its own detached-HEAD refusal.
    compare('detached', () => git(tree, 'checkout', '-q', '--detach'), [lane], /symbolic-ref -q failed/)
    compare('locked', () => git(checkout, 'worktree', 'lock', tree), [lane], /not a removable registration/)
    compare('populated submodule', () => mkdirSync(join(git(tree, 'rev-parse', '--absolute-git-dir'), 'modules')), [lane], /populated submodules/)
  },
  46() {
    compare('bad slug', undefined, ['Bad_'], /must be a lean lane slug/)
    compare('no lane', undefined, ['two'], /no lean lane two/)
    compare('no PR', journal(done), [lane], /records no pull request/)
    compare('bad PR url', journal({ ...pr, pr: { url: 'https://x/\u0007' } }, done), [lane], /malformed pull request url/)
  },
  47() { compare('other worktree', () => note('lean.json', JSON.stringify({ id: lane, cwd: checkout })), [lane], /is not dt-one/) },
  48() {
    compare('diverged', () => { ahead(); git(tree, 'commit', '-q', '--allow-empty', '-m', 'local') }, [lane], /not a fast-forward/)
    for (const headRefOid of ['nope', '', null, undefined]) compare(`invalid head ${headRefOid}`, () => gh({ state: 'MERGED', headRefOid }), [lane], /invalid merged head/)
  },
  49() { compare('other repository', journal({ ...pr, pr: { number: 7, url: 'https://github.com/o/other/pull/7' } }, done), [lane], /not in this worktree's origin/) },
  50() { compare('lookalike', () => git(checkout, 'remote', 'set-url', 'origin', 'https://github.com.evil/o/r.git'), [lane], /not a GitHub remote/) },
  51() { for (const origin of ['ssh://git@github.com/o/r', 'git@github.com:o/r.git']) compare(origin, () => git(checkout, 'remote', 'set-url', 'origin', origin), [lane], /^0 closed out/) },
}

const ahead = () => {
  write(join(checkout, 'c.txt'), 'c\n')
  git(checkout, 'checkout', '-q', '--detach', lane); git(checkout, 'add', 'c.txt'); git(checkout, 'commit', '-qm', 'three')
  const merged = git(checkout, 'rev-parse', 'HEAD')
  git(checkout, 'checkout', '-q', 'main')
  gh({ state: 'MERGED', headRefOid: merged })
}

try {
  for (const number of only ? [only] : Object.keys(cases)) cases[number]()
} finally {
  for (const pid of owned) { try { process.kill(pid, 'SIGKILL') } catch {} }
  if (existsSync(join(home, '.crew'))) chmodSync(join(home, '.crew'), 0o755)
}
