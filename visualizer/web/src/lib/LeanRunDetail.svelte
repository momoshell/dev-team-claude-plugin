<script>
  import { onMount, onDestroy, tick, untrack } from 'svelte'
  import { ArrowLeft, ArrowUpRight, ChevronDown, Bot, ListOrdered, FileText, RefreshCw, Info } from 'lucide-svelte'
  import { getJournal, getSeatSessions } from './api.js'
  import { leanStageCountLabel, leanJournalEventLabel, leanView, leanStageStatus, leanStageSummary, leanCheckStatus, leanHttpUrl, leanPullRequestUrl, leanLabel, leanJournalPage } from './lean.js'
  import { leanLaneNow, leanKeyNumbers, leanColumn, leanColumns, leanCheckPassed, leanItemPassed, leanCellState, leanCellLines } from './lean-now.js'
  import { formatLaneDuration } from './timeline.js'
  import { journalPulse } from './live.js'
  import { leanTitle, tokenCell } from './fleet.js'
  import LeanWaterfall from './LeanWaterfall.svelte'
  import DeveloperTools from './DeveloperTools.svelte'
  import MachineBadge from './MachineBadge.svelte'

  let { run, runs, nowMs, federated = false, onback = () => {} } = $props()
  // A peer's own errors arrive named; a failed request to this server does not.
  const named = message => !run.machine || message.startsWith(`${run.machine}: `) ? message : `${run.machine}: ${message}`
  let journalRead=$state.raw(null),journalError=$state(''),journalLoading=$state(false),role=$state(''),sessionLoading=$state(false)
  let journal=$derived(journalRead && journalRead.id === run.adw_id ? journalRead.result : null)
  let loadedTaskIdentity=$state(null),loadedSeatIdentity=null,queuedPulse=false
  let sessions=$state({sessions:[],absent:null,error:''}),heading=$state(),journalGeneration=0,sessionGeneration=0
  let view=$derived(leanView(run,journal)),activeRole=$derived(view.seats.some(seat=>seat.role===role)?role:view.seats.find(seat=>seat.role===run.phases?.find(phase=>phase.role)?.role)?.role || view.seats[0]?.role || '')
  let tokens=$derived(tokenCell(run))
  // The run list refreshes before the journal. Keep matched groups mounted between reads.
  let matchedSummary = $state.raw(null)
  // A mismatch from a finished read stays visible while the next read is pending.
  let settledMismatch = $state(false)
  let copyMessage = $state('')
  // The picked history cell, as a row key and a column key.
  let picked = $state(null), problemsOnly = $state(false)
  let journalQuery = $state(''), journalEvent = $state(''), journalPage = $state(1)
  let stageSummary = $derived(leanStageSummary(run, journal, {
    lastMatched: matchedSummary,
    journalError: loadedTaskIdentity === run.adw_id ? journalError : '',
    journalLoading: loadedTaskIdentity !== run.adw_id || journalLoading,
    settledMismatch: loadedTaskIdentity === run.adw_id && settledMismatch,
    nowMs,
  }))
  let lane = $derived(leanLaneNow(run, runs, stageSummary, nowMs))
  // Never the retained rows: they belong to an older run snapshot than the other numbers.
  let numbers = $derived(leanKeyNumbers(run, stageSummary, nowMs))
  let columns = $derived(leanColumns(lane.history))
  const inColumn = (row, key) => row.items?.filter((item) => leanColumn(item.name) === key) ?? []
  let chosen = $derived.by(() => {
    const row = picked && lane.history.find((candidate) => candidate.key === picked.row)
    const column = row && columns.find((candidate) => candidate.key === picked.column)
    const items = column ? inColumn(row, column.key) : []
    return items.length ? { row, column, items } : null
  })
  $effect(() => { if (picked && !chosen) picked = null })
  let journalView = $derived(leanJournalPage(view.lines, { query: journalQuery, event: journalEvent, page: journalPage }))
  let prUrl = $derived(leanPullRequestUrl(lane.pr))
  $effect(() => {
    const source = journalRead, id = run.adw_id, snapshot = run
    // Only source changes can update the cache; the display summary also reads it.
    untrack(() => {
      if (source && (matchedSummary?.source !== source || matchedSummary?.snapshot !== snapshot) && stageSummary.matched) {
        matchedSummary = { id, source, snapshot, passes: stageSummary.passes, rows: stageSummary.rows }
        settledMismatch = false
      }
    })
  })
  let activeSeat=$derived(view.seats.find(seat=>seat.role===activeRole)),skipped=$derived(journal?.skipped_malformed ?? run.journal_skipped_malformed ?? 0)
  const marks = { ok: '✓', fail: '×', attention: '!', quiet: '–', busy: '●' }
  async function loadJournal(){
    const token=++journalGeneration,identity=run.adw_id;journalLoading=true
    try{const result=await getJournal(run.repo_slug,run.goal,identity,{signal:AbortSignal.timeout(15000)});if(token!==journalGeneration || identity!==run.adw_id)return;journalRead={id:identity,result};journalError=result?.error || ''}
    catch(error){if(token===journalGeneration && identity===run.adw_id)journalError=named(error.message || 'Journal request failed.')}
    finally {
      if (token === journalGeneration) {
        if (identity === run.adw_id && !run.journal_error && !queuedPulse) settledMismatch = !stageSummary.matched
        journalLoading = false
        // A pulse that arrived during this read runs now, after the read settled or timed out.
        if (queuedPulse) { queuedPulse = false; void loadJournal() }
      }
    }
  }
  async function loadSessions(name,{reset=false}={}){
    const token=++sessionGeneration,identity=run.adw_id
    if(reset)sessions={sessions:[],absent:null,error:''}
    if(!name){sessionLoading=false;return}sessionLoading=true
    try{const result=await getSeatSessions(run.repo_slug,run.goal,identity,name);if(token===sessionGeneration && identity===run.adw_id && name===activeRole)sessions={sessions:result.sessions ?? [],absent:result.absent ?? null,error:result.errors?.map(item=>`${item.file}: ${item.error}`).join('; ') || ''}}
    catch(error){if(token===sessionGeneration && identity===run.adw_id && name===activeRole)sessions={...sessions,error:named(error.message || 'Session request failed.')}}
    finally{if(token===sessionGeneration)sessionLoading=false}
  }
  async function copyCommand() {
    const id = run.adw_id, command = lane.command
    let message
    try { await navigator.clipboard.writeText(run.machine ? `# Run on ${run.machine}\n${command}` : command); message = 'Command copied.' }
    catch { message = 'Could not copy. Select the command to copy it by hand.' }
    if (id === run.adw_id && command === lane.command) copyMessage = message
  }
  $effect(()=>{const identity=run.adw_id;untrack(()=>{if(identity===loadedTaskIdentity)return;loadedTaskIdentity=identity;role='';journalRead=null;queuedPulse=false;matchedSummary=null;settledMismatch=false;journalError='';picked=null;journalQuery='';journalEvent='';journalPage=1;copyMessage='';void loadJournal();void tick().then(()=>heading?.focus())})})
  $effect(()=>{const selected=activeRole,identity=`${run.adw_id}:${selected}`;if(identity===loadedSeatIdentity)return;loadedSeatIdentity=identity;untrack(()=>{void loadSessions(selected,{reset:true})})})
  // A pulse never supersedes a pending read, so a hung read still reaches its timeout and error; it is queued instead.
  onMount(()=>journalPulse.subscribe(()=>{if(journalLoading)queuedPulse=true;else void loadJournal();void loadSessions(activeRole)}))
  onDestroy(()=>{journalGeneration++;sessionGeneration++})
  const started=value=>{const date=new Date(value);return value && Number.isFinite(date.getTime())?date.toLocaleString():null}
  const clock=ms=>Number.isFinite(ms)?new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }):'Time not recorded'
  const activityText=ms=>ms == null ? 'Last activity unknown' : `Last activity ${formatLaneDuration(ms)} ago`
