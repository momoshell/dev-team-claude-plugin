// The live processes a comparison's scratch folder owns: the folder is named in their command or holds
// their working directory. Nothing else is ever signalled, and each signal follows a fresh look.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

function probe(program, args) {
  const ran = spawnSync(program, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 1 << 26 })
  assert.ifError(ran.error)
  return ran.stdout
}

function table() {
  const all = new Map()
  if (process.platform === 'linux') {
    for (const name of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try {
        const [state, ppid] = readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').at(-1).split(' ')
        const one = { ppid: Number(ppid), state, command: readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' '), cwd: '' }
        all.set(Number(name), one)
        one.cwd = readlinkSync(`/proc/${name}/cwd`)
      } catch (error) {
        // Gone since the listing, or another user's.
        if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
      }
    }
  } else {
    for (const line of probe('/bin/ps', ['-axww', '-o', 'pid=,ppid=,stat=,command=']).split('\n')) {
      const [, pid, ppid, state, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? []
      if (pid) all.set(Number(pid), { ppid: Number(ppid), state, command, cwd: '' })
    }
    let pid
    for (const field of probe('/usr/sbin/lsof', ['-nP', '-d', 'cwd', '-F0pn']).split('\0')) {
      const entry = field.replace(/^\n/, '')
      if (entry[0] === 'p') pid = Number(entry.slice(1))
      if (entry[0] === 'n' && all.has(pid)) all.get(pid).cwd = entry.slice(1)
    }
  }
  // A look that cannot see this process has seen nothing.
  assert.ok(all.get(process.pid)?.command && all.get(process.pid).cwd, 'cannot read the process table')
  return all
}

// The path under `root` that a command names, not one that only starts or ends like it.
function named(command, root) {
  for (let at = command.indexOf(root); at >= 0; at = command.indexOf(root, at + 1)) {
    if (!/[\w.~/-]/.test(command[at - 1] ?? '') && /^($|[/\s'"=:;,)<>])/.test(command.slice(at + root.length))) return command.slice(at).split(/[\s'"]/)[0]
  }
}

export function owned(root) {
  // A Mac also names its temporary folders without `/private`.
  const roots = [...new Set([resolve(root), realpathSync(root), realpathSync(root).replace(/^\/private(?=\/(var|tmp)\/)/, '')])]
  const all = table()
  // This process and those that started it name the folder without belonging to it.
  const harness = new Set()
  for (let pid = process.pid; pid > 0 && !harness.has(pid); pid = all.get(pid)?.ppid) harness.add(pid)
  return [...all].flatMap(([pid, { state, command, cwd }]) => {
    if (harness.has(pid) || state.startsWith('Z')) return []
    const path = roots.map((root) => cwd === root || cwd.startsWith(root + sep) ? cwd : named(command, root)).find(Boolean)
    return path ? [{ pid, path, command }] : []
  })
}

const listed = (processes) => processes.map(({ pid, path, command }) => `  ${pid} in ${path}: ${command.slice(0, 200)}`).join('\n')
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const send = (pid, signal) => {
  try { process.kill(pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}

/**
 * Signals those of `pids` that `root` still owns: a recorded PID may be another process by now. One that is
 * live and not seen to be owned is left alone and fails the run.
 */
export function signalOwned(root, pids, signal = 'SIGKILL') {
  const mine = owned(root).map((one) => one.pid)
  for (const pid of pids) if (mine.includes(pid)) send(pid, signal)
  let others = pids.filter((pid) => !mine.includes(pid))
  // One on its way out has already lost its command and folder, so it gets time to be gone.
  for (const deadline = Date.now() + 2000; others.length; pause(100)) {
    const all = table()
    others = others.filter((pid) => all.has(pid) && !all.get(pid).state.startsWith('Z'))
    if (Date.now() >= deadline) break
  }
  if (!others.length) return
  console.error(`recorded processes are live and not seen in ${root}, so they are not signalled: ${others.join(' ')}`)
  process.exitCode = 1
}

/** Cleanup in a `finally`: its failure fails the run without taking the place of the body's. */
export function tidy(cleanup) {
  try {
    cleanup()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}

/** A stop signal ends the run through `exit`, so the last check still runs. Only for a script that waits asynchronously. */
export function exitOnStop() {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1))
}

/** Kills all that `root` owns and returns it once none of it is left. */
export function endOwned(root, { cleanupTimeoutMs = 10_000 } = {}) {
  const ended = new Map(), deadline = Date.now() + cleanupTimeoutMs
  for (let left = owned(root); left.length; left = owned(root)) {
    assert.ok(Date.now() < deadline, `processes did not end:\n${listed(left)}`)
    for (const one of left) {
      ended.set(one.pid, one)
      send(one.pid, 'SIGKILL')
    }
    pause(25)
  }
  return [...ended.values()]
}

/** A comparison's last check, for its `exit`: what is still live after `settleMs` is ended and fails it. */
export function auditScratch(root, settleMs = 2000) {
  try {
    // A process already on its way out is not left behind.
    for (const deadline = Date.now() + settleMs; owned(root).length && Date.now() < deadline;) pause(100)
    const left = endOwned(root)
    if (!left.length) return
    console.error(`processes were left running, and are ended now:\n${listed(left)}`)
  } catch (error) {
    console.error(error)
  }
  process.exitCode = 1
}
