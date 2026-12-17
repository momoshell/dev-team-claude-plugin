// The gate refuses unquoted wildcard syntax, or any brace other than a plain `{word}`,
// in a command word; this is stricter than Bash. Like `node -e` and scripts, other
// deliberately hidden kill spellings are outside its scope, including quotes inside
// the command word (`k'i'll`) in an `env -S` split string.
import { spawnSync } from 'node:child_process'
import { basename, matchesGlob } from 'node:path'
import { ASSIGNMENT, commandPrefix, scanShell } from '../hooks/shell-tokenizer.mjs'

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
const shellRunners = new Set(['flock', 'script', 'su', 'runuser'])
const shellNames = new Set(['sh', 'bash', 'zsh'])
const shellTextNames = new Set([...shellNames, ...shellRunners, 'watch', 'eval', 'trap', 'alias', 'parallel'])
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

const watchCommandNames = new Set([...SIGNAL_NAMES, ...shellTextNames, ...wrapperOptions.keys(), ...runnerOptions.keys(), 'find'])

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

function patternCanMatch(word, { protectedChars, patternChars, expansions }, names = SIGNAL_NAMES) {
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
      for (const name of names) if (matchesGlob(name, glob)) return true
    }
  }
  return false
}

function hasSignalArg(word) {
  return SIGNAL_WORD.test(word) || hasSplitSignal(word)
}

function splitPatternsOnly(args, globs, facts, i, signalArg) {
  return !signalArg && !args.some((word, j) => j > i && globs[j] && patternCanMatch(word, facts[j]))
}

