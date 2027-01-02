// `crew where` and `crew update` of a built crew against bin/crew.mjs, then what only Blood does:
// the toolchain refusal, the build, its record and the link. Every run has a throwaway home, a
// throwaway HOME and a local bare repository as `origin`.
//
//   node testdata/update-world.mjs <crew> <scratch>          stand-in `blood` and `npm`
//   node testdata/update-world.mjs <crew> <scratch> --real   the documented first install with the
//                                                            real toolchain; `npm` stays a stand-in
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [binary, at, mode] = process.argv.slice(2).map((arg) => arg.startsWith('--') ? arg : resolve(arg))
assert.ok(binary && at, 'usage: update-world.mjs <crew> <scratch> [--real]')
const checkout = join(dirname(fileURLToPath(import.meta.url)), '../..')
const scratch = realpathSync(mkdtempSync(join(at, 'update-world-')))

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
function git(dir, ...args) {
  const out = spawnSync('git', ['-C', dir, ...args], { env: { ...process.env, ...gitEnv }, encoding: 'utf8' })
  assert.equal(out.status, 0, `git ${args.join(' ')}: ${out.stderr}`)
  return out.stdout.trim()
}
function script(path, body) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}
function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
}

const PIN = '0.0.26'
const manifest = (pin) => `package {\n    name: "crew",\n    toolchain: "${pin}",\n}\n`

/// A seed repository, its bare `origin` and a home on `stable` cloned from it.
function world(name, files = { README: 'one\n' }, format = 'sha1') {
  const root = join(scratch, name)
  const [seed, origin, home, user, bin] = ['seed', 'origin.git', 'home', 'user', 'bin'].map((part) => join(root, part))
  mkdirSync(seed, { recursive: true })
  mkdirSync(user)
  git(seed, 'init', '-q', '-b', 'main', `--object-format=${format}`)
  put(seed, files)
  git(seed, 'add', '-A')
  git(seed, 'commit', '-qm', 'one')
  git(root, 'clone', '-q', '--bare', seed, origin)
  git(root, 'clone', '-q', origin, home)
  git(home, 'checkout', '-qb', 'stable')
  put(home, { 'node_modules/.keep': '', 'visualizer/web/dist/index.html': '' })
  script(join(bin, 'npm'), 'echo "$*" >> "$NPM_LOG"')
  script(join(bin, 'blood'), `# What another program does meanwhile, told \$1.
if [ -e "$MEANWHILE" ]; then . "$MEANWHILE"; fi
if [ "$1" = --version ]; then
  # Stands in for another fetch that moves origin/main while the version is probed.
  if [ -e "$MOVE_TO" ]; then git -C "$CREW_HOME" update-ref refs/remotes/origin/main "$(cat "$MOVE_TO")"; fi
  echo "blood ${PIN} (stand-in)"; exit 0
fi
# What the compiler was given: the names in its folder and the text of \`new\`.
{ ls; if [ -e new ]; then cat new; fi; } > "$SEEN"
if [ -e "$FAIL_BUILD" ]; then cat "$FAIL_BUILD" >&2; exit 1; fi
if [ -e "$FAIL_SMOKE" ]; then { echo '#!/bin/sh'; cat "$FAIL_SMOKE"; } > "$4"; chmod +x "$4"; exit 0; fi
# Stands in for a commit made on the home while it compiles.
if [ -e "$MOVE_HEAD" ]; then git -C "$CREW_HOME" commit -q --allow-empty -m meanwhile; fi
cp "$CREW_UNDER_TEST" "$4"`)
  const env = {
    ...gitEnv, PATH: `${bin}:${process.env.PATH}`, HOME: user, CREW_HOME: home, BLOOD_BIN: join(bin, 'blood'),
    NPM_LOG: join(root, 'npm.log'), FAIL_BUILD: join(root, 'fail-build'), CREW_UNDER_TEST: binary,
    MOVE_TO: join(root, 'move-to'), SEEN: join(root, 'seen'), FAIL_SMOKE: join(root, 'fail-smoke'), MEANWHILE: join(root, 'meanwhile'), MOVE_HEAD: join(root, 'move-head'),
  }
  const push = (changes, message = 'more') => {
    put(seed, changes)
    git(seed, 'add', '-A')
    git(seed, 'commit', '-qm', message)
    git(seed, 'push', '-q', origin, 'main')
  }
  return { root, seed, origin, home, user, env, push, head: () => git(home, 'rev-parse', 'HEAD') }
}

