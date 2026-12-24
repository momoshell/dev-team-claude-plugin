import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { scanShell } from '../hooks/shell-tokenizer.mjs'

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
    // In Bash, %n writes a shell variable. In zsh, a number conversion evaluates its argument as
    // arithmetic, which runs a $(...) inside a subscript. Accept only text conversions and escapes.
    return format !== undefined && /^(?:[^%\\]|\\[abefnrtv\\]|%(?:%|[-+ #]*\d*(?:\.\d+)?[bcsq]))*$/.test(format)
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

function jqFilterReadOnly(filter) {
  if (!filter?.trim()) return false
  const stack = []
  const token = /\.\.|\.[a-zA-Z_]\w*|\$?[a-zA-Z_]\w*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[\s\S]/y
  let previous
  for (let i = 0; i < filter.length;) {
    const c = filter[i]
    const frame = stack.at(-1)
    if (frame?.close === '"') {
      if (c === '"') stack.pop()
      // Interpolation uses code syntax until its matching close paren.
      if (c === '\\' && filter[++i] === '(') stack.push({ close: ')' })
      i++
      continue
    }
    // Shell policy already rules out newlines, so a jq comment ends the filter.
    if (c === '#') break
    token.lastIndex = i
    const word = token.exec(filter)[0]
    i = token.lastIndex
    if (/^(?:\$ENV|import|include)$/.test(word) || (word === 'ENV' && previous === '$')) return false
    // A comma can be inside an if or def in a value. Once seen, don't trust later commas in that object.
    if (frame?.close === '}' && (word === 'if' || word === 'def')) frame.commaInValue = true
    if (word === 'env' && !(frame?.close === '}' &&
      (/^\s*:(?!:)/.test(filter.slice(i)) ||
        (previous === '{' || (previous === ',' && !frame.commaInValue)) && /^\s*[,}]/.test(filter.slice(i))))) return false
    if ('"([{'.includes(word)) stack.push({ close: '")]}'.charAt('"([{'.indexOf(word)) })
    else if (')]}'.includes(word) && stack.pop()?.close !== word) return false
    if (word.trim()) previous = word
  }
  return stack.length === 0
}

function jqReadOnly(argv) {
  // Trust the operator's ambient ~/.jq like Git config; check only command-selected code.
  if (argv.some((arg) => arg.includes('\0'))) return false
  let filter
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') return jqFilterReadOnly(filter ?? argv[i + 1])
    if (!arg.startsWith('-') || arg === '-') { filter ??= arg; continue }
    // jq still parses options after the filter. Recognize only exact options of known arity.
    if (/^-[cCMenrRjsSa]+$/.test(arg) || /^--(?:ascii-output|args|color-output|compact-output|exit-status|join-output|jsonargs|monochrome-output|null-input|raw-input|raw-output|raw-output0|seq|slurp|sort-keys|stream|stream-errors|tab|unbuffered)$/.test(arg)) continue
    if (arg === '--indent') i++
    else if (/^--(?:arg|argjson|rawfile|slurpfile)$/.test(arg)) i += 2
    else return false
    if (i >= argv.length) return false
  }
  return jqFilterReadOnly(filter)
}

// Null admits the segment; otherwise return the reason to show the seat.
function segmentReadOnly(argv, seatRoot, literal) {
  const [program] = argv
  if (program === 'git') {
    if (argv.length === 2 && argv[1] === '--version') return null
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
  if (program === 'pwd') return argv.length === 1 ? null : NOT_LISTED
  if (program === 'which') return argv.length === 2 && /^\w[\w.-]*$/.test(argv[1]) ? null : NOT_LISTED
  if (program === 'cd') return argv.length === 2 ? null : NOT_LISTED
  if (['cat', 'head', 'tail', 'wc', 'ls'].includes(program)) return null
  if (program === 'sed' && argv.length >= 3 && argv.length <= 4 && argv[1] === '-n' && /^\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*$/.test(argv[2]) && (argv.length === 3 || !argv[3].startsWith('-'))) return null
  if (program === 'jq') return !literal ? NONLITERAL : jqReadOnly(argv) ? null : NOT_LISTED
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
  let sawCd = false, gitSegment = null
  return scanShell(command, 'read-only', {
    fail: (start, end, why) => refuse(command.slice(start, end).trim(), why),
    segment(argv, { start, end, literal }) {
      const raw = command.slice(start, end).trim()
      if (argv.length === 0) return refuse(raw, 'empty command segment')
      sawCd ||= argv[0] === 'cd'
      if (argv[0] === 'git') gitSegment = raw
      if (sawCd && gitSegment !== null) return refuse(raw, `git is not allowed in a command with cd: ${JSON.stringify(gitSegment)} reads the configuration of the directory it runs in`)
      if (argv[0] === 'git' && typeof gitRefusal === 'string' && gitRefusal.length > 0) return refuse(raw, gitRefusal)
      const cause = segmentReadOnly(argv, seatRoot, literal)
      return cause === null ? null : refuse(raw, cause)
    },
  }) ?? { allowed: true, reason: null }
}

export const READ_ONLY_BASH_NOTE = `Read-only Bash policy examples (other grants may be stricter). Run Git from the seat root, with no cd in the same call. Write each path and commit out in full: variables, loops and {a,b} lists are refused. Use jq with an inline filter, not environment reads or file/module filters.
Allowed:
- git status --short
- cd crew && cat README.md | head -n 5 2>/dev/null
- sed -n '1,4p;9p' crew/README.md
- grep -nE "\\"name\\"|end$" package.json
- jq -r '.name' package.json
Refused:
- cd crew && git status
- git push
- cat a > b
- cat $HOME
- F=package.json; cat "$F"
- for f in a b; do cat "$f"; done
- cat {a,b}.md
- jq env
- jq '$ENV'
After you write the return file, you do not need to read it back; crew checks it.`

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
