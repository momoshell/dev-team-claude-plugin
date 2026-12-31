# ADR-054 — Each tier runs its own loop, and every stage earns its place

**Status:** *proposed* 2026-11-01, operator direction ("each lane type should have its loop"); §2–§4 amended by ADR-055; checkout suite coordination amendment 2026-11-18 (#2457), amended 2026-11-21 for suite slots (#2534); §2 pending build-suite cancellation amendment 2026-11-18 (#2459); §1 host-sleep re-run amendment 2026-11-19 (#2493); §1 fast-check amendment 2026-11-20 (#2509); §1 environment-signature re-run amendment 2026-11-20 (#2520); §1 sleep re-run threshold amendment 2026-11-23 (#2543) · **Owner:** operator ·
**Relates to:** ADR-052 (§6 the loop), ADR-053 (build first, prove after), ADR-038 (the judge floor forces proof),
ADR-051 (finish shape)

Today every lane runs the same loop whatever its tier; the tier only changes which models sit in the seats and their
effort. This record gives each tier its own loop and states the rule a stage must meet to be in one.

## Why (measured 2026-11-01)

An audit of 95 archived lean lanes (`~/crew-bench/loop-logic-audit-2026-11-01.md`; timings over the 44 lanes since
10-30 that carry timestamps) found stages that cost turns without changing outcomes:

- **The suite runs after review.** 36 of 116 suite runs were red, and each of 13 suite-repair turns then repeated the
  gate, the proof and the review.
- **The suite re-run after a red** left 16 of 17 lanes red: it changed no outcome.
- **The lead on the normal path.** 35 consults: 23 bounces, 8 escalations, 1 accept, 3 refused. It escalated 3 of 3
  builder escalations unchanged. After a builder `insufficient`, the next builder envelope was `done` in 2 of 14.
- **The rebase comes last.** In 12 of 69 lanes it moved HEAD, and the PR's measurement lines describe the tree before it.
- **Passing reviews drop their findings.** 22 of 87 passes carried findings (15 `should-fix`) that reached neither the
  builder nor the PR.
- **Planning is the largest share of wall time:** 185 of 471 stage minutes over the 44 timed lanes, against 131 for
  build and 111 for review. The blind score of a first plan does not sort lanes by outcome
  (`~/crew-bench/plan-review-vs-outcome-2026-11-01.md`).
- **Reviewers miss real bugs.** On 10 lanes whose built change carried a defect a later lane fixed
  (`~/crew-bench/defects-2026-11-01`), a `changes` verdict with a finding that names a defect file came back in 9 of
  30 live-reviewer runs and 14 of 30 at xhigh. That is an upper bound on catches, not a count of them: some of those
  findings name the defect's file but a different bug (b1433 at xhigh, run 2). On three lanes (b1402, b1441, b1452) no run of any reviewer,
  `sol-review` included, returned `changes` with a finding naming a defect file.

The tier mix is lopsided: of 97 archived lanes, 90 ran `build`, 6 `judge` and 1 `mechanical`. The build loop below
rests on that evidence; the mechanical and judge loops are design until their own lanes are measured.

## Decision

### 1. The rule

A stage is in a tier's loop only if it makes the change, proves something mechanically, or has a measured catch rate
worth its cost on that tier. A stage that fails the rule leaves the loop. No loop promises the best result; each keeps
every guarantee the loop can prove.

A fix turn is not a retry. After any fix turn the loop runs the proof, the suite and every review of that loop again on
the changed tree, within the role's round bound; a lane never publishes a tree that has not passed all of its tier's
checks.

A red suite or proof runs once more on the unchanged tree if the first attempt recorded a finite total
`sleep_credited_s` of at least 30 seconds. Smaller, absent or `null` credit and suite-lock wait credit do not qualify.
The journal records both attempts. A green re-run takes the normal green path; a second red stops the lane
with `red-after-sleep-rerun`, regardless of the second attempt's credit.

#### Amendment 2026-11-23: require at least 30 seconds of run sleep credit for a re-run (#2543)

In lane journals read on 2026-11-23 for lanes started since 2026-11-16, 93 of 99 suite or proof results with
`sleep_credited_s` recorded 5.0 to 5.2 seconds of credit. Seat teardown may explain the cluster, but no trace
confirmed it. The fixed 30-second threshold applies only to re-runs. Smaller credits are still journaled
and extend the check's time budget as before.

#### Amendment 2026-11-20: re-run a suite red on a declared environment signature (#2520)

On 2026-11-20, the-power lane `power-1910` waited 554 seconds for the suite lock.
Two `power-api` router tests then failed after 69 seconds with
`Database(PoolTimedOut)`, and the loop spent a suite-repair builder turn.
Lane `power-2086` recorded the same failure after 61 seconds.

Build, judge, mechanical and finish runs can opt in with `environmentSignatures`
in the external project record. Onboarding validates and keeps the list of non-blank
strings without hashing it. Start snapshots it for the lane and its finish
passes. An absent or empty list changes nothing.

A red suite with `exit-nonzero` gets one re-run on the unchanged tree if either
captured stream contains a literal signature. Host sleep takes precedence; the
rules never stack, and proof is unchanged. The journal records both attempts
and the triggering signature on the second check row. A green re-run continues
and the PR reports the re-run and its cause. If the second result is also an
`exit-nonzero` red and matches any declared signature, stop with
`red-after-environment-rerun`. Otherwise the second result follows its ordinary
path.

#### Amendment 2026-11-20: run cheap checks before proof (#2509)

Measured on 2026-11-20 across 57 the-power lanes started since 2026-11-18:
29 of 102 suite runs were red, with a median red run of 589 seconds. Of those
29 red runs, 15 failed on subsecond source scanners (13 `power-acceptance`,
2 `power-spawn`). Red suites triggered 27 of 75 repeat builder turns. In
`power-1907`, test 22 of 1,515 failed in 0.5 seconds; the lane learned of the
failure 14 minutes later and repeated proof, review and suite. Run the cheap
checks earlier so a failure need not wait for the suite.

Build, judge, mechanical and finish runs can opt in with `fastChecks` in
the external project record. The loop runs the commands in order after a builder turn,
the worktree path and symlink check, and any first-round base refresh. This
precedes proof, including lanes that require no proof tests. Unchanged-tree proof
re-runs do not repeat fast checks. An absent or empty
list leaves the loop unchanged. Commands split on whitespace without a
shell, receive `CREW_LANE` and run in the lane worktree without the suite lock.
`fastChecksTimeoutMs` sets the deadline per command, 120 seconds by default.
Onboarding validates and keeps both settings without hashing them; start
snapshots them for the lane and its finish passes. `builderChecks` remain
instructions for the builder, not commands the loop runs.

Each attempt journals the command, status, reason and elapsed seconds as a
`fast-check` check row. A green list continues to proof. The first nonzero exit
skips remaining commands, proof, review and suite on that tree. It returns one
must-fix item with bounded output and spends rounds like red proof. The first
timeout gets one retry. An exhausted timeout or other unmeasured result still
lets the next command run, without a repair finding. On republish it stops the
pass. Verification names unmeasured and unrun checks. Fast checks can return
work early, not pass a lane; the suite stays the initial gate. ADR-055's 2026-11-22 amendment adds
one publishing exception: a lock-file recheck runs fast checks after proof
before it can skip repeating the suite.

**Amendment (2026-12-04, #2659 decision 5; clarified 2026-12-12, #2723 and #2747):**
The immediate retry uses the same time budget as the first attempt. Remeasure
the tree before retrying or reusing a result. Reuse an exhausted timeout only
for the same command on the same known tree. A changed or unknown tree gets a
fresh attempt and, on timeout, one retry. Verification discloses a timeout only
when it is the command's latest result.

**Amendment (2026-12-12, #2602):** Before sending a measured fast-check failure
for repair, run the configured checks on the detached rebase target, after any
project `worktreeSetup` and without the lane's changes. Do this at most once
per target SHA. A measured base failure stops `base-red`
with `onto`, `command` and `outputTail`, without a seat turn. A green or
unmeasured base leaves the ordinary routing unchanged.

**Clarification (2026-12-12, #2778):** This comparison runs only before
publication. It does not run during post-push CI repair.

**Amendment (2026-12-12, #2722):** The [ADR-058 proof timeout retry](README.md)
is separate from fast checks and from the sleep re-run. Only an all-timeout
set of unproven rows gets one retry at a larger budget.

### 2. The loops

Every loop rebases onto `main` before the build, runs the proof (each named test red on the old source and green on
the build, with ADR-058's green-only exceptions; ADR-055 replaced ADR-053's acceptance-id proof and its kill-mutation), runs the suite (subject to §1's re-run exceptions), and puts a passing review's
`should-fix` findings into the PR body. The 2026-12-12 amendment to ADR-055
(#2740) adds `## Quality` for report-only items, separate from open points.

```
mechanical:  brief -> rebase -> build -> prove -> suite -> PR
build:       brief -> plan -> rebase -> build -> prove -> (suite || review) -> PR
judge:       brief -> plan -> rebase -> build -> prove -> suite -> (review || second review) -> PR   (lane suite mode)

repairable red check after applying §1's re-run rules -> one builder fix turn with every red result -> back to prove (bounded by rounds)
```

- **Mechanical** is for changes with no behaviour to judge: a rename, docs, a version bump, or a config value no code reads. A config value the loop or a seat reads
(a seat's `effort`, for example) changes behaviour and is not mechanical. The brief is
  the plan. The proof and the suite are the check; there is no review. A seat's `insufficient` or `escalate` stops the
  lane for the operator.
- **Build** runs the suite and the review side by side and hands the builder both results in one turn. A plan gap
  (a builder `insufficient` that names one) goes back to the planner once. A seat's own `escalate` goes to the operator
  without a lead round.
- **Judge** runs the suite first in ordinary `lane` rounds, so the reviews see a green suite, then the review and a
  second review by the tech-lead seat side by side. The default roster puts the tech-lead on a different model family
  from the reviewer; a roster override can change that. A lock-file-only
  publishing recheck skips the suite ([ADR-055 amendment](adr-055-planner-defines-the-work.md#amendment-2026-11-22-skip-the-suite-after-a-lock-file-only-publishing-rebase-2538)). With `suiteGate: ci` the reviews
  run after proof with no local suite (see the [CI gate amendment](#amendment-2026-11-23-let-required-pr-checks-gate-a-lane-2545)). Escalations go
  to the lead, then the tech-lead.

#### Amendment 2026-12-12: outward review before publication (#2779)

After ordinary review and applicable local checks pass, build and judge lanes
run one outward review, then check up to five non-doc items in fresh, uncounted
reviewer sessions (#2829). The initial builder batch contains open `should-fix`
findings, outward `docs` and confirmed repros with a `writer` citation. The
citation points to where production code writes the input or takes it in from
the environment (#2867).
[ADR-055's 2026-12-28 amendment](adr-055-planner-defines-the-work.md#amendment-2026-12-28-issue-2932-outward-items-go-to-the-builder)
replaces the check sessions and the five-item limit: every non-doc item goes to
the builder unchecked (#2932).
New `should-fix` findings can trigger up to two more batches of open review
`should-fix` findings (#2833). Rerun the admitted repros after the last fix
turn clears checks. A repro stays in task artifacts, not in the commit. The PR
lists outward results under `## Outward review`, including repros still open.
Ordinary unresolved findings and docs go under `## Open points`. Finish passes
follow the same rules before `finish-ready`. Mechanical lanes are unchanged.
Publishing rechecks and CI repairs retain the report without running the scan,
checks or fix turns again. See ADR-055 for the round and reporting rules.

#### Amendment 2026-11-18: cancel a discarded build suite (#2459)

In a non-finish build round, after all reviews return and the valid verdict is
`changes-needed`, cancel a suite that is still running. Before the next permitted
builder turn, prove the POSIX process group absent (only `ESRCH` counts) and its
pipes closed, using the runner's TERM/KILL cleanup. If that proof fails, retain
the ordinary wait/completion/deadline path; an unproven cancellation cannot
release a builder. Seat bounds and reserve reviews do not change.

A completed suite keeps its result, red or green. A passing review still waits
for the suite. A successful cancellation journals `status: 'cancelled'`, elapsed
`seconds` and available output, never a green or red result. The builder receives
the review findings without a fabricated suite-repair finding. Publication must
cite a later green suite, never the cancelled run.

Measured in the-power lanes since 2026-11-12, read 2026-11-18: 12 build rounds had
`changes-needed` beside a suite; they spent 140 suite minutes, including 91 minutes
after review ended. Of those 12 suites, 8 were green and 4 red. Cancelling can
defer red-suite diagnostics by one round; how many of those 4 red results added
information beyond review was not measured. Judge, mechanical and finish runs,
proof and setup commands are unchanged by this cancellation rule. The re-run
exceptions in §1 use the same cancellation signal for both suite attempts.

Clarification 2026-11-18 (prose-drift audit, #2467): Pending includes suites
queued for the checkout lock, not only running suites. `crew/loop.mjs` supplies
the abort signal; `acquireSuiteLock` in `crew/suite-lock.mjs` returns cancelled
before publishing ownership. `crew/checks.mjs` reports proven cleanup without
launching a suite process when cancelled before launch, so no process teardown
is needed. Running suites still require the proven group and pipe cleanup above.

### 3. Measurement before each loop is adopted

*Replaced 2026-11-02 by ADR-055's "Measurement before ratifying": every loop is measured on its first 10 lanes, and
the ADR-053 replay below no longer decides the build loop. The original text follows.*

- **Build** first, on the ADR-053 replay of the 14 code corpus lanes with two arms: today's loop and the build loop
  above, both with a planner (operator decision 2026-11-01: the build tier keeps its plan). The build loop is adopted if
  it is not worse on blind diff pass and on known-defect findings.
- **Mechanical** and **judge** after their first 10 lanes each, compared on rounds, wall time, suite repairs and defects
  found after merge against the build tier.
- **Every loop** reports per lane: total wall time, rounds, suite-repair turns, lead consults, and whether the PR's
  measurement lines describe the merged tree.

### 4. Choosing the tier

The brief's `tier` chooses the loop, and the `lane-brief` skill states when each applies. A change that touches the
loop's own enforcement or a decision record stays `judge` (ADR-052). A `mechanical` brief must name no behaviour change;
a lane that turns out to change behaviour is a wrong tier, and the operator restarts it as `build`.

## What this does not decide

- **The shapes.** `stepped` and `finish` keep their current paths; this record only changes `standard`.
- **Provider fallback.** A provider usage limit stopped every pi seat on 11-01; failing over to a declared fallback is a
  separate decision.
- **The reviewer's model and effort,** and which skills each seat holds.

If ratified, this supersedes ADR-052 §6 for the `standard` shape.

## Amendment 2026-11-18: checkout suite coordination (#2457)

Optional boolean `suiteLock: true` in the external project record queues the checkout's
project suites across lane processes and worktrees, with ownership in the
shared Git common directory. Separate checkouts remain independent. Absent or
false leaves suites unlocked; invalid values are refused. Start captures the
setting for the lane and its finish passes, including publishing-rebase suite
rechecks. Adding or removing it needs no re-onboarding and does not retrofit
already-started lanes.

Acquisition waits at most two hours, outside `suiteTimeoutMs`. The suite journal
result records measured `suite_lock_wait_s`. Exhaustion stops unmeasured with
`suite-lock-timeout` and `suite_lock_holder` diagnostics; I/O or resolution
failure stops `suite-lock-unavailable`. Ownership is reclaimed only on proven
death, never by age. Unreadable or uncertain holders stay unknown and
unreclaimed. A surviving suite process group prevents reclamation even after
its launcher dies. Proof, worktree setup, onboarding and builder checks remain
unlocked; lane concurrency does not change. Each suite attempt uses the same lock
setting. Sleep credited while waiting for the lock does not trigger §1's host-sleep re-run.

Suite, proof (base/build, setup and listing), `worktreeSetup` and `outwardWarmup`
commands receive `CREW_LANE`, the lane name, overriding any inherited value only
in the child environment. Scripts can name per-lane databases, ports or
containers instead of queueing. Onboarding has no lane name. Neither queueing
nor service naming selects affected packages; the project script owns that choice.

Two measured the-power suites ended 26 seconds apart with Postgres connection
errors on 2026-11-17. Overlap was measured, but it was not proven to be the
outage's cause. This amendment makes no claim that queueing alone would have
prevented it.

## Amendment 2026-11-21: project suite slots (#2534)

This extends the [checkout suite coordination amendment](#amendment-2026-11-18-checkout-suite-coordination-2457).
Optional `suiteSlots` in the external project record is an integer from 1 to 8 and
defaults to 1. Onboarding validates and retains it without hashing it. It has
no effect when the lock is off and is not a personal settings key. Start
snapshots the count for the lane, its planning resumes and its finish passes,
including publishing-rebase rechecks. A valid count edit affects only new lanes
and does not make finish acceptance stale.

With the lock on, a lane takes any free slot up to its count, without waiter
ordering. Slot 1 keeps the original `crew-suite-lock/` directory and epoch
format; slots 2 through 8 use numbered subdirectories. Older runners use only
slot 1 and still exclude new runners there. The largest participating count
bounds the number of locked suites running at once.

All slots share one two-hour sleep-credited acquisition budget, outside the
suite budget. The suite check result adds `suite_lock_slot` on acquisition or
`suite_lock_holders` on `suite-lock-timeout`, with the last observation for each
eligible slot. `suite_lock_holder` remains the slot 1 diagnostic. Recovery clears
all slots: ensure no suite in any worktree is running or waiting before removing
`<git-common-dir>/crew-suite-lock/`.

## Amendment 2026-11-23: let required PR checks gate a lane (#2545)

The operator approved an opt-in CI gate. Of the 149.6 lane-hours from start to
PR in 80 lanes (74 reached a PR), local suite runs took 50.1 hours and suite
lock waits took 39.6 hours, including publishing rechecks. On a project that
runs the same suite on every PR, the lane need not run it again.

The external project record can set `suiteGate` to `lane` (the default) or `ci`.
Personal `~/.crew/settings.json` can set only `suiteGate: "lane"`, overriding
any project setting. Start refuses other personal values before creating a
worktree. `ciTimeoutMs` is project-only, an integer from 1 to `2**31-1` ms
(default 3,600,000), validated in either mode. Neither field enters the
onboarding hash. Start snapshots the effective gate and budget; old specs
without a gate keep `lane`, and edits do not change resumes or finish passes.

`lane` retains the existing loop. `ci` omits the local suite, its lock,
cancellation, retries and repair. It retains fast checks, proof (including its
sleep retry) and review, with both judge reviews after proof. Publishing
rebases keep the two shortcuts and the applicable proof and review rechecks.
Commit and PR measurements state that no suite ran in the lane. Finish passes
stop at `finish-ready`; acceptance does not require a suite evidence row or
wait for CI.

After recording a loop-published PR, including on a planning resume, the loop
reads required checks every 30 seconds under the awake CI budget. Failed
reads retry. A nonempty report of only `pass` or `skipping` on the pushed head
is green if the PR is open or merged. A closed, unmerged PR stops as
`ci-unmeasured` with `pr-not-open` even if the checks pass. A merged PR
without a green report stops for the same reason. While the PR is open,
pending checks keep the loop waiting. With none pending, any `fail` is
`ci-red`; other buckets stop as `ci-unmeasured`. Ten awake minutes after push
or remote confirmation, an empty report with no checks reported so far stops as
`ci-no-required-checks`, or `ci-unmeasured` if the PR reports a conflict.
Without a decision by the deadline the stop is `ci-timeout`. Only `ci-red`
is measured red. One terminal CI check records the result, PR head, reported
checks, elapsed time and sleep credit. The notifier waits for the verdict.

A CI stop does not close the PR, and `crew finish` still refuses published
lanes. Fix the branch by hand, then close out after merge or discard after
closing the PR. The next amendment defines automatic repair before a stop.

## Amendment 2026-11-23: repair a red required check in the lane (#2546)

Of 80 lanes measured on 2026-11-23, 18 had a red suite that needed the builder.
Thirteen got a repair turn and five stopped with the same test red twice.
Five red suites went green on an unchanged rerun. CI-gated lanes keep a repair
turn without running the suite locally.

Only settled required failures measured on the confirmed pushed head qualify.
Read each failed check's Actions log with `gh run view --log-failed`, strip
terminal controls, and use the suite-repair bounds for feedback. An unreadable
log does not erase the check's name or link.

On a literal `environmentSignatures` match, rerun the matching runs' failed
jobs once per head. Give the new attempts a fresh awake timeout. The completed
attempt's job list can settle stale failed or cancelled required checks and
supply the recorded job ID and link, but only the required rollup can turn
green. A green wait records the signature; another signature red stops
`red-after-environment-rerun`.
Before seating a builder, compare each failed check with the newest completed
push run of its workflow on the base that was not cancelled; a failed run with
cancelled runs above it counts as missing evidence. If that run failed, stop unmeasured as
`ci-base-red` with both links when its log contains every extracted lane test
name, or when the lane log has no test names and the base has the same failed
job name. Missing or different evidence does not block repair.

The `ci-repair` stage gives the builder one must-fix item for the failed checks.
A non-done return stops. The loop repeats fast checks, proof against the original
proof base, and the tier's reviews, reusing passes on the same tree. The CI
repair and its review can run after ordinary round bounds are spent. After
checks pass, the loop pushes a new commit on the published head, without a
rebase, amend or force push. For a reviewed repair it updates and confirms the
same PR body with current open findings and cumulative quality before waiting
again. A reviewless mechanical repair leaves the body alone, except with the repository's pull request template form (see [`crew/README.md`](../../crew/README.md)). Two CI repair
turns are allowed per run; a third repairable red stops `ci-red`.

The journal separates waits, reruns and base comparisons in `ci` check rows.
`crew steps` counts waits as CI checks and repeat `ci-repair` builders as
`ci-red`. A terminal stop still leaves the PR open for manual recovery. Lane
mode and finish publication are unchanged.

**Amendment (2026-12-12, issues #2546 and #2750):** After a confirmed CI repair
push, an open PR can still report the parent head. Allow up to ten awake minutes
for it to catch up, without counting checks on the stale head. On the expected
head, a matching green report can pass after merge, but not after an unmerged
close. Otherwise a non-open PR stops `ci-unmeasured` with detail `pr-not-open`.

## Amendment 2026-12-12: cap active lanes per checkout (#2725 and #2738)

Optional `maxActiveLanes` in the external project record is a positive safe
integer. Start saves it for later finish decisions (ADR-057, issue #2821).
At capacity, `crew start` and a slot-taking `crew finish --return` refuse with
`max-active-lanes`. The count is shared across the checkout's worktrees. Active
runs use slots; a parked CI wait does not. Recording a `chain` decision for a
stopped overlap does not take a slot; returning to work does.

**Clarification (2026-12-12, #2778; decision in #2751):** `crew finish --rebase`
also refuses with `max-active-lanes` at capacity. It excludes the target lane
from the count.
