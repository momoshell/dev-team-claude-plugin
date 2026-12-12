import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

export function readOnlyCommand(command, options) {
  return readOnlyCommandResult(command, options).allowed
}

const SAFE_GIT_VERBS = new Set(['diff', 'log', 'show', 'status', 'blame', 'rev-parse', 'ls-files', 'grep'])
const EXTENDED_GIT_VERBS = new Set(['cat-file', 'ls-tree', 'merge-base', 'rev-list', 'range-diff'])
const FORBIDDEN_GIT_ARGS = ['--output', '--ext-diff', '--open-files-in-pager']
const SCOPED_GIT_FORBIDDEN_ARGS = [...FORBIDDEN_GIT_ARGS, '--filters', '--textconv', '--submodule']
const DIFF_INDICATORS = new Set(['--output-indicator-new', '--output-indicator-old', '--output-indicator-context'])
const NOT_LISTED = 'not on the read-only list'
const NONLITERAL = 'unquoted glob or word-leading tilde or hash; quote the argument'

function gitDirectoryInside(dir, seatRoot) {
  if (!dir || typeof seatRoot !== 'string' || !isAbsolute(seatRoot)) return false
  try {
    const root = realpathSync.native(seatRoot)
    // Pass the raw path to realpath: normalizing `..` first can hide a symlink escape.
    let target = realpathSync.native(isAbsolute(dir) ? dir : `${root}/${dir}`)
    const fromRoot = relative(root, target)
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot) || !statSync(target).isDirectory()) return false
    for (; target !== root; target = dirname(target)) {
      // A .git file/dir or bare-repo HEAD can change which repository Git discovers.
      for (const marker of ['.git', 'HEAD']) {
        try { lstatSync(join(target, marker)); return false } catch (error) { if (error.code !== 'ENOENT') return false }
      }
    }
    return true
  } catch { return false }
}

const NUMBER = /^\d+$/
const CUT_LIST = /^(?:\d+(?:-\d*)?|-\d+)(?:,(?:\d+(?:-\d*)?|-\d+))*$/
// Exact stdout-only options. Values are either attached to a single short flag, passed
// as --flag=value, or supplied in the next word. No value-taking flag in a cluster.
const FILTERS = new Map(Object.entries({
  sort: { flags: /^(?:-[bdfgiMhnruVz]+|--(?:ignore-leading-blanks|dictionary-order|ignore-case|general-numeric-sort|ignore-nonprinting|month-sort|human-numeric-sort|numeric-sort|reverse|unique|version-sort|zero-terminated|stable|merge|check))$/, values: { '-k': /^\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?)?$/, '-t': /^[^-]$/ } },
  cut: { flags: /^(?:-[ns]+|--(?:only-delimited|complement))$/, values: { '-b': CUT_LIST, '-c': CUT_LIST, '-f': CUT_LIST, '-d': /^[^-]$/, '--bytes': CUT_LIST, '--characters': CUT_LIST, '--fields': CUT_LIST, '--delimiter': /^[^-]$/ } },
  tr: { flags: /^(?:-[cCds]+|--(?:complement|delete|squeeze-repeats))$/ },
  uniq: { flags: /^(?:-[cdiuz]+|--(?:count|repeated|ignore-case|unique|zero-terminated))$/, values: { '-f': NUMBER, '-s': NUMBER, '-w': NUMBER, '--skip-fields': NUMBER, '--skip-chars': NUMBER, '--check-chars': NUMBER }, max: 1 },
  diff: { flags: /^(?:-[abBciuNqrsw]+|--(?:text|ignore-space-change|ignore-blank-lines|ignore-case|unified|context|new-file|brief|recursive|report-identical-files|ignore-all-space))$/, values: { '-U': NUMBER, '-C': NUMBER }, min: 2, max: 2 },
  shasum: { flags: /^(?:-[btU0]+|--(?:binary|text|UNIVERSAL|01|tag))$/, values: { '-a': /^(?:1|224|256|384|512|512224|512256)$/, '--algorithm': /^(?:1|224|256|384|512|512224|512256)$/ } },
}))

