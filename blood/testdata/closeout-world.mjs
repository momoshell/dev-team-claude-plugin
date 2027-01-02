// Runs Blood's `crew closeout` on synthetic lanes and compares stdout, stderr, exit code, files, refs and journal
// rows with the recording of Node's on the same lanes, recorded/closeout.json:
//   node closeout-world.mjs <crew binary, or - to build one> <empty folder> [case]
// Without a case it runs all of them, several at a time, each in a folder of its own.
// A case is numbered by its place in crew/closeout.test.mjs; the cases after 51 have no test there.
// Every lane, repository and process is made here; `gh` is a stand-in script on PATH.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { availableParallelism, tmpdir } from 'node:os'
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recorded } from './recorded-results.mjs'
import { auditScratch, exitOnStop, signalOwned, tidy } from './world-processes.mjs'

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
process.on('exit', () => auditScratch(scratch))
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const home = join(scratch, 'home'), lane = 'one'
const checkout = join(home, 'checkout'), tree = join(home, `dt-${lane}`)
const laneDir = join(home, '.crew', `dt-${lane}`), task = join(laneDir, lane, 'task')
const archive = join(home, '.crew-journal-archive')
const url = 'https://github.com/o/r/pull/7'
const env = {
  HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CREW_NO_NODE: '1', CREW_HOME: repo, READY: join(scratch, 'ready'),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_AUTHOR_DATE: '2026-12-29T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-29T00:00:00Z',
}
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const rows = (...list) => write(join(task, 'journal.jsonl'), list.map((row) => `${JSON.stringify(row)}\n`).join(''))
const pr = { event: 'pr', lane, at: 1, pr: { number: 7, url } }
const done = { event: 'verdict', lane, at: 2, status: 'done' }
const stopped = { event: 'verdict', lane, at: 2, status: 'stopped', reason: 'x' }
// A commit and the steps it is owed: a journal with these has nothing for Blood's order check to say.
const committed = (...more) => [
  { event: 'envelope', stage: 'build', role: 'builder', id: 'b1', parsed: { role: 'builder', id: 'b1', status: 'done', summary: 's', details: { summary: 's' } }, defects: [] },
  { event: 'verdict', status: 'reviewed', verdict: 'pass' }, ...more, { event: 'commit' },
]
// The journal a lane starts with, and the claim closeout takes itself: it is named after the last row.
const standard = [...committed(), pr, done], lastClaim = `finish-${standard.length - 1}`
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
  rows(...standard)
  gh({ state: 'MERGED', headRefOid: head() })
}

function files(dir, at = '') {
  if (!existsSync(join(dir, at)) || !statSync(join(dir, at)).isDirectory()) return []
  return readdirSync(join(dir, at), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const path = join(at, entry.name)
    if (entry.isDirectory()) return [`${path}/`, ...files(dir, path)]
    return [entry.name === 'ignored-node' ? `${path} (program)` : entry.isFile() ? `${path}: ${readFileSync(join(dir, path), 'utf8')}` : `${path} (special)`]
  })
}