function run(program, args, w, env = {}) {
  const [file, argv] = program === 'node' ? [process.execPath, [join(checkout, 'bin/crew.mjs'), ...args]] : [program, args]
  const out = spawnSync(file, argv, { cwd: w.root, env: { ...w.env, ...env }, encoding: 'utf8' })
  const plain = (text) => text.replaceAll(w.root, 'ROOT').replace(/\b[0-9a-f]{7,40}\b/g, 'SHA')
  return { status: out.status, stdout: plain(out.stdout), stderr: plain(out.stderr) }
}

/// The same arrangement run by Node and by Blood answers the same. `tail` is what only Blood adds.
function same(name, args, status, arrange = () => {}, tail = '') {
  const [node, blood] = ['node', binary].map((program, i) => {
    const w = world(`${name}-${i}`)
    arrange(w)
    return run(program, args, w)
  })
  assert.equal(node.status, status, `${name}: ${node.stderr}`)
  // Only Blood has `update --wait`, and its usage line says so.
  const stderr = node.stderr.replace('usage: crew update [--force]', 'usage: crew update [--force | --wait]')
  assert.deepEqual(blood, { ...node, stdout: node.stdout + tail, stderr }, name)
}

function compare() {
  same('where', ['where'], 0, () => {}, 'binary  not built\n')
  same('off-stable', ['update'], 1, (w) => git(w.home, 'checkout', '-q', 'main'))
  same('local', ['update'], 1, (w) => put(w.home, { README: 'edited\n' }))
  same('forward', ['update'], 0, (w) => w.push({ README: 'two\n' }))
  same('install', ['update'], 0, (w) => w.push({ 'package.json': '{}\n' }))
  same('current', ['update'], 0)
  same('forced-off-stable', ['update', '--force'], 1, (w) => git(w.home, 'checkout', '-q', 'main'))
  same('untracked', ['update'], 0, (w) => put(w.home, { stray: 'x\n' }))
  same('npm-fails', ['update'], 1, (w) => {
    w.push({ 'package.json': '{}\n' })
    script(join(w.root, 'bin/npm'), 'echo bad >&2; exit 3')
  })
  same('diverged', ['update'], 1, (w) => {
    git(w.home, 'commit', '-q', '--allow-empty', '-m', 'mine')
    w.push({ README: 'two\n' })
  })
  // A relative or empty PATH entry starts where the command does: the home for npm, here for git.
  for (const [name, entry, at] of [['relative-npm', 'tools', 'tools/npm'], ['empty-path-npm', '', 'npm']]) {
    same(name, ['update'], 0, (w) => {
      w.push({ 'package.json': '{}\n' })
      w.env.PATH = `${entry}:${w.env.PATH}`
      script(join(w.home, at), 'echo home-npm')
      script(join(w.root, at), 'echo caller-npm')
    })
  }
  same('relative-git', ['where'], 0, (w) => {
    w.env.PATH = `tools:${w.env.PATH}`
    script(join(w.root, 'tools/git'), 'echo caller-git')
  }, 'binary  not built\n')
  // With no PATH at all, neither searches the folder it was started in.
  same('no-path', ['where'], 0, (w) => {
    delete w.env.PATH
    script(join(w.root, 'git'), 'echo caller-git')
  }, 'binary  not built\n')
  same('where-extra', ['where', 'extra'], 2)
  same('bogus', ['update', '--bogus'], 2)
  same('twice', ['update', '--force', '--force'], 2)
}

