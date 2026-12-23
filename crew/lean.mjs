// crew lean <spec.json>: the detached entry of `crew start` (ADR-052). It runs the
// standard loop (crew/loop.mjs) with each seat turn played over ACP (crew/acp/seat.mjs), records
// every turn under <taskDir>/lean/<role>/<id>.jsonl, and ends with one terminal row in the run log.
// Import-safe: importing this module launches nothing; every effect crosses an injected seam.
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runAcpSeat } from './acp/seat.mjs'
import { addSleepCredit } from './host-sleep.mjs'
import { DEFAULT_WAIT_S, LANE, REPO_VIOLATIONS, REVIEW_DIFF_FLAGS, within } from './lane-core.mjs'
import { openMemory, renderSection } from './memory.mjs'
import { acpProviderFailureKind, acpTextReset, providerRetryDecision, PROVIDER_RETRY_TOTAL_WAIT_MS } from './acp/provider.mjs'
import { runLoop } from './loop.mjs'
import { runEndCommand } from './run-end-command.mjs'
import { withRunOverride } from './agents.mjs'
import { AGENT_ROLES, parseAgent } from './protocols.mjs'
import { loadMap, MAP_SCHEMA_REPAIR, resolveSeatSkills } from '../hooks/skill-gate.mjs'
import { loadGuidelines } from '../skills/review-procedure/scripts/load-guidelines.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHARTER_LINK = /\]\((\.\.?\/[^)\s]+\.md)\)/g
const MAX_DROPPED = 10
const LOOP_STAGES = 'The loop runs each test the builder names on the old source and on the build. It then runs the suite, commits, rebases and opens the PR. Do not run those stages yourself.'
const stopped = (reason) => ({ status: 'stopped', reason, pr: null })

function recordState(leanDir, sessionFiles) {
  try {
    const entries = []
    const walk = (path) => {
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        entries.push([relative(leanDir, path), 'dir'])
        for (const name of readdirSync(path).sort()) walk(join(path, name))
      } else if (!sessionFiles.has(path)) {
        if (stat.isFile()) entries.push([relative(leanDir, path), 'file', createHash('sha256').update(readFileSync(path)).digest('hex')])
        else if (stat.isSymbolicLink()) entries.push([relative(leanDir, path), 'link', readlinkSync(path)])
        else throw new Error('unsupported lean record entry')
      }
    }
    walk(leanDir)
    return JSON.stringify(entries)
  } catch { return null }
}

// The P2 shape this turn must write; the role's own detail keys, with the issued role and id.
function exampleEnvelope(role, id, tier, testsRequired, outwardReview) {
  const review = {
    verdict: 'changes-needed',
    findings: [{ id: 'R1', severity: 'must-fix', location: 'path/to/file.mjs:10', summary: 'what breaks', trigger: 'the concrete state that breaks it', start_line: 10, end_line: 10, uncertain: 'what was not verified' }],
    quality: [{ id: 'Q1', class: 'reuse', location: 'path/to/file.mjs:20', summary: 'Repeats the path guard', better: 'Call checkPath instead', existing: 'path/to/guard.mjs:12' }],
    requirements: [{ requirement: 'the brief asks for this', status: 'unmet', evidence: 'what was read' }],
    failure_modes: [{ breaks: 'what breaks', where: 'where it breaks', trigger: 'when it breaks', tested: false, covered: false }],
    coverage: { read: ['paths read'], complete: true },
  }
  const details = {
    planner: {
      subject: 'fix(crew): publish measured lane results',
      plan_path: '<absolute path of the plan you wrote>',
      tests: [{ file: '<repo-relative test file>', title: '<exact test title>' }],
      files_in_scope: ['<repo-relative file the build touches>'],
      validation_lane: '<the node --test command that checks the change>',
    },
    builder: {
      summary: '<what you built>',
      ...(tier === 'mechanical' ? { subject: 'docs(crew): correct a lane brief typo' } : {}),
      ...(testsRequired === false ? {} : { tests: [{ file: '<repo-relative test file>', title: '<exact test title>' }] }),
      notes: '<what you did not test, the guards you relied on, the checks you ran>',
    },
    reviewer: outwardReview ? { items: [{ id: 'O1', kind: 'docs', location: 'src/file.mjs:10', other: 'README.md:20', summary: 'what disagrees', fix: 'what to correct' }] } : review,
    'tech-lead': review,
    lead: { decision: 'bounce', target: 'builder', instructions: '<what the bounced seat must do>' },
  }[role]
  return { role, id, status: 'done', summary: '<one line>', details }
}