const quiet = (cwd, ...args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' }).stdout ?? ''

function observe(result) {
  const state = {
    code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
    live: files(join(home, '.crew')), archive: files(archive), tree: files(tree).filter((name) => !/^\.git[:/]/.test(name)),
    refs: quiet(checkout, 'for-each-ref', '--format=%(refname) %(objectname)'),
    worktrees: quiet(checkout, 'worktree', 'list', '--porcelain'),
    gh: existsSync(join(home, 'gh.log')) ? readFileSync(join(home, 'gh.log'), 'utf8') : '',
  }
  let text = JSON.stringify(state, null, 1)
  // A checkpoint commit carries a random token: check what it holds, then name it.
  const saved = [...new Set([...`${result.stdout}${text}`.matchAll(/^checkpoint ([0-9a-f]{40}):|closeout-checkpoint\\"[^{}]*\\"checkpoint\\":\\"([0-9a-f]{40})/gm)].map((match) => match[1] ?? match[2]))]
  const contents = saved.map((oid) => [quiet(checkout, 'rev-parse', `${oid}^{tree}`), quiet(checkout, 'rev-parse', `${oid}^`)])
  saved.forEach((oid, index) => { text = text.replaceAll(oid, `<checkpoint ${index}>`) })
  return { ...JSON.parse(text.replace(/(\\*"(?:at|unattributedMs)\\*": ?)\d{6,}/g, '$1<now>').replace(/(PID|pgid) \d+/g, '$1 <n>')), contents }
}

// Shell texts that run a command with a standard output, or both outputs, that nobody reads.
const UNREAD = 'rm -f pipe; mkfifo pipe; exec 3<>pipe 4>pipe 3<&-; exec "$@" >&4 4>&-'
const ALL_UNREAD = UNREAD.replace('>&4 ', '>&4 2>&4 ')
// One that runs it with a full pipe that does not block, and starts to read after a second.
const SLOW = `exec perl -MFcntl -e 'pipe R, W; fcntl W, F_SETFL, O_WRONLY | O_NONBLOCK; 1 while syswrite W, "x" x 512;
  unless ($pid = fork) { close R; open STDOUT, ">&W"; close W; exec @ARGV } close W; sleep 1; $out .= $part while sysread R, $part, 65536;
  waitpid $pid, 0; $code = $? & 127 || $? >> 8; $out =~ s/^x+//; print $out; exit $code' "$@"`

// One that runs it with both outputs in one full pipe, and reads only once $SETTLED holds. When it does not hold
// after 15 seconds, a file appears in the worktree before and after room for one more line.
const STALLED = `exec perl -MFcntl -MSocket -e 'if ($ENV{BLOCKING} eq "socket") { socketpair R, W, AF_UNIX, SOCK_STREAM, PF_UNSPEC;
  setsockopt W, SOL_SOCKET, SO_SNDBUF, pack "l", 100; setsockopt R, SOL_SOCKET, SO_RCVBUF, pack "l", 100 } else { pipe R, W; fcntl W, F_SETFL, O_WRONLY | O_NONBLOCK; 1 while syswrite W, "x" x 512;
  fcntl W, F_SETFL, O_WRONLY if $ENV{BLOCKING} } unless ($pid = fork) { close R; open STDOUT, ">&W"; open STDERR, ">&W"; close W; exec @ARGV } close W;
  for (1 .. 150) { last if $settled = !system $ENV{SETTLED}; select undef, undef, undef, 0.1 }
  unless ($settled) { system "touch \\"$ENV{TREE}/early\\""; sysread R, $part, 512; sleep 2; $late = !system "touch \\"$ENV{TREE}/late\\"" }
  $out .= $part while sysread R, $part, 65536; waitpid $pid, 0; $code = $? >> 8; $out =~ s/^x+//; print $settled ? "settled " : $late ? "late " : "waited ", $out; exit $code' "$@" 2>/dev/null`
// One that runs it on a socket, and reads only after it ended or, for output the socket cannot hold, after a second.
// Then the first read must fall short of the whole, or nothing was written in parts and the code is 99.
const SOCKET = `exec perl -MFcntl -MSocket -e 'socketpair R, W, AF_UNIX, SOCK_STREAM, PF_UNSPEC; if ($ENV{SMALL}) { setsockopt W, SOL_SOCKET, SO_SNDBUF, pack "l", 100;
  setsockopt R, SOL_SOCKET, SO_RCVBUF, pack "l", 100; fcntl W, F_SETFL, O_RDWR | O_NONBLOCK } unless ($pid = fork) { close R; open STDOUT, ">&W"; close W; exec @ARGV } close W;
  if ($ENV{SMALL}) { sleep 1 } else { alarm 20; waitpid $pid, 0; $code = $? >> 8; alarm 0 } $first = sysread R, $out, 65536; $out .= $part while sysread R, $part, 65536;
  if ($ENV{SMALL}) { waitpid $pid, 0; $code = $? >> 8; $code = 99 if $first == length $out } print $out; exit $code' "$@"`
// Runs Blood alone: Node waits in the middle on some systems. No claim is left while the output waits, and every
// file that was in the worktree is in the last checkpoint.
// `BLOCKING` is empty, 1, or "socket" for a small blocking socket that starts empty.
function stalled(name, setup, args, when, expect, kinds = ['', '1']) {
  for (const BLOCKING of kinds) {
    build(); setup?.()
    const SETTLED = `${when} && ! find '${laneDir}' '${archive}' -name 'finish-*' 2>/dev/null | grep -q .`
    const result = spawnSync('sh', ['-c', STALLED, 'sh', binary, 'closeout', ...args], { cwd: scratch, env: { ...env, BLOCKING, SETTLED, TREE: tree }, encoding: 'utf8', timeout: 60000 })
    const kept = [...result.stdout.matchAll(/checkpoint ([0-9a-f]{40}): recover/g)].map((match) => quiet(checkout, 'ls-tree', '-r', '--name-only', match[1])).at(-1) ?? ''
    if (!existsSync(tree) && /^late/.test(result.stdout)) assert.match(kept, /^late$/m, `${name}: a file was lost`)
    assert.match(`${result.status} ${result.stdout}`, expect, name)
  }
}

// What differs from run to run: the scratch folder, this process, the ended one and this one's start.
const stable = (value) => JSON.parse(JSON.stringify(value).replaceAll(scratch, 'W')
  .replace(new RegExp(`\\b(${process.pid}|${deadPid}|${selfStarted})\\b`, 'g'), (found) => ({ [process.pid]: 'SELF', [deadPid]: 'DEAD', [selfStarted]: 'STARTED' })[found]))
const answer = recorded('closeout')
// A recording is named by its case and comparison, with a count where a case repeats a name, so a comparison that
// only some hosts run does not move the others.
const named = new Map()
const key = (name) => {
  const of = `${only}.${stable(name)}`, n = (named.get(of) ?? 0) + 1
  named.set(of, n)
  return n === 1 ? of : `${of} (${n})`
}

// `setup` returns, when it starts processes, a function that reports what became of them.
function compare(name, setup = () => {}, args = [lane], expect = null, wrap = null) {
  build()
  const after = setup()
  const options = { cwd: scratch, env, encoding: 'utf8', timeout: 30000 }
  const result = wrap ? spawnSync('sh', ['-c', wrap, 'sh', binary, 'closeout', ...args], options) : spawnSync(binary, ['closeout', ...args], options)
  const processes = typeof after === 'function' ? after() : undefined
  const seen = stable({ ...observe(result), processes })
  assert.deepEqual({ name: stable(name), ...seen }, answer(key(name)), name)
  if (expect) assert.match(`${seen.code} ${seen.stdout}${seen.stderr}`, expect, name)
  return seen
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
// A `git` that runs the shell text `action` before the `nth` call that matches, or before each, with the real
// program as $real.
const changedAt = (pattern, action, nth = 0) => () => {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  write(join(home, 'bin/git'), `#!/bin/sh\nreal='${real}'\ncase "$*" in ${pattern}) echo >> '${home}/seen'; [ ${nth} = 0 ] || [ $(wc -l < '${home}/seen') = ${nth} ] && { ${action}; } >/dev/null 2>&1;; esac\nexec "$real" "$@"\n`)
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

function seated(setup, expect, alive, args = [lane]) {
  assert.deepEqual(compare('seat', setup, args, expect).processes, alive)
}

const locator = (change = {}) => ({ event: 'start-locator', lane, worktree: tree, commonDir: join(checkout, '.git'), base: 'main', pid: deadPid, startedAt: 1, at: 1, ...change })
const bare = () => { rmSync(join(task, 'lean.json')); rmSync(join(laneDir, lane, 'crew.json')) }
const orphaned = () => { git(checkout, 'worktree', 'remove', tree); git(checkout, 'branch', '-qD', lane) }

const review = (findings) => ({ event: 'verdict', status: 'reviewed', verdict: 'pass', findings })
const found = [{ id: 'a', severity: 'should-fix', location: 'a.txt:1', summary: 'one\u001b[31m' }, { id: 'b', severity: 'consider', location: 'b', summary: 'two' }]
const dirty = () => { rows(stopped); write(join(tree, 'new.txt'), 'n\n'); write(join(tree, 'b.txt'), 'changed\n') }
const refused = () => chmodSync(join(home, '.crew'), 0o555)

// Seats and processes this script starts, each reparented so that its exit is seen.
const alive = (pid) => /^[^Z]/.test((spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '').trim())
const end = (pid) => { const was = alive(pid); if (was) signalOwned(scratch, [pid]); return was }
const SPAWN = 'const c = require("node:child_process").spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref()'
// A copy of Homebrew's Node finds its library only through this name, which other systems ignore.
const LIBS = { ...env, DYLD_LIBRARY_PATH: resolve(dirname(process.execPath), '../lib') }
const start = (command, args, cwd = scratch) => {
  const pid = Number(execFileSync(process.execPath, ['-e', SPAWN, command, ...args], { env: LIBS, cwd, encoding: 'utf8' }))
  owned.push(pid)
  return pid
}
const DEAF = 'process.on("SIGTERM", () => {});'
// A Node program that has run `code` when this returns, and then waits.
const startNode = (program, code, ...args) => {
  rmSync(env.READY, { force: true })
  const pid = start(program, ['-e', `${code}; require("node:fs").writeFileSync(process.env.READY, ""); setInterval(() => {}, 1000)`, ...args])
  for (let wait = 0; !existsSync(env.READY); wait++) { assert.ok(wait < 200, 'the program did not start'); spawnSync('sleep', ['0.05']) }
  return pid
}
const seat = (change = {}, argument, code = '') => () => {
  const acp = join(laneDir, lane, 'seat-runtime/acp-seat-x/acp'), file = join(acp, 'builder/pgid')
  // The seat starts between these two times, however slow the host: `ps` rounds its start down.
  const startedAt = Date.now()
  const pid = startNode(process.execPath, code, argument ?? file)
  const at = Date.now()
  write(file, `${pid}\n`)
  write(join(acp, '.builder.active.json'), JSON.stringify({ evidence: { kind: 'pgid', file }, pid, phase: 'running', dir: dirname(file), owner: { pid: deadPid, startedAt }, startedAt, at, ...change }))
  return () => {
    const after = end(pid)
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
  9() {
    // The branch is in two checkouts of the repository, or held by a worktree that closeout may not remove.
    compare('two checkouts', () => {
      git(home, 'clone', '-q', checkout, 'aaa'); git(join(home, 'aaa'), 'remote', 'set-url', 'origin', 'git@github.com:o/r.git')
      git(join(home, 'aaa'), 'branch', '-q', lane, `origin/${lane}`); gone()
    }, [lane], /present in more than one checkout/)
    compare('absent, branch held elsewhere', () => { gone(); git(checkout, 'worktree', 'add', '-q', '-f', join(home, 'other'), lane) }, [lane], /held by a worktree/)
    compare('absent, locked', () => { git(checkout, 'worktree', 'lock', tree); gone() }, [lane], /held by a worktree/)
    compare('failed probe', then(sibling('aaa', 'git@github.com:o/r.git'), gone, brokenGit(`*"${checkout} remote"*`)), [lane], /could not check origin/)
  },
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
      build(); setup(); lockedLate()
      const one = spawnSync(binary, ['closeout', lane], { cwd: scratch, env, encoding: 'utf8' })
      chmodSync(join(home, '.crew'), 0o755)
      between()
      const two = spawnSync(binary, ['closeout', lane], { cwd: scratch, env, encoding: 'utf8' })
      const blood = [one.status, one.stderr, two.status, two.stdout, two.stderr, quiet(checkout, 'for-each-ref', '--format=%(refname)'), files(archive), files(join(home, '.crew'))]
      assert.deepEqual(stable(blood), answer(key(outcome)), outcome)
      assert.match(blood[1], /could not move/, outcome)
      assert.match(blood[3] + blood[4], expect, outcome)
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
    // Something changes between the proof that the lane is an orphan and its move.
    const during = (action, expect = /^1 .*is not stopped/, call = `*"rev-parse --verify --quiet refs/heads/${lane}"`) => compare(`orphan, then ${action}`, () => { bare(); rows(locator()); orphaned(); changedAt(call, action, 2)() }, discard, expect)
    for (const action of [`"$real" -C '${checkout}' branch ${lane}`, `mkdir '${tree}'`, `: > '${task}/closeout-start.json'`, `: > '${task}/launch.pending'`, `echo ${process.pid} > '${task}/run.pid'`,
      `echo ${process.pid} > '${task}/finish-4.claim'`, `mv '${laneDir}' '${home}/was'; cp -Rp '${home}/was' '${laneDir}'`, `echo '{"event":"worktree-setup"}' >> '${task}/journal.jsonl'`, `mkdir -p '${archive}/dt-${lane}'`]) during(action)
    during(`"$real" -C '${checkout}' worktree add '${tree}' -b other`, /^1 .*is not stopped/, '*"worktree list"*')
    // A second run of a partial start, after the first one approved it.
    const approved = (change, ...after) => () => {
      bare(); rows(locator()); git(checkout, 'update-ref', `refs/remotes/origin/${lane}`, head())
      note('closeout-start.json', JSON.stringify({ worktree: tree, commonDir: join(checkout, '.git'), tip: head(), ...change })); after.forEach((step) => step())
    }
    const removed = () => git(checkout, 'worktree', 'remove', tree)
    compare('retry', approved({}), discard, /^0 discarded/)
    compare('retry, worktree gone', approved({}, removed), discard, /already absent; deleted branch/)
    compare('retry, still registered', approved({}, gone), discard, /already absent; deleted branch/)
    compare('retry, both gone', approved({}, orphaned), discard, /and branch one already absent/)
    compare('retry, branch gone, still registered', approved({}, gone, () => git(checkout, 'update-ref', '-d', `refs/heads/${lane}`)), discard, /^1 /)
    for (const change of [{ tip: 'a'.repeat(40) }, { worktree: checkout }, { commonDir: home }, { tip: 'x' }]) {
      compare(`retry, other ${Object.keys(change)}`, approved(change), discard, /no longer matches the worktree/)
      compare(`retry, worktree gone, other ${Object.keys(change)}`, approved(change, removed), discard, /could not verify branch|no matching closeout receipt/)
    }
    compare('retry, junk receipt', approved({}, removed, () => note('closeout-start.json', '{')), discard, /cannot read partial closeout receipt/)
    compare('retry, linked receipt', approved({}, () => { renameSync(join(task, 'closeout-start.json'), join(home, 'saved')); symlinkSync(join(home, 'saved'), join(task, 'closeout-start.json')) }), discard, /not a regular file/)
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
    // Linux cannot tell whether this process is the recorded one; macOS proves by its start time that it is not.
    // The answers that differ there, and those of the comparisons only macOS runs, are from Node with
    // `process.platform` set to `darwin` on Linux.
    compare(`unprovable run${process.platform === 'linux' ? '' : ', off Linux'}`, () => note('run.pid', `${process.pid} 5\n`), [lane], process.platform === 'linux' ? /is not stopped/ : /^0 closed out/)
    // Only a regular file names a process: a link could lead to another lane's, and a FIFO would block.
    const recorded = join(home, 'recorded')
    const linked = (name) => () => { write(recorded, `${deadPid}\n`); symlinkSync(recorded, join(task, name)) }
    const fifo = (name) => () => execFileSync('mkfifo', [join(task, name)])
    const open = { event: 'stage-start', stage: 'build', at: 1 }, legacy = { ...pr, actor: 'operator', stage: 'operator' }
    for (const make of [linked, fifo]) {
      compare('claim', make(`${lastClaim}.claim`), [lane], /is not stopped/)
      compare('claim, discard', then(journal(stopped), make('finish-0.claim')), discard, /is not stopped/)
      compare('claim of a dead run', then(journal(open), () => note('run.pid', `${deadPid}\n`), make('finish-1.claim')), discard, /is not stopped/)
      compare('other claim', make('finish-7.claim'), [lane], /is not stopped/)
      compare('reclaim', then(() => note(`${lastClaim}.claim`, `${deadPid}\n`), make(`${lastClaim}.reclaim`)), [lane], /is not stopped/)
      compare('run.pid', make('run.pid'), [lane], /is not stopped/)
      compare('run.pid of an open run', then(journal(open), make('run.pid')), discard, /is not stopped/)
      compare('run.pid before an operator PR', then(journal(open, legacy), closed, make('run.pid')), discard, /is not stopped/)
      compare('launch.pending', make('launch.pending'), [lane], /launch\.pending remains/)
      compare('closeout-mode.json', make('closeout-mode.json'), [lane], /invalid closeout receipt file/)
      compare('checkpoint-repo.json', then(gone, make('checkpoint-repo.json')), [lane], /not a regular file/)
    }
    compare('linked run.pid inside the lane', then(journal(open, legacy), closed, () => { note('recorded', `${deadPid}\n`); symlinkSync('recorded', join(task, 'run.pid')) }), discard, /is not stopped/)
    // The journal grows while GitHub is asked.
    compare('journal changed', () => write(join(home, 'bin/gh'), `#!/bin/sh\necho '{"event":"run-start"}' >> '${task}/journal.jsonl'\ncat '${home}/gh.out'\n`), [lane], /is not stopped/)
    // On macOS `ps` proves a run dead, so a run can start while closeout, which holds the claim, checks the owners.
    if (process.platform === 'darwin') compare('run started late', () => {
      rows(open, legacy); closed(); note('run.pid', `${process.pid} 5\n`)
      write(join(home, 'bin/ps'), `#!/bin/sh\n[ -e '${task}/finish-1.claim' ] && echo ${process.pid} > '${task}/run.pid'\nexec /bin/ps "$@"\n`); chmodSync(join(home, 'bin/ps'), 0o755)
    }, discard, /is not stopped/)
    // Nor can the claim become another kind of file between two reads: `ps` runs in between on macOS.
    if (process.platform === 'darwin') for (const [name, make] of [['link', 'ln -s "$saved" "$f"'], ['FIFO', 'mkfifo "$f"']]) {
      compare(`claim becomes a ${name}`, () => {
        note(`${lastClaim}.claim`, `${process.pid} 5\n`)
        write(join(home, 'bin/ps'), `#!/bin/sh\nf='${task}/${lastClaim}.claim' saved='${home}/saved'\ncase "$*" in *${process.pid}*) [ -e "$saved" ] || { mv "$f" "$saved"; ${make}; };; esac\nexec /bin/ps "$@"\n`); chmodSync(join(home, 'bin/ps'), 0o755)
      }, [lane], /is not stopped/)
    }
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
    seated(seat({}, undefined, DEAF), /stopped seat builder/, false)
    // A Claude seat runs a shell command in a group of its own, which only the sweep reaches.
    const stray = join(scratch, 'stray')
    const code = `${DEAF} const c = require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(stray)}, String(c.pid))`
    seated(() => {
      const after = seat({ reapDescendants: true }, undefined, code)(), pid = Number(readFileSync(stray, 'utf8'))
      owned.push(pid)
      return () => [after(), end(pid)]
    }, /stopped seat builder pgid <n>\n/, [false, false])
  },
  52() {
    // Node reads any number in the PGID file.
    const text = (change) => () => { const after = seat()(), file = join(laneDir, lane, 'seat-runtime/acp-seat-x/acp/builder/pgid'); write(file, change(readFileSync(file, 'utf8').trim())); return after }
    for (const change of [(pid) => `+${pid}`, (pid) => `${pid}.0\n`, (pid) => `\u00a0${pid}`]) seated(text(change), /stopped seat builder/, false)
    for (const change of [() => '', () => 'x', () => '1.5', () => '-7']) seated(text(change), /not proven stopped/, true)
  },
  53() {
    // A seat that started just before the clocks went back, as `ps` prints it in local time.
    env.TZ = 'Europe/Budapest'
    const began = (lstart, iso, expect, left) => {
      const at = Date.parse(iso)
      seated(then(() => {
        write(join(home, 'bin/ps'), `#!/bin/sh\ncase "$*" in *command=*) echo "$5 $5 ${lstart} ${join(laneDir, lane, 'seat-runtime/acp-seat-x/acp/builder/pgid')}";; *) PATH=/bin:/usr/bin exec ps "$@";; esac\n`)
        chmodSync(join(home, 'bin/ps'), 0o755)
      }, seat({ startedAt: at, at, owner: { pid: deadPid, startedAt: at } })), expect, left)
    }
    began('Sun Oct 25 01:30:00 2026', '2026-10-24T23:30:00Z', /stopped seat builder/, false)
    // 02:30 comes twice that night: JavaScript reads the first. In spring it does not come at all.
    began('Sun Oct 25 02:30:00 2026', '2026-10-25T00:30:00Z', /stopped seat builder/, false)
    began('Sun Oct 25 02:30:00 2026', '2026-10-25T01:30:00Z', /not proven stopped/, true)
    began('Sun Oct 25 03:30:00 2026', '2026-10-25T02:30:00Z', /stopped seat builder/, false)
    began('Sun Mar 29 02:30:00 2026', '2026-03-29T01:30:00Z', /stopped seat builder/, false)
    began('Sun Mar 29 03:30:00 2026', '2026-03-29T01:30:00Z', /stopped seat builder/, false)
    began('Sun 25 Oct 01:30:00 2026', '2026-10-24T23:30:00Z', /stopped seat builder/, false)
    began('zo 25 oct. 01:30:00 2026', '2026-10-24T23:30:00Z', /stopped seat builder/, false)
    began('sön 25 oct. 2026 01:30:00', '2026-10-24T23:30:00Z', /stopped seat builder/, false)
    began('zo 25 okt 01:30:00 2026', '2026-10-24T23:30:00Z', /not proven stopped/, true)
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
    // Changes made while closeout runs.
    const late = `echo late > '${join(tree, 'late.txt')}'`
    compare('file after the first checkpoint', then(dirty, changedAt('*"update-ref --no-deref --create-reflog"*', late)), discard, /recover with git branch/)
    compare('file before a clean removal', then(journal(stopped), changedAt('*"worktree remove"*', late)), discard, /^1 /)
    compare('row after the first checkpoint', then(dirty, changedAt('*"update-ref --no-deref --create-reflog"*', `echo '{"event":"run-start"}' >> '${join(task, 'journal.jsonl')}'`)), discard, /task journal changed/)
    // The worktree becomes one of another repository before its changes are saved, or its lane names another one.
    compare('other repository', then(dirty, () => { git(home, 'clone', '-q', checkout, 'copy'); git(join(home, 'copy'), 'worktree', 'add', '-q', '-B', lane, join(home, 'spare'), `origin/${lane}`) },
      changedAt('*"ls-files --stage"*', `cp '${home}/spare/.git' '${tree}/.git'`, 1)), discard, /checkpoint repository changed/)
    compare('other repository named', then(dirty, () => { git(home, 'init', '-q', 'copy'); note('checkpoint-repo.json', JSON.stringify({ commonDir: join(home, 'copy/.git') })) }), discard, /checkpoint repository changed/)
    // Nobody reads the output: the work goes on, the claim goes, and the exit code says so.
    for (const wrap of [UNREAD, ALL_UNREAD]) for (const [name, setup, args] of [['discard', dirty, discard], ['plain', undefined, [lane]], ['refused', then(dirty, unpush), discard]]) {
      const seen = compare(`unread ${name}`, setup, args, /^1 /, wrap)
      assert.equal(seen.archive.length > 0, name !== 'refused', name)
    }
    compare('unread usage', undefined, [lane, '--x'], /^1 /, ALL_UNREAD)
    // A reader that is only slow gets every line.
    compare('slow reader', dirty, discard, /^0 checkpoint [^]*\ndiscarded/, SLOW)
    compare('dirty, no newline', () => { dirty(); note('journal.jsonl', JSON.stringify(stopped)) }, discard, /recover with git branch/)
    compare('files in a gitlink', () => { rows(stopped); git(tree, 'update-index', '--add', '--cacheinfo', `160000,${head()},sub`); write(join(tree, 'sub/inside'), 'x') }, discard, /cannot save files inside/)
  },
  33() { compare('other worktree, discard', () => { rows(stopped); note('lean.json', JSON.stringify({ id: lane, cwd: checkout })) }, discard, /is not dt-one/) },
  34() { for (const args of [[], ['--discard'], [lane, '--force'], [lane, '--discard', 'x']]) compare(`usage ${args}`, undefined, args, /^2 usage: crew closeout/) },
  35() {
    compare('run-died', () => { rows({ event: 'stage-start', stage: 'build', at: 1 }); note('run.pid', `${deadPid}\n`) }, [lane], /run-died/)
    compare('unrecorded publication', journal({ event: 'stage-end', stage: 'publish', outcome: { status: 'green', pr: { url, number: 7 } } }), discard, /did not record it/)
  },
  36() {
    const listed = (seen) => seen.stdout.split('\n').filter((line) => line.startsWith('should-fix:'))
    // A publication with the repository's form holds it beside the report.
    const formed = { ...pr, body: 'report', prForm: { lane, title: 'Form title', text: 'the form' }, owned: true, legacyTitle: 'feat: x', formShown: true, reportComment: 'confirmed' }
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
      ['republished with a form', [...first, formed, start, { event: 'stage-start', stage: 'republish-checkout' }, first[1], { ...formed, rebased: true }], 'should-fix: src/old.mjs:1 — Old finding'],
      ['a form, later push failed', [start, { ...reviewed, findings: [prior] }, { ...formed, awaitingCi: true }, ...repaired(repair, prior.id), push('unmeasured', 'push-unmeasured'), halt('push-unmeasured')], 'should-fix: src/old.mjs:1 — Old finding'],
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
    // Deleting through the symbolic ref would delete `main`.
    compare('symbolic checkpoint ref', () => git(checkout, 'symbolic-ref', `refs/crew/${lane}/checkpoint`, 'refs/heads/main'), [lane], /checkpoint ref deleted/)
    compare('behind', ahead, [lane], /^0 closed out/)
    compare('behind and dirty', () => { ahead(); write(join(tree, 'new.txt'), 'n\n') }, [lane], /not the merged head/)
  },
  38() { compare('archived before', earlier('dt-one'), [lane], /dt-one\.archive-2;/) },
  39() { compare('older times', () => { earlier('dt-one', 'dt-one.archive-2')(); utimesSync(join(archive, 'dt-one'), 1, 1) }, [lane], /dt-one\.archive-3;/) },
  40() { compare('discard archived before', () => { rows(stopped); earlier('dt-one')() }, discard, /dt-one\.archive-2;/) },
  41() { compare('third', earlier('dt-one', 'dt-one.archive-3'), [lane], /dt-one\.archive-2;/) },
  42() {
    compare('archive taken', changedAt('*"branch -D"*', `mkdir -p '${archive}/dt-${lane}'`), [lane], /archive destination already exists/)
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
    compare('main worktree', () => {
      git(checkout, 'worktree', 'remove', tree); git(home, 'clone', '-q', '-b', lane, checkout, tree); git(tree, 'remote', 'set-url', 'origin', 'https://github.com/o/r')
    }, [lane], /not a removable registration/)
    compare('branch held elsewhere', () => git(checkout, 'worktree', 'add', '-q', '-f', join(home, 'other'), lane), [lane], /not a removable registration/)
    compare('locked', () => git(checkout, 'worktree', 'lock', tree), [lane], /not a removable registration/)
    compare('populated submodule', () => mkdirSync(join(git(tree, 'rev-parse', '--absolute-git-dir'), 'modules')), [lane], /populated submodules/)
  },
  46() {
    compare('bad slug', undefined, ['Bad_'], /must be a lean lane slug/)
    compare('no lane', undefined, ['two'], /no lean lane two/)
    compare('no PR', journal(done), [lane], /records no pull request/)
    compare('bad PR url', journal({ ...pr, pr: { url: 'https://x/\u0007' } }, done), [lane], /malformed pull request url/)
  },
  47() {
    compare('other worktree', () => note('lean.json', JSON.stringify({ id: lane, cwd: checkout })), [lane], /is not dt-one/)
    const slashed = () => note('lean.json', JSON.stringify({ id: lane, cwd: `${tree}//`, branch: lane, base: 'main', tier: 'build' }))
    compare('slash after the path', slashed, [lane], /^0 closed out/)
    compare('slash after the path, absent', then(slashed, gone), [lane])
    compare('slash after the path, pruned', then(slashed, gone, () => git(checkout, 'worktree', 'prune')), [lane], /already absent; deleted branch/)
  },
  48() {
    compare('diverged', () => { ahead(); git(tree, 'commit', '-q', '--allow-empty', '-m', 'local') }, [lane], /not a fast-forward/)
    // Each of these would lose or misreport commits if the fast-forward went on.
    compare('ancestry unmeasured', then(ahead, brokenGit('*"merge-base --is-ancestor"*')), [lane], /could not verify ancestry/)
    compare('head moved', then(ahead, changedAt('*"merge-base --is-ancestor"*', `"$real" -C '${tree}' reset -q --hard main`)), [lane], /worktree head changed during closeout/)
    compare('merge without effect', then(ahead, brokenGit('*"merge --ff-only"*', 0)), [lane], /did not reach the merged head/)
    // The merged commit is only on the remote: `origin` keeps its GitHub name, and Git reads the folder instead.
    const remote = (more = () => {}) => () => {
      git(home, 'clone', '-q', '--bare', checkout, 'up'); git(home, 'clone', '-q', '-b', lane, 'up', 'work')
      write(join(home, 'work/m.txt'), 'm\n'); git(join(home, 'work'), 'add', '.'); git(join(home, 'work'), 'commit', '-qm', 'merged'); git(join(home, 'work'), 'push', '-q', 'origin', lane)
      gh({ state: 'MERGED', headRefOid: git(join(home, 'work'), 'rev-parse', 'HEAD') }); more()
    }
    const mapped = (then = '', fetched = 'exec "$real" "$@"') => {
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
      write(join(home, 'bin/git'), `#!/bin/sh\nreal='${real}'\ncase "$*" in *" fetch "*) ${then}\n"$real" -C '${checkout}' config 'url.${home}/up.insteadOf' https://github.com/O/R.git; ${fetched};; esac\nexec "$real" "$@"\n`)
      chmodSync(join(home, 'bin/git'), 0o755)
    }
    compare('fetched', remote(() => mapped()), [lane], /^0 closed out/)
    compare('fetched nothing', remote(() => mapped('', 'exit 0')), [lane], /origin did not supply the merged commit/)
    compare('changed while fetching', remote(() => mapped(`echo late > '${tree}/late.txt'`)), [lane], /uncommitted changes/)
    // The fast-forward runs no hook and keeps an ignored file it would overwrite.
    compare('hooks', () => {
      ahead()
      for (const name of ['post-merge', 'post-checkout', 'reference-transaction']) { write(join(checkout, '.git/hooks', name), `#!/bin/sh\necho ${name} "$1" >> '${home}/gh.log'\n`); chmodSync(join(checkout, '.git/hooks', name), 0o755) }
    }, [lane], /^0 closed out/)
    compare('ignored file in the way', () => { ahead(); write(join(checkout, '.git/info/exclude'), 'c.txt\n'); write(join(tree, 'c.txt'), 'mine\n') }, [lane], /^1 /)
    // A replace ref that makes the local commit an ancestor of the merged head proves nothing.
    compare('grafted head', () => {
      ahead(); const merged = JSON.parse(readFileSync(join(home, 'gh.out'), 'utf8')).headRefOid
      git(tree, 'commit', '-q', '--allow-empty', '-m', 'local'); git(checkout, 'replace', '--graft', merged, head())
    }, [lane], /not a fast-forward/)
    for (const headRefOid of ['nope', '', null, undefined]) compare(`invalid head ${headRefOid}`, () => gh({ state: 'MERGED', headRefOid }), [lane], /invalid merged head/)
  },
  49() { compare('other repository', journal({ ...pr, pr: { number: 7, url: 'https://github.com/o/other/pull/7' } }, done), [lane], /not in this worktree's origin/) },
  50() { compare('lookalike', () => git(checkout, 'remote', 'set-url', 'origin', 'https://github.com.evil/o/r.git'), [lane], /not a GitHub remote/) },
  51() { for (const origin of ['ssh://git@github.com/o/r', 'git@github.com:o/r.git']) compare(origin, () => git(checkout, 'remote', 'set-url', 'origin', origin), [lane], /^0 closed out/) },
  54() {
    const processes = () => {
      const program = join(tree, 'ignored-node'), beside = `${tree}-other/node`
      copyFileSync(process.execPath, program); chmodSync(program, 0o755)
      mkdirSync(dirname(beside)); linkSync(program, beside)
      // One that ends, one that ignores TERM, one in a folder whose name only starts like the worktree's, one that
      // only stands in the worktree, and one that becomes a program outside it on TERM: KILL is not for that one.
      const pids = [startNode(program, ''), startNode(program, DEAF), startNode(beside, ''), start(process.execPath, ['-e', 'setInterval(() => {}, 1000)', scratch], tree),
        startNode(program, 'process.on("SIGTERM", () => process.execve("/bin/sleep", ["sleep", "30"], process.env))')]
      return () => pids.map(end)
    }
    assert.deepEqual(compare('worktree processes', processes, [lane], /cwd only, left running/).processes, [false, false, true, true, true])
  },
  55() {
    // Output that has to wait does not stop the work or keep the claim.
    stalled('stalled discard', dirty, discard, `[ -d '${archive}/dt-${lane}' ]`, /^0 settled checkpoint .*\ndiscarded/)
    stalled('stalled plain', undefined, [lane], `[ -d '${archive}/dt-${lane}' ]`, /^0 settled closed out[^]*Open considers/)
    const failing = then(dirty, changedAt('*"branch -D"*', `touch '${home}/failed'; exit 1`))
    stalled('stalled failure', failing, discard, `[ -e '${home}/failed' ]`, /^1 settled checkpoint .*\ncrew closeout: .*branch -D/)
    // A failure half way still says first what was done.
    compare('failure half way', then(failing, () => {
      const program = join(tree, 'ignored-node'); copyFileSync(process.execPath, program); chmodSync(program, 0o755)
      const pid = startNode(program, ''); return () => end(pid)
    }), discard, /^1 checkpoint .*\nstopped process .*\ncrew closeout: .*branch -D/, 'exec "$@" 2>&1')
  },
  56() {
    // A paused lane: its record and its pause request go into the archive with the rest.
    const id = '01234567-89ab-4def-8123-456789abcdef'
    const paused = { ...stopped, stage: 'review', reason: 'paused', observation: { continuation: `continuation-${id}.json`, next: 'review' } }
    const kept = (closed = '') => () => {
      note(`continuation-${id}.json`, JSON.stringify({ version: 1, lane, cwd: tree }))
      note(`pause-${id}${closed}/invocation.json`, JSON.stringify({ pid: deadPid })); note(`pause-${id}${closed}/request`, '')
    }
    const archived = (seen) => assert.ok(seen.archive.some((name) => name.includes(`continuation-${id}.json: `)), 'the pause record is archived')
    archived(compare('paused', then(journal({ event: 'operator-pause', stage: 'review' }, paused), kept('.closed')), discard, /^0 discarded/))
    archived(compare('paused and dirty', then(dirty, journal(paused), kept()), discard, /^0 checkpoint [^]*\ndiscarded/))
    compare('paused, merged by hand', then(journal(paused), kept()), [lane], /^1 /)
    // A run that died while a pause was asked for.
    archived(compare('pause asked, run died', then(journal({ event: 'stage-start', stage: 'build', at: 1 }), kept(), () => note('run.pid', `${deadPid}\n`)), discard, /^0 discarded/))
    // The open-findings turns of the published build.
    compare('open findings', journal({ event: 'run-start', lane }, ...committed().slice(0, -1), { event: 'commit', sha: 'a'.repeat(40), openFixes: { turns: 3, boundEnded: true } }, pr, done), [lane], /^0 [^]*Open-findings turns: 3\. The three-turn cap ended fixing\./)
  },
  57() {
    // A merged lane's card moves to the done column, and the row is archived with the journal, after what was there.
    const record = join(home, '.crew/projects/github.com/o/r')
    const boarded = (issue = 'closed') => () => {
      write(join(record, 'board.json'), JSON.stringify({ project: { owner: 'o', number: 3 }, columns: { done: 'Done' } }))
      note('lean.json', JSON.stringify({ id: lane, cwd: tree, branch: lane, base: 'main', tier: 'build', projectDir: record, closes: [9] }))
      note('board.jsonl', '{"at":1,"lane":"one","move":"review"}\n')
      write(join(home, 'bin/gh'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync('${home}/gh.log', args.join(' ') + '\\n')
if (args[0] !== 'api') { process.stdout.write(fs.readFileSync('${home}/gh.out')); process.exit(0) }
const query = args.find((arg) => arg.startsWith('query=')) ?? ''
const moved = '${home}/moved'
const data = (value) => console.log(JSON.stringify({ data: value }))
if (query.includes('projectItems')) data({ node: { state: '${issue.toUpperCase()}', projectItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'C', isArchived: false, project: { id: 'P' }, fieldValueByName: { name: fs.existsSync(moved) ? 'Done' : 'Todo' } }] } } })
else if (query.includes('updateProjectV2ItemFieldValue')) { fs.writeFileSync(moved, ''); data({}) }
else if (query) data({ repositoryOwner: { projectV2: { id: 'P', field: { id: 'F', options: [{ id: '1', name: 'Done' }] } } } })
else console.log(JSON.stringify({ state: '${issue}', assignees: [], node_id: 'I', number: 9, repository_url: 'https://api.github.com/repos/o/r' }))
`)
    }
    const archived = (seen, pattern) => assert.match(seen.archive.find((name) => name.includes('board.jsonl: ')) ?? '', pattern)
    archived(compare('board done', boarded(), [lane], /board: issue #9: column Done/), /"move":"review"[^]*"move":"done"/)
    archived(compare('board, issue still open', boarded('open'), [lane], /board: issue #9: column not changed \(issue-open\)/), /issue-open/)
    archived(compare('board, discard', then(boarded(), closed), discard, /^0 /), /^(?![^]*"move":"done")/)
    // The lane cannot be closed again, so the move does not wait for a reader either.
    const moved = `grep -q '"move":"done"' '${archive}/dt-${lane}/${lane}/task/board.jsonl'`
    stalled('board, stalled output', boarded(), [lane], moved, /^0 settled closed out[^]*board: issue #9: column Done/)
    compare('board, a socket read after the exit', boarded(), [lane], /^0 closed out[^]*board: issue #9: column Done/, SOCKET)
    const long = Array.from({ length: 200 }, (_, index) => ({ id: `RV1-${index}`, severity: 'should-fix', location: `src/${index}.mjs:1`, summary: `Finding ${index} ${'x'.repeat(100)}` }))
    stalled('board, stalled on a small socket', then(boarded(), journal(...committed(review(long)), pr, done)), [lane], moved, /^0 settled closed out[^]*board: issue #9: column Done/, ['socket'])
    compare('board, a socket too small for the output', then(boarded(), journal(...committed(review(long)), pr, done)), [lane], /^0 closed out[^]*Finding 199 [^]*board: issue #9: column Done/, `export SMALL=1; ${SOCKET}`)
    compare('board, refused', then(boarded(), () => gh({ state: 'OPEN', headRefOid: head() })), [lane], /^1 /)
  },
}

const ahead = () => {
  write(join(checkout, 'c.txt'), 'c\n')
  git(checkout, 'checkout', '-q', '--detach', lane); git(checkout, 'add', 'c.txt'); git(checkout, 'commit', '-qm', 'three')
  const merged = git(checkout, 'rev-parse', 'HEAD')
  git(checkout, 'checkout', '-q', 'main')
  gh({ state: 'MERGED', headRefOid: merged })
}

async function all() {
  // The longest first, so that none is left alone at the end.
  const long = ['32', '55', '53', '13', '18', '48', '28', '52', '36']
  const left = [...long, ...Object.keys(cases).filter((number) => !long.includes(number))], failed = []
  const next = async () => {
    for (let number; (number = left.shift());) await new Promise((done) => {
      execFile(process.execPath, [fileURLToPath(import.meta.url), binary, join(scratch, number), number], (error, out, err) => { if (error) failed.push(`case ${number}\n${out}${err}`); done() })
    })
  }
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, next))
  if (failed.length) { console.error(failed.join('\n')); process.exitCode = 1 }
}

if (!only) {
  exitOnStop()
  await all()
} else try {
  cases[only]()
} finally {
  tidy(() => signalOwned(scratch, owned))
  if (existsSync(join(home, '.crew'))) chmodSync(join(home, '.crew'), 0o755)
}
