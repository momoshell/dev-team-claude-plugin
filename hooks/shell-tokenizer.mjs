export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
export const commandPrefix = (word) => ASSIGNMENT.test(word) || /^(?:if|then|elif|else|while|until|do|!)$/.test(word)

function separatorWidth(c, next, mode) {
  if (c === '|' || c === '&') return next === c ? 2 : c === '|' || mode === 'signal' ? 1 : 0
  return c === ';' || (c === '\n' && mode !== 'read-only') ? 1 : 0
}

// After a lexical refusal, read only as far as the segment boundary for the diagnostic.
function readOnlyEnd(text, index, quote) {
  for (; index < text.length; index++) {
    const c = text[index]
    if (quote) { if (c === '\\' && quote === '"') index++; else if (c === quote) quote = null }
    else if (c === '"' || c === "'") quote = c
    else if (separatorWidth(c, text[index + 1], 'read-only')) break
  }
  return index
}

// Treat a brace as literal only in the simplest shape: a `{word}` of letters, digits or
// `_`, with no other brace, quote, backslash, backtick, `(` or non-final `$` in the rest of the word.
// Everything else counts as a possible expansion (bash expands `k{},i}ll` to `kill`).
function braceExpands(text, index) {
  const literal = /^\{\w+\}/.exec(text.slice(index, index + 256))
  if (!literal) return true
  for (let j = index + literal[0].length; j < text.length; j++) {
    const c = text[j]
    if (' \t\n;|&<>)'.includes(c)) return false
    // A `$` that ends the word is literal (a regex anchor in `[[ $x =~ ^(ab){2}$ ]]`).
    if (c === '$' && (j + 1 === text.length || ' \t\n;|&<>)'.includes(text[j + 1]))) continue
    if ('{}\'"\\$`('.includes(c)) return true
  }
  return false
}

function readBraceHeredoc(text, index) {
  let end = index + 2
  const tabs = text[end] === '-'
  if (tabs) end++
  while (text[end] === ' ' || text[end] === '\t') end++
  if (text[end] === '#') return null
  const start = end
  let delimiter = '', quote = null
  for (; end < text.length; end++) {
    const c = text[end], next = text[end + 1]
    if (!quote && ' \t\n;|&<>()'.includes(c)) break
    if (c === '\\' && (!quote || (quote === '"' && next !== undefined && '"\\$`\n'.includes(next)))) {
      if (next === undefined) return null
      if (next !== '\n') delimiter += next
      end++
    } else if (c === quote) quote = null
    else if (!quote && (c === '"' || c === "'")) quote = c
    else delimiter += c
  }
  return quote || end === start ? null : { delimiter, tabs, expand: false, end }
}

function readHeredocBody(text, end, { delimiter, tabs }, capture) {
  let body = ''
  while (end + 1 < text.length) {
    const start = end + 1, newline = text.indexOf('\n', start)
    end = newline < 0 ? text.length : newline
    let line = text.slice(start, end)
    if (tabs) line = line.replace(/^\t+/, '')
    if (line === delimiter) return { found: true, body, end }
    if (capture) body += line + '\n'
  }
  return { found: false, body, end }
}

function opensParameter(text, index) {
  // Bash also has command substitutions starting with `${ ` or `${|`.
  return text[index] === '$' && text[index + 1] === '{' && !/[\s|]/.test(text[index + 2] ?? '')
}

// Some shells pair apostrophes when finding the expansion's end, even though
// the default word can still execute substitutions between those apostrophes.
function parameterQuote(text, index, frame) {
  const c = text[index]
  if (c === "'" && frame.apostropheEnd <= index) {
    frame.apostropheEnd = frame.apostropheEnd === index ? -1 : text.indexOf("'", index + 1)
    if (frame.apostropheEnd > index && text[index - 1] === '$') {
      // ANSI-C quoting can skip a closing apostrophe that other shells see.
      let end = frame.apostropheEnd
      while (text[end - 1] === '\\') end--
      if ((frame.apostropheEnd - end) % 2) return false
    }
  }
  return frame.apostropheEnd <= index || (c !== '}' && c !== '"')
}

function crossesApostrophe(frame, start, end) {
  return frame?.apostropheEnd > start && frame.apostropheEnd <= end
}

