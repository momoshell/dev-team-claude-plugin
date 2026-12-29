<script>
  import { configurationDimensionCell, configurationFilterView, durationCell, leanStatus, leanTitle, needsAttention, taskBoard, tokenCell } from './fleet.js'
  import { leanCiLabel, leanCiPresentation, leanLabel, leanLatestStage, leanPullRequestUrl } from './lean.js'
  import { leanActivityLine } from './lean-now.js'
  import Pagination from './Pagination.svelte'
  import Dropdown from './Dropdown.svelte'
  import MachineBadge from './MachineBadge.svelte'

  let { runs = [], remotes = [], localCount = null, nowMs = null, onopen = () => {}, focus = null } = $props()
  let query = $state('')
  let state = $state('all')
  let assurance = $state('all')
  let executionShape = $state('all')
  let showArchived = $state(false)
  // 'all', 'local' or 'remote:<name>', so a peer may itself be named all or local.
  let machine = $state('all')
  // 'all', 'unrecorded' or 'project:<owner/repo>'.
  let project = $state('all')
  let page = $state(1)
  let pageSize = $state(12)

  function statusFor(run) { return leanStatus(run) }
  function formatDate(value) {
    if (!value) return 'date unavailable'
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return String(value)
    return new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' }).format(parsed)
  }
  function shortNumber(value) {
    if (value == null) return '—'
    return Intl.NumberFormat(undefined, { notation:'compact', maximumFractionDigits:1 }).format(value)
  }
  function cacheRate(value) { return value == null ? null : `${value.toFixed(1)}% cache hit` }

  let federated = $derived(remotes.length > 0)
  let scoped = $derived(!federated || machine === 'all' ? runs : runs.filter((run) => (run.machine ? `remote:${run.machine}` : 'local') === machine))
  let board = $derived(taskBoard(runs, { state, query, showArchived, localName: federated ? 'This machine' : null, machine: federated ? machine : 'all', project, peers: remotes, localRead: localCount != null }))
  const total = (word, count) => `${word} (${board.partial ? 'at least ' : ''}${count})`
  let machineOptions = $derived(board.machines.map(({ key, name, readable, count }) => ({ value:key,
    label: key === 'all' ? total('All machines', count) : key === 'local' ? `This machine (${count ?? 'unavailable'})` : `${name} (${count ?? (readable === null ? 'loading' : 'unavailable')})` })))
  // The picked project's rows can leave with an unreadable machine, so its last known name is kept here.
  let kept = $state.raw(null)
  $effect(() => { const facet = board.projects.find(({ key }) => key === project); if (facet?.name) kept = { key: facet.key, name: facet.name } })
  const projectName = ({ key, slug, name }) => name ?? (kept?.key === key ? kept.name : slug)
  // Two owners can have a repository of the same name; the slug then tells them apart.
  const projectLabel = (facet) => !facet.slug ? 'Project not recorded' : board.projects.filter((other) => projectName(other) === projectName(facet)).length > 1 ? `${projectName(facet)} · ${facet.slug}` : projectName(facet)
  let projectOptions = $derived(board.projects.map((facet) => ({ value:facet.key, label: facet.key === 'all' ? total('All projects', facet.count) : facet.count == null ? `${projectLabel(facet)} (unavailable)` : total(projectLabel(facet), facet.count) })))
  // Step ages are read against the time the row's own machine was last read.
  const readAt = (run) => run.machine ? remotes.find((remote) => remote.name === run.machine)?.readAt ?? nowMs : nowMs
  let selectedPeer = $derived(remotes.find((remote) => machine === `remote:${remote.name}`))
  // A selected machine with no rows because it was not read has no counts: zero would claim it has no tasks.
  let unread = $derived(scoped.length ? null
    : (!federated || machine === 'all' || machine === 'local') && localCount == null ? { title:'This machine is unavailable', detail:'Its lane list could not be read.' }
    : selectedPeer?.readable === null ? { title:`${selectedPeer.name} is loading`, detail:'Its tasks appear once the read finishes.' }
    : selectedPeer?.readable === false ? { title:`${selectedPeer.name} is unavailable`, detail:`${selectedPeer.absent}. Refresh once it is reachable, or choose another machine.` }
    : null)
  let baseRows = $derived(board.rows)
  let configurationView = $derived(configurationFilterView(baseRows, { execution_shape: executionShape, assurance }))
  let executionDimension = $derived(configurationView.dimensions.find((dimension) => dimension.key === 'execution_shape'))
  let assuranceDimension = $derived(configurationView.dimensions.find((dimension) => dimension.key === 'assurance'))
  let executionOptions = $derived([{ value:'all', label:'All execution' }, ...(executionDimension?.options ?? [])])
  let assuranceOptions = $derived([{ value:'all', label:'All assurance' }, ...(assuranceDimension?.options ?? [])])
  let filtered = $derived(configurationView.rows)
  let paged = $derived(filtered.slice((page - 1) * pageSize, page * pageSize))

  $effect(() => { void `${query}|${state}|${assurance}|${executionShape}|${showArchived}|${machine}|${project}`; page = 1 })
  $effect(() => {
    if (!focus?.revision || !['all', 'open', 'finished', 'attention'].includes(focus.state)) return
    state = focus.state
    query = ''
    machine = 'all'
    project = 'all'
    assurance = 'all'
    executionShape = 'all'
    showArchived = false
    page = 1
  })
