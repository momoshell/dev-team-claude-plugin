<script>
  import { onMount, tick } from 'svelte'
  import { ListTodo, Bot, BookOpen, Workflow, RefreshCw } from 'lucide-svelte'
  import { summarizeBaseCi } from './lib/base-ci-summary.js'
  import { getBoardInbox, getHealth, getSessions } from './lib/api.js'
  import { sessionsFeedState } from './lib/activity.js'
  import { attentionBreakdown, leanStatus, taskBoard, leanTitle } from './lib/fleet.js'
  import { leanHttpUrl } from './lib/lean.js'
  import { leanTabState } from './lib/lean-now.js'
  import { createRefreshLoop, journalPulse } from './lib/live.js'
  import { formatHash, parseHash, subscribeHash } from './lib/route.js'
  import TaskList from './lib/TaskList.svelte'
  import AgentsPage from './lib/AgentsPage.svelte'
  import SkillsPage from './lib/SkillsPage.svelte'
  import LeanRunDetail from './lib/LeanRunDetail.svelte'
  import Dropdown from './lib/Dropdown.svelte'
  import MachineBadge from './lib/MachineBadge.svelte'

  const THEME_OPTIONS = [{ value:'ink', label:'Dark' }, { value:'paper', label:'Light' }, { value:'os', label:'System' }]

  let route = $state(parseHash(location.hash))
  let themeValue = 'os'
  try { themeValue = localStorage.getItem('dt-theme') || 'os' } catch {}
  let theme = $state(themeValue)
  let localRuns = $state([])
  // One entry per configured peer. `readable: null` is a peer still being read for the first time.
  // `readAt` is when its reply arrived, so its rows are aged from then, not from the earlier local read.
  let remoteFeeds = $state([])
  let runs = $derived(remoteFeeds.length ? [...localRuns, ...remoteFeeds.flatMap((feed) => feed.rows)] : localRuns)
  let feedDegraded = $state(false)
  let feedSources = $state(null)
  // One entry per machine, this one first: its waiting sessions, suggested checks and what was unread.
  // `null` is an inbox still being read for the first time, not an empty one.
  let inbox = $state(null)
  let inboxShown = $derived(inbox?.some(({ sessions, checks, problems }) => sessions.length || checks.length || problems.length))
  let inboxReading = false
  let inboxAgain = false
  const inboxAbort = new AbortController()
  let error = $state('')
  let staleServer = $state(false)
  let taskFocus = $state(null)
  let refreshGeneration = 0
  let refreshInFlight = false
  let refreshing = $state(false)
  let lastRead = $state(null)
  let autoRefresh = $state(true)
  let refreshLoop
  let unmounted = false
  // Peers with a read outstanding, mapped to whether another was asked for meanwhile.
  const peerReads = new Map()
  // Moved on when a peer's binary goes: a read asked before then no longer describes it.
  const peerOutages = new Map()

  let runIndex = $derived(new Map(runs.map((run) => [run.adw_id, run])))
  let selectedRun = $derived(route.view === 'run' ? runIndex.get(route.adw_id) : null)
  let routePeer = $derived(route.view === 'run' ? remoteFeeds.find((feed) => route.adw_id.startsWith(`${feed.name}~`)) : null)
  let attentionRows = $derived(taskBoard(runs, { state: 'attention' }).rows.map((run) => ({ run, status: leanStatus(run) })))
  let attentionSummary = $derived(attentionBreakdown(attentionRows))
  // Equal lane names on two machines are two lanes, and the summary tells lanes apart by name.
  let baseCi = $derived(summarizeBaseCi(runs.filter((run) => run.archived !== true).map((run) => run.machine ? { ...run, task_slug: `${run.task_slug} on ${run.machine}` } : run)))
  let pageTitle = $derived(selectedRun?.source === 'lean' ? `${leanTabState(selectedRun)} · ${leanTitle(selectedRun)}` : route.view === 'agents' ? 'Agents · Factory' : route.view === 'skills' ? 'Skills · Factory' : 'Tasks · Factory')

  $effect(() => subscribeHash((next) => route = next))
  $effect(() => {
    if (typeof document === 'undefined') return
    if (theme === 'ink' || theme === 'paper') document.documentElement.dataset.theme = theme
    else delete document.documentElement.dataset.theme
    try { localStorage.setItem('dt-theme', theme) } catch {}
  })

  const sourceLine = (sources) => ['lean'].map((name) => `Lean ${sources[name].readable ? 'readable' : `unavailable${sources[name].absent ? ` — ${sources[name].absent}` : ''}`}`).join(' · ')

  // Peer reads run outside the local refresh, so a slow peer never holds local lanes back.
  async function readPeer(name) {
    if (peerReads.has(name)) { peerReads.set(name, true); return }
    peerReads.set(name, false)
    const outages = peerOutages.get(name)
    let feed
    try {
      const result = await getSessions({ machine: name }, { signal: AbortSignal.timeout(15000) })
      const peer = result?.remotes?.[0]
      const readable = peer?.readable === true
      feed = { name, readable, absent: readable ? null : peer?.absent ?? 'no lane list in the reply', rows: readable ? result.runs : [] }
    } catch (err) { feed = { name, readable: false, absent: err.message || 'session request failed', rows: [] } }
    if (unmounted) return
    if (outages === peerOutages.get(name)) {
      remoteFeeds = remoteFeeds.map((current) => current.name === name ? { ...feed, readAt: Date.now() } : current)
      if (selectedRun?.machine === name) journalPulse.pulse()
    }
    const again = peerReads.get(name)
    peerReads.delete(name)
    if (again) void readPeer(name)
  }

  // Read beside the lanes, so a slow machine or `claude` never holds them back. One read at a time; a
  // request made meanwhile reads once more.
  async function readInbox() {
    if (inboxReading) { inboxAgain = true; return }
    inboxReading = true
    let machines
    try {
      // Longer than the server's own deadlines for a peer and the binary together.
      machines = (await getBoardInbox({ signal: AbortSignal.any([inboxAbort.signal, AbortSignal.timeout(30000)]) })).machines
    } catch (err) { machines = [{ name: '.local', sessions: [], checks: [], problems: [{ source: 'inbox', project: null, reason: err.message || 'inbox request failed' }] }] }
    if (unmounted) return
    inbox = machines
    inboxReading = false
    if (inboxAgain) { inboxAgain = false; void readInbox() }
  }

  // The same for a peer's binary, and only its rows.
  function losePeer(name, reason) {
    peerOutages.set(name, (peerOutages.get(name) ?? 0) + 1)
    remoteFeeds = remoteFeeds.map((feed) => feed.name === name ? { name, readable: false, absent: `crew binary unavailable: ${reason}`, rows: [] } : feed)
  }

  // With the server's crew binary gone, earlier local rows are no longer live: drop them and any reply on
  // its way. Peers' rows are theirs and stay.
  function loseLocal(reason) {
    refreshGeneration += 1
    refreshing = false
    localRuns = []
    feedDegraded = true
    feedSources = null
    error = reason
  }

  function knowPeers(remotes) {
    const configured = Array.isArray(remotes) ? remotes : []
    remoteFeeds = configured.map(({ name }) => remoteFeeds.find((feed) => feed.name === name) ?? { name, readable: null, absent: null, rows: [] })
  }

  async function refresh() {
    if (refreshInFlight) return
    refreshInFlight = true
    const generation = ++refreshGeneration
    refreshing = true
    void readInbox()
    const options = { signal: AbortSignal.timeout(15000) }
    const health = getHealth(options).catch(() => null).then((result) => {
      if (generation !== refreshGeneration) return
      const { loaded_commit, current_commit } = result ?? {}
      staleServer = Boolean(loaded_commit && current_commit && loaded_commit !== current_commit)
    })
    try {
      const result = await getSessions({}, { ...options, headers: { 'x-devteam-viz-local-only': '1' } })
      knowPeers(result?.remotes)
      if (generation !== refreshGeneration) return
      localRuns = Array.isArray(result?.runs) ? result.runs : []
      const nextFeed = sessionsFeedState(result)
      feedDegraded = nextFeed.degraded
      feedSources = nextFeed.sources
      lastRead = Date.now()
      error = ''
      if (!selectedRun?.machine) journalPulse.pulse()
    } catch (err) {
      // An outage still names the peers, also when the stream told of it first: a page opened during one shows them.
      if (err.data?.remotes) knowPeers(err.data.remotes)
      if (generation === refreshGeneration) {
        error = err.message || 'session request failed'
        if (error.startsWith('crew binary unavailable')) localRuns = []
        feedDegraded = true
        feedSources = null
      }
    } finally {
      // A peer's rows come from its own request: read the known peers whether or not the local read worked.
      for (const { name } of remoteFeeds) void readPeer(name)
      await health
      refreshInFlight = false
      if (generation === refreshGeneration) refreshing = false
    }
  }

  onMount(() => {
    refreshLoop = createRefreshLoop(refresh, { delay:30000, visible:() => !document.hidden })
    void refreshLoop.refresh()
    const stream = typeof EventSource === 'function' ? new EventSource('/api/stream') : null
    let queued = false
    if (stream) stream.onmessage = (message) => {
      // An outage is shown even with automatic reads paused.
      let event = null
      try { event = JSON.parse(message.data) } catch {}
      // A binary lost, or a peer's back, changes what the inbox can read, paused or not.
      if (event?.type === 'outage' || (event?.type === 'recovered' && event.machine)) void readInbox()
      if (event?.type === 'outage') {
        if (event.machine) losePeer(event.machine, event.reason)
        else loseLocal(`crew binary unavailable: ${event.reason}`)
        return
      }
      // A peer that is back is read again, paused or not.
      if (event?.type === 'recovered' && event.machine) { void readPeer(event.machine); return }
      // A board an outage emptied is read again once the binary is back, paused or not.
      const recovery = event?.type === 'recovered' && error.startsWith('crew binary unavailable')
      if (!(autoRefresh || recovery) || queued) return
      if (!refreshInFlight) { void refreshLoop.refresh(); return }
      // An append during a read may have landed after the server read the journal.
      queued = true
      void refreshLoop.refresh().then(() => {
        queued = false
        if (autoRefresh || error.startsWith('crew binary unavailable')) void refreshLoop.refresh()
      })
    }
    return () => { unmounted = true; refreshGeneration += 1; inboxAbort.abort(); stream?.close(); refreshLoop.stop() }
  })

  function navigate(next) { location.hash = formatHash(next) }
  function openRun(run) { navigate({ view: 'run', adw_id: run.adw_id }) }
  function backToTasks() { navigate({ view: 'fleet' }) }
  async function focusActivity() {
    taskFocus = { state: 'attention', revision: Date.now() }
    if (route.view !== 'fleet') navigate({ view: 'fleet' })
    await tick()
    requestAnimationFrame(() => document.getElementById('task-board')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block:'start' }))
  }