function payloadMaySignal(text) {
  // Can't rule out words supplied by an expansion, decoded from escapes or made by extglob.
  if (text.length > 512 || /[\\`]|\$['"{(\w?!@*#$-]|[?*+@!]\(/.test(text)) return true
  // Inspect the raw text even past an unfinished quote or a lexical refusal. Quotes
  // can delimit embedded text or join parts of one word, so consider both readings.
  let budget = 64
  for (const raw of text.split(/[\s;|&<>()]+/)) {
    const parts = raw.split(/['"]/).filter(Boolean)
    for (let start = 0; start < parts.length; start++) {
      let word = ''
      for (let end = start; end < parts.length; end++) {
        word += parts[end]
        if (SIGNAL_WORD.test(word)) return true
        // Shell text can also follow '=' or a short command option in the same word.
        const attached = /^-[^-]*?c(.+)$/.exec(word)?.[1]
        for (const candidate of [word, ...word.split('=').slice(1), attached]) {
          if (!candidate) continue
          if (--budget < 0 || /\[[^\]]*$|\{[^}]*$/.test(candidate)) return true
          const patternChars = new Set([...candidate.matchAll(/[*?[{]/g)].map(({ index }) => index))
          if (patternChars.size && patternCanMatch(candidate, { patternChars })) return true
        }
      }
    }
  }
  return false
}

// Return the next argument index, or a terminal verdict for a split, opaque option or lookup.
function skipWrapperOptions(args, globs, facts, i, name, signalArg, appendsArgs, { seen, onSplit, onShell, end = args.length } = {}) {
  const [flag, valueFlag, optional] = wrapperOptions.get(name) ?? runnerOptions.get(name)
  for (; i < end && args[i]?.startsWith('-') && args[i] !== '-'; i++) {
    const arg = args[i]
    if (arg === '--') { seen?.set(arg, undefined); return i + 1 }
    if (name === 'command' && /^-[vV]$/.test(arg)) return !signalArg || !appendsArgs
    if (flag?.test(arg)) { seen?.set(arg, undefined); continue }
    if (name === 'xargs' && /^(?:--eof|--max-lines)(?:=|$)/.test(arg)) {
      // Bare optional flags take no value. Keep refusals for signal words and ambiguous globs.
      if (!arg.includes('=') && (signalArg || globs.slice(i + 1).includes('wildcard'))) return false
      if (facts[i].splits) {
        const verdict = onSplit?.(i)
        if (verdict !== undefined) return verdict
      } else if (globs[i]) return !signalArg
      continue
    }
    for (let j = 1; j < arg.length; j++) {
      const long = arg.startsWith('--'), equals = arg.indexOf('=')
      const option = long ? arg.split('=', 1)[0] : `-${arg[j]}`
      const attached = long ? equals >= 0 : j + 1 < arg.length
      const optionalValue = optional?.test(option)
      if (valueFlag?.test(option) || optionalValue) {
        const payload = shellRunners.has(name) && /^(?:-c|--command|--session-command)$/.test(option)
        const value = attached ? arg.slice(long ? equals + 1 : j + 1) : optionalValue ? undefined : args[++i]
        if (!attached && !optionalValue && value === undefined) return !signalArg
        if (!facts[i]?.splits && !payload && globs[i] && !onShell) return !signalArg
        seen?.set(payload ? '-c' : option, value)
        const shiftsPayload = payload && !(long && attached) && facts[i]?.splits
        if (payload && onShell && !onShell(value, option, shiftsPayload ? i : undefined)) return false
        if (facts[i]?.splits) {
          const verdict = onSplit?.(i, shiftsPayload)
          if (verdict !== undefined) return verdict
        }
        break
      }
      if (long || !flag?.test(option)) {
        if (onShell) return true // The split walk already checked later patterns.
        if (facts[i].splits && onSplit) return onSplit(i) ?? true
        return facts[i].expands ? splitPatternsOnly(args, globs, facts, i, signalArg) : !signalArg
      }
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
  let rows, refusedSegment, parseCalls = 0
  const parsed = new Map()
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
  function shellTextAllowed(text, hops, ambiguous, extraWatch = false) {
    const saved = refusedSegment
    if (parse(text, hops, undefined, false, extraWatch)) return true
    if (!ambiguous || payloadMaySignal(text)) return false
    refusedSegment = saved
    return true
  }
  function shiftedPayloadAllowed(args, facts, i, hops) {
    for (let j = i + 1; j < args.length; j++) {
      if (!facts[j].splits && !args[j].startsWith('-')) return shellTextAllowed(args[j], hops, true)
    }
    return true
  }
  function shiftedShellAllowed(args, globs, facts, i, runner, hops, plain = false) {
    for (let j = i + 1; j < args.length; j++) {
      const word = args[j]
      if (!word.startsWith('-')) {
        plain ||= Boolean(word) && !globs[j] && !facts[j].expands
        continue
      }
      // Each flag could be an option even if a previous word could take it as a value.
      if (runner === 'flock' || runner === 'script') {
        const option = /^(?:-[^-]*?c(.+)?|--command(?:=(.*))?)$/s.exec(word)
        if (!option) continue
        const text = option[1] ?? option[2] ?? args[j + 1]
        if (text !== undefined && !shellTextAllowed(text, hops, plain)) return false
        const valueIndex = option[1] === undefined ? j + 1 : j
        if (option[2] === undefined && facts[valueIndex]?.splits && !shiftedPayloadAllowed(args, facts, valueIndex, hops)) return false
      } else if (skipWrapperOptions(args, globs, facts, j, runner, false, false, {
        end: j + 1,
        onShell: (text, option, valueIndex) => shellTextAllowed(text, hops, plain && option !== '--session-command')
          && (valueIndex === undefined || shiftedPayloadAllowed(args, facts, valueIndex, hops)),
      }) === false) return false
    }
    return true
  }
  function splitAllowed(args, globs, facts, i, signalArg, hops, runner, shellOnly = false) {
    if (!shellOnly && !splitPatternsOnly(args, globs, facts, i, signalArg)) return false
    if (runner && !shiftedShellAllowed(args, globs, facts, i, runner, hops)) return false
    if (shellOnly) return true
    for (let j = i + 1; j < args.length; j++) {
      const word = args[j], name = basename(word)
      if (commandGlob(word, globs[j])) {
        if (!patternCanMatch(word, facts[j], shellTextNames)) continue
        for (const candidate of shellTextNames) {
          if (patternCanMatch(word, facts[j], [candidate]) && !commandAllowed(
            [candidate, ...args.slice(j + 1)], [false, ...globs.slice(j + 1)], facts.slice(j), hops, false, true, true,
          )) return false
        }
      } else if (shellTextNames.has(name) && !commandAllowed(
        args.slice(j), globs.slice(j), facts.slice(j), hops, false, true, true,
      )) return false
    }
    return true
  }
  function wrappedAllowed(words, globs, facts, signalArg, hops, splitChecked, nonCommand) {
    let i = 0, appendsArgs = false
    const onSplit = (j) => splitChecked || splitAllowed(words, globs, facts, j, signalArg, hops)
    while (i < words.length) {
      if (commandGlob(words[i], globs[i])) return false
      const expandsCommand = !nonCommand && facts[i].splits
      if (expandsCommand && !onSplit(i)) return false
      if (!expandsCommand && (globs[i] || /[$`{}]/.test(words[i]))) return !signalArg
      splitChecked ||= expandsCommand
      const name = basename(words[i++])
      if (SIGNAL_WORD.test(name)) return false
      if (!wrapperOptions.has(name)) {
        if (!signalArg) return commandAllowed(words.slice(i - 1), globs.slice(i - 1), facts.slice(i - 1), hops, false, true, splitChecked, nonCommand)
        if (name === 'grep') return true
        // rg and find are only known searches when their arguments cannot turn on execution.
        if (name === 'rg') return !appendsArgs && !globs.slice(i).some(Boolean) && !words.slice(i).some((arg) => /^(?:--pre|--host)|[{}]/.test(arg))
        return name === 'find' && !appendsArgs && findPatternsOnly(words.slice(i), globs.slice(i))
      }
      if (hops-- <= 0) return false
      // These wrappers used to be opaque, including for literal signal arguments.
      if (signalArg && ['builtin', 'exec', 'nice', 'setsid', 'sudo'].includes(name)) return false
      appendsArgs ||= name === 'xargs'
      const next = skipWrapperOptions(words, globs, facts, i, name, signalArg, appendsArgs, { onSplit })
      if (typeof next === 'boolean') return next
      i = next
      if (name === 'env' && words[i] === '-') i++
      if (name === 'env' || name === 'sudo' || name === 'time') {
        // Glob and brace matches keep the NAME= prefix, so the word stays an assignment.
        // A splitting expansion can shift where the wrapped command starts.
        while (i < words.length) {
          if (name === 'time' && facts[i].raw === '!') { i++; continue }
          if (!ASSIGNMENT.test(name === 'time' ? facts[i].raw : words[i])) break
          if (facts[i].splits) return onSplit(i)
          i++
        }
      }
      if (name === 'timeout') {
        if (facts[i]?.splits) return onSplit(i)
        if (globs[i] || (!facts[i]?.expands && !/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(words[i] ?? ''))) return !signalArg
        i++
      }
    }
    return !signalArg
  }
  function runnerAllowed(name, args, globs, facts, hops, shellOnly) {
    const argv = (start) => shellOnly || commandAllowed(args.slice(start), globs.slice(start), facts.slice(start), hops, false, true)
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
    const userArgv = () => name === 'runuser' && (seen.has('-u') || seen.has('--user'))
    const shell = () => !shellRunners.has(name) || !seen.has('-c') || parse(seen.get('-c'), hops)
    let watchSplit = -1
    const onSplit = (j, shiftsPayload) => {
      if (watchSplit >= 0) return undefined
      const runner = shellRunners.has(name) && !userArgv() && !(name === 'script' && seen.has('--')) ? name : undefined
      if (!(userArgv() || shell()) || !splitAllowed(args, globs, facts, j, false, hops, runner, shellOnly)) return false
      if (!userArgv() && shiftsPayload && !shiftedPayloadAllowed(args, facts, j, hops)) return false
      // A known watch option still leaves text to check in its default mode.
      if (name === 'watch') { watchSplit = j; return undefined }
      return true
    }
    const options = { seen, onSplit }
    const i = skipWrapperOptions(args, globs, facts, userShell && args[0] === '-' ? 1 : 0, name, false, false, options)
    if (name === 'watch') {
      if (i === false || (typeof i === 'number' && facts[i]?.splits && onSplit(i) === false)) return false
      if (seen.has('-x') || seen.has('--exec')) return watchSplit >= 0 || i === true || argv(i)
      if (i !== true && !parse(args.slice(i).join(' '), hops)) return false
      if (watchSplit >= 0) for (let j = watchSplit + 1; j < args.length; j++) {
        // A trailing quoted wildcard is data after two fixed operands: at most
        // one of those operands can be consumed as an option value.
        if (j === args.length - 1 && j > watchSplit + 2 && !globs[j] && /^[*?]+$/.test(args[j])
          && [j - 2, j - 1].every((k) => args[k] && !args[k].startsWith('-') && !globs[k] && !facts[k].expands)) continue
        if (j !== i && !shellTextAllowed(args.slice(j).join(' '), hops, true, true)) return false
      }
      return true
    }
    if (typeof i === 'boolean') return i
    if (userShell) {
      if (userArgv()) return argv(i)
      if (facts[i]?.splits) return onSplit(i)
      const afterKnownShell = (j, shiftsPayload) => shell()
        && (!shiftsPayload || shiftedPayloadAllowed(args, facts, j, hops))
        && shiftedShellAllowed(args, globs, facts, j, name, hops)
      const knownShell = seen.has('-c')
      let splitVerdict
      // If the command is already known, check splits without replacing its text.
      const next = skipWrapperOptions(args, globs, facts, i + 1, name, false, false, knownShell ? {
        onSplit: (j, shiftsPayload) => (splitVerdict = afterKnownShell(j, shiftsPayload)),
      } : options)
      if (typeof next === 'boolean') return splitVerdict ?? (knownShell ? shell() : next)
      if (!userArgv() && facts[next]?.splits) return seen.has('-c') ? afterKnownShell(next) : onSplit(next)
      return shell()
    }
    const lockOrLog = name === 'flock' || name === 'script'
    if ((lockOrLog || name === 'chroot' || name === 'taskset') && facts[i]?.splits) return onSplit(i)
    let start = i + 1
    // util-linux script can take options after the log file; BSD script takes argv there.
    if ((name === 'script' && !seen.has('--')) || (name === 'flock' && /^(?:-c|--command(?:=|$))/.test(args[start] ?? ''))) {
      const next = skipWrapperOptions(args, globs, facts, start, name, false, false, options)
      if (next === false || (next === true && !seen.has('-c'))) return next
      if (typeof next === 'number') start = next
    }
    if (lockOrLog && !globs[i] && facts[start]?.splits && !(name === 'script' && seen.has('--'))
      && !shiftedShellAllowed(args, globs, facts, start, name, hops, true)) return false
    if (lockOrLog && seen.has('-c')) return shell()
    if (lockOrLog || name === 'chroot' || name === 'taskset') {
      return Boolean(globs[i]) || (argv(i + 1) && (start === i + 1 || !facts[start]?.splits || argv(start)))
    }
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
  function commandAllowed(words, globs, facts, hops, piped, argv = false, shellOnly = false, nonCommand = false) {
    if (!words.length) return true
    if (commandGlob(words[0], globs[0]) || (hasSignal && /[$`]/.test(words[0]))) return false
    const split = !nonCommand && facts[0].splits
    if (split && !shellOnly && !splitAllowed(words, globs, facts, 0, false, hops)) return false
    const name = basename(words[0])
    if (wrapperOptions.has(name) || runnerOptions.has(name) || name === 'eval' || name === 'find') {
      const args = words.slice(1)
      // A splitting expansion can carry a signal word from elsewhere in the text.
      if (hops <= 0 || (hasSignal && args.some((word) => /[$`]/.test(word)))) return false
      const signalArg = args.some(hasSignalArg)
      if (wrapperOptions.has(name)) return wrappedAllowed(words, globs, facts, signalArg, hops, shellOnly || split, nonCommand)
      if (signalArg && refuseNested) return name === 'find' && findPatternsOnly(args, globs.slice(1))
      return runnerAllowed(name, args, globs.slice(1), facts.slice(1), hops - 1, shellOnly)
    }
    if (shellNames.has(name)) {
      const index = words.findIndex((word, i) => i > 0 && /^-[^-]*c/.test(word))
      if (index >= 0) {
        const attached = facts[index].splits && /^-[^-]*?c(.+)$/s.exec(words[index])?.[1]
        const valueIndex = attached ? index : index + 1
        const text = attached || words[valueIndex]
        if (text !== undefined && (hops <= 0 || !parse(text, hops - 1)
          || (facts[valueIndex].splits && !shiftedPayloadAllowed(words, facts, valueIndex, hops - 1)))) return false
      }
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
  function parse(text, hops, original, arithmetic = false, extraWatch = false) {
    // Possible starts can rejoin the same shell text (for example nested eval or watch).
    // Only reuse strict passes made with no more hops available, in the same lexical context.
    const call = ++parseCalls, key = (arithmetic ? 'a' : 's') + text
    if (parsed.get(key) <= hops) return true
    let strict = true
    const fail = (start, end) => refuse(original ?? text.slice(start, end))
    const allowed = scanShell(text, 'signal', {
      braceOnly,
      arithmetic,
      fail,
      nested: (body, source, inArithmetic) => hops > 0 ? parse(body, hops - 1, source, inArithmetic) : refuse(source ?? body),
      segment: (words, { globs, facts, piped, start, end, nonCommand }) => {
        let i = 0
        while (i < words.length && commandPrefix(facts[i].raw)) i++
        if (extraWatch && start === 0 && commandGlob(words[i], globs[i])
          && !patternCanMatch(words[i], facts[i], watchCommandNames)) {
          // An unrelated leading glob in an extra start can be data. Still check
          // any following shell segments, and don't cache this as a strict pass.
          strict = false
          return null
        }
        const ok = i ? commandAllowed(words.slice(i), globs.slice(i), facts.slice(i), hops, piped, false, false, nonCommand)
          : commandAllowed(words, globs, facts, hops, piped, false, false, nonCommand)
        return ok ? null : fail(start, end)
      },
    }) === null
    // Don't retain every flat watch suffix, but keep recursive passes for this
    // verdict: evicting them mid-walk can make nested starts repeat exponentially.
    if (allowed && strict && (!extraWatch || call !== parseCalls)) parsed.set(key, hops)
    return allowed
  }
  return parse(command, MAX_HOPS) ? allow : { allowed: false, reason: `Refused segment: ${JSON.stringify(refusedSegment)}. ${SIGNAL_REFUSAL}` }
}
