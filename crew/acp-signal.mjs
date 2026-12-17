// The gate refuses unquoted wildcard syntax, or any brace other than a plain `{word}`,
// in a command word; this is stricter than Bash. Like `node -e` and scripts, other
// deliberately hidden kill spellings are outside its scope, including quotes inside
// the command word (`k'i'll`) in an `env -S` split string.
import { spawnSync } from 'node:child_process'
import { basename, matchesGlob } from 'node:path'
import { ASSIGNMENT, scanShell } from '../hooks/shell-tokenizer.mjs'

export const SIGNAL_REFUSAL = 'refused: this command may signal a process your own commands did not start, or the gate could not check who started it. Stop only processes your own commands started, by a pid you can read.'

export function readProcessTable() {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 1000 })
  if (result.error || result.status !== 0) throw result.error || new Error('ps failed')
  return result.stdout
}

const SIGNAL_WORD = /(^|[^\w-])(kill|pkill|killall)(?=$|[^\w-])/
const SIGNAL_NAMES = ['kill', 'pkill', 'killall']
const MAX_HOPS = 64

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

// Return the first expandable brace and its alternatives. A literal closing brace before
// the first comma doesn't end the search (bash expands `k{},i}ll`).
function braceAlternatives(pattern) {
  for (let start = 0; start < pattern.length; start++) {
    if (pattern[start] === '\\') { start++; continue }
    if (pattern[start] !== '{') continue
    let depth = 0, from = start + 1
    const parts = []
    for (let end = from; end < pattern.length; end++) {
      const c = pattern[end]
      if (c === '\\') end++
      else if (c === '{') depth++
      else if (c === '}' && depth) depth--
      else if (c === ',' && !depth) { parts.push(pattern.slice(from, end)); from = end + 1 }
      else if (c === '}') {
        const last = pattern.slice(from, end)
        if (parts.length) return [start, end, [...parts, last]]
        const range = /^([a-zA-Z]|-?\d+)\.\.([a-zA-Z]|-?\d+)(?:\.\.(-?\d+))?$/.exec(last)
        if (!range) continue
        const [, a, b, step] = range
        // A numeric range cannot supply any letter of a signal name.
        if (/^-?\d/.test(a) && /^-?\d/.test(b)) return [start, end, [a]]
        if (a.length !== 1 || b.length !== 1 || /\d/.test(a + b)) continue
        const first = a.charCodeAt(0), final = b.charCodeAt(0), stride = Math.abs(Number(step)) || 1
        for (let j = first; first <= final ? j <= final : j >= final; j += first <= final ? stride : -stride) {
          parts.push(String.fromCharCode(j))
        }
        return [start, end, parts]
      }
    }
  }
  return null
}

function signalGlob(pattern) {
  // matchesGlob treats backslashes as separators. Literal punctuation cannot
  // match a signal name, and an ambiguous class can match at most one letter.
  return basename(pattern).replace(/\\[\s\S]|\\|\[[!^]?\]?(?:\\[\s\S]|\[:[a-z]+:\]|[^\]\\])+\]|[{}()+@]/g, (part) => {
    if (!part.startsWith('[')) return '='
    return /\\[\[\]\\!^:-]/.test(part) ? '?' : part.replace(/\\([\s\S])/g, '$1')
  })
}

