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

// These modes describe the gates' existing lexical policies, not a full shell grammar.
// A segment visitor returns null to continue, or its first refusal to stop the scan.
export function scanShell(text, mode, { segment, fail, nested }) {
  const readOnly = mode === 'read-only', signal = mode === 'signal', operator = mode === 'operator'
  const operatorRedirect = /\d*>>?|\d*</y
  let words = [], globs = [], token = '', started = false, quote = null
  let start = 0, literal = true, glob = false, piped = false, redirect = false, commentStart
  const heredocs = []
  const add = (value) => { token += value; started = true }
  const finish = () => {
    if (started) {
      if (!redirect) { words.push(token); if (signal) globs.push(glob) }
      redirect = false
    }
    token = ''; started = false; glob = false
  }
  const close = (end, pipe = false) => {
    finish()
    if (redirect) return fail(start, end)
    const result = segment(words, { start, end, literal, globs, piped })
    words = []; globs = []; literal = true; piped = pipe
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
      if (++i >= text.length) return fail(start, text.length)
      add(text[i]); continue
    }
    if (c === quote || (!quote && (c === '"' || c === "'"))) {
      // The best-effort operator matcher skips unmatched quote characters.
      if (operator && !quote && text.indexOf(c, i + 1) < 0) { finish(); continue }
      quote = quote ? null : c
      add(operator ? c : ''); continue
    }
    if (signal && quote !== "'" && (c === '`' || (c === '$' && next === '('))) {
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
      if (j >= text.length) return fail(start, text.length)
      if (!nested(text.slice(bodyStart, j))) return false
      add(text.slice(i, j + 1)); i = j; continue
    }
    if (quote) { add(c); continue }

    // Braces in a word are not group delimiters (for example, crew/{*.mjs,loop.mjs}).
    const group = signal && (c === '(' || c === ')' || (!started && (c === '{' || c === '}') && /[\s;|&<>()]/.test(next ?? ' ')))
    const width = group ? 1 : separatorWidth(c, next, mode)
    if (width) {
      const result = close(commentStart ?? i, signal && c === '|' && width === 1)
      if (result !== null) return result
      commentStart = undefined
      i += width - 1
      if (signal && c === '\n') for (const doc of heredocs.splice(0)) {
        let found = false, body = ''
        while (i + 1 < text.length) {
          const end = text.indexOf('\n', i + 1), last = end < 0 ? text.length : end
          let line = text.slice(i + 1, last)
          if (doc.tabs) line = line.replace(/^\t+/, '')
          i = last
          if (line === doc.delimiter) { found = true; break }
          body += line + '\n'
        }
        if (!found) return fail(doc.start, doc.end)
        if (doc.expand && !nested(`echo "${body.replaceAll('"', '\\"')}"`, body)) return false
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
        const match = text.slice(i).match(/^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;|&<>]+))/)
        if (!match) return fail(start, i + 2)
        heredocs.push({ delimiter: match[2] ?? match[3] ?? match[4], tabs: !!match[1], expand: match[4] !== undefined, start, end: i + match[0].length })
        i += match[0].length - 1; continue
      }
      if (c === '<' || c === '>') {
        if (started && /^\d+$/.test(token)) { token = ''; started = false } else finish()
        if (redirect) return fail(start, i + 1)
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
      if ('*?['.includes(c)) glob = true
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
  if (quote) return fail(start, text.length, 'unterminated quote')
  if (heredocs.length) return fail(heredocs[0].start, heredocs[0].end)
  return close(commentStart ?? text.length)
}
