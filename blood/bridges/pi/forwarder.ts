// The pi bridge's forwarder (blood/PLAN.md, "Agent bridges").
//
// pi lets only an extension inside it see a tool call and block it. This file
// is that extension and nothing more: it holds no rule and imports no crew
// module. It asks the crew runtime what to do and applies the answer.
//
// The runtime drives this pi in RPC mode. A `ctx.ui.input` call here becomes an
// `extension_ui_request` on pi's stdout, and the runtime's
// `extension_ui_response` on stdin becomes its return value. The title names
// the question and the placeholder carries it as JSON. `ctx.ui.notify` carries
// facts that need no answer, and the `crew-host` command carries the runtime's
// prompt and steering text to pi's own APIs.
//
// No answer, a late answer, an answer that is not JSON, or an answer without
// `allow: true` blocks the call.

const ASK = 'crew.tool_call'
const DEFAULT_TIMEOUT_MS = 300000

export default function forwarder(pi: any) {
  const given = Number(process.env.CREW_ACP_PERMISSION_TIMEOUT_MS)
  const timeout = Number.isSafeInteger(given) && given > 0 ? given : DEFAULT_TIMEOUT_MS
  let ui: any = null
  let ctx: any = null
  let agentEnded = false

  const remember = (handlerCtx: any) => { if (handlerCtx) { ctx = handlerCtx; ui = handlerCtx.ui } }
  const tell = (crew: string, fields: any = {}) => ui?.notify(JSON.stringify({ crew, ...fields }))
  const ask = async (title: string, question: any, handlerCtx: any): Promise<any> => {
    remember(handlerCtx)
    try {
      return JSON.parse(await handlerCtx.ui.input(title, JSON.stringify(question), { timeout }))
    } catch {
      return null
    }
  }

  // Blood declares the `agent` tool and runs it; this only carries the call and its answer.
  const declared = process.env.CREW_PI_AGENT_TOOL
  if (declared) {
    const wait = Number(process.env.CREW_PI_AGENT_REPLY_TIMEOUT_MS)
    pi.registerTool({
      ...JSON.parse(declared),
      executionMode: 'parallel',
      async execute(id: string, params: any, signal: any, _onUpdate: any, handlerCtx: any) {
        remember(handlerCtx)
        // The signal is not given to the dialog: that would discard the answer to an aborted call.
        const abort = () => tell('agent_abort', { id })
        const early = signal?.aborted === true
        let answer: any = null
        try {
          const asked = handlerCtx.ui.input('crew.agent', JSON.stringify({
            id, params, cwd: handlerCtx.cwd, thinking: handlerCtx.thinkingLevel, aborted: early,
            model: handlerCtx.model ? { provider: handlerCtx.model.provider, id: handlerCtx.model.id } : null,
          }), { timeout: wait })
          if (!early && signal?.aborted) abort()
          else if (!early) signal?.addEventListener?.('abort', abort, { once: true })
          answer = JSON.parse(await asked)
        } catch {
        } finally {
          signal?.removeEventListener?.('abort', abort)
        }
        if (Array.isArray(answer?.content) && typeof answer.isError === 'boolean') return answer
        const text = 'refused: crew gave no answer to the agent call'
        return { content: [{ type: 'text', text }], details: { refused: text }, isError: true }
      },
    })
  }

  pi.on('session_start', (_event: any, handlerCtx: any) => { remember(handlerCtx); tell('ready', { v: 1 }) })
  pi.on('tool_call', async (event: any, handlerCtx: any) => {
    const answer = await ask(ASK, { id: event.toolCallId, tool: event.toolName, input: event.input }, handlerCtx)
    if (answer?.allow === true) return undefined
    return { block: true, reason: typeof answer?.reason === 'string' ? answer.reason : 'crew gave no answer' }
  })
  pi.on('tool_result', async (event: any, handlerCtx: any) => {
    const answer = await ask('crew.tool_result', {
      id: event.toolCallId, tool: event.toolName, input: event.input, content: event.content,
      isError: event.isError, outputLines: event.details?.truncation?.outputLines,
    }, handlerCtx)
    // The result passes uncapped, so the runtime is told the gate lapsed.
    if (typeof answer !== 'object' || answer === null) tell('tool_result_unanswered', { tool: event.toolName, input: event.input })
    return Array.isArray(answer?.content) ? { content: answer.content } : undefined
  })
  pi.on('turn_start', (event: any, handlerCtx: any) => { remember(handlerCtx); tell('turn_start', { index: event.turnIndex }) })
  pi.on('agent_start', () => { agentEnded = false })
  pi.on('agent_end', () => { agentEnded = true })
  pi.on('agent_before_settle', (event: any, handlerCtx: any) => { remember(handlerCtx); tell('outcome', { outcome: event?.outcome ?? null }) })
  pi.on('session_compact', async (event: any, handlerCtx: any) => {
    const answer = await ask('crew.compaction', { agentEnded, willRetry: event?.willRetry === true }, handlerCtx)
    if (typeof answer?.send !== 'string') return
    let outcome = 'sent'
    try {
      await pi.sendMessage({ customType: 'crew-compaction-reminder', content: answer.send, display: true }, { deliverAs: 'steer' })
    } catch {
      outcome = 'failed'
    }
    tell('reminder', { outcome, brief: answer.brief === true, plan: answer.plan === true })
  })
  pi.registerCommand('crew-host', {
    description: 'crew runtime protocol',
    handler: async (args: string, handlerCtx: any) => {
      remember(handlerCtx)
      const { op, text, type } = JSON.parse(args)
      if (op === 'prompt') pi.sendUserMessage([{ type: 'text', text }])
      if (op === 'steer') {
        try {
          await pi.sendMessage({ customType: type, content: text, display: true }, { deliverAs: 'steer' })
        } catch {}
      }
      if (op === 'warn') {
        let outcome = 'failed'
        try {
          if (ctx?.isIdle() === false) {
            pi.sendMessage({ customType: 'crew-wait-limit-warning', content: text, display: true }, { deliverAs: 'steer' })
            outcome = 'sent'
          } else outcome = 'skipped-idle'
        } catch {}
        tell('warn', { outcome })
      }
    },
  })
}
