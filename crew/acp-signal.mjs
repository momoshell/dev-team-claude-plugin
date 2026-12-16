// The gate refuses unquoted wildcard syntax, or any brace other than a plain `{word}`,
// in a command word; this is stricter than Bash. Like `node -e` and scripts, other
// deliberately hidden kill spellings are outside its scope, including quotes inside
// the command word (`k'i'll`) in an `env -S` split string.
import { spawnSync } from 'node:child_process'
import { basename } from 'node:path'
import { ASSIGNMENT, scanShell } from '../hooks/shell-tokenizer.mjs'

export const SIGNAL_REFUSAL = 'refused: this command may signal a process your own commands did not start, or the gate could not check who started it. Stop only processes your own commands started, by a pid you can read.'

export function readProcessTable() {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 1000 })
  if (result.error || result.status !== 0) throw result.error || new Error('ps failed')
  return result.stdout
}

const SIGNAL_WORD = /(^|[^\w-])(kill|pkill|killall)(?=$|[^\w-])/

function hasSplitSignal(text) {
  const split = text.replace(/-[0iv]*S|--s(?:p[a-z-]*)?(?:=|(?=\s|$))/g, ' ')
  // env -S and GNU --split-string (including abbreviations) split on \_;
  // the scan or parser may already have removed the backslash.
  return split !== text && SIGNAL_WORD.test(split.replace(/\\?_/g, ' '))
}

const findAction = /^-(?:exec|execdir|ok|okdir)$/
// These predicates and output actions take data even when it starts with a dash.
const findOperand = /^-(?:[aBcm]min|[aBcm]time|D|context|f|flags|fls|fprint0?|fstype|gid|group|i?(?:lname|name|path|regex|wholename)|inum|links|maxdepth|mindepth|newer(?:[aBcm][aBcmt])?|[aBcm]newer|perm|printf|samefile|size|type|uid|user|used|xtype)$/
const suFlags = /^(?:-[flmpP]|--fast|--login|--preserve-environment|--pty)$/
const suValue = '-[cgsGw]|--command|--session-command|--group|--shell|--supp-group|--whitelist-environment'
// Only consume options whose effect on the command position is known. In particular,
// env -S and xargs replacement options can change which executable these words name.
const wrapperOptions = new Map([
  ['builtin', []],
  ['command', [/^-p$/]],
  ['exec', [/^-[cl]$/, /^-a$/]],
  ['nice', [/^-[+-]?\d+$/, /^(?:-n|--adjustment)$/]],
  ['setsid', [/^(?:-[cfw]|--ctty|--fork|--wait)$/]],
  ['sudo', [/^(?:-[AbEHknPS]|--askpass|--background|--preserve-env|--reset-timestamp|--set-home|--non-interactive|--preserve-groups|--stdin)$/, /^(?:-[CDghpRrTtuU]|--close-from|--chdir|--group|--host|--prompt|--chroot|--role|--command-timeout|--type|--user|--other-user)$/, /^--preserve-env$/]],
  ['env', [/^(?:-i|--ignore-environment)$/, /^(?:-u|--unset)$/]],
  ['nohup', []],
  ['time', [/^-p$/]],
  ['timeout', [/^(?:-v|--verbose|--foreground|--preserve-status)$/, /^(?:-[ks]|--kill-after|--signal)$/]],
  ['xargs', [/^(?:-[0prtx]+|--no-run-if-empty|--null|--interactive|--verbose|--exit)$/, /^(?:-[aEdLnPs]|--arg-file|--delimiter|--max-args|--max-procs|--max-chars)$/]],
])