function readSubstitutionEnd(text, index, backtick, arithmetic) {
  // Legacy backticks delimit the raw body, before its quotes and comments are read.
  if (backtick) {
    for (; index < text.length; index++) {
      if (text[index] === '\\') index++
      else if (text[index] === '`') break
    }
    return index
  }
  let quote = null, word = false, heredocs = arithmetic ? null : [], parameterDepth = 0
  let parameters = []
  const parens = []
  for (; index < text.length; index++) {
    let c = text[index]
    const next = text[index + 1]
    if (c === '\\' && quote !== "'") { if (text[++index] !== '\n') word = true; continue }
    if (quote === "$'") { if (c === "'") quote = null; continue }
    const parameter = !quote && parameters.at(-1)
    if (parameter && !parameterQuote(text, index, parameter)) return -1
    if (!quote && !parameter && c === '$' && next === "'") { quote = "$'"; index++; word = true; continue }
    if (quote !== "'" && c === '$' && next === '$') {
      // Refuse double-quoted `$$(` because shells disagree on which quote closes.
      if ((quote === '"' || parameter) && text[index + 2] === '(') return -1
      index++; word = true; continue
    }
    if (quote !== "'" && c === '`') {
      const end = readSubstitutionEnd(text, index + 1, true)
      if (crossesApostrophe(parameter, index, end)) return -1
      index = end; word = true; continue
    }
    if ((c === '$' && quote !== "'" || !quote && !parameters.length && (c === '<' || c === '>')) && next === '(') {
      parens.push({ quote, word: true, heredocs, parameterDepth, parameters, openerIndex: index })
      heredocs = c === '$' && text[index + 2] === '(' ? null : []
      quote = null; word = false; parameterDepth = 0; parameters = []; index++; continue
    }
    if (quote !== "'" && (quote === '"' || parameters.length) && opensParameter(text, index)) {
      parameters.push({ quote, start: index, apostropheEnd: -1 }); quote = null; index++; continue
    }
    if (quote) { if (c === quote) quote = null; continue }
    if (c === '"' || (c === "'" && !parameter)) { quote = c; word = true; continue }
    if (parameter) {
      if (c === '}') {
        quote = parameters.pop().quote
        if (crossesApostrophe(parameters.at(-1), parameter.start, index)) return -1
      }
      continue
    }
    if (opensParameter(text, index)) { parameterDepth++; index++; word = true; continue }
    if (c === '}' && parameterDepth) parameterDepth--
    if (c === '#' && !word && !parameterDepth) {
      index = text.indexOf('\n', index)
      if (index < 0) return text.length
      c = '\n'
    }
    if (c === '\n' && heredocs?.length) {
      for (const doc of heredocs.splice(0)) {
        const { found, end } = readHeredocBody(text, index, doc, false)
        if (found) index = end
      }
    }
    if (heredocs && c === '<' && next === '<') {
      if (text[index + 2] === '<') { index += 2; word = false; continue }
      const doc = readBraceHeredoc(text, index)
      if (doc) { heredocs.push(doc); index = doc.end - 1; word = true; continue }
    }
    if (c === ')') {
      if (!parens.length) break
      const opener = parens.pop()
      quote = opener.quote; word = opener.word; heredocs = opener.heredocs
      parameterDepth = opener.parameterDepth; parameters = opener.parameters
      if (!quote && crossesApostrophe(parameters.at(-1), opener.openerIndex, index)) return -1
    } else {
      if (c === '(') {
        parens.push({ quote, word: false, heredocs, parameterDepth, parameters })
        parameterDepth = 0
        // In ((...)), << is a shift, not a redirection.
        if (next === '(') heredocs = null
      }
      word = !' \t\n;|&<>()'.includes(c)
    }
  }
  return index
}

const ansiEscapes = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
const ansiNumber = /(?:[0-7]{1,3}|x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8})/y

function readAnsiEscape(text, i) {
  const c = text[i + 1], control = text[i + 2]
  if (c in ansiEscapes) return [ansiEscapes[c], i + 1]
  if (c === 'c' && control !== undefined && !"'\\".includes(control) && control.charCodeAt(0) < 128) {
    return [String.fromCharCode(control === '?' ? 127 : control.toUpperCase().charCodeAt(0) & 31), i + 2]
  }
  ansiNumber.lastIndex = i + 1
  const number = ansiNumber.exec(text)?.[0]
  if (number) {
    const octal = /^[0-7]/.test(number)
    const value = octal ? parseInt(number, 8) & 255 : parseInt(number.slice(1), 16)
    if (value <= 0x10ffff) return [String.fromCodePoint(value), i + number.length]
  }
  const end = i + (number?.length ?? 1)
  return [text.slice(i, end + 1), end]
}

