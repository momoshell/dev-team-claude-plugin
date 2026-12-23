import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { scratchDir } from '../../test/helpers.mjs'
import { readOnlyCommand, readOnlyCommandResult } from '../acp-permission.mjs'
import { readOnlyHookDecision } from './claude-readonly.mjs'
import { CLAUDE_SEAT_SETTINGS } from './adapter-claude.mjs'

const hookPath = new URL('./claude-readonly.mjs', import.meta.url).pathname
const root = fileURLToPath(new URL('../..', import.meta.url))
const payload = (command, cwd = root) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd })
const on = { CREW_READ_ONLY: '1', CREW_READ_ONLY_ROOT: root }

test('allowed commands and disabled seats produce no decision', () => {
  assert.equal(readOnlyHookDecision(payload('git status && git diff'), on), undefined)
  assert.equal(readOnlyHookDecision(payload('git push'), { CREW_READ_ONLY: '0' }), undefined)
  assert.equal(readOnlyHookDecision({ tool_name: 'Read', tool_input: {} }, on), undefined)
})

test('a recorded chained read with a cd, a quoted backslash and a stderr redirect passes the hook', () => {
  assert.equal(readOnlyHookDecision(payload(String.raw`cd crew && grep -n "a\|b" loop.mjs 2>/dev/null`), on), undefined)
  const out = readOnlyHookDecision(payload('cd crew && rm loop.mjs 2>/dev/null'), on).hookSpecificOutput
  assert.equal(out.permissionDecision, 'deny')
  assert.ok(out.permissionDecisionReason.includes('rm loop.mjs'))

  const base = realpathSync(scratchDir('claude-readonly-'))
  const work = join(base, 'work'), child = join(work, 'child'), sibling = `${work}-sibling`
  const nested = join(work, 'nested'), bare = join(work, 'bare')
  for (const dir of [child, sibling, join(nested, 'child'), bare]) mkdirSync(dir, { recursive: true })
  symlinkSync(sibling, join(work, 'link'))
  writeFileSync(join(nested, '.git'), 'gitdir: elsewhere')
  writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n')
  const env = { ...on, CREW_READ_ONLY_ROOT: work }
  const policy = { seatRoot: work }
  const prefix = 'cat f; echo ---; '
  const suffix = '; ls'
  const admit = (segment) => {
    const command = prefix + segment + suffix
    assert.equal(readOnlyHookDecision(payload(command, work), env), undefined, command)
    assert.equal(readOnlyCommand(command, policy), true, command)
  }
  const deny = (segment, command = prefix + segment + suffix, seat = policy) => {
    const checked = readOnlyHookDecision(payload(command, work), { ...env, CREW_READ_ONLY_ROOT: seat.seatRoot })?.hookSpecificOutput
    assert.equal(checked?.permissionDecision, 'deny', command)
    assert.ok(checked.permissionDecisionReason.includes(JSON.stringify(segment)), checked.permissionDecisionReason)
    assert.equal(readOnlyCommand(command, seat), false, command)
    const result = readOnlyCommandResult(command, seat)
    assert.ok(result.reason.includes(JSON.stringify(segment)), result.reason)
  }
  for (const [read, ...writes] of [
    ['echo ---', 'echo --- > out'],
    [String.raw`printf '%s\n' ok`, String.raw`printf '%s\n' ok > out`, "printf -v result '%s' ok", "printf '%n' result"],
    ['sort -u f', 'sort -u -o out f', 'sort -oout f', 'sort -uoout f', 'sort --output=out f', 'sort --compress-program=helper f'],
    ['cut -d: -f1 f', 'cut -d: -f1 f > out', 'cut -d --unknown -f1 f'],
    ['cat f | tr a b', 'tr a b > out'],
    ['uniq -c f', 'uniq -c f out', 'uniq -c -- f out', 'uniq -c f -- out', 'uniq -c *'],
    ['diff -u f g', 'diff -u --output=out f g', 'diff --out=out f g'],
    ['shasum -a 256 f', 'shasum -a 256 f > out'],
    ["grep -n 'foo$' f", "grep -n 'foo$' f > out", 'grep -n "foo$x" f', 'grep -n foo$ f'],
    ["grep -n 'foo`' f", "grep -n 'foo`' f > out", 'grep -n "foo`" f', 'grep -n foo` f'],
  ]) {
    admit(read)
    for (const write of writes) deny(write)
  }
  for (const read of ['git cat-file -p HEAD', 'git ls-tree HEAD', 'git merge-base HEAD main', 'git rev-list --count HEAD', 'git range-diff A..B C..D']) {
    admit(read)
    deny(`${read} > out`)
    for (const arg of ['--output=out', '--ext-diff', '-Ofoo', '--open-files-in-pager=x', '-lOrm', '--open=rm', '--open-files=rm', '--out=out']) deny(`${read} ${arg}`)
  }
  deny('git cat-file --filters HEAD:f')
  deny('git cat-file --textc HEAD:f')
  deny('git range-diff --textconv A..B C..D')
  for (const dir of [`'${work}'`, 'child', `'${child}'`]) {
    admit(`git -C ${dir} cat-file -p HEAD`)
    deny(`git -C ${dir} add f`)
    deny(`git -C ${dir} diff --output=out`)
  }
  for (const dir of [`'${sibling}'`, '../work-sibling', 'link', 'link/..', 'missing', 'nested/child', 'bare', 'ch*', '$HOME', '~']) deny(`git -C ${dir} status`)
  deny('git -C child -C . status')
  deny('git -C child -c core.pager=other status')
  deny('git -C child status', undefined, {})
  deny('git -C child status', undefined, { ...policy, seatRoot: join(base, 'missing') })
  deny('git -C child status', 'cd child; git -C child status; ls')
  const prefixed = 'git -C child status'
  for (const cwd of [child, null]) {
    const checked = readOnlyHookDecision(payload(prefix + prefixed + suffix, cwd), env)?.hookSpecificOutput
    assert.equal(checked?.permissionDecision, 'deny')
    assert.ok(checked.permissionDecisionReason.includes(JSON.stringify(prefixed)))
    assert.match(checked.permissionDecisionReason, /git runs only in the seat's root directory/)
  }
  for (const command of [
    'jq . f', "jq -cr '.env' env", `jq -n '["env", "$ENV"]'`, `jq '."$ENV"' '$ENV'`,
    "jq '{env, other: {env: .name}}' f", `jq '[.ENV, "ENV", {ENV: .name}]' f`,
    "jq '{env, name}' f", "jq '{name, env}' f", "jq '{name, env, id}' f", "jq '{a: .b, env}' f",
    `jq '{"a": [1, 2], env}' f`, "jq '{a: {name, env}, env}' f", "jq 'if .x then {name, env} else . end' f",
    "jq '{a: if .x then {name, env} else . end}' f", "jq '{a: {b: if .x then 1 else 2 end}, env}' f",
    `jq '{a: .if, b: $def, c: "if def", env}' --arg def value f`,
    "jq --arg value env --argjson n 1 '$value, $n'", "jq '.' --arg value '$ENV' -- --from-file",
    String.raw`jq -n '"\(.env) \("$ENV")"'`, String.raw`jq -n '"\\(env)"'`,
    "cd child && cat f | jq --compact-output '.name' 2>/dev/null",
  ]) admit(command)
  for (const command of [
    'jq env', "jq '$ENV'", "jq '$ ENV'", "jq -r '.[] | env' f", "jq --arg value env -- '$ENV'",
    "jq '{a: $ENV}' f", "jq '{a: $ ENV}' f",
    "jq '{a: env, b}' f", "jq '{a: .b | env}' f", "jq '{a: [1, env, 2]}' f", "jq '{a: (1, env, 2)}' f",
    "jq '{(env): 1}' f", "jq '{name, a: env}' f",
    "jq '{a: if .x then 1, env, 2 else 3 end}' f", "jq '{a: if .x then 1, env else 2 end}' f",
    "jq '{a: if .x then {b} , env, 2 else 3 end}' f", "jq '{a: if .x then 1 else 2 end, env}' f",
    "jq '{a: if .x then def f: 1, env, 2; f else 3 end}' f", "jq '{a: def f: 1, env, 2; f}' f",
    String.raw`jq -n '"value: \(env)"'`, String.raw`jq -n '"outer \("inner \($ENV)")"'`,
    String.raw`jq -n '"value: \($ ENV)"'`,
    'jq -f filter.jq f', 'jq --from-file filter.jq f', 'jq . -nf filter.jq f', 'jq . --from-file=filter.jq',
    'jq -L modules . f', 'jq -Lmodules . f', 'jq --library-path modules . f',
    `jq 'import "helper" as h; h::read'`, `jq 'include "helper"; .'`,
    'jq --unknown . f', 'jq --arg=value . f', 'jq --arg x .', 'jq -n --',
    'jq "$filter" f', 'jq . *.json', 'jq . f > out', 'HOME=/tmp/x jq . f',
    'python3 script', 'node script', 'awk program f',
  ]) deny(command)
})

test('a refused command is denied with the first offending segment', () => {
  const out = readOnlyHookDecision(payload('git status && git reset --hard && rm -rf x'), on).hookSpecificOutput
  assert.equal(out.permissionDecision, 'deny')
  assert.ok(out.permissionDecisionReason.includes('git reset --hard'))
  assert.ok(!out.permissionDecisionReason.includes('rm -rf x'))
})

test('git is denied unless the payload cwd is the seat root (#2351)', () => {
  const sub = join(root, 'crew')
  const decision = (d) => d?.hookSpecificOutput?.permissionDecision
  const nested = readOnlyHookDecision(payload('git diff HEAD~1 HEAD', sub), on)
  assert.equal(decision(nested), 'deny')
  assert.ok(nested.hookSpecificOutput.permissionDecisionReason.includes("git runs only in the seat's root directory"))
  assert.ok(nested.hookSpecificOutput.permissionDecisionReason.includes('git diff HEAD~1 HEAD'))
  const missingCwd = payload('git status')
  delete missingCwd.cwd
  for (const [value, env] of [
    [missingCwd, on],
    [payload('git log -1', join(root, 'no-such-dir-2351')), on],
    [payload('git status'), { CREW_READ_ONLY: '1' }],
  ]) assert.equal(decision(readOnlyHookDecision(value, env)), 'deny')
  for (const [value, env] of [
    [payload('git status && git diff'), on],
    [payload('git status', `${root}/crew/..`), on],
    [payload('cd crew && grep -n x loop.mjs'), on],
    [payload('cd crew && grep -n x loop.mjs', sub), on],
    [payload('ls', sub), on],
    [payload('git diff HEAD~1 HEAD', sub), { CREW_READ_ONLY: '0' }],
  ]) assert.equal(readOnlyHookDecision(value, env), undefined)
})

test('malformed input fails closed', () => {
  for (const bad of ['not json', '[]', { tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: { command: 4 } }, { tool_input: {} }])
    assert.equal(readOnlyHookDecision(bad, on).hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(bad))
})

test('S2-14: the claude seat settings file is named for what it holds', () => {
  assert.equal(basename(CLAUDE_SEAT_SETTINGS), 'claude-seat.settings.json')
  assert.ok(existsSync(CLAUDE_SEAT_SETTINGS))
  assert.equal(existsSync(new URL('./claude-usage.settings.json', import.meta.url)), false)
})

test('a repo seat hook denies pkill and a foreign pid with the ownership reason (#2379)', () => {
  const env = { CREW_READ_ONLY: '0', CREW_SEAT_PID: String(process.pid) }
  const reason = 'refused: this command may signal a process your own commands did not start, or the gate could not check who started it. Stop only processes your own commands started, by a pid you can read.'
  for (const command of ['pkill -f nextest', 'kill 1']) {
    const out = readOnlyHookDecision(payload(command), env)?.hookSpecificOutput
    assert.equal(out?.permissionDecision, 'deny')
    assert.equal(out?.permissionDecisionReason, `Refused segment: ${JSON.stringify(command)}. ${reason}`)
  }
  assert.equal(readOnlyHookDecision(payload('git push'), env), undefined)
  const settings = JSON.parse(readFileSync(CLAUDE_SEAT_SETTINGS, 'utf8'))
  const hook = settings.hooks.PreToolUse.filter((e) => e.matcher === 'Bash').flatMap((e) => e.hooks).find((h) => h.command.includes('CREW_READ_ONLY_HOOK'))
  const run = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(payload('pkill -f nextest')), encoding: 'utf8', env: { ...process.env, ...env, CREW_READ_ONLY_NODE: process.execPath, CREW_READ_ONLY_HOOK: hookPath } })
  assert.equal(run.status, 0)
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.permissionDecisionReason, `Refused segment: "pkill -f nextest". ${reason}`)
})

