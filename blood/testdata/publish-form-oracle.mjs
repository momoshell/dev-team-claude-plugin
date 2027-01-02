// The GitHub double of `publish_tests.blood`'s form tests. Argv: ROOT CALL...
// `show` prints what the host holds (`show calls`: and every PR and comment call made), `seed` sets up one named
// scenario, `recorded KEY` prints what recorded/publish.json holds for Node, `replay KEY` makes the calls Node's
// writer made, and anything else is one `gh` call. ROOT/host.json is the one host Blood and the replay write.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recorded } from './recorded-results.mjs'

const [root, ...args] = process.argv.slice(2)
const file = `${root}/host.json`
const host = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { prs: [], comments: [] }
const save = () => writeFileSync(file, JSON.stringify(host))
const after = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
// A long run of one character is written as the character and its count, so that the recording stays readable.
const say = (value) => process.stdout.write(JSON.stringify(value).replace(/(.)\1{199,}/g, (run, one) => `${one}{${run.length}}`))

const form = { lane: 'lane', title: 'Form title', text: 'the form' }
const stamp = '<!-- crew:pr-form lane -->'
const marked = '<!-- crew:lane-report lane -->\nold report'
const open = (body) => ({ number: 1, url: 'https://github.com/o/r/pull/1', state: 'OPEN', headRefName: 'lane', baseRefName: 'trunk', isCrossRepository: false, title: 'old', body })
// Longer than a body holds beside the form, and longer than GitHub takes at all.
const long = 'r'.repeat(65_500), huge = 'r'.repeat(70_000)
const scenarios = {
  folded: {},
  split: { report: long },
  multibyte: { report: '€'.repeat(44_000) },
  oversize: { report: huge },
  'split reused': { report: long, prs: [open(`x\n\n${stamp}`)] },
  'split, comment lost': { report: long, post: 'lost' },
  'split, comment id unreadable': { report: long, prs: [open(stamp)], comments: [{ id: 'x', body: marked }] },
  'two comments': { prs: [open(stamp)], comments: [{ id: 1, body: marked }, { id: 2, body: marked }] },
  'split, last edit fails': { report: long, edit: 'fails' },
  'split, last edit dropped': { report: long, edit: 'dropped' },
  'opened by hand': { prs: [open('by hand')], comments: [{ id: 1, body: marked }] },
  'template gone': { form: null, prs: [open(`x\n\n${stamp}`)], comments: [{ id: 1, body: marked }] },
  'no parts': { form: { lane: 'lane', problem: 'No parts.' }, prs: [open(`x\n\n${stamp}`)], comments: [{ id: 1, body: marked }] },
  'no parts, new': { form: { lane: 'lane', problem: 'No parts.' } },
  'body unreadable': { prs: [open(undefined)] },
  'body unreadable, no form': { form: null, prs: [open(undefined)] },
  'create fails, ours listed': { create: 'fails' },
  'create fails, another listed': { create: 'raced' },
}

if (args[0] === 'recorded') process.stdout.write(recorded('publish')(args[1]))
else if (args[0] === 'replay') {
  // Node's writer, as the gh calls it made on this host.
  for (const call of recorded('publish')(args[1]).trim().split('\n')) execFileSync(process.execPath, [fileURLToPath(import.meta.url), root, ...JSON.parse(call)])
} else if (args[0] === 'seed') {
  const { report = 'the report', form: seeded = form, ...state } = scenarios[args[1]]
  writeFileSync(`${root}/report.txt`, report)
  writeFileSync(`${root}/form.json`, JSON.stringify(seeded))
  Object.assign(host, state)
  save()
} else if (args[0] === 'show') say([host.comments.map(({ id, body }) => [id, body]), host.prs[0]?.title, host.prs[0]?.body, ...(args[1] === 'calls' ? [existsSync(`${root}/calls`) ? readFileSync(`${root}/calls`, 'utf8') : ''] : [])])
else if (appendFileSync(`${root}/calls`, `${JSON.stringify(args)}\n`), args[0] === 'pr') {
  if (args[1] === 'list') say(host.prs)
  else if (args[1] === 'view') say({ body: host.prs[0].body })
  else {
    if (args[1] === 'edit' && host.edit) {
      // The first edit is the split form's: the create wrote the body before it.
      process.exit(host.edit === 'fails' ? 1 : 0)
    }
    if (args[1] === 'create') host.prs.push(open(''))
    Object.assign(host.prs[0], { body: host.create === 'raced' ? 'by hand' : after('--body') }, after('--title') === undefined ? {} : { title: after('--title') })
    save()
    if (args[1] === 'create' && host.create) process.exit(1)
  }
} else {
  const method = after('--method'), body = after('-f')?.slice('body='.length)
  if (method === 'POST' && host.post !== 'lost') host.comments.push({ id: host.comments.length + 1, body })
  if (method === 'PATCH') host.comments.find(({ id }) => args.some((arg) => arg.endsWith(`/comments/${id}`))).body = body
  if (method) save()
  else say([host.comments])
}
