// `crew check --test`: the proof reporter without the suite events, so a title matches a test case
// or nothing. A suite with no case would else pass with no test run.
import report from '../crew/proof-reporter.mjs'

export default (source) => report(cases(source))

async function* cases(source) {
  for await (const event of source) if (event.data?.details?.type !== 'suite') yield event
}