// The definition one turn runs: the file's fields with the tier override applied, then the
// received cell's agent, effort and model, which the loop resolved from the same definitions.
function definitionFor({ role, seat, filesInScope, outwardReview, outwardCheck }, tier, d, overrides) {
  if (!AGENT_ROLES.includes(role)) throw new Error(`unknown role ${JSON.stringify(role)}`)
  const source = join(HERE, 'agents', `${role}.md`)
  const parsed = parseAgent(d.readFileSync(source, 'utf8'))
  const { defects } = parsed
  if (defects.length) throw new Error(`agent definition ${source} is refused:\n- ${defects.join('\n- ')}`)
  const fields = withRunOverride(parsed.fields, Object.hasOwn(overrides ?? {}, role) ? overrides[role] : undefined)
  const override = fields.tiers?.[tier]
  if (override === null) throw new Error(`role ${role} is unseated at tier ${tier}`)
  const effective = { ...fields, ...override }
  const laneRole = !outwardCheck && ['builder', 'reviewer', 'tech-lead'].includes(role)
  let skills = effective.skills ?? []
  if (laneRole) {
    const loaded = loadMap(dirname(HERE), { requireSkillFiles: false })
    if (!loaded.ok) throw new Error(`skill map: ${loaded.reason}${loaded.reason === 'map-schema' ? `. ${MAP_SCHEMA_REPAIR}` : ''}`)
    const selected = resolveSeatSkills({ map: loaded.map, role, files: filesInScope ?? null })
    skills = [...new Set([...skills, ...selected.skills.map((path) => path.split('/')[1])])]
  }
  const outward = role === 'reviewer' && outwardReview
  const charter = outwardCheck ? join(HERE, 'agents', 'charters', 'disprove.md') : outward ? join(HERE, 'agents', 'charters', 'outward.md') : source
  const body = charter !== source ? d.readFileSync(charter, 'utf8') : parsed.body
  const charters = [...body.matchAll(CHARTER_LINK)].map((link) => resolve(dirname(charter), link[1]))
  return {
    definition: { role, agent: seat.agent, model: `${seat.provider}/${seat.id}`, effort: seat.effort, writes: effective.writes ?? 'none', skills, requires: effective.requires ?? [],
      tools: effective.tools,
      extensions: effective.extensions, advisor: effective.advisor,
      wait_s: effective.wait_s,
      body, ...(outwardCheck ? { writes: 'repo', skills: [], requires: [], extensions: [], advisor: null } : {}) },
    source: charter, charters, memory: !outwardCheck && effective.memory,
  }
}

// A repair turn: the work is done and its return file failed validation. Names the defects and the
// path, and asks for nothing but a corrected envelope there.
function repairPromptFor({ request, spec }) {
  const { role, id, returnPath, repair } = request
  return [
    'Your envelope was refused. Do not redo the assignment and do not edit any other file.',
    '',
    '## Defects',
    ...repair.defects.map((defect) => `- ${defect}`),
    '',
    '## Return',
    'Read the existing file at the return path below and keep its completed results. Write only a corrected',
    'P2 envelope, as JSON, to that same path; nothing else you write counts as your return.',
    `Envelope id: ${id}`,
    `Return path: ${returnPath}`,
    JSON.stringify(exampleEnvelope(role, id, request.tier ?? spec.tier, request.testsRequired), null, 2),
    'status is done, insufficient or escalate; use insufficient or escalate instead of faking a done.',
    '',
  ].join('\n')
}

