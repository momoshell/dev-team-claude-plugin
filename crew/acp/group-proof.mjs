import { processIdentities } from './process-identities.mjs'

const ACP_PS_TIMEOUT_MS = 1000
const ACP_KILL_PROOF_MS = 5000

// What the group kill may miss: members of the seat group, which can leave it at any moment before the kill, and
// processes outside it whose parents lead back into it, which the kill would reparent out of reach.
// `anchored` is shown both scans and vouches that the group numbered after the wrapper pid is still the seat's.
// Call before the group SIGKILL. The returned function signals the survivors after it and reports what it did.
export function descendantSweep({ pgid, anchored, spawnSync, kill, io }) {
  const identities = processIdentities({ spawnSync, timeout: ACP_PS_TIMEOUT_MS, ...io })
  const rows = identities.snapshot()
  // Rows are read one at a time, so a pid reused mid-scan can splice in a stranger. A second look must agree.
  const again = rows && identities.snapshot()
  const unswept = !again ? 'unreadable-table' : anchored(rows, again) ? null : 'unproven-leader'
  const held = (row) => again.get(row.pid)?.identity === row.identity
  const recorded = unswept ? [] : [...rows.values()].filter((row) => {
    if (row.pid === pgid) return false
    // Membership of the wrapper's group is proof enough, so a reparented member needs no parent chain.
    if (row.pgid === pgid) return held(row)
    const seen = new Set()
    for (let at = row; !seen.has(at.pid);) {
      const parent = rows.get(at.ppid)
      if (!parent || parent.started > at.started || !held(at) || again.get(at.pid).ppid !== at.ppid) return false
      if (parent.pgid === pgid) return held(parent)
      seen.add(at.pid)
      at = parent
    }
    return false
  })
  return () => {
    if (unswept) return { unswept }
    let signalled = 0
    // Each pid is signalled only while it still reads as the recorded process.
    for (const { pid, identity } of recorded) {
      if (identities.readIdentity(pid) !== identity) continue
      try { kill(pid, 'SIGKILL'); signalled += 1 } catch {}
    }
    return { recorded: recorded.length, signalled, skipped: recorded.length - signalled }
  }
}

export function proveGroupDead({ pid, probeMarker, hasGroupMarker, hasExitMarker, kill, spawnSync, now, sleep, pollMs, liveness: LIVENESS, reap = null }) {
  const pgid = Number(pid)
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return { liveness: LIVENESS.UNKNOWN, reason: 'invalid-pgid' }

  function groupAllZombie() {
    // A Z state means the kernel holds the exit status for an unreaped parent.
    let result = null
    try {
      result = spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: ACP_PS_TIMEOUT_MS })
    } catch { return false }
    if (!result || result.status !== 0) return false
    const stats = []
    for (const line of String(result.stdout || '').split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 2 || Number(parts[0]) !== pgid) continue
      stats.push(parts.slice(1).join(''))
    }
    return stats.length > 0 && stats.every((stat) => stat.startsWith('Z'))
  }

  // Only ESRCH settles anything here: without its marker a live or unreadable group stays unproven.
  function ownedGroupGone() {
    try { kill(-pgid, 0); return false } catch (err) { return err?.code === 'ESRCH' }
  }

  // One look at the seat's process group. The exit marker only says the leader left, so it never decides this.
  function probeGroup() {
    let liveness = probeMarker()
    // A marker that is gone proves nothing; the detached child's pid is the group this client owns.
    if (liveness === LIVENESS.UNKNOWN && !hasGroupMarker() && ownedGroupGone()) liveness = LIVENESS.DEAD
    return { liveness, reason: liveness === LIVENESS.DEAD && hasExitMarker() ? 'exit-marker' : 'probe' }
  }
  function probeOnce() {
    const probe = probeGroup()
    if (probe.liveness === LIVENESS.DEAD) return probe
    if (groupAllZombie()) return { liveness: LIVENESS.DEAD, reason: 'zombie-group' }
    return probe
  }

  function probeBounded(windowMs) {
    const deadline = now() + windowMs
    const maxPolls = Math.ceil(windowMs / pollMs) + 1
    let last = { liveness: LIVENESS.UNKNOWN, reason: 'probe' }
    for (let poll = 0; poll < maxPolls && now() < deadline; poll += 1) {
      last = probeOnce()
      if (last.liveness === LIVENESS.DEAD) return last
      sleep(pollMs)
    }
    return last
  }

  const gone = probeOnce()
  if (gone.liveness === LIVENESS.DEAD) return gone
  try { kill(-pgid, 'SIGTERM') } catch {}
  const deadline = now() + 5000
  while (now() < deadline) {
    const proof = probeOnce()
    if (proof.liveness === LIVENESS.DEAD) return proof
    sleep(pollMs)
  }
  // The caller passes `reap` only while the wrapper is unreaped, so its pid still names this group and no other.
  // The wrapper may have exited, but a process found under its pid must still be it.
  const anchored = (rows) => { const leader = rows.get(pgid); return !leader || (leader.ppid === reap.parent && leader.pgid === pgid) }
  const sweep = reap && descendantSweep({ pgid, anchored, spawnSync, kill, io: reap.io })
  let proof = null
  try { kill(-pgid, 'SIGKILL') } catch (err) { if (err?.code === 'ESRCH') proof = { liveness: LIVENESS.DEAD, reason: 'signal-esrch' } }
  proof ??= probeBounded(ACP_KILL_PROOF_MS)
  // The group's result is already settled, so the sweep only adds its report.
  return sweep ? { ...proof, descendants: sweep() } : proof
}