function patternCanSignal(word, { protectedChars, patternChars, expansions }) {
  if (word.length > 512) return true
  const ranges = [[0, word.length]], pending = []
  while (ranges.length) {
    const [start, end] = ranges.pop(), siblings = ranges.length
    let pattern = '', active = false
    for (let i = start; i < end; i++) {
      const span = expansions?.get(i)
      if (span?.end <= end) {
        if (span.operand) {
          const prefix = /^(?:[A-Za-z_]\w*(?:\[[^\]]*\])?|\d+|[?!@*#$-]):?[-=+]/.exec(word.slice(i + 2, span.end - 1))
          if (prefix) ranges.push([i + 2 + prefix[0].length, span.end - 1])
        }
        pattern += '*'; i = span.end - 1
      } else {
        const c = word[i]
        if (protectedChars?.has(i) || '()+@'.includes(c)) pattern += '\\'
        active ||= patternChars?.has(i)
        pattern += c
      }
    }
    // Match the surrounding pattern if it has syntax of its own. Otherwise
    // only default, assignment and alternate operands can supply a pattern.
    if (active) { pending.push(pattern); ranges.length = siblings }
  }
  // Brace products and glob matching are bounded. Refuse if the suffix cannot be checked
  // within this budget; a known command position already refuses any active pattern.
  for (let count = 0; pending.length; count++) {
    const pattern = pending.pop()
    if (count === 256 || pattern.length > 512) return true
    const brace = braceAlternatives(pattern)
    if (brace) {
      const [start, end, parts] = brace
      for (const part of parts) pending.push(pattern.slice(0, start) + part + pattern.slice(end + 1))
    } else if (!pattern.endsWith('/')) {
      const glob = signalGlob(pattern)
      if (SIGNAL_NAMES.some((name) => matchesGlob(name, glob))) return true
    }
  }
  return false
}

function hasSignalArg(word) {
  return SIGNAL_WORD.test(word) || hasSplitSignal(word)
}

function splitAllowed(args, globs, facts, i, signalArg, checked) {
  return checked || (!signalArg && !args.some((word, j) => j > i && globs[j] && patternCanSignal(word, facts[j])))
}

// Return the next argument index, or a terminal verdict for an opaque option or lookup.
function skipWrapperOptions(args, globs, facts, i, name, signalArg, appendsArgs, seen) {
  const [flag, valueFlag, optional] = wrapperOptions.get(name) ?? runnerOptions.get(name)
  const shellOption = ['flock', 'script', 'su', 'runuser'].includes(name)
  let split = false
  for (; args[i]?.startsWith('-') && args[i] !== '-'; i++) {
    const arg = args[i]
    if (arg === '--') { seen?.set(arg, undefined); return i + 1 }
    if (name === 'command' && /^-[vV]$/.test(arg)) return !signalArg || !appendsArgs
    if (flag?.test(arg)) { seen?.set(arg, undefined); continue }
    if (name === 'xargs' && /^(?:--eof|--max-lines)(?:=|$)/.test(arg)) {
      // Bare optional flags take no value. Keep refusals for signal words and ambiguous globs.
      if (!arg.includes('=') && (signalArg || globs.slice(i + 1).includes('wildcard'))) return false
      if (facts[i].splits) {
        if (!(split = splitAllowed(args, globs, facts, i, signalArg, split))) return false
      } else if (globs[i]) return !signalArg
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
        if (!attached && !optionalValue && value === undefined) return !signalArg
        if (facts[i]?.splits) {
          if (!(split = splitAllowed(args, globs, facts, i, signalArg, split))) return false
        } else if (!payload && globs[i]) return !signalArg
        seen?.set(payload ? '-c' : option, value)
        break
      }
      if (long || !flag?.test(option)) return facts[i].expands ? splitAllowed(args, globs, facts, i, signalArg, split) : !signalArg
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
  // Each dispatch needs at least a two-character command name, even in reparsed text.
  if (braceOnly && command.length < 2 * MAX_HOPS && !command.includes('{')) return allow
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
  function segment(words, globs, facts, piped, hops) {
    let i = 0
    while (i < words.length && (ASSIGNMENT.test(facts[i].raw) || ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'].includes(facts[i].raw))) i++
    return i ? commandAllowed(words.slice(i), globs.slice(i), facts.slice(i), hops, piped)
      : commandAllowed(words, globs, facts, hops, piped)
  }
  function wrappedAllowed(words, globs, facts, signalArg, hops) {
    let i = 0, appendsArgs = false, split = false
    while (i < words.length) {
      // After a split, the suffix check already covered possible signal words.
      // Still follow a recognizable runner to check any shell text it consumes.
      if (commandGlob(words[i], globs[i])) return split
      if (globs[i] || /[$`{}]/.test(words[i])) return !signalArg
      const name = basename(words[i++])
      if (SIGNAL_WORD.test(name)) return false
      if (!wrapperOptions.has(name)) {
        if (!signalArg) return commandAllowed(words.slice(i - 1), globs.slice(i - 1), facts.slice(i - 1), hops, false, true)
        if (name === 'grep') return true
        // rg and find are only known searches when their arguments cannot turn on execution.
        if (name === 'rg') return !appendsArgs && !globs.slice(i).some(Boolean) && !words.slice(i).some((arg) => /^(?:--pre|--host)|[{}]/.test(arg))
        return name === 'find' && !appendsArgs && findPatternsOnly(words.slice(i), globs.slice(i))
      }
      if (hops-- <= 0) return false
      // These wrappers used to be opaque, including for literal signal arguments.
      if (signalArg && ['builtin', 'exec', 'nice', 'setsid', 'sudo'].includes(name)) return false
      appendsArgs ||= name === 'xargs'
      const next = skipWrapperOptions(words, globs, facts, i, name, signalArg, appendsArgs)
      if (typeof next === 'boolean') return next
      split ||= facts.slice(i, next).some((word) => word.splits)
      i = next
      if (name === 'env' && words[i] === '-') i++
      if (name === 'env' || name === 'sudo' || name === 'time') {
        // Glob and brace matches keep the NAME= prefix, so the word stays an assignment.
        // A splitting expansion triggers a check for signal words and later signal patterns.
        // If that check passes, the walk continues.
        while (i < words.length) {
          if (name === 'time' && facts[i].raw === '!') { i++; continue }
          if (!ASSIGNMENT.test(name === 'time' ? facts[i].raw : words[i])) break
          if (facts[i].splits && !(split = splitAllowed(words, globs, facts, i, signalArg, split))) return false
          i++
        }
      }
      if (name === 'timeout') {
        if (facts[i]?.splits) {
          if (!(split = splitAllowed(words, globs, facts, i, signalArg, split))) return false
        } else if (globs[i] || (!facts[i]?.expands && !/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(words[i] ?? ''))) return !signalArg
        i++
      }
    }
    return !signalArg
  }
  function runnerAllowed(name, args, globs, facts, hops) {
    const argv = (start, end) => commandAllowed(args.slice(start, end), globs.slice(start, end), facts.slice(start, end), hops, false, true)
    if (name === 'eval') return parse(args.slice(args[0] === '--' ? 1 : 0).join(' '), hops)
    if (name === 'find') {
      for (let i = 0; i < args.length; i++) {
        if (findAction.test(args[i])) {
          // Only exec and execdir accept the batched {} + form.
          const start = i + 1, plus = args[i].startsWith('-exec')
          for (i = start; i < args.length && args[i] !== ';'; i++) {
            if (plus && args[i] === '{}' && args[i + 1] === '+') { i++; break }
          }
          // find puts each name into a {} word as one argument; {} inside shell text stays brace syntax.
          if (i < args.length) {
            const action = args.slice(start, i), marks = globs.slice(start, i), shapes = facts.slice(start, i)
            for (let j = 0; j < action.length; j++) if (action[j] === '{}') {
              action[j] = '_'; marks[j] = false; shapes[j] = { raw: '_', splits: false }
            }
            if (!commandAllowed(action, marks, shapes, hops, false, true)) return false
          }
        } else if (args[i] === '-fprintf') i += 2
        else if (findOperand.test(args[i])) i++
      }
      return true
    }
    const seen = new Map()
    const userShell = name === 'su' || name === 'runuser'
    const i = skipWrapperOptions(args, globs, facts, userShell && args[0] === '-' ? 1 : 0, name, false, false, seen)
    if (typeof i === 'boolean') return i
    const shell = () => !seen.has('-c') || parse(seen.get('-c'), hops)
    if (userShell) {
      if (name === 'runuser' && (seen.has('-u') || seen.has('--user'))) return argv(i)
      if (!seen.has('-c')) {
        const next = skipWrapperOptions(args, globs, facts, i + 1, name, false, false, seen)
        if (typeof next === 'boolean') return next
      }
      return shell()
    }
    const lockOrLog = name === 'flock' || name === 'script'
    // A split can shift the lock or log file, so check any later candidate for shell text.
    if (lockOrLog && facts[i]?.splits) {
      for (let j = i + 1; j < args.length; j++) {
        const option = /^(?:-[^-]*?c(.+)?|--command(?:=(.*))?)$/s.exec(args[j])
        if (!option) continue
        const text = option[1] ?? option[2] ?? args[j + 1]
        if (text !== undefined && !parse(text, hops)) return false
      }
    }
    // util-linux script can take options after the log file; BSD script takes argv there.
    if ((name === 'script' && !seen.has('--')) || (name === 'flock' && /^(?:-c|--command(?:=|$))/.test(args[i + 1] ?? ''))) {
      const next = skipWrapperOptions(args, globs, facts, i + 1, name, false, false, seen)
      if (next === false || (next === true && !seen.has('-c'))) return next
    }
    if (lockOrLog && seen.has('-c')) return shell()
    if (lockOrLog || name === 'chroot' || name === 'taskset') {
      if (facts[i]?.splits && !splitAllowed(args, globs, facts, i, false, false)) return false
      return Boolean(globs[i]) || argv(i + 1)
    }
    if (name === 'watch') return seen.has('-x') || seen.has('--exec') ? argv(i) : parse(args.slice(i).join(' '), hops)
    if (name === 'trap') return args.length < i + 2 || args[i] === '-' || !args[i] || parse(args[i], hops)
    if (name === 'alias') return args.slice(i).every((arg) => arg.indexOf('=') <= 0 || parse(arg.slice(arg.indexOf('=') + 1), hops))
    if (name === 'parallel') {
      const end = args.findIndex((arg, index) => index >= i && (arg === ':::' || arg === '::::'))
      if (end <= i) return true
      const template = args.slice(i, end).join(' ')
      return parse(template.replace(/\{\d*(?:\/\/|\/\.?|\.|#|%)?\}/g, '_'), hops, template)
    }
    return argv(i)
  }
  function commandAllowed(words, globs, facts, hops, piped, argv = false) {
    if (!words.length) return true
    if (commandGlob(words[0], globs[0]) || (hasSignal && /[$`]/.test(words[0]))) return false
    const name = basename(words[0])
    if (wrapperOptions.has(name) || runnerOptions.has(name) || name === 'eval' || name === 'find') {
      const args = words.slice(1)
      // A splitting expansion can carry a signal word from elsewhere in the text.
      if (hops <= 0 || (hasSignal && args.some((word) => /[$`]/.test(word)))) return false
      const signalArg = args.some(hasSignalArg)
      if (wrapperOptions.has(name)) return wrappedAllowed(words, globs, facts, signalArg, hops)
      if (signalArg && refuseNested) return name === 'find' && findPatternsOnly(args, globs.slice(1))
      return runnerAllowed(name, args, globs.slice(1), facts.slice(1), hops - 1)
    }
    if (['sh', 'bash', 'zsh'].includes(name)) {
      const index = words.findIndex((word, i) => i > 0 && /^-[^-]*c/.test(word))
      if (index >= 0 && words[index + 1] !== undefined && (hops <= 0 || !parse(words[index + 1], hops - 1))) return false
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
  function refuse(raw) {
    refusedSegment ??= raw.trim()
    return false
  }
  function parse(text, hops, original) {
    const fail = (start, end) => refuse(original ?? text.slice(start, end))
    return scanShell(text, 'signal', {
      braceOnly,
      fail,
      nested: (body, source) => hops > 0 ? parse(body, hops - 1, source) : refuse(source ?? body),
      segment: (words, { globs, facts, piped, start, end }) => segment(words, globs, facts, piped, hops) ? null : fail(start, end),
    }) === null
  }
  return parse(command, MAX_HOPS) ? allow : { allowed: false, reason: `Refused segment: ${JSON.stringify(refusedSegment)}. ${SIGNAL_REFUSAL}` }
}
