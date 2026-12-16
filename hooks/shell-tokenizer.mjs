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

// Bash brace-expands `{` only with an unquoted top-level comma or `..` before its
// unquoted `}` in the same word; `{2}` and `{}` stay literal. Erring towards true is safe.
function braceExpands(text, index) {
  let depth = 1, expands = false
  for (let j = index + 1; j < text.length; j++) {
    const c = text[j]
    if (c === '\\') { j++; continue }
    if (c === "'" || c === '"') {
      let end = j + 1
      while (end < text.length && text[end] !== c) end += c === '"' && text[end] === '\\' ? 2 : 1
      if (end >= text.length) return true
      j = end; continue
    }
    // Substitutions run inside a brace word and may supply its comma; treat them as expanding.
    if (c === '$' || c === '`' || c === '(' || ((c === '<' || c === '>') && text[j + 1] === '(')) return true
    if (' \t\n;|&<>()'.includes(c)) return false
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return expands
    else if (depth === 1 && (c === ',' || (c === '.' && text[j + 1] === '.'))) expands = true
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

// These modes describe the gates' existing lexical policies, not a full shell grammar.
// A segment visitor returns null to continue, or its first refusal to stop the scan.
export function scanShell(text, mode, { segment, fail, nested, braceOnly = false }) {
  const readOnly = mode === 'read-only', signal = mode === 'signal', operator = mode === 'operator'
  braceOnly &&= signal
  const operatorRedirect = /\d*>>?|\d*</y
  let words = [], globs = [], token = '', started = false, quote = null
  let start = 0, literal = true, glob = false, piped = false, redirect = false, commentStart
  let pendingAmp = false, ampRedirect = false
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
    const processSub = braceOnly && !quote && next === '(' && (c === '<' || c === '>')
    if (processSub || (signal && quote !== "'" && (c === '`' || (c === '$' && next === '(')))) {
      const backtick = c === '`', bodyStart = i + (backtick ? 1 : 2)
      let j = bodyStart, depth = 1, q = null
      for (; j < text.length; j++) {
        const ch = text[j]
        if (ch === '\\' && q !== "'") { j++; continue }
        if (q) { if (ch === q) q = null; continue }
        if (ch === "'" || ch === '"') { q = ch; continue }
        if (backtick ? ch === '`' : ch === ')') { if (--depth === 0) break }
        else if (!backtick && ch === '(') depth++
      }
      if (j >= text.length && !braceOnly) return fail(start, text.length)
      if (!nested(text.slice(bodyStart, j))) return false
      add(text.slice(i, j + 1)); i = j; continue
    }
    if (quote) { add(c); continue }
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
      if (c === '#' && !started) {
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
