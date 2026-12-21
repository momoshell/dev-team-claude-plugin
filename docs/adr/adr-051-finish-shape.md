# ADR-051 — Escalated lanes are finished by a `finish` shape: the builder codes, Sol reviews, the operator decides

**Status:** *ratified* 2026-10-16, operator decision (see "Operator direction" and "Decided questions") · **Owner:** operator ·
**Relates to:** ADR-034 (the driver publishes), ADR-044 (declared topologies name hand-written executor
paths), ADR-045 (scope is context), ADR-050 (seat skills by role pack)

An escalated lane whose build is sound is today finished by hand: an operator session forks a Claude agent
that diagnoses, fixes, rebases, runs both suites, drives Sol reviews and opens the PR. The procedure is
`skills/crew-recovery/references/hand-finish.md`. This record moves the coding into a builder seat, keeps
Sol as the reviewer, keeps every mechanical step in the driver, and ends the run at a decision the operator
session makes.

Every repository `file:line` below was read at `39f56478`.

**Current-runtime note (2026-11-16, #2419):** The citations to `crew/crew.mjs`,
`crew/variants.mjs` and `skills/crew-recovery/references/hand-finish.md` belong to
the earlier runtime; those files no longer exist. The original decision and its
stage chain below are historical. The shipped command is `bin/crew.mjs`, with
finish decisions in `crew/finish.mjs` and execution in `crew/loop.mjs`; see the
[register entry](README.md) for the current sequence and operator surface.
Amendment 4 records the pre-build planning exception.

## What a hand-finish costs today (measured 2026-10-16)

b1214-providerstall escalated when the driver crashed at `review:r1` (`acp-session-busy`). Its hand-finish
fork ran 63 minutes and 79 tool calls on Opus, about 281k subagent tokens, and drove six Sol passes. Of the
work it did:

- **mechanical, already automated elsewhere in the driver:** rebase onto `origin/main`, the warm and cold
  suites, the gate re-run, anchor pin repair, the PR body with denominators;
- **coding:** fixes for three rounds of Sol findings, a fixture reshape the PR hook required, and tests the
  planner's gate had left unchecked;
- **judgment:** whether the lane was finishable at all, and what to state as residual.

Fourteen `*-build.patch` files sit under `~/.crew/batch-2026-10-1*` (2026-10-10 to 2026-10-16). Not every
saved patch was a hand-finish (b1212's was a partial build re-dispatched by adoption), so the hand-finish count
for the period is unmeasured. Hand-finish fork token totals before b1214 were not recorded.

## Decision

### 1. A `finish` execution shape

`crew/variants.mjs` gains a `finish` shape, a hand-written executor path in the sense of ADR-044:

`finish-triage` → `build` → `lane` → `gate` → `review` → `commit` → `rebase` → `suite` → `suite:cold` →
`decision`

- It runs **in the escalated lane's own worktree, on its uncommitted build,** under the same crew dir. It
  does not cut a new worktree or re-plan.
- **`finish-triage`** gives the builder the escalation (from the lane's `task.json`, including a driver crash
  that wrote no `escalate:*` stage), the lane's own accepted plan and gate, and any open review findings. The
  builder writes the smallest fix, with the same contract as the `repair` shape's triage
  (the `repair` entry of `EXECUTABLE_SHAPES` in `crew/variants.mjs`) but against the lane's build instead of CI output.
- **`gate`** re-runs the lane's already-proven gate. A gate check the finish run changes must be re-proven by
  mutation, as in any lane.
- **`review`** is Sol through the roster's reviewer seat, capped at three rounds; after the third, only a
  data-loss or false-clean finding blocks (the operator's review-pass rule of 2026-09-25).
- **`decision`** replaces `publish`. The run stops with the lane committed, rebased and suite-green, and
  writes a finish report (section 3). Nothing is pushed.

### 2. Seats

- **Builder: the roster's builder seat** (default model in `crew/agents/builder.md`; the lane's frozen roster can override it). It owns
  every code change in the run, including test reshapes and anchor edits it cannot leave to `--repair-all`.
- **Reviewer: the roster's reviewer seat** (default model in `crew/agents/reviewer.md`; the lane's frozen roster can override it). It reviews the whole lane diff
  against `origin/main`, not only the finish delta, because the lane never reached `review:pass`.
- **No planner.** A builder that names a plan gap during triage goes to the lead. A post-build finish on a judge lane also
  seats the tech-lead (see the clarification and amendment below). A finish that needs a plan is a re-dispatch (section 4).

**Clarification (2026-12-12, #2798):** A post-build finish pass runs the
tech-lead after the reviewer when the lane seats one, unless it reuses the
tech-lead's journaled pass on the same checked tree. The tech-lead does not
spend a finish review round.

**Amendment (2026-12-16, #2839):** This supersedes #2798's review ordering.
When a post-build `crew finish --return` seats both reviewers, it starts them
side by side on the same checked tree, before the finish suite in `lane` mode.
Each seat independently reuses its own pass on that tree. The next builder gets
both seats' available findings and omission notices together. A halt drains and
journals the sibling before stopping. Both must pass before the suite or
finish-ready. Only the reviewer spends a finish round; open-findings fix reviews
stay free.

### 3. The operator session decides

The run ends at `decision` with a finish report in the crew dir: the original escalation; the builder's
changes; every Sol verdict with its findings and dispositions; gate, mutation and suite results with
denominators; and the residuals the builder or Sol named. It is one fused record, so the deciding session
reads it instead of reconstructing it from the journal.

The operator session then runs exactly one of:

- `crew finish --task <lane> --accept [--notes <file>]` — the driver publishes (ADR-034's publish stage),
  folding the operator's notes into the PR body under their own heading. The notes are where the session adds
  what it learned during the task: premise corrections, cross-lane context, residuals the seats could not see.
- `crew finish --task <lane> --return <file>` — one more `build`→`decision` pass with the operator's guidance
  as the triage input, counted against the review cap.
- `crew finish --task <lane> --abandon` — the run ends; the lane is re-dispatched or closed by hand.

A decision is a journal row (`finish-decision`) with the choice and the notes' digest.

### 4. When `finish` refuses

`crew finish` refuses before any seat starts, with a closed reason, when:

- the lane has no build (`finish-no-build`): it died at plan, so there is nothing to finish;
- the escalation is a premise or plan escalation (`finish-premise`): `hand-finish.md` routes these to
  re-dispatch, and that call stays with the operator;
- the worktree is gone or dirty in a way the lane did not cause (`finish-worktree`).

## Rejected

- **A Claude fork with a `/finish` command.** It keeps all of the work, including the mechanical steps, on
  Opus tokens. It stays the fallback until this shape ships.
- **A one-shot pi builder told to follow `hand-finish.md`.** The builder would redo rebase, suites and PR
  composition the driver already automates, and nothing structured would come back for the decision.
- **Driver auto-publish after review.** The operator wants a session that holds cross-lane knowledge to
  decide, and a finish is by definition a lane that already escaped the normal acceptance path once.

## Prerequisite

The b1214 crash itself: `acp-session-busy` at a lead consult crashed the driver and wrote no `escalate:*`
stage. It is fixed in its own lane (b1219-acpbusy), not by `finish`.

## Lanes

1. **The shape and its stages:** the `finish` entry of `EXECUTABLE_SHAPES` in `crew/variants.mjs`, the executor path, `finish-triage`, the
   reuse of the lane's gate, and the review cap.
2. **The decision surface:** the finish report, `crew finish --accept | --return | --abandon`, the
   `finish-decision` row, and notes folded into the PR body.
3. **Refusals:** the three closed reasons of section 4, with tests from archived escalated lanes.

## Operator direction (2026-10-16)

Option C of three: the builder seat is responsible for everything coding-related, Sol reviews it, and the
orchestrating session decides, fusing what the models and the operator learned through the task, then
completes it.

## Decided questions (2026-10-16, operator delegated the picks)

1. **`--accept` publishes only.** It opens the PR; merging stays the operator's, as for every lane.
2. **The review cap is three rounds,** matching the hand-finish rule it replaces; after the third, only a
   data-loss or false-clean finding blocks.
3. **This repository first.** Lanes from other repositories (the-power) follow in a later wave, once `finish`
   has finished lanes here; their reviewer seats and suites differ and are not measured under this shape.

## Amendment 1 (2026-10-17)

The shipped heads supersede section 1:

- scope-gate kept (reviewed loop emits it unconditionally; feeds review brief via S.scopeChanged)
- gate-baseline dropped (a dirty-tree baseline measures nothing)
- suite:cold folds into suite (its head does)
- decision replaces publish (nothing pushed; the operator decides)

## Amendment 2 (2026-11-14)

The review after the run's one suite-repair turn and a moved-head recheck review do not count against the three-round finish review cap. Both run even when the cap is spent. If either returns `changes-needed` at the cap, the run stops `round-bound` with its findings. The journal marks these reviews `counted: false`; `reviewCount` and `reviewRounds` exclude them, while the finish report and commit body list every review. See issue #2374.

**Clarification (2026-11-16, #2419):** The suite-repair claim above applies only
when the pre-check fetch finds the base unchanged. A needed review after repair
is then uncounted and runs even at a spent cap; a passed identical tree can reuse
review instead. A pre-check base move requires a fresh, counted review and can
stop `round-bound` before review at a spent cap (ADR-055 §6, #2403). The post-suite
moved-head recheck review remains uncounted, including at a spent cap. Uncounted
reviews are marked `counted: false` and excluded from `reviewCount` and
`reviewRounds`.

**Current-runtime note (2026-11-17, #2435):** The #2433 amendment in
[ADR-055 §6](adr-055-planner-defines-the-work.md#6-the-loops) limits pre-check
refresh to the first check round of each run or finish pass. Later suite repairs
do not fetch or move the base before checks, so a needed finish suite-repair review
is uncounted and runs even at a spent cap; a passed identical tree can reuse review
instead. A first-round base move still requires a fresh, counted review. The
post-suite moved-head recheck review remains uncounted.

**Clarification (2026-12-04, #2671):** [ADR-055 §6](adr-055-planner-defines-the-work.md#6-the-loops)
also allows conflict prediction after fast checks and any required proof. If a
predicted conflict moves the base, a needed finish suite-repair review still
runs uncounted after the renewed checks.

**Amendment (2026-12-20, #2889):** A post-build return starts reviewer work from
its last accepted, complete ordinary verdict. The snapshot records the checked
tree and its lane base; on a split, all parts and the seam must be complete.
After a pre-check move, prediction move or resolved conflict, compare lane
changes separately from new base commits and check where they meet. Use the
lane change to size and assign parts. A must-fix may be anywhere in the lane
diff. The seam and unsplit turns keep the whole diff for context. Parts read
only assigned paths and check other code only for a caller, callee or contract
of assigned code. For earlier findings in Feedback, reviewers may also read
their locations and the code needed to carry or close them (#2897). An absent
snapshot, unreadable object or unmeasured comparison takes a full review.
The journal records the scope and any fallback reason. A builder-resolved
publishing conflict on a moved base requires a fresh reviewer turn, even on
the same tree. This changes neither round counts nor clean publishing
rechecks, and it does not apply to the tech-lead or import history into a
planning resume.

## Amendment 3 (2026-11-15)

The guidance file given to `--return` stays in force for the whole pass. Every builder turn and lead consult of that pass carries the `finish-return` item. It outranks the plan and lead rulings where they differ. Reviewer and conflict turns do not receive it. A new `--return` replaces the previous guidance. See issue #2384.

## Amendment 4: pre-build planning resume (#2392)

`crew finish <lane> --return <file>` takes a notes file. For a stopped planning
attempt before any build, it resumes in the existing lane, branch and worktree,
without discarding seeded files, prior returns or sessions. This supersedes the
pre-build refusal in section 4 and the no-planner rule in section 2 only for this entry.
Baseline-only stops still refuse.

If the current planner done return is schema-valid and journal-accepted and only
the lead decision is unresolved, resume at the lead. Otherwise rerun the planner
with the previous return or refusal evidence, never an older accepted plan in its
place. Planner and lead receive labelled operator guidance beside the unchanged
brief, with the previous planner evidence and the stopped lead's question. Lead
bounces may revise the plan during this entry. Another escalation stops for an
answer; a new return replaces the guidance.

After accepting a plan, continue as `crew start` would, with the accepted plan
and fresh round budgets. Keep the original run-start anchor and issue fresh turn
IDs. A build lane runs review and suite together; a judge lane runs both reviewer
and tech-lead review after a green suite. The guidance stays in force for the
whole run. If checks pass, the lane records its own PR without `--accept`.
Merging stays with the operator. Another planning stop before any build can resume
this way again. After a build, `--return` starts a post-build finish pass with
its own review cap and check order; it stops at `finish-ready` for `--accept`.
Post-build finish passes still cannot reopen planning. A post-build plan gap needs
abandon, discard and restart from the brief.

## Amendment 2026-12-12: republish a conflicting PR (`--rebase`, #2627 and #2720)

`crew finish <lane> --rebase` starts a publishing pass for a quiet, done lane,
not a return of stopped work. It requires a clean checkout on the lane branch
and the matching open, conflicting PR. The replacement push uses a lease on
the admitted PR head and confirms the new remote head.

For a crew publication, admission uses the journal's published head and base
evidence. A builder-resolved conflict gets fresh proof for named tests and a
review that starts from the last reviewed tree if measurable. A clean rebase
uses the publishing recheck scope. The pass
refreshes the PR body. For an operator publication recorded with `crew record-pr`,
admission pins the live PR head only if it matches the local branch tip. This
path skips proof and review and leaves the body unchanged. The pass runs fast
checks and uses the local suite in lane mode or required PR checks in CI mode.
A CI failure on the `record-pr` path stops for the operator, without CI repair.