</script>

<svelte:head><title>{pageTitle}</title><meta name="description" content="Factory task execution, lean lanes, agents and skills." /></svelte:head>

<a class="skip-link" href="#main-content" onclick={(event) => { event.preventDefault(); document.getElementById('main-content')?.focus() }}>Skip to content</a>
<aside class="sidebar" class:lane-nav={selectedRun?.source === 'lean'} aria-label="Factory navigation">
  <a class="brand" href="#/" aria-label="Factory tasks"><span class="brand-mark" aria-hidden="true"><Workflow size={23} /></span><strong>Factory</strong></a>
  <nav aria-label="Primary navigation">
    <span class="nav-label">Workspace</span>
    <button class:active={route.view === 'fleet' || route.view === 'run'} onclick={() => navigate({ view:'fleet' })}><ListTodo size={18} aria-hidden="true" />Tasks</button>
    <span class="nav-label">Configuration</span>
    <button class:active={route.view === 'agents'} onclick={() => navigate({ view:'agents' })}><Bot size={18} aria-hidden="true" />Agents</button>
    <button class:active={route.view === 'skills'} onclick={() => navigate({ view:'skills' })}><BookOpen size={18} aria-hidden="true" />Skills</button>
  </nav>
  <div class="sidebar-footer">
    <span class="connection" class:degraded={feedDegraded}>{feedDegraded ? 'Feed unavailable' : feedSources ? '' : 'Connecting to sources…'}{#if feedSources}{feedDegraded ? ' — ' : ''}{sourceLine(feedSources)}{/if}</span>
    <small>{lastRead ? `Read at ${new Date(lastRead).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' })}` : 'Waiting for the first reading'}</small>
    <button class="refresh" onclick={() => refreshLoop?.refresh()} disabled={refreshing}><RefreshCw size={15} aria-hidden="true" />{refreshing ? 'Refreshing…' : 'Refresh now'}</button>
    <label class="auto-refresh"><input type="checkbox" bind:checked={autoRefresh} onchange={(event) => refreshLoop?.setEnabled(event.currentTarget.checked)} />Auto-refresh</label>
    <small>{autoRefresh ? 'Live updates with a 30s fallback' : 'Automatic reads paused'}</small>
    <label class="theme"><span>Theme</span><Dropdown bind:value={theme} options={THEME_OPTIONS} ariaLabel="Theme" width="6rem" variant="compact" /></label>
  </div>
</aside>
<div class="workspace" id="main-content" tabindex="-1">
{#if staleServer}<p class="error-banner" role="status">Visualizer server is running older code; restart it</p>{/if}
{#if error}<p class="error-banner" role="alert">Could not refresh the lane list: {error}. Use Refresh to try again. {error.startsWith('crew binary unavailable') ? "This machine's lanes are not shown." : 'Existing rows may be out of date.'}</p>{/if}

{#if route.view === 'run'}
  {#if selectedRun?.source === 'lean'}
    <LeanRunDetail run={selectedRun} {runs} nowMs={routePeer?.readAt ?? lastRead} federated={remoteFeeds.length > 0} onback={backToTasks} />
  {:else if !lastRead && !error}
    <main class="page"><section class="empty-state" role="status"><h1>Loading task…</h1><p>Reading the lane journals.</p></section></main>
  {:else if routePeer?.readable === null}
    <main class="page"><section class="empty-state" role="status"><h1>Loading task…</h1><p>Reading lanes from {routePeer.name}.</p></section></main>
  {:else if routePeer?.readable === false}
    <main class="page"><section class="empty-state" role="status"><h1>{routePeer.name} is unavailable</h1><p>{routePeer.absent}. Refresh once it is reachable to check this task.</p><button onclick={backToTasks}>Return to tasks</button></section></main>
  {:else if !error && !routePeer && route.adw_id.includes('~')}
    <main class="page"><section class="empty-state"><h1>Machine not configured</h1><p>This server has no remote named {route.adw_id.split('~')[0]}, so that machine's lane journals were not checked. Add it to DEVTEAM_VIZ_REMOTES, or open a task from the list.</p><button onclick={backToTasks}>Return to tasks</button></section></main>
  {:else if !routePeer && (error || feedDegraded)}
    <main class="page"><section class="empty-state"><h1>Task records unavailable</h1><p>Refresh the lane list before checking whether this task exists.</p></section></main>
  {:else}
    <main class="page"><section class="empty-state"><span>404</span><h1>Task not found</h1><p>No lane journal holds this run, or the URL is incomplete.</p><button onclick={backToTasks}>Return to tasks</button></section></main>
  {/if}
{:else if route.view === 'agents'}
  <main class="page">
    <div class="page-heading"><div><p class="eyebrow">Seat composition</p><h1>Agents</h1><p>Create reusable agents, edit their instructions, or start from one already on your system.</p></div></div>
    <AgentsPage />
  </main>
{:else if route.view === 'skills'}
  <main class="page">
    <div class="page-heading"><div><p class="eyebrow">Skill library</p><h1>Skills</h1><p>Create reusable skills, edit instructions and choose when Crew uses them.</p></div></div>
    <SkillsPage />
  </main>
{:else}
  <main class="page">
    <div class="page-heading task-heading"><div><p class="eyebrow">Work history</p><h1>Tasks</h1><p>Find a run, understand its outcome, and inspect the evidence.</p></div><span class="updated">{autoRefresh ? 'Automatic updates enabled' : 'Automatic updates paused'}</span></div>
    {#if baseCi.bases.length || baseCi.stops.length}
      <section class="base-ci" aria-labelledby="base-ci-heading">
        <h2 id="base-ci-heading">Base CI</h2>
        <ul>
          {#each baseCi.bases as { key, repository, branch, state, reason, sha, lane, recorded_at } (key)}
            <li>{repository ?? 'Repository not recorded'} {branch ?? 'Branch not recorded'}: <strong>{state ?? 'unmeasured'}</strong>{reason ? ` (${reason})` : ''}
              {sha?.slice(0, 8) ?? 'SHA not recorded'} (recorded by {lane} at {#if recorded_at}<time datetime={recorded_at}>{recorded_at}</time>{:else}time not recorded{/if})</li>
          {/each}
          {#each baseCi.stops as { link, count } (link)}
            <li>ci-base-red: {count} {count === 1 ? 'lane' : 'lanes'} stopped · <a href={leanHttpUrl(link)}>{link}</a></li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if attentionRows.length}
      <div class="attention-notice"><div><strong>{attentionSummary.total} runs to review</strong><p>{attentionSummary.text} · unarchived history</p></div><button onclick={focusActivity}>Review tasks →</button></div>
    {/if}
    {#if !inbox}
      <p role="status">Reading the inbox…</p>
    {:else if inboxShown}
      <section class="inbox" aria-labelledby="inbox-heading">
        <h2 id="inbox-heading">Inbox</h2>
        <ul>
          {#each inbox as { name, sessions, checks, problems }}
            {#snippet machine()}{#if inbox.length > 1}<MachineBadge machine={name === '.local' ? null : name} />{/if}{/snippet}
            {#each sessions as { id, what, state, need }}
              <li>{@render machine()} <strong>{what}</strong> · {state}{need ? ` · ${need}` : ''} · id {id}</li>
            {/each}
            {#each checks as { what, failed, time, command, on, accept }}
              <li>{@render machine()} <strong>{what}</strong> · {failed} · {time} · {command}<br />{on}: <code>{accept}</code></li>
            {/each}
            {#each problems as { source, project, reason }}
              <li class="unread">{@render machine()} Unread: {source}{project ? ` ${project}` : ''}: {reason}</li>
            {/each}
          {/each}
        </ul>
      </section>
    {/if}
    {#if !lastRead && !error}<p role="status">Loading task history…</p>{:else}<TaskList {runs} remotes={remoteFeeds} localCount={feedSources?.lean.runs ?? null} nowMs={lastRead} onopen={openRun} focus={taskFocus} />{/if}
  </main>
{/if}

</div>

<style>
.auto-refresh { display:flex; align-items:center; gap:.5rem; color:var(--muted); font-size:.75rem; }.auto-refresh input { margin:0; min-height:0; }
.sidebar { position:fixed; inset:0 auto 0 0; width:13.5rem; display:flex; flex-direction:column; gap:1.75rem; padding:1.6rem 1rem; background:var(--panel); border-right:1px solid var(--line); z-index:20; overflow-y:auto; }
.brand { display:flex; align-items:center; gap:.65rem; color:inherit; text-decoration:none; padding:.25rem .6rem; }.brand strong { font-size:1.1rem; font-weight:600; }.brand-mark { display:flex; }
nav { display:flex; flex-direction:column; gap:.25rem; }.nav-label { font-size:.7rem; color:var(--muted); padding:0 .7rem .6rem; }.nav-label:not(:first-child) { margin-top:1.5rem; } nav button { display:flex; align-items:center; gap:.7rem; border:0; border-radius:var(--radius-sm); padding:.65rem .7rem; background:transparent; color:var(--muted); cursor:pointer; text-align:start; font-size:.85rem; }nav button.active { color:var(--accent); background:var(--accent-surface); box-shadow:inset 3px 0 var(--accent); font-weight:650; }
.sidebar-footer { margin-top:auto; display:grid; gap:.65rem; padding:.6rem; }.sidebar-footer small { color:var(--muted); font-size:.7rem; }.connection { font-size:.75rem; }.connection.degraded { color:var(--status-fail); }.theme { display:flex; align-items:center; justify-content:space-between; gap:.5rem; font-size:.75rem; color:var(--muted); }.refresh { display:flex; align-items:center; gap:.5rem; border:1px solid var(--line); border-radius:var(--radius-sm); padding:.4rem .65rem; background:var(--panel); cursor:pointer; font-size:.75rem; }.refresh:disabled { opacity:.6; cursor:wait; }
.workspace { margin-inline-start:13.5rem; min-width:0; }.page { width:min(1440px,100%); margin:auto; padding:2.5rem clamp(1rem,3vw,3rem) 4rem; }.page-heading { display:flex; align-items:end; justify-content:space-between; gap:1rem; margin-bottom:2rem; }.page-heading h1 { margin:.2rem 0 .5rem; font-size:1.65rem; font-weight:600; letter-spacing:-.03em; }.page-heading p { margin:0; color:var(--muted); font-size:.85rem; line-height:1.5; max-width:65ch; }.page-heading .eyebrow { display:none; }.updated { font-size:.7rem; color:var(--muted); }
.base-ci,.inbox { margin-bottom:1.25rem; font-size:.85rem; overflow-wrap:anywhere; }.base-ci h2,.inbox h2 { font-size:1rem; }.base-ci ul,.inbox ul { margin:.5rem 0 0; padding-inline-start:1.3rem; }.inbox li + li { margin-top:.4rem; }.inbox .unread { color:var(--status-fail); }
.attention-notice { display:flex; align-items:center; justify-content:space-between; gap:1rem; flex-wrap:wrap; padding:1rem 1.2rem; margin-bottom:1.25rem; border:1px solid var(--line); border-radius:var(--radius); background:var(--panel); }.attention-notice strong { font-size:.85rem; font-weight:500; }.attention-notice p { margin:.35rem 0 0; color:var(--muted); font-size:.75rem; }.attention-notice button { border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--panel); padding:.4rem .65rem; font-size:.8rem; cursor:pointer; }
.error-banner { margin:1rem; border:1px solid var(--status-fail); color:var(--status-fail); border-radius:var(--radius); padding:1rem; font-size:.85rem; overflow-wrap:anywhere; }.empty-state { margin:4rem auto; max-width:34rem; text-align:center; }.empty-state p { color:var(--muted); }.empty-state button { padding:.5rem .8rem; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--panel); cursor:pointer; }
.skip-link { position:fixed; inset-block-start:.5rem; inset-inline-start:.5rem; z-index:100; padding:.6rem; background:var(--panel); color:var(--text); transform:translateY(-200%); }.skip-link:focus { transform:none; }
.brand-mark { color:var(--accent); }.attention-notice { border-color:color-mix(in srgb,var(--status-escalated) 30%,var(--line)); border-inline-start:4px solid var(--status-escalated); background:var(--attention-surface); }.attention-notice strong { color:var(--status-escalated); font-size:1rem; font-weight:650; }.attention-notice button { background:var(--accent-solid); border-color:var(--accent-solid); color:var(--on-accent); font-weight:650; }
@media (hover:hover) { nav button:hover,.refresh:hover { background:var(--panel-raised); color:var(--text); } }
@media (max-width:760px) { .sidebar { position:relative; width:100%; padding:1rem; gap:1rem; border-right:0; border-bottom:1px solid var(--line); overflow:visible; }nav { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:.3rem; }.nav-label { display:none; }nav button { padding:.55rem .3rem; justify-content:center; font-size:.75rem; gap:.35rem; }.sidebar-footer { grid-template-columns:1fr auto; align-items:center; margin:0; padding:0; }.sidebar-footer small { display:none; }.theme { grid-column:1/-1; justify-content:start; }.workspace { margin:0; }.page { padding:1.5rem 1rem 3rem; }.updated { display:none; } }
@media (max-width:420px) { nav { grid-template-columns:repeat(2,minmax(0,1fr)); }nav button { justify-content:start; padding:.5rem; }.page-heading { flex-wrap:wrap; } }
@media (width < 680px) {
  .lane-nav { gap:.5rem; padding:.5rem 1rem; }
  .lane-nav nav { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .lane-nav nav button { justify-content:center; padding:.35rem .15rem; }
  .lane-nav .sidebar-footer { gap:.35rem .5rem; }
  .lane-nav .theme { grid-column:auto; justify-content:end; }
}
</style>
