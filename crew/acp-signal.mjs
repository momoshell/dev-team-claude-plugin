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

// Runners can execute their arguments; signal words are refused unless the arguments are known search data.
const runners = new Set(['eval', 'trap', 'alias', 'find', 'watch', 'parallel', 'flock', 'doas', 'su', 'runuser', 'chroot', 'stdbuf', 'ionice', 'taskset', 'caffeinate', 'script', 'unshare', 'nsenter'])
const wrappers = new Set(['xargs', 'sudo', 'env', 'command', 'builtin', 'exec', 'nohup', 'timeout', 'nice', 'time', 'setsid'])
// Only consume options whose effect on the command position is known. In particular,
// env -S and xargs replacement options can change which executable these words name.
const wrapperOptions = new Map([
  ['command', [/^-p$/]],
  ['env', [/^(?:-i|--ignore-environment)$/, /^(?:-u|--unset)$/]],
  ['nohup', []],
  ['time', [/^-p$/]],
  ['timeout', [/^(?:-v|--verbose|--foreground|--preserve-status)$/, /^(?:-[ks]|--kill-after|--signal)$/]],
  ['xargs', [/^(?:-[0prtx]+|--no-run-if-empty|--null|--interactive|--verbose|--exit)$/, /^(?:-[aEdLnPs]|--arg-file|--delimiter|--max-args|--max-procs|--max-chars)$/]],
])

function findPatternsOnly(args, globs) {
  return !globs.some(Boolean) && !args.some((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg) || /[{}]/.test(arg))
}

// Return the next argument index, or a terminal verdict for an opaque option or lookup.
function skipWrapperOptions(args, globs, i, name, opaque, appendsArgs, signalArg) {
  const options = wrapperOptions.get(name)
  if (!options) return !signalArg
  const [flag, valueFlag] = options
  for (; args[i]?.startsWith('-'); i++) {
    const arg = args[i]
    if (opaque(i)) return !signalArg
    if (arg === '--') return i + 1
    if (name === 'command' && /^-[vV]$/.test(arg)) return !signalArg || !appendsArgs
    if (flag?.test(arg)) continue
    if (name === 'xargs' && /^(?:--eof|--max-lines)(?:=|$)/.test(arg)) {
      // Bare optional flags take no value. Keep refusals for signal words and ambiguous globs.
      if (!arg.includes('=') && (signalArg || globs.slice(i + 1).includes('wildcard'))) return false
      continue
    }
    if (valueFlag?.test(arg)) {
      if (args[++i] === undefined || opaque(i)) return !signalArg
    } else {
      const option = arg.startsWith('--') ? arg.split('=', 1)[0] : arg.slice(0, 2)
      if (arg === option || !valueFlag?.test(option)) return !signalArg
    }
  }
  return i
}

function wrappedAllowed(args, globs, signalArg) {
  let i = 0, appendsArgs = false
  const opaque = (index) => globs[index] || /[$`{}]/.test(args[index])
  while (i < args.length) {
    if (globs[i]) return false
    if (opaque(i)) return !signalArg
    const name = basename(args[i++])
    if (SIGNAL_WORD.test(name)) return false
    if (!wrappers.has(name)) {
      if (!signalArg || name === 'grep') return true
      // Other executables (including shells) may execute later words. rg and find
      // are only known searches when their arguments cannot turn on execution.
      if (name === 'rg') return !appendsArgs && !globs.slice(i).some(Boolean) && !args.slice(i).some((arg) => /^(?:--pre|--host)|[{}]/.test(arg))
      return name === 'find' && !appendsArgs && findPatternsOnly(args.slice(i), globs.slice(i))
    }
    appendsArgs ||= name === 'xargs'
    const next = skipWrapperOptions(args, globs, i, name, opaque, appendsArgs, signalArg)
    if (typeof next === 'boolean') return next
    i = next
    if (name === 'env') while (ASSIGNMENT.test(args[i] ?? '')) {
      if (opaque(i++)) return !signalArg
    }
    if (name === 'timeout') {
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(args[i] ?? '') || opaque(i)) return !signalArg
      i++
    }
  }
  return !signalArg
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
    if (!words.length) return true
    if ((globs[0] && words[0] !== '[' && words[0] !== '[[') || (hasSignal && /[$`]/.test(words[0]))) return false
    const name = basename(words[0])
    if (wrappers.has(name) || runners.has(name)) {
      const args = words.slice(1)
      if (hasSignal && args.some((word) => /[$`]/.test(word))) return false
      const signalArg = args.some((word) => SIGNAL_WORD.test(word) || hasSplitSignal(word))
      if (wrappers.has(name)) return wrappedAllowed(words, globs, signalArg)
      if (signalArg && refuseNested) return name === 'find' && findPatternsOnly(args, globs.slice(1))
    }
    if (['sh', 'bash', 'zsh'].includes(name)) {
      const index = words.findIndex((word, i) => i > 0 && /^-[^-]*c/.test(word))
      if (index >= 0 && words[index + 1] !== undefined && !parse(words[index + 1])) return false
    }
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
  function parse(text, heredocBody) {
    const fail = (start, end) => {
      refusedSegment ??= (heredocBody ?? text.slice(start, end)).trim()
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