function assignedPathspecs(paths) {
  // The read-only seat refuses quoted newlines too. Describe those comparisons without commands.
  if (!paths?.length || paths.some((path) => /[\r\n]/.test(path))) return ''
  return paths.map((path) => {
    // Escaping the first character makes Git match the entry without descending into directories.
    const pattern = path.replace(/^.|[*?\[\\]/gsu, '\\$&')
    return `':(top,glob)${pattern.replaceAll("'", `'"'"'`)}'`
  }).join(' ')
}

export function promptFor({ request, spec, source, charters, body, section }) {
  const { role, id, returnPath, brief, planPath, feedback, reviewAssignment, reviewBase, outwardReview, outwardCheck } = request
  if (outwardCheck) return [body, '## Item', JSON.stringify(outwardCheck.item), '',
    `Checkout: ${outwardCheck.cwd}`, outwardCheck.runner, '', '## Return',
    `Envelope id: ${id}`, `Return path: ${returnPath}`, 'Write only this JSON envelope to the return path. Use the fields for your verdict as described above.',
    JSON.stringify({ role, id, status: 'done', summary: '<one line>', details: { verdict: 'unverified', evidence: '<what you tried>' } }, null, 2), '',
  ].join('\n')
  const partPaths = reviewAssignment?.paths
  const pathspecs = assignedPathspecs(partPaths)
  const scopedGit = (command, fallback) => pathspecs ? `${command} -- ${pathspecs}` : fallback
  const compareFiles = (from, to = 'the worktree') => `assigned file entries at ${from} and ${to}`
  const reviewDiff = (...range) => {
    const command = `git diff ${REVIEW_DIFF_FLAGS.join(' ')} ${range.join(' ')}`
    return partPaths ? scopedGit(command, compareFiles(...range)) : `${command} --`
  }
  const legacyDiff = (...range) => {
    const command = `git diff ${range.join(' ')}`
    return partPaths ? scopedGit(command, compareFiles(...range)) : command
  }
  const ciGate = spec.suiteGate === 'ci'
  const plans = role === 'planner' || role === 'lead'
  const boundary = spec.verificationBoundary
  const baseGaps = spec.baseGaps
  const republish = spec.finish?.republish

  function reviewSections(request, reviewAssignment) {
    const techLeadChangeReview = role === 'tech-lead' && !request.recheckReview ? request.techLeadChangeReview : null
    const continuity = role === 'reviewer' && !outwardReview ? request.reviewContinuity : null
    const { previous, current } = continuity ?? {}
    const laneChange = continuity?.scope === 'continuity'
    const moved = laneChange && previous.base !== current.base
    const baseRange = moved && `${previous.base}..${current.base}`
    const evidence = laneChange ? continuity.paths.filter(({ path }) => !partPaths || partPaths.includes(path)) : []
    const recheck = request.recheckReview
    const oldBase = recheck && (recheck.oldBase ?? `${recheck.reviewed}^`)
    return {
      early: [
        ...(continuity ? ['', laneChange ? '## Review continuity' : '## Full review',
          laneChange ? `Start with the lane change${partPaths ? ' on the assigned paths' : ''} since your last complete review.` : `Earlier review comparison unavailable (${continuity.reason}). ${partPaths ? 'Review only the assigned paths.' : 'Review the full lane diff.'}`,
          ...(!partPaths ? [`Whole diff for context: ${reviewDiff(current.base, current.tree)}`] : []),
          'A must-fix may be anywhere in the lane diff. Still carry or close each earlier must-fix.',
          ...(laneChange && !moved ? [`Lane change: ${reviewDiff(previous.tree, current.tree)}`] : []),
          ...(moved ? [
            `Compare the old lane patch (${reviewDiff(previous.base, previous.tree)}) and the new lane patch (${reviewDiff(current.base, current.tree)}). Use the measured paths below; a diff between the checked trees would also include base changes.`,
            `New base commits: ${partPaths ? scopedGit(`git log ${baseRange}`, `commits in ${baseRange} affecting the assigned file entries`) : `git log ${baseRange} --`} (${continuity.baseCommits.length} ${partPaths ? 'base commits total' : 'commits'}). Base changes: ${reviewDiff(previous.base, current.base)}`,
            'Check where the new base commits meet the lane change, including edits made by the rebase or the conflict turn.',
            'Hunk ranges are [old gap, deleted lines, new gap, added lines]; gaps count lines before the hunk.',
          ] : []),
          ...(laneChange && !reviewAssignment ? [`Lane change paths: ${JSON.stringify(evidence)}`] : []),
        ] : []),
        ...(!continuity && !outwardReview && (role === 'reviewer' && (spec.shape !== 'finish' || spec.finish?.planning || republish) || role === 'tech-lead' && republish) && !request.deltaReview && !request.reserveReview && !request.recheckReview && !techLeadChangeReview ? ['', '## Full review', reviewAssignment ? 'No earlier reviewed tree is given: any defect in your assignment may be a must-fix. Still carry or close each earlier must-fix in Feedback.' : 'No earlier reviewed tree is given: review the whole diff. The round-2 must-fix limit does not apply; any defect in the diff may be a must-fix. Still carry or close each earlier must-fix.'] : []),
        ...(recheck ? ['', '## Recheck review', `Compare ${legacyDiff(oldBase, recheck.reviewed)} with ${legacyDiff(recheck.onto, recheck.rebased)} to inspect lane code the rebase or the conflict turn altered. Use ${legacyDiff(oldBase, recheck.onto)} to inspect the base's new commits. A must-fix is an earlier finding still unresolved, a defect in lane code the rebase or the conflict turn altered, or a defect where the base's new commits meet the lane's change. A new problem elsewhere in the already-reviewed diff is a should-fix. Report quality only in lane code altered by the rebase or conflict turn, or where the base changes meet the lane diff.`] : []),
        ...(request.deltaReview ? ['', '## Delta review', `A must-fix must be an earlier finding still unresolved or a defect in code changed since tree ${request.deltaReview.baseTree}. Use ${legacyDiff(request.deltaReview.baseTree)} to inspect the delta. Raise a new problem elsewhere as a should-fix. Report quality only in code changed since that tree.`] : []),
        ...(techLeadChangeReview ? ['', '## Tech-lead change review', `Your last review in this run checked tree ${techLeadChangeReview.baseTree}. Use git diff ${techLeadChangeReview.baseTree} -- to see what changed. Review that change and what it affects first. You need not re-read unchanged code you have no reason to doubt. A must-fix may be anywhere in the lane diff. Still carry or close each earlier must-fix.`] : []),
      ],
      reserve: request.reserveReview ? ['', '## Reserve re-review', `Review only the fix since tree ${request.reserveReview.baseTree} against the prior findings below, including regressions introduced by that fix. Use ${legacyDiff(request.reserveReview.baseTree)} to inspect the fix. Do not raise unrelated defects in the earlier diff. Report quality only in the fix since that tree. This is the final review: pass or stop.`] : [],
      assignment: reviewAssignment ? [
        `## Review assignment: ${reviewAssignment.id}`,
        ...(!partPaths && !continuity ? [`Whole diff for context: ${reviewDiff(reviewAssignment.wholeBase, reviewAssignment.tree)}`] : []),
        ...(laneChange ? [`Assignment lane change: ${JSON.stringify(evidence)}`] : [`Assignment range: ${reviewDiff(reviewAssignment.base, reviewAssignment.tree)}`]),
        ...(reviewAssignment.parts ? [
          `Parts: ${JSON.stringify(reviewAssignment.parts)}`,
          'Check behaviour that crosses parts: callers and callees, or producers and consumers of types, schemas and wire shapes. ' + (continuity ? 'The assignment covers the seam, but a must-fix may be anywhere in the lane diff.' : 'Do not report defects local to a part.'),
        ] : [
          `Assigned paths: ${JSON.stringify(reviewAssignment.paths)}`,
          laneChange ? `Read each assigned path in full. For a deleted path, read it from the current base ${current.base}, the earlier checked tree ${previous.tree}, or the earlier base ${previous.base}, in that order. Report on assigned paths; a must-fix may be anywhere in the lane diff.`
            : 'Read each assigned path in full (read deleted paths on the base). ' + (continuity ? 'Report on assigned paths; a must-fix may be anywhere in the lane diff.' : 'Report on those paths only.'),
          'If an assigned path is an ordinary directory at a compared revision, treat the file as absent there. Do not recurse into the directory. For a submodule, review the commit pointer at the assigned path.',
          'Read other code only to check a caller, callee or contract of assigned code. For earlier findings in Feedback, you may also read their locations and the code needed to carry or close them.',
        ]),
        'Scope requirements, failure modes, test-diff checks and coverage to this assignment. Report quality only on assigned paths, or across parts on the seam. Report the paths you inspected, not coverage of the whole diff. The review limits above still apply.',
        'The prior findings in Feedback belong only to this assignment. Apply the carry and closure rules above under the original IDs, even if paths moved or are outside this range. List at most five findings for this assignment.',
        '',
      ] : [],
    }
  }

  const republishStages = 'This pass rebases and updates the existing PR. ' + (republish?.handFinished === true
    ? 'The loop runs fast checks without proof or review and leaves the PR body alone. '
    : 'The loop runs proof, review and fast checks. ') + (ciGate
    ? 'It skips the local suite, pushes with a lease and waits for required PR checks. ' + (republish?.handFinished === true ? 'A CI failure stops the pass.' : 'Leave CI repairs uncommitted for the loop to check and push.')
    : 'It runs the local suite before pushing with a lease.') + ' Do not push, edit the PR or run the gates yourself.'
  const ciStages = spec.shape === 'finish' && !spec.finish?.planning
    ? 'The loop proves the named tests but does not run the suite (`suiteGate: ci`). CI runs it after the operator publishes the PR. Do not run these stages yourself.'
    : 'The loop proves the named tests, commits, rebases and opens the PR without running the suite (`suiteGate: ci`). CI runs the suite after the PR opens. The loop waits for the required checks and may ask the builder to repair a CI failure. Leave repairs uncommitted: the loop checks them and pushes a new commit without rebasing or editing the PR. Do not run these stages yourself.'
  const review = reviewSections(request, reviewAssignment)
  const lines = [
    body,
    '',
    `Definition source: ${source}`,
    ...charters.map((charter) => `Charter file (relative links in the definition resolve from ${dirname(source)}): ${charter}`),
    ...(outwardReview ? [] : republish ? ['', republishStages] : ciGate ? ['', ciStages] : role === 'builder' ? [] : ['', LOOP_STAGES]),
    '',
    '## Brief',
    role === 'lead' || (role === 'builder' && (request.tier ?? spec.tier) !== 'mechanical')
      ? brief.replace(/^## Referenced issues\r?\n[\s\S]*?(?=^ {0,3}#{1,2}(?:[ \t]|$)|(?![\s\S]))/m, '')
      : brief,
    ...(planPath ? ['', `Plan path: ${planPath}`] : []),
    ...(plans && boundary?.policy === 'drill' ? ['', '## Project verification boundary', 'Policy: drill', ...(boundary.note === undefined ? [] : [`Project note: ${JSON.stringify(boundary.note)}`])] : []),
    ...(plans ? ['', '## Project base gaps', `Policy: ${baseGaps?.policy ?? 'build'}`, ...(baseGaps?.note === undefined ? [] : [`Project note: ${JSON.stringify(baseGaps.note)}`])] : []),
    ...(role === 'builder' && Array.isArray(spec.builderChecks) && spec.builderChecks.length ? ['', '## Project checks', "Before returning, run each line below in the checkout, as written. They are this project's own fast checks and an exception to the rule against running whole packages. Report each line's command and result in `notes`. The loop does not run them or read their result; " + (ciGate ? "the PR's required CI checks stay the gate." : 'the suite stays the gate.'), ...spec.builderChecks.map((check) => `- ${check}`)] : []),
    ...(reviewBase && !request.reviewContinuity ? ['', `Review ${partPaths ? 'the assigned paths in the lane range' : 'the lane range'} with ${reviewDiff(reviewBase)}${partPaths ? '.' : ' (plain git diff omits committed changes).'}`] : []),
    ...review.early,
    ...(['reviewer', 'tech-lead'].includes(role) ? [
      ...(outwardReview ? [] : ['', '## Builder report', `Tests: ${JSON.stringify(request.builderReport?.tests ?? [])}`, `Notes: ${JSON.stringify(request.builderReport?.notes ?? null)}`]),
      '', '## Changed paths', ...request.changedPaths.map((path) => `- ${JSON.stringify(path)}`),
      ...(outwardReview ? [] : ['', '## Do-not-flag list', partPaths ? 'Apply this list before writing findings. Its instructions to read the diff or untracked files apply only to assigned paths.' : 'Apply this list before writing findings.', '', loadGuidelines(spec.cwd).text.trimEnd()]),
    ] : []),
    ...(section ? ['', section] : []),
    ...review.reserve,
    '',
    ...review.assignment,
    '## Feedback',
    JSON.stringify(feedback ?? []),
    ...(request.importedBlockers?.length ? ['', '## Imported blockers', 'Context only, not Feedback: blockers an earlier pass recorded, which this finish fixes. Their IDs are in use; give a new finding a new ID.', JSON.stringify(request.importedBlockers)] : []),
    '',
    '## Return',
    'This ACP turn has no submit_envelope tool. When the work is done, write your envelope as JSON',
    'directly to the return path below. This P2 shape overrides any envelope or submission instruction',
    'in the definition or charter above; nothing else you write counts as your return.',
    `Envelope id: ${id}`,
    `Return path: ${returnPath}`,
    `Task directory: ${spec.taskDir}`,
    JSON.stringify(exampleEnvelope(role, id, request.tier ?? spec.tier, request.testsRequired, outwardReview), null, 2),
    outwardReview ? 'Use status done for a completed report, including an empty list. Do not report a verdict.'
      : 'status is done, insufficient or escalate; use insufficient or escalate instead of faking a done.',
    '',
  ]
  return lines.join('\n')
}

const recordViolation = (reason) => Object.assign(new Error(reason), { reason })

function checkRecordIntegrity({ fingerprint, before, sessionFiles, intact }) {
  if (fingerprint) {
    const after = fingerprint()
    if (typeof after !== 'string') throw recordViolation('acp-seat-record-unmeasured')
    if (after !== before) throw recordViolation('acp-seat-wrote-record')
  }
  if ((fingerprint || sessionFiles.size > 1) && !intact) throw recordViolation('acp-seat-wrote-record')
}

export async function runLean(spec, deps = {}) {
  const d = {
    runAcpSeat, readFileSync, mkdirSync, writeFileSync, appendFileSync, rmSync, recordState,
    now: Date.now,
    sleep,
    log: (line) => process.stdout.write(`${line}\n`),
    loopDeps: {},
    ...deps,
  }

  const prompts = new Map()
  const activeSessions = new Map()
  const runSeat = async (request, { emit, terminating }) => {
    const { role, id, outwardCheck } = request
    let recording = outwardCheck || request.signal ? { teardown: 'not-started' } : undefined
    const credit = {}
    try {
    const { definition, source, charters, memory } = definitionFor(request, request.tier ?? spec.tier, d, spec.roster?.snapshot ?? spec.roster?.overrides)
    const cost = definition.agent === 'pi' ? { cost: null, cost_reason: 'not-reported' } : {}
    recording = { ...recording, definition, ...cost }
    if (outwardCheck) {
      const lane = realpathSync(spec.cwd), scratch = realpathSync(outwardCheck.cwd)
      if (role !== 'reviewer' || scratch !== outwardCheck.cwd || scratch === lane || within(lane, scratch) || within(scratch, lane)) throw new Error('outward check requires a separate canonical checkout')
    }
    let sectionText = ''
    if (!request.repair) {
      if (memory === true) {
        const dir = process.env.CREW_MEMORY_DIR || join(spec.cwd, '.claude', 'dev-team', 'memory')
        const extract = openMemory({ dir }).context({ task: request.brief, role })
        const section = renderSection(extract)
        if (!section) {
          const dropped = extract.dropped ?? []
          await emit('memory-empty', { role, id, reason: extract.reason ?? 'empty', dropped: dropped.slice(0, MAX_DROPPED), dropped_omitted: Math.max(0, dropped.length - MAX_DROPPED) })
        } else sectionText = section
      }
    }
    const baseStem = request.repair ? `${id}.repair` : id
    const previous = prompts.get(baseStem)
    let prompt = request.rerun && previous ? previous.prompt : request.repair ? repairPromptFor({ request, spec }) : promptFor({ request, spec, source, charters, body: definition.body, section: sectionText })
    // Claude seats get no warning near the deadline, so state it up front; a rerun's prompt already carries it.
    if (definition.agent === 'claude' && !(request.rerun && previous)) prompt += `\n## Wait limit\nThis turn has a ${definition.wait_s ?? DEFAULT_WAIT_S}-second wait limit. Write your return before it; a turn with no return by then is cancelled.\n`
    const restartReason = request.rerun?.reason
    if (restartReason === 'acp-seat-deadline' || restartReason === 'acp-permission-stall') {
      const waitS = previous?.wait_s ?? definition.wait_s ?? DEFAULT_WAIT_S
      const cut = restartReason === 'acp-permission-stall'
        ? 'The previous attempt stalled after an edit permission grant and was cut without a return.'
        : `The previous attempt was cut after ${waitS} seconds without a return.`
      prompt += `\n## Wait limit restart\n${cut} Its partial changes remain in the worktree. A long-running command may have been killed. You must return before the ${waitS}-second wait limit.\n`
    }
    if (request.rerun) prompts.delete(baseStem)
    else if (!outwardCheck) prompts.set(baseStem, { prompt, wait_s: definition.wait_s ?? DEFAULT_WAIT_S })
    // Keep sibling directory creation out of a concurrent turn's record fingerprint.
    for (const seatRole of AGENT_ROLES) d.mkdirSync(join(spec.taskDir, 'lean', seatRole), { recursive: true })
    const stem = `${baseStem}${request.rerun ? '.rerun' : ''}`
    // A provider failure is retried in a fresh ACP session inside the shared bounds. The issued id,
    // prompt and definition stay the same; each attempt records to its own session file.
    const context = { request, role, definition, cost, credit, prompt, stem, terminating, saveRecording: (snapshot) => { recording = snapshot } }
    let attempts = 0, waitedMs = 0
    for (;;) {
      const attempt = await attemptTurn(context, { attempts, waitedMs })
      if (!attempt.retry) return attempt.recording
      if (terminating?.()) throw attempt.failure
      waitedMs = attempt.waitedMs
      attempts += 1
      recording = { definition, ...cost, ...credit, ...(request.signal ? { teardown: 'not-started' } : {}) }
    }
    } catch (error) {
      if (REPO_VIOLATIONS.includes(error?.reason) && request.returnPath) {
        try { d.rmSync(request.returnPath, { force: true }) } catch { /* preserve the turn error */ }
      }
      if (!error || typeof error !== 'object' || !Object.isExtensible(error)) {
        error = Object.assign(new Error(String(error?.message ?? error)), { code: error?.code ?? null, providerKind: error?.providerKind })
      }
      if (recording) error.recording = recording
      throw error
    }
  }

  async function attemptTurn({ request, role, definition, cost, credit, prompt, stem, terminating, saveRecording }, { attempts, waitedMs }) {
    const sessionFile = join(spec.taskDir, 'lean', role, attempts === 0 ? `${stem}.jsonl` : `${stem}.retry-${attempts}.jsonl`)
    // 'wx': a turn id is issued once, so an existing recording is never appended to or reused.
    const outwardCheck = request.outwardCheck
    const signal = outwardCheck?.signal ?? request.signal
    signal?.throwIfAborted()
    const header = `${JSON.stringify({ type: 'prompt', text: prompt, ...(outwardCheck ? { outwardCheck: true } : {}) })}\n`
    d.writeFileSync(sessionFile, header, { flag: 'wx' })
    if (outwardCheck) saveRecording({ definition, ...cost, outwardCheckIssued: true, teardown: 'not-started' })
    // runAcpSeat swallows a failed append; the first one is kept and fails the turn afterwards.
    // The relayed copy serves the muse integrity check and the tool-call count.
    let recordError = null
    const relayed = []
    const guardedAppend = (...args) => {
      try { const out = d.appendFileSync(...args); if (args[0] === sessionFile) relayed.push(String(args[1])); return out } catch (error) { recordError ??= error; throw error }
    }
    // Retain each overlap until this attempt ends, even if its sibling finishes first.
    const sessionFiles = new Set([sessionFile, ...activeSessions.keys()])
    for (const ignored of activeSessions.values()) ignored.add(sessionFile)
    activeSessions.set(sessionFile, sessionFiles)
    try {
      const checkRecords = definition.agent === 'muse' && definition.writes !== 'none'
      const fingerprint = checkRecords ? () => { try { return d.recordState(join(spec.taskDir, 'lean'), sessionFiles) } catch { return null } } : null
      const before = fingerprint?.()
      if (fingerprint && typeof before !== 'string') throw recordViolation('acp-seat-record-unmeasured')
      let briefPath, planPath
      if (definition.agent === 'pi' && role === 'builder') {
        const crewRoot = resolve(spec.taskDir, '../../..')
        if (LANE.test(spec.id) && spec.taskDir === join(crewRoot, `dt-${spec.id}`, spec.id, 'task')) {
          briefPath = join(crewRoot, 'briefs', 'started', `${spec.id}.md`)
        }
        if (request.planPath?.trim()) planPath = resolve(spec.taskDir, request.planPath)
      }
      let turn, turnError, failed = false
      try {
        turn = await d.runAcpSeat({
          definition, taskDir: spec.taskDir, prompt, sessionFile,
          ...(outwardCheck ? { cwd: outwardCheck.cwd, outwardCheck: true } : { cwd: spec.cwd, briefText: spec.brief }),
          ...(briefPath ? { briefPath } : {}), ...(planPath ? { planPath } : {}),
          ...(signal ? { signal } : {}),
          turnId: request.id, partialReturnEligible: request.partialReturnEligible,
          deps: { appendFileSync: guardedAppend },
        })
        if (recordError) throw recordError
        // The runtime writes the one turn row of every turn, accepted or not.
        guardedAppend(sessionFile, `${JSON.stringify({ type: 'turn', stopReason: turn?.stopReason ?? null, usage: turn?.usage ?? null, refusal: turn?.refusal ?? null, ...(!turn?.usage && turn?.usage_partial ? { usage_partial: turn.usage_partial } : {}), ...(typeof turn?.usage_reason === 'string' ? { usage_reason: turn.usage_reason } : {}), ...cost, ...addSleepCredit({}, turn) })}\n`, 'utf8')
      } catch (error) {
        failed = true
        if (error?.method === 'session/new' && acpProviderFailureKind(error.errorKind, error.errorMessage) === 'authentication_failed') {
          if (!Object.isExtensible(error)) error = Object.assign(new Error(String(error.message ?? error)), { reason: error.reason, code: error.code, method: error.method, errorKind: error.errorKind, errorMessage: error.errorMessage })
          error.providerKind = 'authentication_failed'
        }
        turnError = error
      }
      addSleepCredit(credit, turn)
      addSleepCredit(credit, turnError)
      // Compare the file with the relayed copy for the muse integrity check.
      const recorded = relayed.join('')
      let intact = false
      try { intact = d.readFileSync(sessionFile, 'utf8') === header + recorded } catch { /* unreadable is not intact */ }
      const toolIds = new Set()
      for (const line of recorded.split('\n')) {
        try {
          const update = JSON.parse(line)?.update
          if (update?.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') toolIds.add(update.toolCallId)
        } catch { /* skip malformed session lines */ }
      }
      const teardown = (turn ?? turnError)?.teardown
      const recording = { definition, ...(outwardCheck ? { outwardCheckIssued: true, teardown } : request.signal ? { teardown: ['proven', 'not-started'].includes(teardown) ? teardown : 'unproven' } : {}), stopReason: turn?.stopReason ?? null, usage: turn?.usage ?? null, ...(!turn?.usage && (turnError?.usage_partial ?? turn?.usage_partial) ? { usage_partial: turnError?.usage_partial ?? turn.usage_partial } : {}), ...(typeof turn?.usage_reason === 'string' ? { usage_reason: turn.usage_reason } : {}), toolCalls: recordError ? null : toolIds.size, ...cost, ...credit }
      // The loop needs this snapshot even if integrity checking or refusal handling throws.
      saveRecording(recording)
      checkRecordIntegrity({ fingerprint, before, sessionFiles, intact })
      if (failed) throw turnError
      if (turn?.refusal || !turn?.stopReason) {
        const provider = turn?.refusal?.errorMessage
        const message = typeof provider === 'string' && provider.trim() ? provider : turn?.refusal?.message ?? 'ACP seat turn returned no stop reason'
        const failure = Object.assign(new Error(String(message).match(/^[\s\S]{0,1024}/u)[0]), { code: turn?.refusal?.code ?? null, errorKind: turn?.refusal?.errorKind ?? null })
        if (!turn?.refusal) throw failure
        const kind = acpProviderFailureKind(turn?.refusal?.errorKind, turn?.refusal?.errorMessage)
        if (kind !== null) failure.providerKind = kind
        if (request.outwardReview || outwardCheck) throw Object.assign(failure, { reason: 'acp-seat-refused' })
        if (request.signal && recording.teardown === 'unproven') throw failure
        const at = d.now()
        const reset = kind === 'rate_limit' ? acpTextReset(turn.refusal.message, at) : null
        const decision = providerRetryDecision({ kind, reset, attempts, waitedMs, at })
        if (!decision.retry) throw failure
        if (signal) await d.sleep(decision.wait_ms, undefined, { signal })
        else await d.sleep(decision.wait_ms)
        // The wait actually taken counts, never less than the one intended; an oversleep that crosses the bound buys no replacement.
        waitedMs += Math.max(decision.wait_ms, d.now() - at)
        if (waitedMs > PROVIDER_RETRY_TOTAL_WAIT_MS || terminating?.()) throw failure
        // The refused attempt's envelope was never earned: the replacement must write its own or leave none.
        if (request.returnPath) d.rmSync(request.returnPath, { force: true })
        return { recording, retry: true, waitedMs, failure }
      }
      if (outwardCheck && turn.stopReason !== 'end_turn') throw new Error(`outward check ended with ${turn.stopReason}`)
      return { recording, retry: false, waitedMs }
    } finally { activeSessions.delete(sessionFile) }
  }

  let result
  try { result = await runLoop(spec, { log: d.log, ...d.loopDeps, runSeat }) } catch (error) {
    let described
    try { described = { code: error?.code ?? null, message: String(error?.message ?? error) } } catch { described = { code: null, message: 'unprintable error' } }
    result = { ...stopped('runner-threw'), error: described }
  }
  await runEndCommand(spec, result, d.runEndCommandDeps)
  d.log(JSON.stringify({ event: 'loop-result', ...result }))
  return result
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const d = { readFileSync, log: (line) => process.stdout.write(`${line}\n`), ...deps }
  if (argv.length !== 1 || argv[0].startsWith('--')) {
    process.stderr.write('usage: crew lean <spec.json>\n')
    return 2
  }
  let spec
  try { spec = JSON.parse(d.readFileSync(resolve(argv[0]), 'utf8')) } catch (error) {
    process.stderr.write(`crew lean: cannot read the spec ${argv[0]}: ${error?.code ?? error?.message}\n`)
    d.log(JSON.stringify({ event: 'loop-result', ...stopped('invalid-input') }))
    return 1
  }
  try {
    const result = await runLean(spec, deps)
    return result.status === 'done' ? 0 : 1
  } catch (error) {
    process.stderr.write(`crew lean: the terminal row could not be written: ${error?.code ?? error?.message}\n`)
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
