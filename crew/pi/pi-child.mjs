import { spawn as nodeSpawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

// Pi's JSON mode replays messages across several frame types. Bound their raw
// stdout separately from the final folded reply or findings.
export const STREAM_CAP_BYTES = 4 * 1024 * 1024

export function observeCompactions(stdout, record) {
  const decoder = new StringDecoder('utf8')
  let residual = '', bytes = 0
  // Pi uses LF framing. Ignore oversized lines until their next LF without
  // affecting the reply parser or diagnostic pipe.
  stdout.on('data', (chunk) => {
    try {
      const lines = decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk).split('\n')
      const tail = lines.pop()
      for (const line of lines) {
        if (bytes + Buffer.byteLength(line) <= STREAM_CAP_BYTES) {
          const raw = residual + line
          if (raw.includes('"compaction_')) {
            try { record(JSON.parse(raw)) } catch { /* telemetry only */ }
          }
        }
        bytes = 0
        residual = ''
      }
      bytes += Buffer.byteLength(tail)
      residual = bytes <= STREAM_CAP_BYTES ? residual + tail : ''
    } catch { /* telemetry only */ }
  })
}

// message_end carries the spend; turn_end and agent_end replay it and
// message_update is cumulative. A nested tool result carries the tool's spend,
// not the child's. Role-less frames are not emitted by Pi and count for neither.
export function carriesOwnSpend(frame) {
  if (!frame || frame.type !== 'message_end') return false
  const message = frame.message
  if (!message || typeof message !== 'object') return false
  return message.role === 'assistant'
}

const PI_TOKEN_CLASSES = Object.freeze(['input', 'output', 'cacheRead', 'cacheWrite'])

export function completePiUsage(usage) {
  return usage !== null && typeof usage === 'object'
    && PI_TOKEN_CLASSES.every((key) => Object.hasOwn(usage, key) && Number.isSafeInteger(usage[key]) && usage[key] >= 0)
}

export function createStreamReducer() {
  let complete
  let text = ''
  const billed = { billed_input_tokens: 0, billed_output_tokens: 0, billed_cache_write_tokens: 0, billed_cache_read_tokens: 0 }
  const pi = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  return {
    push(frame) {
      if (!carriesOwnSpend(frame)) return
      const message = frame.message
      // The last assistant message wins, including every one of its text parts.
      const content = message.content
      if (typeof content === 'string') text = content
      else if (Array.isArray(content)) {
        text = content.filter((part) => part && part.type === 'text').map((part) => String(part.text ?? '')).join('')
      }
      const usage = message.usage
      if (complete === false) return
      complete = completePiUsage(usage)
      if (!complete) return
      billed.billed_input_tokens += usage.input
      billed.billed_output_tokens += usage.output
      billed.billed_cache_write_tokens += usage.cacheWrite
      billed.billed_cache_read_tokens += usage.cacheRead
      pi.input += usage.input
      pi.output += usage.output
      pi.cacheRead += usage.cacheRead
      pi.cacheWrite += usage.cacheWrite
      pi.totalTokens += Number(usage.totalTokens) || 0
      const cost = usage.cost || {}
      pi.cost.input += Number(cost.input) || 0
      pi.cost.output += Number(cost.output) || 0
      pi.cost.cacheRead += Number(cost.cacheRead) || 0
      pi.cost.cacheWrite += Number(cost.cacheWrite) || 0
      pi.cost.total += Number(cost.total) || 0
    },
    usage: () => (complete ? billed : null),
    usageReason: () => complete ? null : complete === false ? 'usage-incomplete' : 'usage-unavailable',
    // Pi dereferences nested cost fields unconditionally. Return all of them or null.
    piUsage: () => (complete ? pi : null),
    text: () => text,
  }
}