</script>

{#snippet requiredChecks(checks)}
  {#if checks?.length}
    <ul class="checks" aria-label="Required CI checks">
      {#each checks as check, index (`${check.workflow}:${check.name}:${index}`)}
        {@const url = leanHttpUrl(check.link)}
        {@const result = leanStageStatus(check.bucket)}
        {@const name = [check.workflow, check.name || 'Unnamed check'].filter(Boolean).join(' / ')}
        <li>
          {#if url}<a href={url} target="_blank" rel="noreferrer">{name}</a>{:else}<span>{name}</span>{/if}
          <span class={`badge ${result.tone}`}>{check.bucket === 'pass' ? 'Passed' : check.bucket === 'pending' ? 'Pending' : check.bucket === 'fail' ? 'Failed' : result.label}</span>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="muted">{checks?.length === 0 ? 'No required checks reported yet.' : 'Required checks not recorded.'}</p>
  {/if}
{/snippet}

{#snippet outwardResults(report)}
  {#if report.results.length}<ul class="results">{#each report.results as result (result.slot)}<li><strong class={`badge ${result.tone}`}>{result.mark} {result.label}</strong> · {result.summary}{result.detail && result.label !== 'Not tested' ? ` (${result.detail})` : ''}</li>{/each}</ul>{/if}
{/snippet}

{#snippet checkList(checks)}
  <ul class="checks" aria-label="Recorded checks">
    {#each checks as check, index (index)}
      {@const result=leanCheckStatus(check)}
      <li class:passed={leanCheckPassed(check)}><span>{leanLabel(check.action ?? check.check)}</span><span class={`badge ${result.tone}`}>{result.label}</span>
        {#if check.result?.reason}<p>{check.result.reason}</p>{/if}
        {#if check.result?.rows?.length}<ul>{#each check.result.rows as row, i (i)}<li>{row.title || 'Title not recorded'} · {row.file || 'File not recorded'} · {row.proven ? 'proven' : row.reason || 'reason not recorded'}</li>{/each}</ul>{/if}
        {#if check.result}<details class="check-evidence"><summary>Inspect check evidence<ChevronDown size={14} class="chevron" aria-hidden="true" /></summary><pre>{JSON.stringify(check.result,null,2)}</pre></details>{/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet stageEvidence(item)}
  {@const otherChecks = item.recordedChecks.filter((check) => !leanCheckPassed(check))}
  {@const otherCi = item.phase.ci_checks?.filter((check) => check.bucket !== 'pass')}
  {#if item.outward}<p>{item.outward.tested == null ? 'Tested count not recorded.' : `${item.outward.tested} of ${item.outward.total} tested.`}</p>{@render outwardResults(item.outward)}{/if}
  {#if item.reruns?.length}<ul class="results" aria-label="Reruns that did not pass">{#each item.reruns as rerun (rerun.slot)}<li><strong class={`badge ${rerun.tone}`}>{marks[rerun.tone]} {rerun.label}</strong> · {rerun.summary}{rerun.detail ? ` (${rerun.detail})` : ''}</li>{/each}</ul>{/if}
  {#if otherCi && (otherCi.length || !item.phase.ci_checks.length)}{@render requiredChecks(otherCi)}{/if}
  {#if otherChecks.length}{@render checkList(otherChecks)}{/if}
{/snippet}

<!-- One counted line for everything that passed in the stages shown. -->
{#snippet passedEvidence(items)}
  {@const groups = items.map((item) => ({ id: item.phase.id, name: leanLabel(item.name), checks: item.recordedChecks.filter(leanCheckPassed), ci: item.phase.ci_checks?.filter((check) => check.bucket === 'pass') ?? [] })).filter((group) => group.checks.length || group.ci.length)}
  {@const count = groups.reduce((sum, group) => sum + group.checks.length + group.ci.length, 0)}
  {#if count}
    <details class="check-evidence passed"><summary>{count} passed {count === 1 ? 'check' : 'checks'}<ChevronDown size={14} class="chevron" aria-hidden="true" /></summary>
      {#each groups as group (group.id)}
        {#if items.length > 1}<p class="passed-stage">{group.name}</p>{/if}
        {#if group.ci.length}{@render requiredChecks(group.ci)}{/if}
        {#if group.checks.length}{@render checkList(group.checks)}{/if}
      {/each}
    </details>
  {/if}
{/snippet}

<main class="lean-detail">
  <header class="task-header">
    <button class="back" onclick={onback}><ArrowLeft size={16} aria-hidden="true" />Back to tasks</button>
    <h1 tabindex="-1" bind:this={heading}>{leanTitle(run)}</h1>
    <p class="identity" data-project={run.project_colour ?? 'grey'}>{run.issue_number ? `#${run.issue_number} · ` : ''}{view.lane || 'Task name not recorded'} · <span class="project" title={run.project_slug ?? undefined}>{run.project_name ?? 'Project not recorded'}</span></p>
    {#if federated}<MachineBadge machine={run.machine} />{/if}
    <p class="muted">{started(run.started_at)?`Started ${started(run.started_at)} · local time`:'Start time not recorded'}{lane.active && lane.total !== 'not recorded' ? ` · ${lane.total} so far` : ''}{run.archived?' · Archived':''}</p>
  </header>

  <section aria-label="Key numbers">
    <dl class="numbers">{#each numbers as number (number.label)}<div><dt>{number.label}</dt><dd class="number">{number.value ?? '—'}</dd>{#if number.detail}<dd class="detail">{number.detail}</dd>{/if}</div>{/each}</dl>
  </section>

  <section aria-label="Lane progress">
    <div class="progress-heading">
      <p class="phone-progress">{lane.path.position ? `Step ${lane.path.position} of ${lane.path.steps.length} · ${lane.path.name}` : 'Step not recorded'}{lane.path.stopped ? ' · Stopped' : ''}
        {#each lane.path.steps.filter(({ current, name }) => current && name !== lane.path.name) as step (step.name)} · {step.name}{/each}
      </p>
      {#if lane.path.round}<strong>Round {lane.path.round}</strong>{/if}
    </div>
    <ol class="path" aria-label="Progress steps">
      {#each lane.path.steps as step (step.name)}
        <li class:current={step.current} class:done={step.done} class:stopped={step.stopped} aria-current={step.current ? 'step' : undefined}>
          <span>{#if step.stopped}<b aria-hidden="true">! </b><span class="sr-only">Stopped: </span>{:else if step.current}<b aria-hidden="true">● </b>{:else if step.done}<b aria-hidden="true">✓ </b><span class="sr-only">Completed: </span>{/if}{step.name}</span>
        </li>
      {/each}
    </ol>
  </section>

  <section class="now card" class:attention={lane.decision} class:ok={lane.finished} class:quiet={lane.quiet || (!lane.active && !lane.decision && !lane.finished)} aria-labelledby="now-heading">
    <header class="section-header">
      <div><p class="eyebrow">Now</p><h2 id="now-heading" aria-live="polite">{lane.headline}</h2></div>
      {#if prUrl}<a href={prUrl} target="_blank" rel="noreferrer">Open {lane.pr?.number ? `PR #${lane.pr.number}` : 'pull request'}<ArrowUpRight size={16} aria-hidden="true" /></a>{/if}
    </header>
    {#if lane.pr && !prUrl}<p class="muted">Pull request #{lane.pr.number ?? 'not recorded'} was recorded, but no usable link is available.</p>{/if}
    {#if lane.decision || lane.archived}
      {#if lane.decision}<p class="muted">{lane.reason || 'Stop reason not recorded'} · {lane.wait === 'not recorded' ? 'Wait time not recorded' : `Waiting ${lane.wait}`}{run.process_alive === false ? ' · Lane process is not alive' : ''}</p>
      {:else if lane.reason}<p class="muted">{lane.reason}</p>{/if}
      {#if run.stop_question || (lane.decision && !lane.chained)}<p class="question verbatim">{run.stop_question ?? 'Question not recorded.'}</p>{/if}
      {#if run.stop_summary || lane.decision}<p class="verbatim">{run.stop_summary ?? 'Seat summary not recorded.'}</p>{/if}
      {#if lane.command}<div class="command">{#if run.machine}<span>Run on {run.machine}:</span>{/if}<code>{lane.command}</code><button onclick={copyCommand}>Copy command</button>{#if copyMessage}<span>{copyMessage}</span>{/if}</div>{/if}
    {/if}
    {#if lane.finished || lane.archived}
      <p>{lane.total === 'not recorded' ? 'Total time not recorded' : `${lane.total} total`} · {lane.ci}</p>
      {#if run.status === 'done' && run.hand_finished}<p>Hand-finished by the operator.</p>{/if}
      {#if lane.notes?.length}<details class="open-notes" open={lane.notes.length <= 2}><summary>Open notes · {lane.notes.length}<ChevronDown size={15} class="chevron" aria-hidden="true" /></summary>
        <ul>{#each lane.notes as note, index (index)}<li><strong>{note.label}:</strong> <span class="verbatim">{note.summary}</span></li>{/each}</ul>
      </details>{:else}<p class="muted">{lane.notesMeasured ? 'No open notes recorded.' : 'Open notes not recorded or unavailable.'}</p>{/if}
    {:else if lane.active}
      {#if lane.work.length}
        <ul class="work">
          {#each lane.work as line (line.id)}
            {@const compact = lane.work.length === 1 && line.heading === lane.headline}
            <li><div class="work-heading"><strong>{compact ? line.owner : line.heading}</strong><span>{line.duration === 'not recorded' ? 'Elapsed time not recorded' : `${line.duration} so far`}</span></div>
              {#if !compact || line.model}<p class="muted">{!compact ? `${line.owner}${line.model ? ' · ' : ''}` : ''}{line.model ? `${line.model} · ${activityText(line.activity)}` : ''}</p>{/if}
              <p class="muted">{line.typical}{#if line.longer} · <strong class="badge attention">! Longer than usual</strong>{/if}</p></li>
          {/each}
        </ul>
      {:else}<p class="muted">No open step recorded.</p>{/if}
      {#if lane.outward}
        {@const report = lane.outward}
        <div class="meter" aria-hidden="true">{#each report.meter as slot, index (index)}<span class:tested={slot === 'Tested'} class:reported={slot === 'Reported'} class:next-slot={slot === 'Next'}></span>{/each}</div>
        <p>{#if report.tested == null}<strong>{report.reported} of {report.total} reported</strong>, tested count recorded when the batch ends{report.reported < report.total ? ', testing the next' : ''}{:else}<strong>{report.tested} of {report.total} tested</strong>{report.tested < report.total ? ', testing the next' : ''}{/if}{report.confirmed ? ` · ${report.confirmed} confirmed` : ''}.</p>
        {#if report.attempts.length}<ul class="results" aria-label="Interim reviewer reports">{#each report.attempts as result, i (i)}<li>Reviewer report {i + 1} · <strong class={`badge ${result.tone}`}>{result.mark} {result.label}</strong> · Final result not yet recorded</li>{/each}</ul>{/if}
        {@render outwardResults(report)}
      {:else if lane.testingOutward}
        <p class="muted">Final review report unavailable; tested count not recorded.</p>
      {/if}
      {#if lane.fixes?.length}<details class="open-notes"><summary><span>{lane.fixes.length} recorded {lane.fixes.length === 1 ? 'finding' : 'findings'} to fix<span class="context">{lane.fixes[0]}</span></span><ChevronDown size={15} class="chevron" aria-hidden="true" /></summary><ul>{#each lane.fixes as fix, index (index)}<li class="verbatim">{fix}</li>{/each}</ul></details>{/if}
      {#if lane.context}<p class="context">{lane.context}</p>{/if}
      {#if lane.ciRepair}<p>Repair round {run.ci?.repair_round ?? 'not recorded'} of {run.ci?.max_repairs ?? 'not recorded'}</p>{/if}
      {#if lane.ciRepair || lane.ciWait}{@render requiredChecks(run.ci?.checks)}{/if}
      <p class="activity"><strong>{lane.quiet ? 'Quiet' : 'Running'}</strong> · {activityText(lane.activity)} · {run.process_alive === true ? 'Lane process alive' : 'Lane process state unknown'}</p>
    {/if}
    {#if lane.next}<p class="next"><strong>Next:</strong> {lane.next}</p>{/if}
  </section>

  {#key run.adw_id}
  <section class="history" class:problems-only={problemsOnly} aria-labelledby="history-heading">
    <header class="section-header"><h2 id="history-heading">What happened</h2><label class="only"><input type="checkbox" bind:checked={problemsOnly} />Problems only</label><span class="count">{leanStageCountLabel(run,{long:true})}</span></header>
    {#if stageSummary.notice}<p class="read-status">{stageSummary.notice}</p>{/if}
    {#if !lane.history.length && !run.journal_error}<p class="empty">No stages were recorded. Refresh the journal or inspect agent sessions below.</p>{/if}
    {#if lane.history.length}<div class="card grid-wrap"><table class="grid">
      <caption class="sr-only">Stage results by round and step, newest first</caption>
      <thead><tr><th scope="col">Round</th>{#each columns as column (column.key)}<th scope="col">{column.label}</th>{/each}</tr></thead>
      <tbody>
        {#each lane.history as row (row.key)}
          {#if row.decision}
            <tr class="decision-row"><td colspan={columns.length + 1}><div class="decision"><strong>Operator · {row.decision.label}</strong><span>{started(row.decision.at) ?? 'Time not recorded'}</span></div></td></tr>
          {:else}
            <tr class="round-row">
              <th scope="row"><strong>{row.label}</strong> <span class={`badge ${row.state.tone}`}><span aria-hidden="true">{marks[row.state.tone]}</span> {row.state.label}</span>
                <small>{clock(row.start)}{row.running ? ' – now' : row.unended ? ' – end not recorded' : row.end != null ? ` – ${clock(row.end)}` : ''} · {row.duration}{row.running && row.span != null ? ' so far' : ''}{row.partial && row.span != null ? ' (partial)' : ''}</small></th>
              {#each columns as column (column.key)}
                {@const items = inColumn(row, column.key)}
                {@const lines = leanCellLines(items)}
                <td>
                  {#if items.length}<button type="button" class="cell" aria-pressed={chosen?.row.key === row.key && chosen.column.key === column.key} aria-label={`${row.label}, ${column.label}: ${lines.map((line) => `${line.name} ${line.words ?? (line.passed ? 'passed' : 'not passed')} ${line.time}`).join(', ')}`} onclick={() => { picked = chosen?.row.key === row.key && chosen.column.key === column.key ? null : { row: row.key, column: column.key } }}>
                    {#each lines as line (line.key)}
                      <span class="cell-line" class:passed={line.passed}><span class="cell-step"><span class={`badge ${line.tone}`}><span aria-hidden="true">{marks[line.tone]}</span> {line.name}</span> <span class="cell-time">{line.time}</span></span>{#if line.words}{' '}<span class={`badge ${line.tone}`}>{line.words}</span>{/if}</span>
                    {/each}
                  </button>{:else}<span class="muted" aria-hidden="true">–</span>{/if}
                </td>
              {/each}
            </tr>
            {#if row.running || row.state.tone !== 'ok'}<tr class="reason-row"><td colspan={columns.length + 1}>
              <details class="round-reason"><summary><span><b>{row.running ? 'Latest' : 'Why it ended'}:</b> <span class="context">{row.reason ?? (row.running ? 'No summary recorded yet' : 'Reason not recorded')}</span></span><ChevronDown size={14} class="chevron" aria-hidden="true" /></summary><p class="verbatim">{row.reason ?? (row.running ? 'No summary recorded yet' : 'Reason not recorded')}</p></details>
            </td></tr>{/if}
          {/if}
        {/each}
      </tbody>
    </table></div>{/if}
    {#if chosen}
      <section class="card picked" aria-labelledby="picked-heading">
        <header class="section-header"><h3 id="picked-heading">{chosen.row.label} · {chosen.column.label}</h3><button onclick={() => picked = null}>Close</button></header>
        <ol class="steps">
          {#each chosen.items as item (item.phase.id)}
            {@const cell = leanCellState(item)}
            <li><div class="step" class:passed={leanItemPassed(item)}><strong>{leanLabel(item.name)}</strong><span class={`badge ${cell.tone}`}><span aria-hidden="true">{marks[cell.tone]}</span> {cell.label}{item.rerun ? ' · Rerun' : ''}{item.cut ? ' · Cut' : ''}</span><span>{item.exact}{item.running && item.ms != null ? ' so far' : ''}</span></div>
              {#each item.summaries as summary (summary)}<p class="verbatim" class:passed={leanItemPassed(item)}>{summary}</p>{:else}<p>No summary recorded.</p>{/each}
              {#if item.outcome}<details class="check-evidence"><summary>Inspect stage result<ChevronDown size={14} class="chevron" aria-hidden="true" /></summary><pre>{JSON.stringify(item.outcome,null,2)}</pre></details>{/if}
              {@render stageEvidence(item)}
            </li>
          {/each}
        </ol>
        {#key `${chosen.row.key}:${chosen.column.key}`}{@render passedEvidence(chosen.items)}{/key}
      </section>
    {/if}
  </section>

  <details class="card evidence">
    <summary><ListOrdered size={15} aria-hidden="true" /><span>Stage timing and checks</span><ChevronDown size={15} class="chevron" aria-hidden="true" /></summary>
    <LeanWaterfall {run} items={stageSummary.items} />
    {#if stageSummary.items.length}<ol class="steps exact">
      {#each stageSummary.items as item (item.phase.id)}
        <li><div class="step"><strong>{leanLabel(item.name)}</strong><span class={`badge ${item.state.tone}`}>{item.state.label}</span><span>{item.exact}{item.running && item.ms != null ? ' so far' : ''}</span></div>
          {#if item.outcome}<details class="check-evidence"><summary>Inspect stage result<ChevronDown size={14} class="chevron" aria-hidden="true" /></summary><pre>{JSON.stringify(item.outcome,null,2)}</pre></details>{/if}
          {@render stageEvidence(item)}
          {@render passedEvidence([item])}
        </li>
      {/each}
    </ol>{/if}
  </details>

  <details class="card evidence">
    <summary><FileText size={16} aria-hidden="true" /><span>Recorded journal</span><span class="count">{leanJournalEventLabel({lines:view.lines.length,loading:journalLoading,error:journalError || journal?.error})}</span><ChevronDown size={16} class="chevron" aria-hidden="true" /></summary>
    <header class="section-header"><p class="muted">Event order does not measure elapsed time.</p><button disabled={journalLoading} onclick={loadJournal}><RefreshCw size={15} aria-hidden="true" />Refresh journal</button></header>
    {#if journalError}<div class="read-error" role="alert"><strong>Could not refresh the journal.</strong><p>{journalError} Use Refresh journal to try again.</p></div>{/if}{#if journalLoading}<p class="read-status" role="status">Reading journal…</p>{/if}
    {#if skipped}<p class="data-warning">{skipped} malformed {skipped===1?'row was':'rows were'} omitted. The journal evidence is incomplete.</p>{/if}
    {#if view.lines.length}
      <div class="journal-controls">
        <label>Search<input type="search" value={journalQuery} oninput={(event) => { journalQuery = event.currentTarget.value; journalPage = 1 }} /></label>
        <label>Event type<select value={journalEvent} onchange={(event) => { journalEvent = event.currentTarget.value; journalPage = 1 }}><option value="">All events</option>{#each journalView.events as name (name)}<option value={name}>{leanLabel(name)}</option>{/each}</select></label>
      </div>
      {#if journalView.total}
        <ol class="journal-lines">{#each journalView.lines as line (line.index)}<li><span class="event-number">{line.index+1}</span><div><strong>{leanLabel(line.event)}</strong>{#if line.stage!=='—'}<span class="event-stage">{leanLabel(line.stage)}</span>{/if}{#if line.detail}<p>{line.detail}</p>{/if}</div></li>{/each}</ol>
      {:else}<p class="empty">No events match. Clear the search or choose all events.</p>{/if}
      <nav class="pager" aria-label="Journal pages">
        <span role="status">{journalView.total} of {view.lines.length} events · page {journalView.page} of {journalView.pages}</span>
        <button aria-disabled={journalView.page === 1} onclick={() => journalPage = 1}>First</button>
        <button aria-disabled={journalView.page === 1} onclick={() => journalPage = Math.max(1, journalView.page - 1)}>Previous</button>
        <button aria-disabled={journalView.page === journalView.pages} onclick={() => journalPage = Math.min(journalView.pages, journalView.page + 1)}>Next</button>
        <button aria-disabled={journalView.page === journalView.pages} onclick={() => journalPage = journalView.pages}>Last</button>
      </nav>
    {:else}<p class="empty">{journalLoading?'Reading journal…':'No readable events. Use Refresh journal to check the source again.'}</p>{/if}
  </details>

  <details class="card evidence">
    <summary><Bot size={16} aria-hidden="true" /><span>Session recordings</span><ChevronDown size={16} class="chevron" aria-hidden="true" /></summary>
    <header class="section-header"><p class="muted">Select a seat to inspect its messages and tool calls.</p><button disabled={sessionLoading || !activeRole} onclick={()=>loadSessions(activeRole)}><RefreshCw size={15} aria-hidden="true" />Refresh sessions</button></header>
    {#if view.seats.length}<div class="seat-picker" role="group" aria-label="Seat role">{#each view.seats as seat (seat.role)}<button aria-pressed={activeRole===seat.role} onclick={()=>role=seat.role}>{leanLabel(seat.role)}</button>{/each}</div>
      <dl class="seat-facts"><div><dt>Harness</dt><dd>{activeSeat?.agent || 'Not recorded'}</dd></div><div><dt>Model</dt><dd>{activeSeat?.model || 'Not recorded'}</dd></div><div><dt>Transport</dt><dd>{activeSeat?.transport || 'Not recorded'}</dd></div></dl>
      {#if sessions.error}<div class="read-error" role="alert"><strong>Could not refresh sessions.</strong><p>{sessions.error} Use Refresh sessions to try again.{sessions.sessions.length?' Previously loaded recordings remain below.':''}</p></div>{/if}
      {#if sessionLoading}<p class="read-status" role="status">Reading sessions…</p>{/if}
      {#if sessions.absent}<p class="empty">{sessions.absent}. Use Refresh sessions to check again.</p>{:else if !sessionLoading && !sessions.error && !sessions.sessions.length}<p class="empty">No sessions were recorded for this role. Use Refresh sessions to check again.</p>{/if}
      {#key `${run.adw_id}:${activeRole}`}<DeveloperTools sessions={sessions.sessions} role={activeRole} model={activeSeat?.model} agent={activeSeat?.agent} />{/key}
      {#each sessions.sessions as session (session.file)}<details class="recording"><summary><FileText size={16} aria-hidden="true" /><span>{session.file}</span><ChevronDown size={16} class="chevron" aria-hidden="true" /></summary><pre>{session.raw || 'This recording is empty.'}</pre></details>{/each}
    {:else}<p class="empty">No seat assignments were recorded for this task.</p>{/if}
  </details>
  <details class="card evidence coverage"><summary><Info size={16} aria-hidden="true" /><span>Measurement limits</span><ChevronDown size={16} class="chevron" aria-hidden="true" /></summary><p>A task can remain open in its journal after its agents have stopped. Completed intervals use recorded boundaries. Open intervals only show elapsed time while the lane is running. Process and activity evidence can be unavailable. These records do not establish cost or a merged pull request. The seat total sums seat-turn rows only. Subagent and advisor usage are separate lines and are not added to the seat total. It is unmeasured whether a seat's own figure already includes its subagents' spend.</p><dl><div><dt>Seat total</dt><dd>{tokens.dashed ? tokens.text : `${tokens.text} tokens`}{#if tokens.turns} · {tokens.turns}{/if}</dd></div>{#if tokens.subagents}<div><dt>Subagents</dt><dd>{tokens.subagents}</dd></div>{/if}{#if tokens.advisor}<div><dt>Advisor</dt><dd>{tokens.advisor}</dd></div>{/if}</dl>{#if view.pending.length}<dl>{#each view.pending as item (item.field)}<div><dt>{leanLabel(item.field)}</dt><dd>{item.reason}</dd></div>{/each}</dl>{/if}</details>
  {/key}
</main>

<style>
  .lean-detail{width:min(1440px,100%);margin:auto;padding:1rem clamp(1rem,3vw,3rem) 2rem;display:grid;grid-template-columns:minmax(0,1fr);gap:.65rem;min-width:0;overflow-wrap:anywhere}
  h1,h2,p,dl,dd{margin:0}h1{font-size:clamp(1.35rem,3vw,1.75rem);line-height:1.2;letter-spacing:-.025em}h2{font-size:1.05rem;line-height:1.3}
  .task-header{display:grid;gap:.3rem;justify-items:start}.task-header p,.muted,.count,.read-status,.empty{color:var(--muted);font-size:.85rem}
  button,a{font:inherit}button{max-width:100%;display:inline-flex;align-items:center;justify-content:center;gap:.45rem;padding:.4rem .7rem;border:1px solid var(--line);border-radius:var(--radius-sm);background:var(--panel);color:var(--text);font-size:.85rem;cursor:pointer}button:disabled{opacity:.55;cursor:default}
  a,.back{color:var(--accent);text-underline-offset:.2em;display:inline-flex;align-items:center;gap:.3rem}.back{padding-inline-start:0;border:0;background:transparent}
  .progress-heading,.work-heading,.section-header,.decision{display:flex;align-items:baseline;justify-content:space-between;gap:.4rem 1rem;flex-wrap:wrap}.progress-heading{justify-content:end;font-size:.8rem;color:var(--muted);margin-bottom:.3rem}
  .phone-progress{display:none}.path,.work,.steps,.results,.checks,.journal-lines{list-style:none;margin:0;padding:0}
  .path{display:flex;gap:.3rem}.path li{flex:1;min-width:0;border-top:3px solid var(--line);padding-top:.3rem;color:var(--muted);font-size:.8rem}.path .done{border-color:var(--status-ok);color:var(--text)}.path .done b{color:var(--status-ok)}.path .current{border-color:var(--status-running);color:var(--status-running);font-weight:700}
  .path .stopped{border-color:var(--status-escalated);color:var(--status-escalated);font-weight:700}.path .stopped b{margin-inline-end:.25rem}
  .sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);min-width:0}
  .now{--tone:var(--status-running);padding:clamp(.75rem,2.5vw,1.25rem);border-inline-start:4px solid var(--tone);font-size:.9rem}.now h2{font-size:clamp(1.1rem,2.5vw,1.35rem)}.now>p{margin-top:.45rem}.section-header{margin-bottom:.5rem}.eyebrow{font-size:.75rem;font-weight:700;color:var(--muted)}
  .badge{font-weight:650;color:var(--tone,var(--muted))}.ok{--tone:var(--status-ok)}.attention{--tone:var(--status-escalated)}.fail{--tone:var(--status-fail)}.busy{--tone:var(--status-running)}.quiet{--tone:var(--muted)}
  .work li,.results li{padding:.45rem 0;border-top:1px solid var(--line)}.work-heading>span,.cell-time,.number,.step>span:last-child{font-variant-numeric:tabular-nums}.work-heading>span{color:var(--muted)}.activity{color:var(--muted)}.activity strong{color:var(--tone)}
  .now .next{border-top:1px solid var(--line);margin-top:.65rem;padding-top:.6rem}.next strong{color:var(--muted)}.question{font-size:1.05rem;font-weight:650}.verbatim{white-space:pre-wrap}.command{display:flex;align-items:center;gap:.65rem;flex-wrap:wrap;margin-top:.65rem}.command code{background:var(--panel-raised);padding:.25rem .45rem;border-radius:var(--radius-sm)}
  .meter{display:flex;gap:.3rem;margin:.65rem 0 .35rem}.meter span{flex:1;height:.45rem;border-radius:var(--radius-sm);background:var(--panel-raised)}.meter .tested{background:var(--accent)}.meter .reported{background:var(--accent-soft);border:1px solid var(--accent)}.meter .next-slot{border:1px dashed var(--muted)}.results{margin-top:.45rem}
  .decision{justify-content:start;padding:.25rem .6rem;background:var(--accent-surface);font-size:.8rem}.decision strong{color:var(--accent)}.decision span{color:var(--muted)}
  .identity{color:var(--muted);font-size:.85rem;border-inline-start:4px solid var(--project);padding-inline-start:.5rem}.identity .project{color:var(--project);font-weight:650}
  .numbers{display:grid;grid-template-columns:repeat(auto-fit,minmax(7.5rem,1fr));gap:.5rem}.numbers>div{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:.55rem .7rem;min-width:0}.number{font-size:1.1rem;font-weight:700;line-height:1.3}.detail{color:var(--muted);font-size:.75rem}
  .only{display:inline-flex;align-items:center;gap:.4rem;font-size:.85rem;margin-inline-start:auto}.only input{min-height:auto;accent-color:var(--accent)}
  .grid-wrap{overflow-x:auto}.grid{width:100%;border-collapse:collapse;font-size:.75rem;line-height:1.35;text-align:start}.grid th,.grid td{padding:.25rem .4rem;vertical-align:top;text-align:start;overflow-wrap:normal}.grid thead th{color:var(--muted)}.round-row{border-top:1px solid var(--line)}.round-row>th{white-space:nowrap}.round-row>th small{display:block;font-weight:400;color:var(--muted)}.grid .decision-row td{padding:0;border-top:1px solid var(--line)}.grid .reason-row td{padding-block:0 .15rem}
  button.cell{display:grid;gap:0;justify-content:stretch;justify-items:start;text-align:start;width:100%;padding:.1rem .3rem;font-size:.75rem}button.cell[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft)}.cell-step{white-space:nowrap}.cell-time{color:var(--muted)}
  .round-reason{contain:inline-size}.round-reason summary{padding:0;min-height:1.5rem;font-weight:400;font-size:.75rem}.round-reason summary>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.round-reason .context{display:inline}.round-reason[open] .context{display:none}.round-reason p{padding-bottom:.35rem}.picked{margin-top:.6rem;padding:.75rem 0 0}.picked>header{padding:0 1rem}.picked>.check-evidence{width:auto;margin:0 1rem .65rem}.passed-stage{text-transform:capitalize;color:var(--muted)}.picked h3{margin:0;font-size:.95rem}
  .problems-only .passed{opacity:.55}.problems-only .passed .passed{opacity:1}.problems-only .passed:hover,.problems-only .passed:focus-visible,.problems-only .passed:focus-within,.problems-only button:focus-visible .passed{opacity:1}
  .journal-controls{display:flex;gap:.75rem;flex-wrap:wrap;margin-bottom:.5rem}.journal-controls label{display:flex;align-items:center;gap:.45rem;color:var(--muted);font-size:.8rem}.journal-controls input,.journal-controls select{border:1px solid var(--line);border-radius:var(--radius-sm);background:var(--bg);color:var(--text);padding:.35rem .6rem;min-width:0}.pager{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;justify-content:flex-end;margin-top:.5rem}.pager span{margin-inline-end:auto;color:var(--muted);font-size:.8rem}.pager [aria-disabled=true]{opacity:.55;cursor:default}
  summary{display:flex;align-items:center;gap:.6rem;padding:.65rem 0;min-height:2.5rem;list-style:none;cursor:pointer;font-size:.85rem;font-weight:650}summary::-webkit-details-marker{display:none}summary>span:first-of-type{flex:1;min-width:0}summary :global(svg){flex-shrink:0;color:var(--accent)}details[open]>summary :global(.chevron){transform:rotate(180deg)}
  .context{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;color:var(--muted);font-weight:400}
  .steps{padding:0 1rem .65rem}.steps,.evidence{font-size:.85rem}.steps li{padding:.5rem 0;border-top:1px solid var(--line)}.steps p{color:var(--muted)}.step{display:grid;align-items:baseline;grid-template-columns:minmax(5rem,8rem) minmax(0,1fr) auto;gap:.3rem .8rem}.step>strong,.seat-picker button{text-transform:capitalize}.exact{padding:0;margin-top:.65rem}
  .evidence{padding:.15rem 1rem}.evidence>summary{color:var(--accent)}.evidence[open]{padding-bottom:1rem}.check-evidence{width:100%;min-width:0}.check-evidence summary{color:var(--accent);font-weight:400}.checks li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.2rem 1rem;font-size:.85rem}.checks p,.checks ul{width:100%}.checks ul li{display:list-item;list-style:disc;padding:0;border:0}.open-notes ul{margin:0 0 .6rem;padding-inline-start:1.25rem}
  pre{white-space:pre-wrap;max-width:100%;overflow-wrap:anywhere;margin:0 0 1rem;padding:1rem;background:var(--panel-raised);border-radius:var(--radius-sm);font:.8rem/1.6 var(--mono)}.seat-picker{display:flex;gap:.5rem;flex-wrap:wrap;margin:.6rem 0}.seat-picker [aria-pressed=true]{border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}.seat-facts{display:flex;gap:1rem;flex-wrap:wrap;padding:.75rem;background:var(--panel-raised);margin-bottom:.65rem}dt{font-size:.8rem;color:var(--muted)}.read-error,.data-warning{padding:.65rem;border-inline-start:3px solid var(--status-escalated);background:var(--panel-raised);margin-bottom:.5rem}.read-status{margin-bottom:.5rem}.recording,.journal-lines li,.coverage dl>div{border-top:1px solid var(--line)}.journal-lines li,.coverage dl>div{display:flex;gap:.5rem 1rem;padding:.6rem 0}.event-number{font:.75rem/1.6 var(--mono);color:var(--muted);min-width:1.5rem}.event-stage{margin-inline-start:.65rem;color:var(--muted)}.coverage p{color:var(--muted);margin-bottom:.5rem}
  @media(hover:hover){button:not(:disabled):hover,summary:hover{background:var(--panel-raised)}}
  @media(width < 680px){
    .lean-detail{padding-top:.75rem;gap:.75rem}.progress-heading{justify-content:space-between}.phone-progress{display:block;color:var(--text)}
    .path li{padding:0;border-top-width:4px;border-radius:var(--radius-sm)}.path li>span{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.path .current{border-top-width:6px}.path .done{border-top-style:double}
    .round-reason{position:sticky;inset-inline-start:.4rem;width:calc(100vw - 3rem)}.decision{position:sticky;inset-inline-start:0;width:max-content;max-width:calc(100vw - 2rem)}
    .step{grid-template-columns:minmax(0,1fr) auto}.step>.badge{grid-row:2;grid-column:1/-1}
  }
  :global([dir=rtl]) .back :global(svg){transform:scaleX(-1)}
</style>
