// High-signal shapes only, each named. Ordinary source should survive scrubbing.
const redactionPlaceholder = (kind) => `<redacted:${kind}>`
const PRIVATE_KEY = redactionPlaceholder('private-key')
const PEM_MARKER = /-----(BEGIN|END) (?:[A-Z][A-Z ]*)?PRIVATE KEY-----/
// Also cover OpenSSH's 70 columns and MIME wrapping at 76.
const PEM_WIDTH = /^[ \t]*[A-Za-z0-9+/]{64,76}[ \t]*\r?$/
const PEM_TAIL = /^[ \t]*[A-Za-z0-9+/]{2,75}={1,2}[ \t]*\r?$/
const PEM_BODY = /^[ \t]*[A-Za-z0-9+/]{1,76}={0,2}[ \t]*\r?$/
const PEM_HEADER = /^[ \t]*(?:Proc-Type|DEK-Info):/

// Grounded paths containing `:digits: ` remain ambiguous: the first delimiter wins.
export function parseGroundLine(line, { allowEmptyPath = true } = {}) {
  // The diff fallback needs a nonempty path; redaction also recognizes empty ones.
  const offset = !allowEmptyPath && line.startsWith(':') ? 1 : 0
  const match = /^(.*?):\d+: (?:\(removed\) )?/.exec(line.slice(offset))
  return match ? { path: line.slice(0, offset + match[1].length), prefix: line.slice(0, offset + match[0].length) } : null
}

function groundPrefix(line, grounded) {
  return (grounded && parseGroundLine(line)?.prefix) || ''
}

function* completeKeys(text, grounded) {
  let begin = null
  for (const m of text.matchAll(new RegExp(PEM_MARKER, 'g'))) {
    if (m[1] === 'BEGIN') { begin = m.index; continue }
    if (begin === null) continue
    const end = m.index + m[0].length
    const replacement = text.slice(begin, end).split('\n').map((line, i) =>
      `${i ? groundPrefix(line, grounded) : ''}${PRIVATE_KEY}`).join('\n')
    yield [begin, end, replacement]
    begin = null
  }
}

// A cap can cut off END, or a read/hunk can start inside the body. An orphan
// needs consecutive body lines; a single unmarked line is too little evidence.
function scrubKeyRuns(lines, grounded, mark) {
  const payload = (i) => lines[i].slice(groundPrefix(lines[i], grounded).length)
  for (let i = 0; i < lines.length; i++) {
    const marker = PEM_MARKER.exec(payload(i))
    const begin = marker?.[1] === 'BEGIN' ? marker : null
    const first = i
    if (begin) {
      const prefix = groundPrefix(lines[i], grounded)
      lines[i] = prefix + payload(i).slice(0, begin.index) + PRIVATE_KEY
      while (i + 1 < lines.length && PEM_HEADER.test(payload(i + 1))) i++
      if (i > first && i + 2 < lines.length && !payload(i + 1).trim() && PEM_BODY.test(payload(i + 2))) i++
      while (i + 1 < lines.length && PEM_BODY.test(payload(i + 1))) {
        i++
        if (PEM_TAIL.test(payload(i))) break
      }
    } else {
      if (!PEM_WIDTH.test(payload(i))) continue
      while (i + 1 < lines.length && PEM_WIDTH.test(payload(i + 1))) i++
      if (i + 1 < lines.length && PEM_TAIL.test(payload(i + 1))) i++
      // The last chunk can be short and unpadded, or cut short by a byte cap.
      else if (i + 1 < lines.length && PEM_BODY.test(payload(i + 1)) &&
        (i + 2 < lines.length ? PEM_MARKER.exec(payload(i + 2))?.[1] === 'END' : i > first)) i++
      if (i === first) continue
    }
    for (let row = begin ? first + 1 : first; row <= i; row++) lines[row] = groundPrefix(lines[row], grounded) + PRIVATE_KEY
    mark('private-key', first, i)
  }
}