function filterReadOnly(argv) {
  const [program, ...args] = argv
  if (program === 'echo') return !/^--?[a-z]/i.test(args.find((arg) => !/^-[neE]+$/.test(arg)) ?? '')
  if (program === 'printf') {
    const format = args[0] === '--' ? args[1] : args[0]?.startsWith('-') ? undefined : args[0]
    // In Bash, %n writes a shell variable. Accept only explicit output conversions and escapes.
    return format !== undefined && /^(?:[^%\\]|\\[abefnrtv\\]|%(?:%|[-+ #]*\d*(?:\.\d+)?[bcsdiouxXfFeEgGq]))*$/.test(format)
  }
  const rule = FILTERS.get(program)
  if (!rule) return false
  let i = 0, deleteChars = false, squeeze = false, endOptions = false
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { endOptions = true; i++; break }
    if (!arg.startsWith('-') || arg === '-') break
    if (rule.flags.test(arg)) {
      if (program === 'tr') {
        deleteChars ||= arg === '--delete' || /^-[^-]*d/.test(arg)
        squeeze ||= arg === '--squeeze-repeats' || /^-[^-]*s/.test(arg)
      }
      continue
    }
    const attached = /^(-[A-Za-z]|--[a-z-]+=)(.+)$/.exec(arg)
    const option = attached ? attached[1].replace(/=$/, '') : arg
    if (!rule.values?.[option]?.test(attached ? attached[2] : args[++i] ?? '')) return false
  }
  // BSD tools can stop parsing at the first operand. Do not count later flags as options.
  const operands = args.slice(i)
  if (!endOptions && operands.some((arg) => arg.startsWith('-') && arg !== '-')) return false
  if (program === 'tr') return deleteChars ? operands.length === (squeeze ? 2 : 1) : operands.length === 2 || (squeeze && operands.length === 1)
  return operands.length >= (rule.min ?? 0) && operands.length <= (rule.max ?? Infinity)
}

// Null admits the segment; otherwise return the reason to show the seat.
function segmentReadOnly(argv, seatRoot, literal) {
  const [program] = argv
  if (program === 'git') {
    const scoped = argv[1] === '-C'
    if (scoped && !literal) return NONLITERAL
    if (scoped && !gitDirectoryInside(argv[2], seatRoot)) return 'git -C directory is outside the seat worktree, unverifiable, or in a nested repository'
    const verb = argv[scoped ? 3 : 1]
    const extended = EXTENDED_GIT_VERBS.has(verb)
    if (!SAFE_GIT_VERBS.has(verb) && !extended) return NOT_LISTED
    if (extended && !literal) return NONLITERAL
    const forbiddenArgs = scoped || extended ? SCOPED_GIT_FORBIDDEN_ARGS : FORBIDDEN_GIT_ARGS
    // Stop at flags that consume the rest of the word. In git grep, -G is a switch.
    const takesValue = verb === 'log' || verb === 'show' ? 'SGn' : verb === 'diff' ? 'SG' : ''
    for (const arg of argv.slice(scoped ? 4 : 2)) {
      if (arg.startsWith('--')) {
        const name = arg.split('=', 1)[0]
        if (DIFF_INDICATORS.has(name) && (verb === 'diff' || (verb === 'log' && arg !== name))) continue
        if (verb === 'rev-list' && arg.startsWith('--filter=')) continue
        if (forbiddenArgs.some((flag) => arg.startsWith(flag) || (name.length > 2 && flag.startsWith(name)))) return NOT_LISTED
      } else if (arg.startsWith('-')) {
        for (const flag of arg.slice(1)) {
          if (flag === '-' || takesValue.includes(flag)) break
          if (flag === 'O') return NOT_LISTED
        }
      }
    }
    return null
  }
  if (['grep', 'rg'].includes(program))
    return argv.some((arg) => arg.startsWith('--pre') || arg.startsWith('--hostname-bin')) ? NOT_LISTED : null
  if (program === 'cd') return argv.length === 2 ? null : NOT_LISTED
  if (['cat', 'head', 'tail', 'wc', 'ls'].includes(program)) return null
  if (program === 'sed' && argv.length >= 3 && argv.length <= 4 && argv[1] === '-n' && /^\d+(,\d+)?p$/.test(argv[2]) && (argv.length === 3 || !argv[3].startsWith('-'))) return null
  if (!literal && (FILTERS.has(program) || program === 'echo' || program === 'printf')) return NONLITERAL
  return filterReadOnly(argv) ? null : NOT_LISTED
}

// All adapters check segments joined by `&&`, `||`, `;` or `|` in source order. A one-argument cd,
// literal single-quoted dollars and backticks, literal quoted backslashes and the exact stderr redirects
// 2>/dev/null and 2>&1 are allowed.
// Only git is refused alongside cd: it may load configuration or code from the new directory.
export function readOnlyCommandResult(command, { gitRefusal, seatRoot } = {}) {
  if (typeof command !== 'string' || command.length === 0) return { allowed: false, reason: 'Not read-only: no command given.' }
  const refuse = (segment, why) => ({ allowed: false, reason: `Not read-only: ${JSON.stringify(segment)} (${why}). Rerun only the read-only parts.` })
  let argv = []
  let token = ''
  let started = false
  let quote = null
  let segStart = 0
  let literal = true
  const blank = /^[\t ]$/
  let sawCd = false, gitSegment = null
  const finishToken = () => {
    if (started) argv.push(token)
    token = ''
    started = false
  }
  // The raw text of the segment that holds `from`, up to its next separator.
  const rawSegment = (from, inQuote) => {
    let q = inQuote
    let end = command.length
    for (let i = from; i < command.length; i++) {
      const c = command[i]
      if (q) { if (c === q) q = null; continue }
      if (c === "'" || c === '"') { q = c; continue }
      if (c === ';' || c === '|' || (c === '&' && command[i + 1] === '&')) { end = i; break }
    }
    return command.slice(segStart, end).trim()
  }
  const closeSegment = (end) => {
    finishToken()
    const raw = command.slice(segStart, end).trim()
    if (argv.length === 0) return refuse(raw, 'empty command segment')
    const done = argv
    argv = []
    sawCd ||= done[0] === 'cd'
    if (done[0] === 'git') gitSegment = raw
    if (sawCd && gitSegment !== null) return refuse(raw, `git is not allowed in a command with cd: ${JSON.stringify(gitSegment)} reads the configuration of the directory it runs in`)
    if (done[0] === 'git' && typeof gitRefusal === 'string' && gitRefusal.length > 0) return refuse(raw, gitRefusal)
    const cause = segmentReadOnly(done, seatRoot, literal)
    literal = true
    return cause === null ? null : refuse(raw, cause)
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (((char === '$' || char === '`') && quote !== "'")
      || (char === '\\' && (!quote || (quote === '"' && (index + 1 === command.length || '"\\$`\n\r'.includes(command[index + 1]))))))
      return refuse(rawSegment(index, quote), 'shell expansion or escape')
    if (char === '\n' || char === '\r') return refuse(rawSegment(index, quote), 'newline')
    if (quote) {
      if (char === quote) quote = null
      else token += char
      started = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    let width = 0
    if (char === ';' || char === '|') width = char === '|' && command[index + 1] === '|' ? 2 : 1
    else if (char === '&' && command[index + 1] === '&') width = 2
    if (width) {
      const failure = closeSegment(index)
      if (failure) return failure
      index += width - 1
      segStart = index + 1
      continue
    }
    if (!started && char === '2') {
      const redirect = ['2>/dev/null', '2>&1'].find((value) => command.startsWith(value, index))
      const next = redirect && command[index + redirect.length]
      if (redirect && (next === undefined || blank.test(next) || ';|&'.includes(next))) {
        index += redirect.length - 1
        continue
      }
    }
    if ('&><(){}'.includes(char)) return refuse(rawSegment(index, quote), 'background, redirection or grouping')
    if (blank.test(char)) {
      finishToken()
      continue
    }
    if ('*?['.includes(char) || (!started && '~#'.includes(char))) literal = false
    token += char
    started = true
  }
  if (quote) return refuse(rawSegment(command.length, quote), 'unterminated quote')
  return closeSegment(command.length) ?? { allowed: true, reason: null }
}

function settlePermission({ toolCall, options, permit }) {
  const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always')
  if (!reject) throw Object.assign(new Error('permission-no-reject-option'), { reason: 'permission-no-reject-option' })
  let allowed = false
  try { allowed = permit(toolCall) === true } catch { /* fail closed */ }
  const selected = allowed ? options.find((o) => o.kind === 'allow_once') ?? reject : reject
  return { optionId: selected.optionId }
}

export function permissionHandler({ permit } = {}) {
  return ({ toolCall, options }) => {
    try {
      return settlePermission({ toolCall, options, permit }).optionId
    } catch (err) {
      if (err?.reason === 'permission-no-reject-option') return null
      throw err
    }
  }
}
