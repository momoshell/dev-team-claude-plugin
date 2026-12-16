import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { signalCommandResult, SIGNAL_REFUSAL } from './acp-signal.mjs'

test('signalCommandResult classifies kill forms and leaves other commands alone', () => {
  const tokenizer = '../hooks/shell-tokenizer.mjs'
  const imports = [...readFileSync(new URL('./acp-signal.mjs', import.meta.url), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
  assert.deepEqual(imports, ['node:child_process', 'node:path', tokenizer])
  assert.doesNotMatch(readFileSync(new URL(tokenizer, import.meta.url), 'utf8'), /^\s*import\b|\bimport\s*\(|\bfrom\s+['"]/m)
  const table = '901 1 901\n902 901 901\n950 902 950\n951 950 950\n96587 1 96587\n96625 96587 950\n'
  const cases = [
    ['kill 950 951', true], ['cd /tmp && kill 96587 96625', false, 'kill 96587 96625'], ['/bin/kill -9 950', true],
    ['kill -s TERM 950', true], ['kill -n 9 950', true], ['kill -n 9 96587', false], ['kill -TERM 950', true], ['kill -0 950', true], ['kill -0 96587', false],
    ['kill 0 %1 $!', true], ['kill -l', true], ['kill -L', true], ['kill', true],
    ['kill -9 -901', true], ['kill -- -901', true], ['kill -9 -950', false], ['kill -- -1', false],
    ['kill -9 -999', false], ['kill 96587', false], ['kill 999', false],
    ['pkill -f nextest', false], ['killall cargo', false], ['ps ax | xargs kill', false, 'xargs kill'],
    ["printf '%s\\n' 96587 | xargs sh -c 'kill \"$@\"' sh", false, `xargs sh -c 'kill "$@"' sh`],
    ['ps ax | kill 950', false, 'kill 950'], ['kill $(pgrep nextest)', false], ['kill $PID', false],
    ['sh -c "kill 96587"', false, 'kill 96587'], ["bash -c 'kill 950'", true], ['echo $(kill 96587)', false, 'kill 96587'],
    ['echo `kill 96587`', false, 'kill 96587'], ["grep -n kill f", true], ['git log --grep "kill"', true], ['git log -Skill', true],
    ["printf '%s' 'kill 1'", true], ['cat <<EOF\nkill 1\nEOF\necho done', true], ['cat <<\'END-1\'\nkill 1\nEND-1', true],
    ['echo "kill', false], ['echo $(kill 1', false], ['VAR=x kill 96587', false],
    ['if true; then kill 96587; fi', false, 'then kill 96587'], ['(kill 96587)', false, 'kill 96587'], ['{ kill 96587; }', false, 'kill 96587'],
    ['if true; then kill 950; fi', true], ['(kill 950)', true], ['{ kill 950; }', true],
    ['cat <<EOF\n$(kill 96587)\nEOF', false, 'kill 96587'], ['cat <<EOF\n`kill 96587`\nEOF', false, 'kill 96587'],
    ["cat <<'EOF'\n$(kill 96587)\nEOF", true], ['cat <<EOF\n$(kill 950)\nEOF', true],
    ['kill 950 2>/dev/null', true], ['kill 950 >/dev/null 2>&1', true], ['kill 96587 2>/dev/null', false],
    ['kill 950 # stop our child', true], ['kill 96587 # foreign', false, 'kill 96587'], ['echo ok # comment\nkill 96587', false, 'kill 96587'],
    ['kill 950 "#literal"', false], ['kill 950 \\#literal', false], ["echo 'kill #literal'", true],
    ['[ -f x ] && echo ok', true], ['[[ -f x ]] && echo ok', true], ['if [ -f x ]; then echo y; fi', true],
    ['cd x && [ -d y ]', true], ['test -f x', true], ['grep -rn kill crew', true],
    ['timeout 60 grep -rn kill crew', true], ['time grep kill f', true], ['env X=1 rg kill', true],
    ['xargs grep -l kill', true], ['nohup grep kill f', true], ['command -v kill', true], ['command -V kill', true],
    ["find . -name '*kill*'", true], ['timeout -k 2 -- 60 env -u X Y=1 grep kill f', true],
    ['xargs -n1 grep -l kill', true], ['xargs --eof=END --max-lines=1 grep kill', true],
    ['xargs --eof pkill grep', false], ['echo 1 | xargs --eof pkill grep', false, 'xargs --eof pkill grep'],
    ['xargs --max-lines killall grep', false], ['xargs --eof kill grep 96587', false],
    ['xargs --eof grep pkill', false], ['xargs --max-lines grep c*t', false],
    ["env -S'kill 96587'", false], ["env -vS'kill 96587'", false], ["env -iS'kill 96587'", false], ["env -0S'pkill node'", false],
    ["env -S'kill\\_96587'", false], ['env -S"kill\\_96587"', false], ["env -S'\\_kill 96587'", false], ["env -vS'kill\\_1'", false],
    ["env --split-string='kill\\_96587'", false], ["env --split-string 'kill\\_96587'", false],
    ['timeout 5 sh -c "env -Skill 96587"', false], ["env -S'env -Skill 96587'", false], ["env -S'-Skill 96587'", false],
    ["find . -exec env -S'kill 96587' \\;", false], ["caffeinate env -S'kill 96587'", false],
    ['timeout 5 kill 1', false], ['xargs kill', false],
    ["sh -c 'kill 1'", false, 'kill 1'], ['command kill', false],
    ['env X=1 timeout --signal=TERM 5 /bin/kill 950', false], ['find . -exec kill 1 {} +', false],
    ['k[i]ll 1', false], ['timeout 5 /bin/k?ll 1', false],
    ['kill -9 96587', false], ['{kill,-9} 96587', false], ['k{i,}ll 96587', false],
    ['cd /tmp && timeout 5 k{i,}ll 96587', false, 'timeout 5 k{i,}ll 96587'],
    ['xargs --max-lines k{i,}ll', false], ['cat <<< x; k{i,}ll 96587', false, 'k{i,}ll 96587'],
    ['cat <(k{i,}ll 96587)', false, 'k{i,}ll 96587'], ["bash -c 'k{i,}ll 96587'", false, 'k{i,}ll 96587'],
    ["bash <<< 'kill 96587'", false, 'bash <<<'],
    ['echo {kill,-9}', true], ["'k{i,}ll' 96587", true], ['k\\{i,}ll 96587', true], ['${cmd} 96587', true],
    ['xargs --max-lines echo {a,b}', true], ["cat <<< '{'", true], ['cat <<< {a,b}', true],
    ['diff <(ls a) {b,c}', true], ['echo {a,b} 1<>f', true],
    ['cat <<EOF\n{"msg":"say \\"hi\\""}\nEOF', true], ['echo "{', true],
    ['cat <<\\EOF\nhi\nEOF\ne{ch,}o ready', false, 'e{ch,}o ready'],
    ['cat <<E"O"F\n{"a":1}\nEOF\ne{ch,}o ready', false, 'e{ch,}o ready'],
    ["cat <<'E'OF\n{\"a\":1}\nEOF\ne{ch,}o ready", false, 'e{ch,}o ready'],
    ['(cat <<EOF)\n{"a":1}\nEOF\ne{ch,}o ready', false, 'e{ch,}o ready'],
    ['((x = 1 << 2))\ne{ch,}o ready', false, 'e{ch,}o ready'],
    ['&>/dev/null e{ch,}o ready', false],
    ['cat <<EOF\n\\"$(e{ch,}o ready)\\"\nEOF', false, 'e{ch,}o ready'],
    ['cat <<\\EOF\n{"a":1}\nEOF', true],
    ['((x = 1 << 2))\necho {a,b}', true],
    ['mkdir -p &>/dev/null {a,b}', true],
    ['mkdir -p "$d" &>/dev/null {a,b}', true], ['[[ $x =~ ^(ab){2}$ ]]', true], ['[[ a =~ a|b{2} ]]', true],
    ['if [[ $x =~ ^(ab){2}$ ]]; then echo ok; fi', true], ['echo "$d" {} x{}', true],
    ['k{i$(:),}ll 96587', false], ['k{i,$(echo l)}ll 96587', false], ['k{i,$((1))}ll 96587', false],
    ['k{$(echo i,),}ll 96587', false], ['k{i,`echo l`}ll 96587', false], ['k{i,${x}}ll 96587', false],
    ['k{},i}ll 96587', false], ['{},kill} 96587', false], ['k{i}{,}ll 96587', false], ['{a..c} 96587', false],
    ["k{i,''}ll 96587", false], ['k{i..i}ll 96587', false], ['k{"i",}ll 96587', false],
    ['echo "$d" &>/dev/null; k{i,}ll 96587', false, 'k{i,}ll 96587'], ['echo "$d" &>/dev/null k?ll 96587', false, '>/dev/null k?ll 96587'],
    ["sh -c ': &>/dev/null kill 96587'", false, '>/dev/null kill 96587'], ['[[ -n <(kill 96587) ]]', false, '[[ -n <'],
    ['[[ ( x )]]; ( k{i,}ll 96587 )', false, 'k{i,}ll 96587'],
    ['cat <<EOF\n{"body":"{\\"query\\":\\"query(\\$id:ID!){node}\\"}"}\nEOF', true],
  ]
  for (const wrapper of ['xargs', 'sudo', 'env', 'command', 'builtin', 'exec', 'nohup', 'timeout', 'nice', 'time', 'setsid']) cases.push([`${wrapper} kill 950`, false])
  for (const [command, allowed, segment = command] of cases) {
    const reason = allowed ? null : `Refused segment: ${JSON.stringify(segment)}. ${SIGNAL_REFUSAL}`
    assert.deepEqual(signalCommandResult(command, { root: 901, processTable: () => table, refuseNested: true }), { allowed, reason }, command)
  }
  for (const command of ['echo hello', 'grep kill f', 'kill 0 %1 $!', 'kill -l', 'kill']) {
    assert.equal(signalCommandResult(command, { root: 0, processTable: () => { throw Error('must not run') } }).allowed, true, command)
  }
  for (const root of [0, 1, NaN, 1.5, undefined]) assert.equal(signalCommandResult('kill 950', { root, processTable: () => table }).allowed, false)
  for (const processTable of [() => { throw Error('timeout') }, () => '', () => '901 1 901\n']) assert.equal(signalCommandResult('kill 950', { root: 901, processTable }).allowed, false)
})