// Check the name after scanning it once. Starting at every hyphen in a long
// name would repeatedly scan the same suffix. All-lowercase values are left
// alone on purpose: e.g. `payloadKey: 'advisor_unavailable'` is ordinary code.
const CREDENTIAL_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i
const ASSIGNMENT = /(?<![A-Za-z0-9_-])(-*)(["'`]?)([A-Za-z_][A-Za-z0-9_-]*)\2(\s*[:=]\s*)/g
const CREDENTIAL_VALUE = /(?:"[^"\r\n]{16,}"|'[^'\r\n]{16,}'|`[^`\r\n]{16,}`|[A-Za-z0-9_.\/+=~-]{16,})/y

function* credentials(text) {
  let previousEnd = 0
  for (const m of text.matchAll(ASSIGNMENT)) {
    if (m.index < previousEnd || (m[3].toLowerCase() !== 'password' && !CREDENTIAL_NAME.test(m[3].slice(1)))) continue
    CREDENTIAL_VALUE.lastIndex = m.index + m[0].length
    const value = CREDENTIAL_VALUE.exec(text)
    if (!value || value[0].includes('<redacted:') || !/[A-Z]/.test(value[0]) || !/[0-9]/.test(value[0])) continue
    const quote = /^["'`]/.test(value[0]) ? value[0][0] : ''
    // Unquoted values are supported only in the dotenv/shell form.
    if (!quote && (m[1] || m[2] || m[4] !== '=' || m[3].includes('-') || (m.index > 0 && !/\s/.test(text[m.index - 1])))) continue
    previousEnd = CREDENTIAL_VALUE.lastIndex
    yield [value.index, previousEnd, `${quote}${redactionPlaceholder('credential')}${quote}`]
  }
}

// Order is meaning: the first shape owns its secret. For example, a token in
// an Authorization header is counted as the header, not as a second secret.
const HEADER_RULES = Object.freeze([
  {
    kind: 'authorization',
    pattern: /(Authorization\s*:\s*)([^\s<][^\r\n<]*)/gi,
    render: (m) => `${m[1]}${redactionPlaceholder('authorization')}`,
  },
  {
    kind: 'bearer-token',
    pattern: /(Bearer\s+)([A-Za-z0-9._~+\/=-]{12,})/gi,
    render: (m) => `${m[1]}${redactionPlaceholder('bearer-token')}`,
  },
  {
    kind: 'url-credentials',
    pattern: /((?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^:/\s@<>"'`?#]*:[^/\s@<>"'`?#]+@/g,
    render: (m) => `${m[1]}${redactionPlaceholder('url-credentials')}@`,
  },
])
const TOKEN_RULES = Object.freeze([
  // A JWT's header must start with the base64url encoding of `{"`; a generic
  // three-segment rule would match ordinary dotted code.
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { kind: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'stripe-key', pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: 'google-api-key', pattern: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  { kind: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
])

function* ruleMatches(text, { kind, pattern, render }) {
  for (const m of text.matchAll(pattern)) yield [m.index, m.index + m[0].length, render ? render(m) : redactionPlaceholder(kind)]
}

// Rules preserve newlines so the scrub can run before line selection.
export function scrubDelta(value, { grounded = false } = {}) {
  let text = String(value ?? '')
  const removals = []
  const mark = (kind, first, last) => removals.push({ kind, first, last })
  const replace = (kind, matches) => {
    let at = 0, row = 0, newline
    const parts = []
    const rowAt = (offset) => {
      newline ??= text.indexOf('\n')
      while (newline !== -1 && newline < offset) { row++; newline = text.indexOf('\n', newline + 1) }
      return row
    }
    for (const [from, to, replacement] of matches) {
      if (from < at) continue
      // The PEM replacement covers the whole span; other rules preserve any
      // newlines in their prefixes and remove only a value on the final line.
      const first = kind === 'private-key' ? rowAt(from) : rowAt(to - 1)
      mark(kind, first, rowAt(to - 1))
      parts.push(text.slice(at, from), replacement)
      at = to
    }
    if (at) text = parts.join('') + text.slice(at)
  }
  replace('private-key', completeKeys(text, grounded))
  const lines = text.split('\n')
  scrubKeyRuns(lines, grounded, mark)
  text = lines.join('\n')
  for (const rule of HEADER_RULES) replace(rule.kind, ruleMatches(text, rule))
  replace('credential', credentials(text))
  for (const rule of TOKEN_RULES) replace(rule.kind, ruleMatches(text, rule))
  return { lines: text.split('\n'), removals }
}

// Count only removals intersecting the chosen window, once per block or token.
export function redactedWindow({ lines, removals }, { start = 0, end = Infinity } = {}) {
  const stop = typeof end === 'function' ? end(lines) : end
  const counts = {}
  for (const { kind, first, last } of removals) {
    if (start < stop && first < stop && last >= start) counts[kind] = (counts[kind] || 0) + 1
  }
  return { text: lines.slice(start, stop).join('\n'), counts }
}

export function redactDelta(value, options = {}) {
  return redactedWindow(scrubDelta(value, options), options)
}
