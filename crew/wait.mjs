// crew wait <lane> [<lane>…] — block until a named lane is no longer running, print the row of each one
// that is not, and name the lanes still running.
//
// Reads local lane journals and run PIDs. Starts no model, takes no lock and writes nothing, so ending
// the command has no effect on a lane.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { inboxReader, laneLine, printable } from './lanes.mjs'

export async function main(argv = process.argv.slice(2), deps = {}) {
  const d = { root: join(homedir(), '.crew'), pollMs: 1000, sleep: delay, stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text), ...deps }
  const lanes = [...new Set(argv)]
  if (!lanes.length || lanes.some((lane) => lane.startsWith('-'))) {
    d.stderr('usage: crew wait <lane> [<lane>…]\n')
    return 2
  }
  // A reader remembers its PID probes, so each sample makes its own: a memo would hide a death.
  const sample = () => {
    const reader = inboxReader({ root: d.root, archiveRoot: d.archiveRoot, alive: d.alive })
    return lanes.map((lane) => ({ lane, run: reader.named(lane) }))
  }
  let samples = sample()
  const unknown = samples.filter(({ run }) => !run).map(({ lane }) => lane)
  if (unknown.length) {
    d.stderr(`crew wait: no lane ${printable(unknown.join(', '))}\n`)
    return 1
  }
  while (samples.every(({ run }) => run?.inbox.active)) {
    await d.sleep(d.pollMs)
    samples = sample()
  }
  const lines = []
  // Every settled lane: one left out would be in neither list, and the next wait would not name it.
  for (const { lane, run } of samples.filter(({ run }) => !run?.inbox.active)) {
    lines.push(run ? laneLine(run) : `${lane} | unknown | the lane can no longer be read`)
    if (run?.stop_question) lines.push(`question: ${run.stop_question}`)
    if (run?.stop_summary && !run.overlap_chained) lines.push(`summary: ${run.stop_summary}`)
  }
  lines.push(`Still running: ${samples.filter(({ run }) => run?.inbox.active).map(({ lane }) => lane).join(', ') || 'none'}`)
  d.stdout(`${lines.map(printable).join('\n')}\n`)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
