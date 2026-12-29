// The pi bridge's forwarder (blood/PLAN.md, "Agent bridges").
//
// pi lets only an extension inside it see a tool call and block it. This file
// is that extension and nothing more: it holds no rule and imports no crew
// module. It asks the crew runtime what to do with each tool call and applies
// the answer.
//
// The runtime drives this pi in RPC mode. A `ctx.ui.input` call here becomes an
// `extension_ui_request` on pi's stdout, and the runtime's
// `extension_ui_response` on stdin becomes its return value. The title names
// the question and the placeholder carries it as JSON.
//
// No answer, an answer that is not JSON, or an answer without `allow: true`
// blocks the call.

const ASK = 'crew.tool_call'

export default function forwarder(pi: any) {
  pi.on('tool_call', async (event: any, ctx: any) => {
    let answer: any = null
    try {
      const question = JSON.stringify({ id: event.toolCallId, tool: event.toolName, input: event.input })
      answer = JSON.parse(await ctx.ui.input(ASK, question))
    } catch {
      answer = null
    }
    if (answer?.allow === true) return undefined
    return { block: true, reason: typeof answer?.reason === 'string' ? answer.reason : 'crew gave no answer' }
  })
}
