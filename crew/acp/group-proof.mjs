const ACP_PS_TIMEOUT_MS = 1000
const ACP_KILL_PROOF_MS = 5000

export function proveGroupDead({ pid, probeMarker, hasGroupMarker, hasExitMarker, kill, spawnSync, now, sleep, pollMs, liveness: LIVENESS }) {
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
  try { kill(-pgid, 'SIGKILL') } catch (err) { if (err?.code === 'ESRCH') return { liveness: LIVENESS.DEAD, reason: 'signal-esrch' } }
  return probeBounded(ACP_KILL_PROOF_MS)
}
