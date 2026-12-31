// Under `node --test`: builds this tree's `crew` and runs `crew pause` on lanes it may not read.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const onPath = [...(process.env.PATH || '').split(delimiter).filter(Boolean), join(homedir(), '.blood', 'bin')]
const blood = process.env.BLOOD_BIN || onPath.map((dir) => join(dir, 'blood')).find(existsSync) || 'blood'

test('native crew pause distinguishes unreadable lanes from missing lanes', { timeout: 600_000 }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'crew-pause-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  chmodSync(scratch, 0o755)
  const built = join(scratch, 'crew')
  const build = spawnSync(blood, ['build', 'crew.main', '-o', built], { cwd: source, encoding: 'utf8' })
  assert.equal(build.status, 0, `${build.error ?? ''}${build.stdout}${build.stderr}`)

  const home = join(scratch, 'home')
  const lane = join(home, '.crew/dt-alpha/alpha')
  const spec = join(lane, 'task/lean.json')
  const members = join(lane, 'crew.json')
  mkdirSync(join(lane, 'task'), { recursive: true })
  writeFileSync(spec, '{"id":"alpha"}')
  writeFileSync(members, '{"members":{"planner":{"agent":"pi"}}}')
  // Root may read anything, so it runs the children as nobody.
  const who = process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {}
  const pause = (name) => {
    const out = spawnSync(built, ['pause', name], { ...who, cwd: scratch, env: { ...process.env, HOME: home, CREW_NO_NODE: '1' }, encoding: 'utf8', timeout: 30_000 })
    return [out.status, out.stdout, out.stderr]
  }
  const refused = (name, why) => [1, '', `crew pause: lane ${name} ${why}\n`]
  const state = () => ['.', ...readdirSync(home, { recursive: true }).sort()].map((name) => {
    const at = join(home, name)
    const stat = lstatSync(at)
    return [name, stat.mode, stat.mtimeMs, stat.isFile() ? readFileSync(at, 'utf8') : null]
  })

  assert.deepEqual(pause('nope'), refused('nope', 'was not found'))
  assert.deepEqual(pause('alpha'), refused('alpha', 'cannot be read: task journal was not recorded'))
  for (const [path, mode] of [[lane, 0o000], [lane, 0o111], [spec, 0o000], [members, 0o000]]) {
    const before = state()
    const was = statSync(path).mode
    let got
    chmodSync(path, mode)
    try {
      assert.notEqual(spawnSync(path === lane ? 'ls' : 'cat', [path], who).status, 0, `${path} is still readable`)
      got = pause('alpha')
    } finally {
      chmodSync(path, was)
    }
    assert.deepEqual(got, refused('alpha', `cannot be read: ${path}: EACCES`), `${path} at mode ${mode.toString(8)}`)
    assert.deepEqual(state(), before)
  }
})
