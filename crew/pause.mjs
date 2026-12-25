// crew pause <lane> — ask a running lane to stop cleanly after its current stage.
//
// The request goes into the running invocation's own directory (crew/pause-state.mjs); the loop takes it
// between stages. No process is signalled, and a refused request writes nothing.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLeanSource } from './lean-source.mjs'
import { liveInvocation, requestPause } from './pause-state.mjs'
import { probeAlive } from './run-pid.mjs'

export function main(argv = process.argv.slice(2), deps = {}) {
  const d = { root: join(homedir(), '.crew'), alive: probeAlive, stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  if (argv.length !== 1 || argv[0].startsWith('-')) {
    d.stderr('usage: crew pause <lane>\n')
    return 2
  }
  const [lane] = argv
  const refuse = (why) => {
    d.stderr(`crew pause: lane ${lane} ${why}\n`)
    return 1
  }
  const source = createLeanSource({ crewRoot: d.root, archiveRoot: d.archiveRoot, alive: d.alive })
  const found = source.resolveLane(lane)
  if (!found) return refuse('was not found')
  if (found.archived) return refuse('is archived')
  const { rows, error } = source.readJournalRows(found)
  if (error) return refuse(`cannot be read: ${error}`)
  if (rows.some((row) => row.event === 'pr')) return refuse('already has a recorded PR; only the CI wait is left')
  const live = liveInvocation(join(found.dir, 'task'), d.alive)
  if (!live || !requestPause(live)) return refuse('is not running')
  d.stdout(`crew pause: lane=${lane} stops after its current stage; resume it with crew finish ${lane} --return <file>\n`)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
