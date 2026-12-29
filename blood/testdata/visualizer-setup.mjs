// `npm test`'s setup: builds the crew binary the visualizer server starts, once, and runs the test files
// with DEVTEAM_CREW_BIN naming it. Arguments are passed to `node --test`.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The order of `test/blood.test.mjs`, so one `npm test` checks and builds with the same compiler.
const blood = process.env.BLOOD_BIN
  || [...(process.env.PATH || '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'blood')), join(homedir(), '.blood/bin/blood')].find((path) => existsSync(path))
  || 'blood'
const out = mkdtempSync(join(tmpdir(), 'crew-viz-test-'))
let status = 1
try {
  // Always this checkout's build: a DEVTEAM_CREW_BIN from the shell could be another one.
  const binary = join(out, 'crew')
  const built = spawnSync(blood, ['build', 'crew.main', '-o', binary], { cwd: resolve(fileURLToPath(import.meta.url), '../..'), stdio: ['ignore', 'ignore', 'inherit'] })
  if (built.status === 0) status = spawnSync(process.execPath, ['--test', ...process.argv.slice(2)], { env: { ...process.env, DEVTEAM_CREW_BIN: binary }, stdio: 'inherit' }).status ?? 1
  else process.stderr.write(`visualizer-setup: the crew binary was not built: ${built.error?.message ?? `exit ${built.status}`}\n`)
} finally {
  rmSync(out, { recursive: true, force: true })
}
process.exitCode = status
