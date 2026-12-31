#!/usr/bin/env node
// An ACP agent double for a seat: it replays the agent side of one recording in ../test/fixtures/acp/,
// answering with the request ids it was sent. SEAT_FIXTURE names the recording. SEAT_MODE changes one
// thing: `silent` never answers the prompt, `exit` leaves on it, `cut` plays it
// without its answer, `answer-exit` answers it and leaves at once, `garbage` writes a line that is not
// JSON, `vanish` removes the seat's runtime, and `refuse:<method>` answers that
// method with an error. SEAT_LOG, when set, collects every line the agent was sent, after one line
// naming the runtime it was launched with. For the seat probe, SEAT_LAUNCHES collects each session's
// model, and a model holding `probe-key` or `probe-limit` has its prompt refused.
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'

const recording = readFileSync(process.env.SEAT_FIXTURE, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const groups = new Map()
let group = null
for (const { dir, frame } of recording) {
  if (dir === 'client->agent' && frame.method && frame.id !== undefined) groups.set(frame.method, group = [])
  else if (dir === 'agent->client') group?.push(frame)
}

// A result also says `error: null`, which is no refusal.
const send = (frame) => process.stdout.write(`${JSON.stringify(frame.result ? { ...frame, error: null } : frame)}\n`)
const replies = new Map()
const log = (line) => process.env.SEAT_LOG && appendFileSync(process.env.SEAT_LOG, `${line}\n`)
log(`runtime ${process.env.CREW_CLAUDE_TURN_STATE}`)
let model = ''
async function play(method, id) {
  const refused = model.includes('probe-key') ? 'authentication_failed' : model.includes('probe-limit') ? 'rate_limit' : null
  if (method === 'session/prompt' && refused) return send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error: Invalid API key', data: { errorKind: refused } } })
  if (method === 'session/prompt' && process.env.SEAT_MODE === 'silent') return
  if (method === 'session/prompt' && process.env.SEAT_MODE === 'exit') process.exit(3)
  if (process.env.SEAT_MODE === `refuse:${method}`) return send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'no', data: { errorKind: 'authentication_failed' } } })
  if (method === 'session/prompt' && process.env.SEAT_MODE === 'garbage') return process.stdout.write('not json\n')
  if (method === 'session/prompt' && process.env.SEAT_MODE === 'vanish') return rmSync(process.env.CREW_CLAUDE_TURN_STATE, { recursive: true, force: true })
  if (!groups.has(method)) return send({ jsonrpc: '2.0', id, result: {} })
  for (const frame of groups.get(method)) {
    if (!frame.method) { if (method !== 'session/prompt' || process.env.SEAT_MODE !== 'cut') send({ ...frame, id })
      if (method === 'session/prompt' && process.env.SEAT_MODE === 'answer-exit') process.stdout.write('', () => process.exit(0))
    }
    else if (frame.id === undefined) send(frame)
    else {
      const answered = new Promise((resolve) => replies.set(frame.id, resolve))
      send(frame)
      await answered
    }
  }
}

// A silent turn ends in the seat's cancel, with SIGTERM right behind it: stay to read and log the cancel.
if (process.env.SEAT_MODE === 'silent') process.on('SIGTERM', () => {})
createInterface({ input: process.stdin }).on('line', (line) => {
  log(line)
  const frame = JSON.parse(line)
  if (process.env.SEAT_MODE === 'silent' && frame.method === 'session/cancel') process.exit(0)
  if (frame.method === 'session/new') {
    model = frame.params._meta?.claudeCode?.options?.model ?? ''
    if (process.env.SEAT_LAUNCHES) appendFileSync(process.env.SEAT_LAUNCHES, `claude ${model}\n`)
  }
  if (frame.method && frame.id !== undefined) play(frame.method, frame.id)
  else if (!frame.method) replies.get(frame.id)?.()
}).on('close', () => process.exit(0))