</script>

<section class="tasks-panel" id="task-board">
  <div class="status-tabs" role="group" aria-label="Task status">
    {#each [['all','All tasks'], ['open','Open'], ['finished','Finished'], ['attention','Needs attention']] as tab (tab[0])}
      <button type="button" class:active={state === tab[0]} class:has-attention={tab[0] === 'attention' && board.counts[tab[0]] > 0} onclick={() => state = tab[0]} aria-pressed={state === tab[0]}>
        {tab[1]} {#if !unread}<span title={tab[0] === 'open' ? 'journal open · liveness not measured' : undefined}>{board.counts[tab[0]]}</span>{/if}
      </button>
    {/each}
  </div>
  <div class="toolbar">
    {#if federated}<label class="select-label"><span>Machine</span><Dropdown bind:value={machine} options={machineOptions} ariaLabel="Machine" width="13rem" variant="compact" /></label>{/if}
    <label class="select-label"><span>Project</span><Dropdown bind:value={project} options={projectOptions} ariaLabel="Project" width="13rem" variant="compact" /></label>
    <label class="search"><span class="search-mark" aria-hidden="true"></span><input bind:value={query} placeholder="Search tasks, repositories, or run IDs" aria-label="Search tasks" /></label>
    {#if executionDimension}<label class="select-label"><span>Execution</span><Dropdown bind:value={executionShape} options={executionOptions} ariaLabel="Execution shape" width="9rem" variant="compact" /></label>{/if}
    {#if assuranceDimension}<label class="select-label"><span>Assurance</span><Dropdown bind:value={assurance} options={assuranceOptions} ariaLabel="Task assurance" width="10.5rem" variant="compact" /></label>{/if}
    <label class="archive"><input type="checkbox" bind:checked={showArchived} /><span>Show archived</span></label>
  </div>
  {#each remotes.filter((remote) => remote.readable === false) as remote (remote.name)}<p class="configuration-note" role="status">{remote.name} is unavailable: {remote.absent}</p>{/each}
  {#if configurationView.excluded.count}<p class="configuration-note" role="status">{configurationView.excluded.line}</p>{/if}

  <div class="table-wrap">
    <table>
      <caption>Run history · scroll horizontally for all columns on smaller screens</caption>
      <thead><tr><th>Task</th><th>Status</th><th>Run setup</th><th>Activity</th><th>Elapsed</th><th>Usage</th><th><span class="sr-only">Open</span></th></tr></thead>
      <tbody>
        {#each paged as run (run.adw_id)}
          {@const status = statusFor(run)}
          {@const ci = leanCiPresentation(run)}
          {@const ciNote = ci ? null : leanCiLabel(run.ci)}
          {@const tone = ci?.tone ?? status.tone}
          {@const prNumber = run.pr?.number}
          {@const prUrl = prNumber != null ? leanPullRequestUrl(run.pr) : null}
          {@const duration = durationCell(run)}
          {@const tokens = tokenCell(run)}
          {@const executionCell = configurationDimensionCell(run, 'execution_shape')}
          {@const assuranceCell = configurationDimensionCell(run, 'assurance')}
          {@const activity = leanActivityLine(run, readAt(run))}
          <tr class={ci?.tone} class:running={run.running === true}>
            <td class="task-cell" data-project={run.project_colour ?? 'grey'}><button type="button" class="task-link" onclick={(event) => { event.stopPropagation(); onopen(run) }}><strong>{leanTitle(run)}</strong><span>{run.issue_number ? `#${run.issue_number} · ` : ''}{run.goal || 'lane name not recorded'}</span></button><span class="project" title={run.project_slug ?? undefined}>{run.project_name ?? 'Project not recorded'}</span>{#if federated}<MachineBadge machine={run.machine} />{/if}</td>
            <td class="status-cell">
              <span class={`status ${tone}`} class:ci-status={ci != null}>
                <span class="status-dot" aria-hidden="true"></span>
                <span>{#if ci?.failed?.name && ci.failed.href}CI failed: <a href={ci.failed.href} target="_blank" rel="noreferrer">{ci.failed.name}</a>{:else}{ci?.headline ?? ci?.label ?? status.word}{/if}</span>
              </span>
              {#if ci?.detail}<small class="ci-state">{ci.detail}</small>{/if}
              {#if ci?.failed && !ci.failed.href}<small>Check link not recorded</small>{/if}
              {#if ciNote}<small class="ci-state">{ciNote}</small>{/if}
              {#if run.warning}<small>{run.warning}</small>{/if}
              {#if prNumber != null}<small>{#if prUrl}<a href={prUrl} target="_blank" rel="noreferrer">PR #{prNumber}</a>{:else}PR link not recorded{/if}</small>{/if}
              {#if needsAttention(status.key)}<details class="row-reason"><summary>Why review?</summary><p>{status.why || (status.key === 'ready' ? 'The run is ready for an operator decision: accept, return or abandon with crew finish.' : 'Open the run to inspect its last recorded outcome and evidence.')}</p></details>{/if}
            </td>
            <td class="run-setup"><div><strong class:missing={assuranceCell.dashed} class:dashed={assuranceCell.dashed}>{assuranceCell.text}</strong></div><small title={`${assuranceCell.summary ?? ''} ${executionCell.summary ?? ''}`}><span class:dashed={executionCell.dashed}>{executionCell.text}</span></small></td>
            <td class="execution">{#if run.journal_error}<strong>Not measured</strong><small title={run.journal_error}>{run.journal_error}</small>{:else}<strong>{activity ?? (leanLatestStage(run) ? leanLabel(leanLatestStage(run)) : 'Not started')}</strong><small>{run.phases?.length || 0} recorded phases</small>{/if}</td>
            <td class="time"><strong>{run.running === true ? (duration.dashed ? duration.text : `running for ${duration.text}`) : duration.dashed ? '—' : duration.text}</strong>{#if run.running !== true || !duration.dashed}<small>{formatDate(run.started_at)}</small>{/if}{#if run.running !== true && duration.dashed}<small>{duration.text}</small>{/if}</td>
            <td class="usage"><strong>{tokens.dashed ? '—' : shortNumber(tokens.value)}</strong><small title={tokens.dashed ? tokens.title : (tokens.cacheRate == null ? tokens.cachePending : 'Cache reads ÷ input, cache writes, and cache reads')}>{tokens.dashed ? tokens.text : tokens.cacheRate == null ? 'Cache hit not measured' : cacheRate(tokens.cacheRate)}</small>{#if tokens.turns}<small>{tokens.turns}</small>{/if}{#if tokens.subagents}<small>{tokens.subagents}</small>{/if}{#if tokens.advisor}<small>{tokens.advisor}</small>{/if}</td>
            <td><button class="open" type="button" aria-label={`Open ${run.goal || 'task'}`} onclick={(event) => { event.stopPropagation(); onopen(run) }}>→</button></td>
          </tr>
        {:else}
          <tr><td colspan="7" class="empty"><strong>{unread?.title ?? 'No tasks match this view.'}</strong><span>{unread?.detail ?? `Try another status, ${federated ? 'machine, ' : ''}project, assurance preset, or search term.`}</span>{#if !unread && federated && board.partial && machine === 'all'}<span>Some machines are not read, so their tasks are not listed.</span>{/if}</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if !unread}<Pagination bind:page bind:pageSize total={filtered.length} label="tasks" />{/if}
</section>

<style>
.row-reason { font-size:.75rem; max-width:20rem; }.row-reason summary { cursor:pointer; color:var(--muted); }.row-reason p { white-space:normal; line-height:1.5; min-width:10rem; }
caption { text-align:start; color:var(--muted); padding:.65rem .85rem; font-size:.75rem; }
.execution strong { display:block; max-width:16rem; font-size:.8rem; font-weight:500; }
.task-cell { min-width:15rem; border-inline-start:4px solid var(--project); }
.project { display:block; color:var(--project); font-size:.72rem; font-weight:650; margin-top:.25rem; overflow-wrap:anywhere; }
.tasks-panel { position:relative; overflow:hidden; background:color-mix(in srgb,var(--panel) 94%,transparent); border:1px solid var(--line); border-radius:var(--radius-lg); box-shadow:var(--shadow); }
.status-tabs { display:flex; gap:.3rem; padding:.65rem .75rem 0; flex-wrap:wrap; border-bottom:1px solid var(--line); scrollbar-width:none; -ms-overflow-style:none; }
.status-tabs::-webkit-scrollbar { display:none; width:0; height:0; }
.status-tabs button { position:relative; border:0; border-radius:var(--radius-sm) var(--radius-sm) 0 0; background:transparent; color:var(--muted); padding:.65rem .75rem .75rem; white-space:nowrap; cursor:pointer; }
.status-tabs button::after { content:''; position:absolute; height:2px; left:.6rem; right:.6rem; bottom:-1px; background:transparent; }
.status-tabs button.active { color:inherit; }.status-tabs button.active::after { background:var(--accent); }
.status-tabs button span { margin-left:.35rem; color:var(--muted); font-size:.75rem; }
.toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:.7rem; padding:.85rem; background:color-mix(in srgb,var(--panel-raised) 65%,transparent); border-bottom:1px solid var(--line); }
.configuration-note { margin:0; padding:.55rem .85rem; border-bottom:1px solid var(--line); color:var(--muted); font-size:.72rem; }
.search { position:relative; flex:1; min-width:14rem; }.search input { width:100%; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--bg); padding:.55rem .75rem .55rem 2.15rem; }
.search-mark { position:absolute; left:.8rem; top:50%; width:.72rem; height:.72rem; border:1.5px solid var(--muted); border-radius:50%; transform:translateY(-60%); pointer-events:none; }
.search-mark::after { content:''; position:absolute; width:.38rem; height:1.5px; background:var(--muted); right:-.28rem; bottom:-.16rem; transform:rotate(45deg); }
.select-label { display:flex; align-items:center; gap:.45rem; color:var(--muted); font-size:.78rem; }
.archive { display:flex; align-items:center; gap:.4rem; color:var(--muted); font-size:.78rem; white-space:nowrap; }.archive input { min-height:auto; accent-color:var(--accent); }
.table-wrap { overflow:auto; } table { width:100%; min-width:940px; border-collapse:collapse; }
th { padding:.65rem .85rem; color:var(--muted); font-size:.67rem; letter-spacing:.11em; text-transform:uppercase; text-align:left; font-weight:700; }
td { padding:.8rem .85rem; border-top:1px solid color-mix(in srgb,var(--line) 78%,transparent); vertical-align:middle; }
tbody tr { transition:background .15s ease; } tbody tr:hover { background:var(--accent-soft); } tbody tr.running .status-cell { box-shadow:inset 2px 0 var(--row-marker, var(--status-running)); }
tbody tr.running.waiting { --row-marker:var(--status-waiting); }
tbody tr.running.fail { --row-marker:var(--status-fail); }
tbody tr.running.ok { --row-marker:var(--status-ok); }
.task-link { display:grid; gap:.2rem; border:0; background:transparent; text-align:left; cursor:pointer; padding:0; }.task-link strong { max-width:22rem; overflow-wrap:anywhere; white-space:normal; font-size:.88rem; }
.task-link span, small { display:block; color:var(--muted); font-size:.71rem; margin-top:.25rem; white-space:nowrap; }.task-link span { max-width:22rem; overflow-wrap:anywhere; white-space:normal; }.ci-state { max-width:16rem; white-space:normal; }
.status { display:inline-flex; align-items:center; gap:.4rem; font-size:.8rem; white-space:nowrap; }.status-dot { width:.45rem; height:.45rem; border-radius:50%; background:currentColor; box-shadow:0 0 0 3px color-mix(in srgb,currentColor 12%,transparent); }
.status.ok { color:var(--status-ok); }.status.fail { color:var(--status-fail); }.status.aborted { color:var(--status-running); }.status.busy { color:var(--status-running); }.status.serious { color:var(--status-escalated); }.status.quiet { color:var(--muted); }
.status.waiting { color:var(--status-waiting); }
.status a { color:inherit; text-decoration:underline; }
small a { color:var(--accent); }
.ci-status { white-space:normal; }
.ci-status .status-dot { flex-shrink:0; }
.run-setup > div { display:flex; align-items:center; gap:.38rem; }.run-setup strong { font-size:.78rem; white-space:nowrap; }.run-setup strong.missing { color:var(--muted); }.run-setup small { max-width:13rem; white-space:normal; }.dashed { border-bottom:1px dashed currentColor; color:var(--muted); }



.time small { max-width:13rem; white-space:normal; }
.time strong, .usage strong { font-family:var(--mono); font-size:.82rem; font-weight:600; white-space:nowrap; }.open { width:2rem; min-height:2rem; border:1px solid var(--line); border-radius:50%; background:var(--panel-raised); cursor:pointer; }
tr:hover .open { border-color:var(--accent); color:var(--accent); }.empty { height:14rem; text-align:center; color:var(--muted); }.empty strong,.empty span { display:block; }.empty strong { margin-bottom:.35rem; }
.sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0,0,0,0); }
.status-tabs button.active { color:var(--accent); background:var(--accent-surface); font-weight:650; }.status-tabs button.active::after { height:3px; }.status-tabs button span { display:inline-block; padding:.15rem .4rem; border-radius:.35rem; background:var(--panel-raised); }.status-tabs button.has-attention span { background:var(--attention-surface); color:var(--status-escalated); font-weight:700; }
.status { border-radius:.4rem; padding:.3rem .5rem; background:color-mix(in srgb,currentColor 8%,var(--panel)); font-weight:600; }.status.quiet { background:var(--panel-raised); font-weight:500; }.status.fail { background:color-mix(in srgb,var(--status-fail) 3%,var(--panel)); }.status-dot { box-shadow:none; }.row-reason summary { color:var(--status-escalated); }
@media (max-width: 760px) { .toolbar { flex-wrap:wrap; } .search { flex-basis:100%; } .archive { margin-left:auto; } }
</style>