test('the settings hook runs the script through the launch env', () => {
  const settings = JSON.parse(readFileSync(CLAUDE_SEAT_SETTINGS, 'utf8'))
  const failureHooks = Object.entries(settings.hooks).flatMap(([event, entries]) =>
    entries.flatMap(({ matcher, hooks }) => hooks.filter((hook) => hook.type === 'command' && Object.hasOwn(hook, 'onFailure'))
      .map(({ command, onFailure }) => [event, matcher, /\$(CREW_[A-Z_]+_HOOK)"$/.exec(command)?.[1], onFailure])))
  assert.deepEqual(failureHooks, [
    ['PreToolUse', 'Bash', 'CREW_READ_ONLY_HOOK', 'block'],
    ['PreToolUse', 'Agent|Task', 'CREW_SCOUT_HOOK', 'block'],
  ])
  const hook = settings.hooks.PreToolUse.filter((e) => e.matcher === 'Bash').flatMap((e) => e.hooks).find((h) => h.command.includes('CREW_READ_ONLY_HOOK'))
  const run = (flag, command) => spawnSync('/bin/sh', ['-c', hook.command], {
    input: JSON.stringify(payload(command)), encoding: 'utf8',
    env: { ...process.env, CREW_READ_ONLY: flag, CREW_READ_ONLY_ROOT: root, CREW_READ_ONLY_NODE: process.execPath, CREW_READ_ONLY_HOOK: hookPath },
  })
  assert.equal(run('1', 'git status && git push').status, 0)
  assert.ok(JSON.parse(run('1', 'git status && git push').stdout).hookSpecificOutput.permissionDecisionReason.includes('git push'))
  assert.equal(run('1', 'git status && git diff').stdout, '')
  assert.equal(run('0', 'git push').stdout, '')
})