// The caller supplies its failure, deadline and output policies.
export function runPiChild({
  binary, args, cwd, env, stdin, timeoutMs, graceMs, signal, policy, recordCompaction,
  spawn = nodeSpawn, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const { replyCapBytes, stderrTailBytes, stderrPrefixChars, shell } = policy
  return new Promise((resolve) => {
    const reducer = createStreamReducer()
    const flags = { timedOut: false, aborted: false, oversize: false, parseFault: false, exit: null, spawnFailed: false }
    let child, failure = null, childError = null
    let settled = false, stderr = null, ownSpendFrames = 0
    const timers = new Set()
    const arm = (fn, ms) => {
      const timer = setTimer(() => {
        timers.delete(timer)
        if (!settled) fn()
      }, ms)
      timers.add(timer)
      if (policy.unrefTimers) timer?.unref?.()
    }
    const settle = (error) => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimer(timer)
      timers.clear()
      signal?.removeEventListener?.('abort', abort)
      resolve({ text: reducer.text(), usage: reducer.usage(), usageReason: reducer.usageReason(),
        piUsage: reducer.piUsage(), ownSpendFrames, stderr, error, flags })
    }
    const terminate = () => {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (!settled) arm(() => {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        if (policy.hardSettle && !settled) arm(() => settle(failure), graceMs)
      }, graceMs)
    }
    // Once a consult fails, a late deadline or abort cannot change its cause.
    const fail = (error, flag) => {
      if (settled || failure) return
      if (flag) flags[flag] = true
      failure = error
      terminate()
    }
    const abort = () => {
      if (policy.failOnCancel) fail(new Error('aborted'), 'aborted')
      else terminate()
    }
    try {
      const stdio = [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
      child = spawn(binary, args, { cwd, stdio, ...(shell === undefined ? {} : { shell }), ...(env === undefined ? {} : { env }) })
    } catch (error) {
      flags.spawnFailed = true
      settle(error)
      return
    }
    stderr = ''
    const outDecoder = new StringDecoder('utf8'), errDecoder = new StringDecoder('utf8')
    const asBuffer = (chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(policy.stringifyChunks ? String(chunk) : chunk)
    let residual = '', streamBytes = 0
    const oversize = (final = false) => {
      flags.oversize = true
      if (!policy.failOnOversize) return
      const error = Object.assign(new Error('oversize'), { code: 'body-too-large' })
      if (final) settle(error)
      else fail(error)
    }
    const consume = (raw, final = false) => {
      if (!raw.trim()) return
      let parsed = false
      try {
        const frame = JSON.parse(policy.trimFrameWhitespace ? raw.trim() : raw)
        parsed = true
        const own = carriesOwnSpend(frame)
        if (own) ownSpendFrames++
        reducer.push(frame)
        if (replyCapBytes !== undefined && own && Buffer.byteLength(reducer.text()) > replyCapBytes) oversize(final)
      } catch (error) {
        if (!policy.failOnBadFrame && parsed) throw error
        flags.parseFault = true
        if (!policy.failOnBadFrame) return
        const fault = Object.assign(new Error('invalid frame'), { code: 'body-not-json' })
        if (final) settle(fault)
        else fail(fault)
      }
    }
    // Observe stdout even after the reply parser stops consuming it.
    if (recordCompaction && child.stdout) observeCompactions(child.stdout, recordCompaction)
    child.stdout?.on('data', (chunk) => {
      if (settled || failure || flags.oversize) return
      const bytes = asBuffer(chunk)
      streamBytes += bytes.length
      if (streamBytes > STREAM_CAP_BYTES) { oversize(); return }
      // A chunk can end inside a UTF-8 sequence or in the middle of a line.
      // Fold complete frames immediately; only retain the unfinished line.
      const text = residual + outDecoder.write(bytes)
      let start = 0, end
      while ((end = text.indexOf('\n', start)) >= 0) {
        consume(text.slice(start, end))
        if (settled || failure) return
        start = end + 1
      }
      residual = text.slice(start)
    })
    child.stderr?.on('data', (chunk) => {
      if (settled) return
      if (stderrTailBytes !== undefined) {
        stderr += errDecoder.write(asBuffer(chunk))
        if (Buffer.byteLength(stderr) > stderrTailBytes) {
          stderr = Buffer.from(stderr).subarray(-stderrTailBytes).toString('utf8')
          if (!failure) oversize()
        }
      } else if (stderr.length < stderrPrefixChars) {
        stderr += errDecoder.write(asBuffer(chunk)).slice(0, stderrPrefixChars)
      }
    })
    if (policy.failOnStreamError) {
      child.stdout?.on('error', () => fail(new Error('stdout failed')))
      child.stderr?.on('error', () => fail(new Error('stderr failed')))
      child.stdin?.on?.('error', () => fail(new Error('stdin failed')))
    }
    child.on('error', (error) => {
      // Scout output can still arrive after an error, and can include spend.
      if (policy.settleOnChildError) settle(new Error('spawn failed'))
      else childError ??= new Error(error?.message || String(error))
    })
    child.on('close', (code, closeSignal) => {
      flags.exit = { code, signal: closeSignal ?? null }
      if (settled) return
      if (failure) { settle(failure); return }
      if (!policy.failOnCancel) flags.aborted = Boolean(signal?.aborted)
      stderr += errDecoder.end()
      if (!flags.oversize) consume(residual + outDecoder.end(), true)
      settle(childError)
    })
    arm(() => {
      if (policy.failOnCancel) fail(new Error('timeout'), 'timedOut')
      else { flags.timedOut = true; terminate() }
    }, timeoutMs)
    if (signal?.aborted) abort()
    else signal?.addEventListener?.('abort', abort, { once: true })
    // A closed stdin can also raise EPIPE asynchronously; the listener above
    // remains installed even after settlement so it cannot crash the seat.
    if (stdin !== undefined) {
      try { child.stdin.end(stdin) } catch { settle(new Error('stdin failed')) }
    }
  })
}
