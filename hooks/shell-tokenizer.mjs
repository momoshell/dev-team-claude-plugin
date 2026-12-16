export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

function separatorWidth(c, next, mode) {
  if (c === '|' || c === '&') return next === c ? 2 : c === '|' || mode === 'signal' ? 1 : 0
  return c === ';' || (c === '\n' && mode !== 'read-only') ? 1 : 0
}

// After a lexical refusal, read only as far as the segment boundary for the diagnostic.
function readOnlyEnd(text, index, quote) {
  for (; index < text.length; index++) {
    const c = text[index]
    if (quote) { if (c === quote) quote = null }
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
  const parens = []
  for (; index < text.length; index++) {
    let c = text[index]
    const next = text[index + 1]
    if (c === '\\' && quote !== "'") { if (text[++index] !== '\n') word = true; continue }
    if (quote !== "'" && c === '$' && next === '$') {
      // Refuse double-quoted `$$(` because shells disagree on which quote closes.
      if (quote === '"' && text[index + 2] === '(') return -1
      index++; word = true; continue
    }
    if (quote !== "'" && c === '`') { index = readSubstitutionEnd(text, index + 1, true); word = true; continue }
    if ((c === '$' && quote !== "'" || !quote && (c === '<' || c === '>')) && next === '(') {
      parens.push({ quote, word: true, heredocs, parameterDepth })
      heredocs = c === '$' && text[index + 2] === '(' ? null : []
      quote = null; word = false; parameterDepth = 0; index++; continue
    }
    if (quote) { if (c === quote) quote = null; continue }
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
    if (c === "'" || c === '"') { quote = c; word = true; continue }
    if (c === ')') {
      if (!parens.length) break
      const opener = parens.pop()
      quote = opener.quote; word = opener.word; heredocs = opener.heredocs; parameterDepth = opener.parameterDepth
    } else {
      if (c === '(') {
        parens.push({ quote, word: false, heredocs, parameterDepth })
        parameterDepth = 0
        // In ((...)), << is a shift, not a redirection.
        if (next === '(') heredocs = null
      }
      word = !' \t\n;|&<>()'.includes(c)
    }
  }
  return index
}

// These modes describe the gates' existing lexical policies, not a full shell grammar.
// A segment visitor returns null to continue, or its first refusal to stop the scan.
export function scanShell(text, mode, { segment, fail, nested, braceOnly = false }) {
  const readOnly = mode === 'read-only', signal = mode === 'signal', operator = mode === 'operator'
  braceOnly &&= signal
  const operatorRedirect = /\d*>>?|\d*</y
  const arrayPrefix = /[!#]?[A-Za-z_]\w*\[(?:\*(?=\]))?/y
  let words = [], globs = [], token = '', started = false, quote = null
  let start = 0, literal = true, glob = false, piped = false, redirect = false, commentStart
  let pendingAmp = false, ampRedirect = false, parameterDepth = 0
  const heredocs = []
  const add = (value) => { token += value; started = true }
  const finish = () => {
    if (started) {
      if (!redirect) {
        // After `&>`, dash runs the next word as a command but never brace-expands it,
        // and bash reads it as an argument, so a brace there cannot build a command word.
        words.push(token); if (signal) globs.push(ampRedirect && !words[1] && glob === 'brace' ? false : glob)
      }
      redirect = false
    }
    token = ''; started = false; glob = false
  }
  const close = (end, pipe = false) => {
    finish()
    if (redirect && !braceOnly) return fail(start, end)
    redirect = false
    const result = segment(words, { start, end, literal, globs, piped })
    words = []; globs = []; literal = true; piped = pipe
    ampRedirect = pendingAmp; pendingAmp = false
    return result
  }
  const readOnlyError = (i, reason) => fail(start, readOnlyEnd(text, i, quote), reason)
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1]
    if (readOnly) {
      if (((c === '$' || c === '`') && quote !== "'")
        || (c === '\\' && (!quote || (quote === '"' && (next === undefined || '"\\$`\n\r'.includes(next))))))
        return readOnlyError(i, 'shell expansion or escape')
      if (c === '\n' || c === '\r') return readOnlyError(i, 'newline')
    }
    if (signal && c === '\\' && quote !== "'") {
      if (++i >= text.length) {
        if (braceOnly) break
        return fail(start, text.length)
      }
      add(text[i]); continue
    }
    if (c === quote || (!quote && (c === '"' || c === "'"))) {
      // The best-effort operator matcher skips unmatched quote characters.
      if (operator && !quote && text.indexOf(c, i + 1) < 0) { finish(); continue }
      quote = quote ? null : c
      add(operator ? c : ''); continue
    }
    if (signal && quote !== "'" && c === '$' && next === '$') {
      if (quote === '"' && text[i + 2] === '(') return fail(start, text.length)
      add('$$'); i++; continue
    }
    const processSub = braceOnly && !quote && next === '(' && (c === '<' || c === '>')
    if (processSub || (signal && quote !== "'" && (c === '`' || (c === '$' && next === '(')))) {
      const backtick = c === '`', bodyStart = i + (backtick ? 1 : 2)
      const j = readSubstitutionEnd(text, bodyStart, backtick, c === '$' && text[bodyStart] === '(')
      if (j < 0 || (j >= text.length && !braceOnly)) return fail(start, text.length)
      if (!nested(text.slice(bodyStart, j))) return false
      add(text.slice(i, j + 1)); i = j; continue
    }
    if (quote) { add(c); continue }
    if (signal && opensParameter(text, i)) {
      parameterDepth++
      // The opening subscript bracket and the special [*] index are not globs.
      arrayPrefix.lastIndex = i + 2
      const prefix = arrayPrefix.exec(text)?.[0] ?? ''
      add('${' + prefix); i += 1 + prefix.length; continue
    }
    if (c === '}' && parameterDepth) parameterDepth--
    if (braceOnly && c === '&' && next === '>') { finish(); continue }
    if (signal && !quote && c === '&' && next === '>') pendingAmp = true

    // Braces in a word are not group delimiters (for example, crew/{*.mjs,loop.mjs}).
    const group = signal && (c === '(' || c === ')' || (!started && (c === '{' || c === '}') && /[\s;|&<>()]/.test(next ?? ' ')))
    const width = group ? 1 : separatorWidth(c, next, mode)
    if (width) {
      const result = close(commentStart ?? i, signal && c === '|' && width === 1)
      if (result !== null) return result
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
      if ('&><(){}'.includes(c)) return readOnlyError(i, 'background, redirection or grouping')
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
        if (started && /^\d+$/.test(token)) { token = ''; started = false } else finish()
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
      if ('*?['.includes(c)) glob = 'wildcard'
      else if (c === '{' && text[i - 1] !== '$' && braceExpands(text, i)) glob ||= 'brace'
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
    if (quote) return fail(start, text.length, 'unterminated quote')
    if (heredocs.length) return fail(heredocs[0].start, heredocs[0].end)
  }
  return close(commentStart ?? text.length)
}