// Flag, required value, and (when present) attached-only optional value.
const runnerOptions = new Map([
  ['alias', []], ['parallel', []], ['trap', []],
  ['caffeinate', [/^-[dimsu]$/, /^-[tw]$/]],
  ['chroot', [/^--skip-chdir$/, /^--(?:groups|userspec)$/]],
  ['doas', [/^-n$/, /^-u$/]],
  ['flock', [/^(?:-[Fnosx]|--(?:no-fork|nonblock|close|shared|exclusive|verbose))$/, /^(?:-[Ewc]|--(?:conflict-exit-code|timeout|wait|command))$/]],
  ['ionice', [/^(?:-t|--ignore)$/, /^(?:-[cn]|--class(?:data)?)$/]],
  ['nsenter', [/^(?:-[aeFZ]|--(?:all|env|follow-context|no-fork|preserve-credentials))$/, /^(?:-[tGSW]|--(?:setgid|setuid|target|wdns))$/, /^(?:-[CimnprTUuw]|--(?:cgroup|ipc|mount|net|pid|root|time|user|uts|wd))$/]],
  ['script', [/^(?:-[aefq]|--(?:append|flush|quiet|return))$/, /^(?:-[BcIOT]|--(?:command|log-io|log-in|log-out|log-timing|logging-format|output-limit))$/]],
  ['stdbuf', [null, /^(?:-[ioe]|--(?:input|output|error))$/]],
  ['su', [suFlags, new RegExp(`^(?:${suValue})$`)]],
  ['runuser', [suFlags, new RegExp(`^(?:${suValue}|-u|--user)$`)]],
  ['taskset', [/^(?:-c|--cpu-list)$/]],
  ['unshare', [/^(?:-[cfrCimnptUu]|--(?:fork|keep-caps|map-current-user|map-root-user|map-auto))$/, /^(?:-[RSGw]|--(?:map-group|map-groups|map-user|map-users|propagation|root|setgid|setuid|wd))$/, /^--(?:cgroup|ipc|kill-child|mount|mount-proc|net|pid|time|user|uts)$/]],
  ['watch', [/^(?:-[bcegptx]|--(?:beep|color|errexit|chgexit|precise|no-title|exec))$/, /^(?:-n|--interval)$/, /^(?:-d|--differences)$/]],
])

function findPatternsOnly(args, globs) {
  return !globs.some(Boolean) && !args.some((arg) => findAction.test(arg) || /[{}]/.test(arg))
}

function commandGlob(word, glob) {
  return glob && word !== '[' && word !== '[['
}