function install() {
  const w = world('install', { README: 'one\n' })
  const built = join(w.home, 'bin/crew')
  const link = join(w.user, '.local/bin/crew')

  // The fetched package needs a Blood that is not there: refused before the home moves.
  w.push({ 'blood/package.blood': manifest('9.9.9') })
  const before = w.head()
  // A local replacement of the incoming manifest, naming the pin at hand, does not stand in for it.
  git(w.home, 'fetch', '-q', 'origin')
  const incoming = git(w.home, 'rev-parse', 'origin/main:blood/package.blood')
  put(w.root, { pinned: manifest(PIN) })
  git(w.home, 'replace', incoming, git(w.home, 'hash-object', '-w', join(w.root, 'pinned')))
  let out = run(binary, ['update'], w)
  assert.equal(out.status, 1)
  assert.equal(out.stderr, `crew update: needs Blood 9.9.9; found blood ${PIN} at ROOT/bin/blood (looked at BLOOD_BIN, PATH and ~/.blood/bin/blood)\n`)
  // A PATH with the host's tools and no `blood`, wherever the host keeps them.
  const tools = join(w.root, 'tools')
  mkdirSync(tools)
  for (const name of ['git', 'pgrep', 'ps', 'lsof']) {
    const found = process.env.PATH.split(':').filter(Boolean).map((dir) => join(dir, name)).find((file) => existsSync(file))
    if (found) symlinkSync(found, join(tools, name))
  }
  out = run(binary, ['update'], w, { BLOOD_BIN: '', PATH: tools })
  assert.match(out.stderr, /^crew update: needs Blood 9\.9\.9; found nothing \(looked at BLOOD_BIN, PATH and ~\/\.blood\/bin\/blood\)\n$/)
  assert.equal(w.head(), before)
  assert.equal(existsSync(built), false)
  git(w.home, 'replace', '-d', incoming)

  // A file of the user's beside the record keeps its contents.
  put(w.home, { 'bin/crew.commit.tmp': 'mine\n' })
  const staging = () => readdirSync(join(w.home, 'bin')).filter((name) => name.startsWith('.crew-build-'))
  w.push({ 'blood/package.blood': manifest(PIN) })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(readFileSync(`${built}.commit.tmp`, 'utf8'), 'mine\n')
  assert.deepEqual(staging(), [])
  const record = () => readFileSync(`${built}.commit`, 'utf8')
  assert.equal(record(), `${w.head()} ${createHash('sha256').update(readFileSync(built)).digest('hex')}\n`)
  assert.equal(readlinkSync(link), built)
  assert.ok(run(binary, ['where'], w).stdout.endsWith('binary  ROOT/home/bin/crew SHA\n'))
  assert.equal(git(w.home, 'status', '--porcelain', '--untracked-files=no'), '')

  // Nothing under blood/ changed, so nothing is built: a build would fail.
  writeFileSync(w.env.FAIL_BUILD, 'boom\n')
  w.push({ README: 'two\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)

  // A failed build leaves the old binary and its record.
  const [old, recorded] = [readFileSync(built), record()]
  w.push({ 'blood/new': 'x\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 1)
  assert.equal(out.stderr, 'crew update: blood build crew.main: boom\n')
  assert.ok(readFileSync(built).equals(old), 'bin/crew changed')
  assert.equal(record(), recorded)
  assert.deepEqual(staging(), [])
  rmSync(w.env.FAIL_BUILD)
  // A compiler that says nothing, and a binary that runs but fails or is killed.
  writeFileSync(w.env.FAIL_BUILD, '')
  out = run(binary, ['update'], w)
  assert.equal(out.stderr, 'crew update: blood build crew.main: it failed and printed nothing\n')
  rmSync(w.env.FAIL_BUILD)
  for (const [body, why] of [['exit 1', 'exit status 1'], ['kill -9 $$', 'ended by SIGKILL']]) {
    writeFileSync(w.env.FAIL_SMOKE, `${body}\n`)
    out = run(binary, ['update'], w)
    assert.equal(out.stderr, `crew update: blood build crew.main: the new binary does not run: where: ${why}\n`)
    assert.ok(readFileSync(built).equals(old), 'bin/crew changed')
    assert.deepEqual(staging(), [])
  }
  rmSync(w.env.FAIL_SMOKE)

  // A local replacement of the built commit's tree does not hide the build that is still owed.
  const tree = git(w.home, 'rev-parse', `${recorded.split(' ')[0]}:blood`)
  git(w.home, 'replace', tree, git(w.home, 'rev-parse', 'HEAD:blood'))
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record().split(' ')[0], w.head())
  git(w.home, 'replace', '-d', tree)

  // The program finds the home it lives in through the link.
  out = run(link, ['where'], w, { CREW_HOME: '' })
  assert.ok(out.stdout.startsWith('home    ROOT/home\n'), out.stdout + out.stderr)

  // A binary other than the recorded one has no commit, and is built again.
  writeFileSync(built, readFileSync(built).subarray(0, -1))
  assert.ok(run(binary, ['where'], w).stdout.endsWith('binary  ROOT/home/bin/crew commit not recorded\n'))
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.ok(run(binary, ['where'], w).stdout.endsWith('binary  ROOT/home/bin/crew SHA\n'))

  // A record that names no commit is not believed, so the binary is built again.
  const hash = () => createHash('sha256').update(readFileSync(built)).digest('hex')
  writeFileSync(`${built}.commit`, `HEAD ${hash()}\n`)
  assert.ok(run(binary, ['where'], w).stdout.endsWith('binary  ROOT/home/bin/crew commit not recorded\n'))
  w.push({ 'blood/new': 'y\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record(), `${w.head()} ${hash()}\n`)

  // origin/main moves to another pin after the fetch: the home ends on the commit that was checked.
  git(w.seed, 'checkout', '-qb', 'side')
  put(w.seed, { 'blood/package.blood': manifest('9.9.9') })
  git(w.seed, 'commit', '-qam', 'another pin')
  git(w.seed, 'push', '-q', w.origin, 'side')
  writeFileSync(w.env.MOVE_TO, git(w.seed, 'rev-parse', 'HEAD'))
  git(w.seed, 'checkout', '-q', 'main')
  w.push({ 'blood/new': 'z\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(w.head(), git(w.seed, 'rev-parse', 'main'))
  rmSync(w.env.MOVE_TO)

  // The recorded commit's files are compiled, whatever the working folder holds: a tracked file
  // edited by a checkout hook, by npm or behind Git's index flags, and files Git does not track.
  const seen = () => readFileSync(w.env.SEEN, 'utf8')
  const listed = 'new\nother\npackage.blood\ncommitted\n'
  w.push({ 'blood/new': 'committed\n', 'blood/other': 'a\n' })
  script(join(w.home, '.git/hooks/post-merge'), 'echo hooked > "$CREW_HOME/blood/new"')
  script(join(w.root, 'bin/npm'), 'echo npm > "$CREW_HOME/blood/other"')
  w.push({ 'package.json': '{ }\n' })
  put(w.home, { 'blood/extra.blood': 'x\n', 'blood/ignored.blood': 'y\n' })
  appendFileSync(join(w.home, '.git/info/exclude'), 'blood/ignored.blood\n')
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(seen(), listed)
  assert.equal(record(), `${w.head()} ${hash()}\n`)
  assert.equal(readFileSync(join(w.home, 'blood/new'), 'utf8'), 'hooked\n')
  assert.equal(readFileSync(join(w.home, 'blood/other'), 'utf8'), 'npm\n')
  assert.ok(existsSync(join(w.home, 'blood/extra.blood')))
  rmSync(join(w.home, '.git/hooks/post-merge'))
  git(w.home, 'checkout', '-q', 'blood')
  for (const [i, flag] of ['--assume-unchanged', '--skip-worktree'].entries()) {
    git(w.home, 'update-index', flag, 'blood/new')
    writeFileSync(join(w.home, 'blood/new'), 'hidden\n')
    w.push({ 'blood/other': `${i}\n` })
    out = run(binary, ['update'], w)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(seen(), listed, flag)
    git(w.home, 'update-index', flag.replace('--', '--no-'), 'blood/new')
    git(w.home, 'checkout', '-q', 'blood/new')
  }
  assert.equal(git(w.home, 'status', '--porcelain', '--untracked-files=no'), '')

  // HEAD moves while it compiles: the record names the commit that was exported.
  writeFileSync(w.env.MOVE_HEAD, '')
  w.push({ 'blood/other': 'b\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record(), `${git(w.home, 'rev-parse', 'HEAD~1')} ${hash()}\n`)
  rmSync(w.env.MOVE_HEAD)
  // `stable` ahead of origin/main is built from `stable`.
  put(w.home, { 'blood/other': 'ahead\n' })
  git(w.home, 'commit', '-qam', 'ahead')
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record(), `${w.head()} ${hash()}\n`)
  // The compiler it needs is the one its own commit pins.
  put(w.home, { 'blood/package.blood': manifest('9.9.9') })
  git(w.home, 'commit', '-qam', 'ahead with another pin')
  out = run(binary, ['update'], w)
  assert.match(out.stderr, /^crew update: needs Blood 9\.9\.9; found /)
  git(w.home, 'reset', '-q', '--hard', 'origin/main')

  // Something starts from the home while the toolchain is probed, then while it compiles.
  const pid = join(w.root, 'pid')
  put(w.home, { 'idle.sh': 'sleep 30\n:\n' })
  for (const [when, said] of [['--version', /1 process\(es\) run from ROOT\/home; updating would change code/], ['build', /1 process\(es\) started from ROOT\/home during the build, such as (?:\d+|SHA) sh ROOT\/home\/idle\.sh; bin\/crew was not replaced/]]) {
    w.push({ 'blood/other': `during ${when}\n` })
    const [head, was] = [w.head(), readFileSync(built)]
    writeFileSync(w.env.MEANWHILE, `if [ "$1" = ${when} ]; then sh "$CREW_HOME/idle.sh" > /dev/null 2>&1 & echo $! > '${pid}'; fi\n`)
    out = run(binary, ['update'], w)
    const started = Number(readFileSync(pid, 'utf8'))
    assert.ok(started > 1, out.stderr)
    process.kill(started, 'SIGKILL')
    rmSync(w.env.MEANWHILE)
    assert.equal(out.status, 1)
    assert.match(out.stderr, said)
    assert.equal(w.head() === head, when === '--version')
    assert.ok(readFileSync(built).equals(was), 'bin/crew changed')
    assert.deepEqual(staging(), [])
    out = run(binary, ['update'], w)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(record(), `${w.head()} ${hash()}\n`)
  }

  // The compiler gets the committed bytes, whatever Git is told by the checkout's
  // attributes, tracked or not, by its settings, or by the user's own files.
  const filter = [['filter.f.smudge', 'sed s/committed/filtered/'], ['filter.f.clean', 'sed s/filtered/committed/']]
  const asUser = { GIT_CONFIG_GLOBAL: undefined, XDG_CONFIG_HOME: undefined }
  const hook = join(w.root, 'hooks/post-index-change')
  script(hook, 'echo hooked > "$SEEN.hooked"')
  for (const [i, [name, settings, home, user]] of [
    ['info/attributes', filter, { '.git/info/attributes': 'new filter=f\n' }, {}],
    ['an untracked .gitattributes', [], { '.gitattributes': 'new text eol=crlf\n' }, {}],
    ["the user's line endings", [], {}, { '.gitconfig': '[core]\n\tautocrlf = true\n' }],
    ["the user's attributes", [], {}, { '.config/git/attributes': 'new text eol=crlf\n' }],
    ['a sparse checkout', [['core.sparseCheckout', 'true']], { '.git/info/sparse-checkout': '/*\n!/new\n' }, {}],
  ].entries()) {
    for (const [key, value] of settings) git(w.home, 'config', key, value)
    put(w.home, home)
    put(w.user, user)
    w.push({ 'blood/other': `attributes ${i}\n` })
    out = run(binary, ['update'], w, asUser)
    assert.equal(out.status, 0, `${name}: ${out.stderr}`)
    assert.equal(seen(), listed, name)
    for (const file of Object.keys(home)) rmSync(join(w.home, file))
    for (const file of Object.keys(user)) rmSync(join(w.user, file))
    for (const [key] of settings) git(w.home, 'config', '--unset', key)
    git(w.home, 'rm', '-rq', '--cached', '.')
    git(w.home, 'reset', '-q', '--hard')
  }
  // Nor do the commit's own attributes change them.
  for (const [attribute, text] of [['text eol=crlf', 'committed\n'], ['ident', '$Id$ committed\n'], ['working-tree-encoding=ISO-8859-1', 'committed \u00e9\n']]) {
    const latin = attribute.startsWith('working')
    w.push({ 'blood/.gitattributes': `new ${attribute}\n`, 'blood/new': Buffer.from(text, latin ? 'latin1' : 'utf8') })
    out = run(binary, ['update'], w)
    assert.equal(out.status, 0, `${attribute}: ${out.stderr}`)
    assert.equal(seen(), listed.replace('committed\n', text), attribute)
  }
  w.push({ 'blood/.gitattributes': '', 'blood/new': 'committed\n' })
  // Nor does a hook of the user's run for the export.
  git(w.home, 'config', 'core.hooksPath', dirname(hook))
  w.push({ 'blood/other': 'hooks\n' })
  script(join(w.root, 'bin/npm'), 'rm -f "$SEEN.hooked"')
  w.push({ 'package.json': '{  }\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(existsSync(`${w.env.SEEN}.hooked`), false)
  git(w.home, 'config', '--unset', 'core.hooksPath')

  // A caller's Git folder does not stand in for the home's, as it does in Node.
  const other = world('elsewhere')
  other.push({ 'blood/package.blood': manifest(PIN), 'blood/new': 'elsewhere\n' })
  const redirect = { GIT_DIR: join(other.home, '.git'), GIT_WORK_TREE: other.home }
  const told = spawnSync(binary, ['where'], { env: { ...w.env, ...redirect }, encoding: 'utf8' })
  assert.ok(told.stdout.includes(`\nhead    ${git(w.home, 'log', '-1', '--format=%h')} `), told.stdout)
  w.push({ 'blood/other': 'redirected\n' })
  out = run(binary, ['update'], w, redirect)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(w.head(), git(w.seed, 'rev-parse', 'HEAD'))
  assert.equal(seen(), listed)
  assert.equal(record(), `${w.head()} ${hash()}\n`)

  // A home whose objects are named by SHA-256 is built and recorded as any other.
  const wide = world('sha256', { 'blood/package.blood': manifest(PIN), 'blood/new': 'wide\n' }, 'sha256')
  out = run(binary, ['update'], wide)
  assert.equal(out.status, 0, out.stderr)
  assert.ok(readFileSync(join(wide.home, 'bin/crew.commit'), 'utf8').startsWith(`${wide.head()} `))
  assert.ok(readFileSync(wide.env.SEEN, 'utf8').endsWith('wide\n'))

  // A pipe where the record or the binary should be is not waited on.
  for (const name of ['crew.commit', 'crew']) {
    const path = join(wide.home, 'bin', name)
    const kept = readFileSync(path)
    rmSync(path)
    assert.equal(spawnSync('mkfifo', [path]).status, 0)
    const asked = spawnSync(binary, ['where'], { env: wide.env, encoding: 'utf8', timeout: 20000 })
    assert.equal(asked.status, 0, `where waited on ${name}`)
    assert.ok(asked.stdout.endsWith('bin/crew commit not recorded\n'), asked.stdout)
    rmSync(path)
    writeFileSync(path, kept)
    chmodSync(path, 0o755)
  }

  // An installed binary that no longer runs is built again, though its record is right.
  writeFileSync(built, '#!/bin/sh\nexit 1\n')
  writeFileSync(`${built}.commit`, `${w.head()} ${hash()}\n`)
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.ok(readFileSync(built).equals(readFileSync(binary)), 'a broken bin/crew was kept')

  // The folder of a killed update goes once its process has; a running one's and other names stay,
  // and one that cannot be removed does not stop the build.
  const gone = spawnSync('true').pid
  const kept = [`${process.pid}-0`, `${gone}-x-0`, `${gone}-mine`, `${gone}-1`].map((name) => `.crew-build-${name}`)
  put(w.home, Object.fromEntries([`.crew-build-${gone}-0`, ...kept].map((name) => [`bin/${name}/src/a`, ''])))
  const stuck = join(w.home, 'bin', kept[3], 'src')
  chmodSync(stuck, 0o500)
  w.push({ 'blood/other': 'swept\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  chmodSync(stuck, 0o700)
  assert.deepEqual(staging().sort(), kept.sort())
  for (const name of staging()) rmSync(join(w.home, 'bin', name), { recursive: true })

  // A record that cannot be published after the binary was: not recorded, and built again.
  rmSync(`${built}.commit`)
  mkdirSync(join(`${built}.commit`, 'in-the-way'), { recursive: true })
  w.push({ 'blood/other': 'c\n' })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 1)
  assert.match(out.stderr, /^crew update: cannot write [^\n]+\n$/)
  assert.deepEqual(staging(), [])
  assert.ok(run(binary, ['where'], w).stdout.endsWith('binary  ROOT/home/bin/crew commit not recorded\n'))
  rmSync(`${built}.commit`, { recursive: true })
  out = run(binary, ['update'], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record(), `${w.head()} ${hash()}\n`)

  // Names already there, the first this run would take, survive a failed and a good build.
  const stale = 'mkdir "$CREW_HOME/bin/.crew-build-$$-0" && ln -s stale "$HOME/.local/bin/crew.$$-0" && exec "$0" update'
  writeFileSync(w.env.FAIL_BUILD, 'boom\n')
  w.push({ 'blood/other': 'd\n' })
  assert.equal(run('sh', ['-c', stale, binary], w).status, 1)
  const [first] = staging()
  assert.equal(staging().length, 1)
  rmSync(w.env.FAIL_BUILD)
  rmSync(link)
  out = run('sh', ['-c', stale, binary], w)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(record(), `${w.head()} ${hash()}\n`)
  // That first run has ended, so its folder is gone.
  assert.equal(staging().length, 1)
  assert.ok(!staging().includes(first))
  assert.equal(readlinkSync(link), built)
  const names = readdirSync(dirname(link)).filter((name) => name !== 'crew')
  assert.equal(names.length, 2)
  assert.ok(names.every((name) => readlinkSync(join(dirname(link), name)) === 'stale'))

  // A link to somewhere else and a file of the user's own are left alone.
  // So is one into a checkout that only lies inside this home.
  put(w.home, { 'wt/bin/crew.mjs': '' })
  for (const arrange of [() => symlinkSync('/usr/bin/true', link), () => symlinkSync(join(w.home, 'wt/bin/crew.mjs'), link), () => writeFileSync(link, 'mine\n')]) {
    rmSync(link)
    arrange()
    const was = lstatSync(link).ino
    out = run(binary, ['update'], w)
    assert.equal(out.status, 0, out.stderr)
    assert.ok(out.stdout.endsWith('crew update: ROOT/user/.local/bin/crew is not a link to the crew of ROOT/home; left alone\n'), out.stdout)
    assert.equal(lstatSync(link).ino, was)
  }
  // Node's link is taken over, though the launcher it names is gone.
  rmSync(link)
  symlinkSync(join(w.home, 'bin/crew.mjs'), link)
  assert.equal(existsSync(link), false)
  assert.equal(run(binary, ['update'], w).status, 0)
  assert.equal(readlinkSync(link), built)
}

/// The steps of blood/README.md from a home with no `crew`: hand-build once, then `update`.
function real() {
  const files = git(checkout, 'ls-files', '-co', '--exclude-standard').split('\n').filter((name) => existsSync(join(checkout, name)))
  const w = world('real')
  for (const name of files) cpSync(join(checkout, name), join(w.seed, name), { verbatimSymlinks: true })
  w.push({})
  git(w.home, 'pull', '-q', '--ff-only', 'origin', 'main')
  // A clean checkout has neither, so `update` owes both npm steps.
  for (const cached of ['node_modules', 'visualizer/web/dist/index.html']) rmSync(join(w.home, cached), { recursive: true })
  const found = process.env.BLOOD_BIN || spawnSync('sh', ['-c', 'command -v blood || echo "$HOME/.blood/bin/blood"'], { encoding: 'utf8' }).stdout.trim()
  // The toolchain lives under the caller's HOME; the run it serves does not.
  script(join(w.root, 'bin/blood'), `HOME='${process.env.HOME}' exec '${found}' "$@"`)
  const bootstrap = join(w.root, 'crew-bootstrap')
  const hand = spawnSync(join(w.root, 'bin/blood'), ['build', 'crew.main', '-o', bootstrap], { cwd: join(w.home, 'blood'), env: w.env, encoding: 'utf8' })
  assert.equal(hand.status, 0, hand.stdout + hand.stderr)
  const updated = run(bootstrap, ['update'], w)
  assert.equal(updated.status, 0, updated.stdout + updated.stderr)
  assert.equal(readFileSync(w.env.NPM_LOG, 'utf8'), 'ci --silent\nrun -s viz:build\n')
  const where = run(join(w.user, '.local/bin/crew'), ['where'], w, { CREW_HOME: '' })
  assert.equal(where.status, 0, where.stderr)
  assert.ok(where.stdout.startsWith('home    ROOT/home\n'), where.stdout)
  assert.ok(where.stdout.endsWith('binary  ROOT/home/bin/crew SHA\n'), where.stdout)
}

try {
  if (mode === '--real') real()
  else {
    compare()
    install()
  }
  process.stdout.write('update world: ok\n')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
