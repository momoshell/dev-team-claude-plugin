// Read-only process identities for forced seat teardown. A row's `identity` differs once its pid is reused and
// `started` rises with creation order. A process that cannot be read is left out; a table with no readable process is null.
import * as nodeFs from 'node:fs'
import { fileURLToPath } from 'node:url'

const DARWIN_HELPER = fileURLToPath(new URL('./darwin-process-identities.rb', import.meta.url))

export function processIdentities({ spawnSync, timeout, platform = process.platform, fs = nodeFs }) {
  function linuxRow(pid) {
    let fd = null
    try {
      fd = fs.openSync(`/proc/${pid}/stat`, 'r')
      // Start ticks repeat within one tick, so they are paired with the inode of this process's procfs record.
      const { ino } = fs.fstatSync(fd)
      const text = String(fs.readFileSync(fd, 'utf8'))
      // The command name may hold spaces and parentheses, so fields are counted after its last `)`.
      const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
      const ppid = Number(fields[1]), pgid = Number(fields[2]), ticks = fields[19]
      return /^\d+$/.test(ticks) ? { pid, ppid, pgid, started: BigInt(ticks), identity: `${ticks}:${ino}` } : null
    } catch { return null } finally { if (fd != null) try { fs.closeSync(fd) } catch {} }
  }

  function darwinRows(args) {
    const result = spawnSync('/usr/bin/ruby', ['--disable-gems', DARWIN_HELPER, ...args], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' })
    if (result?.status !== 0) return null
    const rows = []
    for (const line of String(result.stdout).split('\n').filter(Boolean)) {
      const match = /^(\d+) (\d+) (\d+) (\d+)$/.exec(line)
      if (!match) return null
      // The unique id stays a string or BigInt: it is 64 bits wide.
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: BigInt(match[4]), identity: match[4] })
    }
    return rows
  }

  // procfs lists the PIDs of the namespace that mounted it and `kill` takes ours. A single NSpid entry means they match.
  const ownProcfs = () => /^NSpid:[ \t]+\d+$/m.test(String(fs.readFileSync('/proc/self/status', 'utf8')))

  function snapshot() {
    try {
      if (platform === 'linux' && !ownProcfs()) return null
      const rows = platform === 'linux'
        ? fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map((name) => linuxRow(Number(name))).filter(Boolean)
        : platform === 'darwin' ? darwinRows([]) : null
      // A scan that could not read even this process is not a table, and must not pass for an empty sweep.
      return rows?.length ? new Map(rows.map((row) => [row.pid, row])) : null
    } catch { return null }
  }

  function readIdentity(pid) {
    try {
      const row = platform === 'linux' ? linuxRow(pid)
        : platform === 'darwin' ? darwinRows([String(pid)])?.find((found) => found.pid === pid) : null
      return row?.identity ?? null
    } catch { return null }
  }

  return { snapshot, readIdentity }
}