// These modes describe the gates' existing lexical policies, not a full shell grammar.
// A segment visitor returns null to continue, or its first refusal to stop the scan.
export function scanShell(text, mode, { segment, fail, nested, braceOnly = false, arithmetic = false }) {
  const readOnly = mode === 'read-only', signal = mode === 'signal', operator = mode === 'operator'
  braceOnly &&= signal
  const operatorRedirect = /\d*>>?|\d*</y
  const arrayPrefix = /[!#]?[A-Za-z_]\w*\[(?:\*(?=\]))?/y
  const simpleExpansion = /\$(?:[A-Za-z_]\w*|[\d?!@*#$-])/y
  let words = [], globs = [], facts = [], token = '', started = false, quote = null
  let start = 0, literal = true, glob = false, piped = false, redirect = false, commentStart
  let i = 0, tokenStart = 0, protectedChars, patternChars, expansions, expands = false, splits = false
  let pendingAmp = false, ampRedirect = false, parameterDepth = 0, ansiNul = false
  let dataEnd = -1, condition = false
  const heredocs = [], parameters = [], unquotedParameters = []
  // The suffix matcher works on cooked offsets, and only inspects unquoted operands.
  const markExpansion = (end, operand = false) => {
    const span = { end, operand }
    expansions ??= new Map()
    expansions.set(token.length, span)
    return span
  }
  const add = (value, protectedText = false) => {
    if (!started) tokenStart = i
    if (signal && protectedText) for (let j = 0; j < value.length; j++) {
      if ('\\*?[]{}!,^:.-'.includes(value[j])) (protectedChars ??= new Set()).add(token.length + j)
    }
    token += value; started = true
  }
  const resetWord = () => {
    token = ''; started = false; glob = false; protectedChars = patternChars = expansions = undefined; expands = splits = false
    unquotedParameters.length = 0
  }
  const rawWord = () => text.slice(tokenStart, i).replace(/\\\n/g, '')
  const finish = () => {
    if (started) {
      if (!redirect) {
        // After `&>`, dash runs the next word as a command but never brace-expands it,
        // and bash reads it as an argument, so a brace there cannot build a command word.
        words.push(token)
        if (signal) {
          const raw = rawWord()
          if (condition && raw === ']]') {
            condition = false
            dataEnd = tokenStart // The segment containing ]] is still condition data.
          } else if (!condition && !arithmetic && start > dataEnd && raw === '[[' && facts.every((fact) => commandPrefix(fact.raw))) condition = true
          globs.push(ampRedirect && !words[1] && glob === 'brace' ? false : glob)
          facts.push({ raw, protectedChars, patternChars, expansions, expands, splits })
        }
      }
      redirect = false
    }
    resetWord()
  }
  const close = (end, pipe = false) => {
    finish()
    if (redirect && !braceOnly) return fail(start, end)
    redirect = false
    const nonCommand = arithmetic || start <= dataEnd || condition
    const result = segment(words, { start, end, literal, globs, piped, ...(signal && { facts, nonCommand }) })
    words = []; globs = []; facts = []; literal = true; piped = pipe
    ampRedirect = pendingAmp; pendingAmp = false
    return result
  }
  const readOnlyError = (i, reason) => fail(start, readOnlyEnd(text, i, quote), reason)
  for (; i < text.length; i++) {
    const c = text[i], next = text[i + 1]
    if (readOnly) {
      // In double quotes the shell drops the backslash from these pairs and keeps the character as text.
      if (c === '\\' && quote === '"' && next && '"\\$`'.includes(next)) { add(next, true); i++; continue }
      // A dollar before one of these cannot start an expansion, as in the regex "a$|b$".
      const literalDollar = c === '$' && quote === '"' && next && '"|) \\'.includes(next)
      if (((c === '$' || c === '`') && quote !== "'" && !literalDollar)
        || (c === '\\' && (!quote || (quote === '"' && (next === undefined || '\n\r'.includes(next))))))
        return readOnlyError(i, 'shell expansion or escape')
      if (c === '\n' || c === '\r') return readOnlyError(i, 'newline')
    }
    if (signal && c === '\\' && quote !== "'") {
      if (next === undefined) {
        if (braceOnly) break
        return fail(start, text.length)
      }
      if (quote === "$'") {
        const [value, end] = readAnsiEscape(text, i)
        ansiNul ||= value === '\0'
        if (!ansiNul) add(value, true)
        i = end
      } else {
        if (next !== '\n') add(next, true)
        i++
      }
      continue
    }
    if (quote === "$'") {
      if (c === "'") { quote = null; ansiNul = false }
      else if (!ansiNul) add(c, true)
      continue
    }
    // Joining here could expose an expansion opener that the lookahead would miss.
    if (signal && quote !== "'" && c === '$' && next === '\\' && text[i + 2] === '\n') return fail(start, text.length)
    const parameter = !quote && parameters.at(-1)
    if (parameter && !parameterQuote(text, i, parameter)) return fail(start, text.length)
    if (signal && !quote && !parameter && c === '$' && next === "'") {
      quote = "$'"; add('', true); i++; continue
    }
    if (c === quote || (!quote && (c === '"' || (c === "'" && !parameter)))) {
      // The best-effort operator matcher skips unmatched quote characters.
      if (operator && !quote && text.indexOf(c, i + 1) < 0) { finish(); continue }
      quote = quote ? null : c
      add(operator ? c : '', true); continue
    }
    if (signal && quote !== "'" && (c === '`' || c === '$' && /[\w{(?!@*#$-]/.test(next ?? ''))) {
      expands = true
      if (!quote && !parameter) splits = true
      simpleExpansion.lastIndex = i
      const simple = simpleExpansion.exec(text)?.[0]
      if (simple) markExpansion(token.length + simple.length)
    }
    if (signal && quote !== "'" && c === '$' && next === '$') {
      if ((quote === '"' || parameter) && text[i + 2] === '(') return fail(start, text.length)
      add('$$'); i++; continue
    }
    const processSub = braceOnly && !quote && !parameters.length && next === '(' && (c === '<' || c === '>')
    if (processSub || (signal && quote !== "'" && (c === '`' || (c === '$' && next === '(')))) {
      const backtick = c === '`', bodyStart = i + (backtick ? 1 : 2)
      const possibleArithmetic = c === '$' && text[bodyStart] === '('
      const j = readSubstitutionEnd(text, bodyStart, backtick, possibleArithmetic)
      if (j < 0 || (j >= text.length && !braceOnly)) return fail(start, text.length)
      const inArithmetic = possibleArithmetic && text[j] === ')' && text[j - 1] === ')'
        && readSubstitutionEnd(text, bodyStart + 1, false, true) === j - 1
      if (!nested(text.slice(bodyStart, j), undefined, inArithmetic)) return false
      if (crossesApostrophe(parameter, i, j)) return fail(start, text.length)
      if (!processSub) markExpansion(token.length + j + 1 - i)
      add(text.slice(i, j + 1), true); i = j; continue
    }
    // Quotes inside a double-quoted parameter expansion belong to that expansion.
    if (signal && quote !== "'" && (quote === '"' || parameters.length) && opensParameter(text, i)) {
      parameters.push({ quote, start: i, apostropheEnd: -1, span: markExpansion() }); quote = null; add('${', true); i++; continue
    }
    if (quote || parameter) {
      if (parameter && c === '}') {
        quote = parameters.pop().quote
        parameter.span.end = token.length + 1
        if (crossesApostrophe(parameters.at(-1), parameter.start, i)) return fail(start, text.length)
      }
      add(c, true); continue
    }
    if (signal && opensParameter(text, i)) {
      parameterDepth++
      unquotedParameters.push({ span: markExpansion(undefined, true), braces: 0 })
      // The opening subscript bracket and the special [*] index are not globs.
      arrayPrefix.lastIndex = i + 2
      const prefix = arrayPrefix.exec(text)?.[0] ?? ''
      add('${' + prefix, true); i += 1 + prefix.length; continue
    }
    if (c === '}' && parameterDepth) parameterDepth--
    const unquotedParameter = unquotedParameters.at(-1)
    if (unquotedParameter) {
      if (c === '{') unquotedParameter.braces++
      else if (c === '}') {
        if (unquotedParameter.braces) unquotedParameter.braces--
        else unquotedParameters.pop().span.end = token.length + 1
      }
    }
    if (braceOnly && c === '&' && next === '>') { finish(); continue }
    if (signal && !quote && c === '&' && next === '>') pendingAmp = true

    // Braces in a word are not group delimiters (for example, crew/{*.mjs,loop.mjs}).
    const group = signal && (c === '(' || c === ')' || (!started && (c === '{' || c === '}') && /[\s;|&<>()]/.test(next ?? ' ')))
    const width = group ? 1 : separatorWidth(c, next, mode)
    if (width) {
      // Keep visiting these segments for legacy checks, but do not treat their data
      // words as commands shifted by splitting. Substitutions get their own scan.
      const array = signal && c === '(' && started && /^[A-Za-z_]\w*\+?=$/.test(rawWord())
      const doubleParen = signal && c === '(' && next === '('
      const result = close(commentStart ?? i, signal && c === '|' && width === 1)
      if (result !== null) return result
      if (signal) {
        if (c === ';' || (c === '&' && width === 1)) condition = false
        if (!arithmetic && !condition && i > dataEnd && (array || doubleParen)) {
          const end = readSubstitutionEnd(text, i + (array ? 1 : 2), false, doubleParen && !array)
          if (text[end] === ')' && (array || text[end + 1] === ')')) dataEnd = end + (array ? 0 : 1)
        }
      }
      commentStart = undefined
      i += width - 1
      if (signal && c === '\n') for (const doc of heredocs.splice(0)) {
        const { found, body, end } = readHeredocBody(text, i, doc, !braceOnly && doc.expand)
        if (!found) {
          if (!braceOnly) return fail(doc.start, doc.end)
          // A suspected heredoc may be a shift. Keep scanning from the body start.
          continue
        }
        i = end
        if (!braceOnly && doc.expand && !nested(`echo "${body.replace(/\\[\s\S]|"/g, (m) => m === '"' ? '\\"' : m)}"`, body)) return false
      }
      start = i + 1
      continue
    }
    if (readOnly) {
      if (!started && c === '2') {
        const value = ['2>/dev/null', '2>&1'].find((value) => text.startsWith(value, i))
        const after = value && text[i + value.length]
        if (value && (after === undefined || '\t ;|&'.includes(after))) { i += value.length - 1; continue }
      }
      if ('&><(){}'.includes(c)) return readOnlyError(i, 'background, redirection, braces or grouping')
      if ('*?['.includes(c) || (!started && '~#'.includes(c))) literal = false
    }
    if (signal) {
      if (c === '<' && next === '<' && text[i + 2] !== '<') {
        const match = braceOnly ? null : text.slice(i).match(/^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;|&<>]+))/)
        const doc = braceOnly ? readBraceHeredoc(text, i) : match && {
          delimiter: match[2] ?? match[3] ?? match[4], tabs: !!match[1], expand: match[4] !== undefined, end: i + match[0].length,
        }
        if (!doc) {
          if (!braceOnly) return fail(start, i + 2)
          i++; continue
        }
        heredocs.push({ ...doc, start })
        i = doc.end - 1; continue
      }
      if (c === '<' || c === '>') {
        if (started && /^\d+$/.test(rawWord())) resetWord()
        else finish()
        if (redirect && !braceOnly) return fail(start, i + 1)
        redirect = true
        if (next === c || next === '&' || next === '|') i++
        continue
      }
      if (c === '#' && !started && !parameterDepth) {
        commentStart = i
        const end = text.indexOf('\n', i)
        if (end < 0) break
        i = end - 1; continue
      }
      const pattern = '*?['.includes(c) ? 'wildcard'
        : c === '{' && text[i - 1] !== '$' && braceExpands(text, i) ? 'brace' : false
      if (pattern) {
        if (glob !== 'wildcard') glob = pattern
        patternChars ??= new Set()
        patternChars.add(token.length)
      }
    }
    if (operator) {
      if (c === '<' || c === '>') finish()
      if (!started) {
        operatorRedirect.lastIndex = i
        const match = operatorRedirect.exec(text)
        if (match) { words.push(match[0]); i = operatorRedirect.lastIndex - 1; continue }
      }
      if (c === '&' || /\s/.test(c)) { finish(); continue }
    }
    if (c === ' ' || c === '\t') { finish(); continue }
    add(c)
  }
  if (!braceOnly) {
    if (quote || parameters.length) return fail(start, text.length, 'unterminated quote')
    if (heredocs.length) return fail(heredocs[0].start, heredocs[0].end)
  }
  return close(commentStart ?? text.length)
}
