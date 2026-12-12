import { StringDecoder } from 'node:string_decoder'

export function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

export function utf8Prefix(value, cap) {
  const text = String(value ?? '')
  if (byteLength(text) <= cap) return text
  return new StringDecoder('utf8').write(Buffer.from(text, 'utf8').subarray(0, cap))
}

// Reuse the same state object across chunks. Starting at LF makes an empty
// stream zero lines; a final unterminated line adds one without changing state.
function countLines(raw, state, universal) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8')
  let { separators = 0, last = 0x0a } = state
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    if ((byte === 0x0a && !(universal && last === 0x0d)) || (universal && byte === 0x0d)) separators++
    last = byte
  }
  state.separators = separators
  state.last = last
  return separators + (last === 0x0a || (universal && last === 0x0d) ? 0 : 1)
}

export const countLFLines = (raw, state = {}) => countLines(raw, state, false)
export const countUniversalLines = (raw, state = {}) => countLines(raw, state, true)

export function splitLFLines(text) {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export const splitUniversalLines = (text) => splitLFLines(String(text ?? '').replace(/\r\n?/g, '\n'))