// Return the next argument index, or a terminal verdict for an opaque option or lookup.
function skipWrapperOptions(args, globs, i, name, signalArg, appendsArgs, seen) {
  const [flag, valueFlag, optional] = wrapperOptions.get(name) ?? runnerOptions.get(name)
  const shellOption = ['flock', 'script', 'su', 'runuser'].includes(name)
  const opaque = (index) => globs[index] || (!seen && /[$`]/.test(args[index]))
  for (; args[i]?.startsWith('-') && args[i] !== '-'; i++) {
    const arg = args[i]
    if (opaque(i) && !(shellOption && /^(?:-c.|--(?:command|session-command)=)/.test(arg))) return !signalArg
    if (arg === '--') { seen?.set(arg, undefined); return i + 1 }
    if (name === 'command' && /^-[vV]$/.test(arg)) return !signalArg || !appendsArgs
    if (flag?.test(arg)) { seen?.set(arg, undefined); continue }
    if (name === 'xargs' && /^(?:--eof|--max-lines)(?:=|$)/.test(arg)) {
      // Bare optional flags take no value. Keep refusals for signal words and ambiguous globs.
      if (!arg.includes('=') && (signalArg || globs.slice(i + 1).includes('wildcard'))) return false
      continue
    }
    for (let j = 1; j < arg.length; j++) {
      const long = arg.startsWith('--'), equals = arg.indexOf('=')
      const option = long ? arg.split('=', 1)[0] : `-${arg[j]}`
      const attached = long ? equals >= 0 : j + 1 < arg.length
      const optionalValue = optional?.test(option)
      if (valueFlag?.test(option) || optionalValue) {
        const payload = shellOption && /^(?:-c|--command|--session-command)$/.test(option)
        const value = attached ? arg.slice(long ? equals + 1 : j + 1) : optionalValue ? undefined : args[++i]
        if (!attached && !optionalValue && (value === undefined || (!payload && opaque(i)))) return !signalArg
        seen?.set(payload ? '-c' : option, value)
        break
      }
      if (long || !flag?.test(option)) return !signalArg
      seen?.set(option, undefined)
    }
  }
  return i
}

export function signalCommandResult(command, { root, processTable = readProcessTable, refuseNested = false } = {}) {
  const allow = { allowed: true, reason: null }
  if (typeof command !== 'string') return allow
  // The shell joins a backslash-newline before it reads words, so the gate does too.
  command = command.replace(/\\\n/g, '')
  // Quotes and backslashes can split a signalling word. Check the whole submitted text before
  // allowing an opaque expansion; a command-position glob still needs checking without that word.
  const unquoted = command.replace(/['"\\]/g, '')
  const hasSignal = SIGNAL_WORD.test(unquoted) || hasSplitSignal(unquoted)
  // A brace alone used to take the fast allow path; don't add lexical refusals there.
  const braceOnly = !hasSignal && !/[$`*?[]/.test(command)
  if (braceOnly && !command.includes('{')) return allow
  let rows, refusedSegment
  function owned(pid) {
    const seen = new Set()
    while (pid !== root) {
      if (pid <= 1 || seen.has(pid) || !rows.has(pid)) return false
      seen.add(pid)
      pid = rows.get(pid).ppid
    }
    return true
  }
  function checkTargets(targets) {
    if (!targets.length) return true
    if (!Number.isSafeInteger(root) || root <= 1) return false
    if (!rows) {
      try {
        const text = processTable()
        if (typeof text !== 'string') return false
        rows = new Map()
        for (const line of text.trim().split('\n')) {
          const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/)
          if (!match) return false
          const [pid, ppid, pgid] = match.slice(1).map(Number)
          if (![pid, ppid, pgid].every(Number.isSafeInteger)) return false
          rows.set(pid, { ppid, pgid })
        }
      } catch { return false }
    }
    if (!rows.has(root)) return false
    return targets.every((target) => {
      const n = Number(target)
      if (!Number.isSafeInteger(n) || n === -1) return false
      if (n < 0) {
        const members = [...rows].filter(([, row]) => row.pgid === -n)
        return members.length > 0 && members.every(([pid]) => owned(pid))
      }
      return rows.has(n) && owned(n)
    })
  }
  function segment(words, globs, piped) {
    while (words.length && (ASSIGNMENT.test(words[0]) || ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'].includes(words[0]))) {
      words.shift()
      globs.shift()
    }
    return commandAllowed(words, globs, piped)
  }
  function wrappedAllowed(words, globs, signalArg) {
    let i = 0, appendsArgs = false
    const opaque = (index) => globs[index] || /[$`{}]/.test(words[index])
    while (i < words.length) {
      if (commandGlob(words[i], globs[i])) return false
      if (opaque(i)) return !signalArg
      const name = basename(words[i++])
      if (SIGNAL_WORD.test(name)) return false
      if (!wrapperOptions.has(name)) {
        if (!signalArg) return commandAllowed(words.slice(i - 1), globs.slice(i - 1), false, true)
        if (name === 'grep') return true
        // rg and find are only known searches when their arguments cannot turn on execution.
        if (name === 'rg') return !appendsArgs && !globs.slice(i).some(Boolean) && !words.slice(i).some((arg) => /^(?:--pre|--host)|[{}]/.test(arg))
        return name === 'find' && !appendsArgs && findPatternsOnly(words.slice(i), globs.slice(i))
      }
      // These wrappers used to be opaque, including for literal signal arguments.
      if (signalArg && ['builtin', 'exec', 'nice', 'setsid', 'sudo'].includes(name)) return false
      appendsArgs ||= name === 'xargs'
      const next = skipWrapperOptions(words, globs, i, name, signalArg, appendsArgs)
      if (typeof next === 'boolean') return next
      i = next
      if (name === 'env' && words[i] === '-') i++
      if (name === 'env' || name === 'sudo' || name === 'time') {
        // Every glob or brace match of NAME=value keeps the NAME= prefix, so it stays an assignment and the walk
        // goes on to the command word; only an expansion, which can split into new words, stops it.
        while (ASSIGNMENT.test(words[i] ?? '')) if (/[$`]/.test(words[i++])) return !signalArg
      }
      if (name === 'timeout') {
        if (!/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(words[i] ?? '') || opaque(i)) return !signalArg
        i++
      }
    }
    return !signalArg
  }
  function runnerAllowed(name, args, globs) {
    const argv = (start, end) => commandAllowed(args.slice(start, end), globs.slice(start, end), false, true)
    if (name === 'eval') return parse(args.slice(args[0] === '--' ? 1 : 0).join(' '))
    if (name === 'find') {
      for (let i = 0; i < args.length; i++) {
        if (findAction.test(args[i])) {
          // Only exec and execdir accept the batched {} + form.
          const start = i + 1, plus = args[i].startsWith('-exec')
          for (i = start; i < args.length && args[i] !== ';'; i++) {
            if (plus && args[i] === '{}' && args[i + 1] === '+') { i++; break }
          }
          // find puts each name into a {} word as one argument; {} inside shell text stays brace syntax.
          const action = args.slice(start, i).map((arg) => arg === '{}' ? '_' : arg)
          const marks = globs.slice(start, i).map((glob, k) => args[start + k] === '{}' ? false : glob)
          if (i < args.length && !commandAllowed(action, marks, false, true)) return false
        } else if (args[i] === '-fprintf') i += 2
        else if (findOperand.test(args[i])) i++
      }
      return true
    }
    const seen = new Map()
    const userShell = name === 'su' || name === 'runuser'
    const i = skipWrapperOptions(args, globs, userShell && args[0] === '-' ? 1 : 0, name, false, false, seen)
    if (typeof i === 'boolean') return i
    const shell = () => !seen.has('-c') || parse(seen.get('-c'))
    if (userShell) {
      if (name === 'runuser' && (seen.has('-u') || seen.has('--user'))) return argv(i)
      if (!seen.has('-c')) {
        const next = skipWrapperOptions(args, globs, i + 1, name, false, false, seen)
        if (typeof next === 'boolean') return next
      }
      return shell()
    }
    // util-linux script can take options after the log file; BSD script takes argv there.
    if ((name === 'script' && !seen.has('--')) || (name === 'flock' && /^(?:-c|--command(?:=|$))/.test(args[i + 1] ?? ''))) {
      const next = skipWrapperOptions(args, globs, i + 1, name, false, false, seen)
      if (typeof next === 'boolean' && !seen.has('-c')) return next
    }
    if (name === 'flock' || name === 'script') return seen.has('-c') ? shell() : Boolean(globs[i]) || argv(i + 1)
    if (name === 'watch') return seen.has('-x') || seen.has('--exec') ? argv(i) : parse(args.slice(i).join(' '))
    if (name === 'trap') return args.length < i + 2 || args[i] === '-' || !args[i] || parse(args[i])
    if (name === 'alias') return args.slice(i).every((arg) => arg.indexOf('=') <= 0 || parse(arg.slice(arg.indexOf('=') + 1)))
    if (name === 'parallel') {
      const end = args.findIndex((arg, index) => index >= i && (arg === ':::' || arg === '::::'))
      if (end <= i) return true
      const template = args.slice(i, end).join(' ')
      return parse(template.replace(/\{\d*(?:\/\/|\/\.?|\.|#|%)?\}/g, '_'), template)
    }
    if (name === 'chroot' || name === 'taskset') return Boolean(globs[i]) || argv(i + 1)
    return argv(i)
  }
  function commandAllowed(words, globs, piped, argv = false) {
    if (!words.length) return true
    if (commandGlob(words[0], globs[0]) || (hasSignal && /[$`]/.test(words[0]))) return false
    const name = basename(words[0])
    if (wrapperOptions.has(name) || runnerOptions.has(name) || name === 'eval' || name === 'find') {
      const args = words.slice(1)
      if (hasSignal && args.some((word) => /[$`]/.test(word))) return false
      const signalArg = args.some((word) => SIGNAL_WORD.test(word) || hasSplitSignal(word))
      if (wrapperOptions.has(name)) return wrappedAllowed(words, globs, signalArg)
      if (signalArg && refuseNested) return name === 'find' && findPatternsOnly(args, globs.slice(1))
      return runnerAllowed(name, args, globs.slice(1))
    }
    if (['sh', 'bash', 'zsh'].includes(name)) {
      const index = words.findIndex((word, i) => i > 0 && /^-[^-]*c/.test(word))
      if (index >= 0 && words[index + 1] !== undefined && !parse(words[index + 1])) return false
    }
    // Runner argv retains its legacy literal policy; only shell segments check targets.
    if (argv) return true
    if (name === 'pkill' || name === 'killall') return false
    if (name !== 'kill') return true
    if (piped) return false
    let args = words.slice(1)
    if (args[0] === '-l' || args[0] === '-L') return args.length === 1
    if (args[0] === '-1' && args.length === 1) return false
    if (args[0] === '-s' || args[0] === '-n') {
      if (args.length < 2) return false
      args = args.slice(2)
    } else if (args[0] && /^-(?!-)[A-Za-z0-9]+$/.test(args[0])) args = args.slice(1)
    if (args[0] === '--') args = args.slice(1)
    const targets = []
    for (const arg of args) {
      if (arg === '0' || arg === '$!' || /^%[^\s]+$/.test(arg)) continue
      if (!/^-?\d+$/.test(arg)) return false
      targets.push(arg)
    }
    return checkTargets(targets)
  }
  function parse(text, original) {
    const fail = (start, end) => {
      refusedSegment ??= (original ?? text.slice(start, end)).trim()
      return false
    }
    return scanShell(text, 'signal', {
      braceOnly,
      fail,
      nested: parse,
      segment: (words, { globs, piped, start, end }) => segment(words, globs, piped) ? null : fail(start, end),
    }) === null
  }
  return parse(command) ? allow : { allowed: false, reason: `Refused segment: ${JSON.stringify(refusedSegment)}. ${SIGNAL_REFUSAL}` }
}
