---
name: crew-recovery
user-invocable: false
description: >-
  Load when a lean crew lane has stopped and you must read it, finish it, or
  close it out: crew show, crew lanes, the lane journal, crew finish with
  --accept, --return or --abandon, crew record-pr and crew closeout. Also use
  this skill to read open points from merged lanes with crew leftovers.
---

# Crew recovery

A stopped lane keeps its worktree, branch and journal until you close it out.
Read first, decide second, remove last.

## Read a stopped lane

A `first review: N must-fixes; this lane may be too big, consider splitting it`
line in `crew lanes`, `crew show <lane>` or `crew inbox` means the lane's first
review round held 9 or more must-fixes. It is a hint: it stops nothing and
splits nothing. At the next stop, split what is left or finish it by hand,
instead of returning the lane whole.

- `crew inbox [--all] [--json]` lists what needs the operator, lanes and Claude
  sessions, on this machine and each `DEVTEAM_VIZ_REMOTES` peer
  (`crew/inbox.mjs`). `crew inbox snooze <id> <duration>` and `unsnooze <id>`
  only hide or show an item on this machine. Neither resumes nor closes a lane.
  The inbox also lists CI-check suggestions. They cannot be snoozed: accept or
  dismiss one with `crew ci-checks accept <id>` or `dismiss <id>` on the machine
  that reports it.
  `crew wait <lane> [<lane>…]` blocks until the first named local lane is no
  longer running (`crew/wait.mjs`).
- `crew lanes [--all] [--json]` lists lanes with status, latest stage, stop
  reason and PR, read from each lane journal (`crew/lanes.mjs`). Under Blood, the
  text line of a running lane shows the time since its stage started, such as
  `build (42m)`; no time means the start was not recorded, is later than now or
  may be hidden by a later unreadable row, and `--json` does not carry it. `--json` also
  carries `stop_summary` and `stop_question` from the latest stop, null while the
  lane runs, after it is done, or when the stop recorded neither. When Chain
  was recorded for the current overlap stop, `crew lanes`, `crew show` and
  bare `crew finish` show when it was recorded and tell you to return with
  ordinary guidance after the holders merge, instead of repeating the question.
  A run its recorded pid proves dead lists as `stopped` with reason `run-died` (`deadRun`
  in `crew/run-pid.mjs`). It never reports a process as alive. `crew lanes`
  signals no process; `crew closeout`, and `crew finish --return` or
  `--abandon` of a dead run, stop proven seat groups.
- `crew leftovers [--since YYYY-MM-DD]` lists open points from archived merged
  lanes for the current checkout's GitHub `origin`. It uses the PR row's time:
  the last 14 days by default, or from the given UTC date onward. For archives
  without a closeout receipt, or with a PR recorded by hand after a discard
  without a PR, it checks the PR with `gh pr view`. The final line names lookup
  and replay failures, not counted as empty. It reports unmeasured outward
  reviews, dropped outward items and unreadable outward checks rather than
  counting those lanes as empty. A crew-published lane with no outward report
  and no tier in its spec or journal gets `Outward review: tier unknown` and is
  not counted as empty. Copies with neither a lane journal nor a receipt count
  as `no lane journal`, outside the window totals. The file
  history indicator uses the local default-branch ref for `origin`. A squash
  or rebase merge can count the PR's own commits as `changed since`. The
  indicator does not say whether an item still applies.
- `crew show <lane>` prints the current stop reason, the last recorded checkpoint,
  and each seat with its recorded sessions. For an escalation it prints the seat,
  decision, summary and full question. For other stops it shows recorded facts
  such as dirty paths, rebase conflicts and their target, or timed-out tests.
  A stop after a review also lists the open findings of both seats.
  It warns when a lane's `wave:<name>` label could not be created or added to the
  PR. Crew does not retry the label, so add `wave:<name>` to the PR by hand.
  If it cannot display facts from an observation, it points to the line in the
  journal. Like `crew lanes`, it shows `run-died` for a live lane whose run is
  proven dead, even without a stopped verdict. `crew show <lane> <role>` prints
  that seat's recordings as text. In the listing and before each rendered
  recording, `Seat tokens` and `Scout tokens` report usage separately. Scout
  counts cover attributable, measured spend only. The lines mark unmeasured
  tokens, incomplete attribution or an incomplete journal as applicable, and
  show `cost unmeasured` for pi. Older recordings with no usage evidence may
  omit these lines. `--json` prints the recorded JSONL untouched (`crew/show.mjs`).
  Read-only.
- The lane journal is `~/.crew/dt-<lane>/<lane>/task/journal.jsonl`: one JSON row per
  event. The last rows say why the lane stopped. Never edit it by hand.
- For a red or unmeasured suite or proof, find the `suite` or `proof` check row.
  For `setup-failed`, read `detail` beside the reason in the `outward-check` or
  `outward-rerun` stage-end outcome first. Older rows may omit it.
  Lanes from before issue #2932 may hold `outward-check` stages and checker turns; finish still reads them. In a current lane the builder's answers sit on the build stage-end row (`outcome.outward`) and the saved-test runs on `outward-rerun`. A batch resumed by `crew finish` is still measured on the tree from before it was first sent; if that tree is not known, its saved tests are unmeasured before the fix (`pre-fix-tree-unknown`). `outward-peer-unavailable` records a second-checkout setup failure and serial
  fallback. An `outward-published-tree` row that is not green, or names another `head`, leaves reruns unresolved. Look for `outward-command` when a Git, build or setup command failed
  or was cancelled during scratch preparation, or `outward-test` when a repro
  run was unmeasured.
  Those rows include the actual `command` and `args`. `outward-warmup` records
  the configured command and retains output for non-green runs. Resolve
  `outputFile` against the directory containing
  `journal.jsonl`, then JSON-decode the file's `stdout` and `stderr` strings.
  They include captured lines before the journal's 4096-character tails; capture
  remains bounded by the runner's 64 MiB output limit per subprocess. Green suites
  and proofs write no output artifact, even when the proof's base run was red.
  A stream the runner did not return is `null` in the file. `outputFile: null`
  with `outputError: {code, message}` means no file exists, not that the streams
  were empty: code `output-uncaptured` means the runner returned no streams (it
  threw, for one), any other code means the write failed. The lane continues with
  the same check result.
  For suite, proof and `outward-warmup`, `seconds` measures the runner, not the
  output write. Null seconds with `secondsReason: 'clock-unmeasured'` means
  unknown timing, not a zero-length run. On proof rows, a null `baseSeconds` or
  `buildSeconds` means that side ran no command, not a clock failure. A test
  with `oldSource: 'reused'` names in `measuredBy` the proof whose old-source
  result it took, and `oldSourceReason` says why a measured one could not
  reuse or was not kept. `outward-command` and `outward-test`
  do not record `seconds`. A red or unmeasured warm-up does not stop the check
  if crew can prove cleanup and restore. Check `kept` and `discardReason` to
  see whether crew accepted the output. Warm-up is opt-in and runs only on a fresh
  checkout, not on a reused one moving to the fixed tree. An extra
  `outward-warmup` row can be for a second checkout or for a fresh checkout in a
  finish rerun.
  After closeout, use the archived journal and resolve the filename beside it in
  the archived task directory; closeout keeps the output files with the journal.

### Recover files from a stop

A recorded stop can leave a local commit at `refs/crew/<lane>/checkpoint` without
moving the lane branch or publishing. A killed process or `run-died` does not
create a checkpoint. If the last capture failed, the verdict has
`checkpoint: null` and `checkpointReason`; do not assume the previous checkpoint
contains the latest work.

In the repository that owns the lane, use `git show refs/crew/<lane>/checkpoint`
to inspect the latest ref and `git diff <older-sha> <newer-sha>` to compare SHAs
from the journal. To recover files without overwriting the lane, run
`git worktree add --detach <fresh-path> refs/crew/<lane>/checkpoint` (or use the
wanted SHA). Inspect the detached checkout and copy the files you want into the
lane worktree. A return uses the worktree, not the checkpoint. Closeout deletes
the ref. Before forcing removal of a dirty worktree, discard saves its tracked
and nonignored untracked files again after reaping worktree processes. It reuses
the checkpoint if the contents match, prints the saved SHA and records the final
SHA before removal. `crew show <lane>` displays that SHA after archival. Run
`git branch <name> <commit>` in the owning repository before Git collects the
commit. The archive does not keep it alive. The checkpoint does not save ignored files, index-only changes
or files inside submodules.

## Read check results

A `base-red` start refusal means no worktree was created. Use
`crew start --allow-red-base <brief.md>` for a lane that fixes the base. Start does
not wait for running checks. The `crew lanes` and visualizer headers show the
newest observation a lane recorded (at start, or in `ci` mode after a pre-check
or publishing base move), not live CI, plus counts of post-PR `ci-base-red`
stops grouped by base run link.

A `base-red` stop from a running lane means its fast-check or proof failed and
the same `fastChecks` also failed on the bare rebase target, so no seat turn was
spent. Wait for the base to be fixed, then use the finish procedure below if
the lane can resume.

A `recheck-bound` stop means repeated base moves during publishing exhausted
the recheck allowance. For a finishable unpublished lane, wait until sibling
merges settle, then run `crew finish <lane> --return <file>` with a note saying
only the rebase is needed. The finish pass still runs its checks.

A `ci` stage follows the recorded PR on a loop-published `suiteGate: ci` lane.
While it waits or repairs, `crew lanes` shows the lane running with the PR URL.
Read the `check: 'ci'` rows for waits, reruns and base comparisons. A wait's
`result.checks` lists required checks and links. A signature match can rerun
failed jobs once per head. A second signature red stops
`red-after-environment-rerun`; `ci-base-red` names a matching base failure and
links both runs. Otherwise, the loop can send the red to `ci-repair` up to twice,
checking each repair before pushing a new commit. A third repairable red stops
`ci-red`.

`ci-unmeasured`, `ci-timeout` and `ci-no-required-checks` are not measured reds.
Inspect the PR for the head, the last check state, missing checks or a merge
conflict. After a terminal CI stop, `crew finish <lane>` reports the stop reason
and PR URL. The PR stays open. `--return` and `--abandon` refuse with
`finish-published`, and `--rebase` requires a done lane. Fix the open PR by
hand, including after a published `raise-needs-plan` stop. Do not start a second
lane. Inspect `git status` and compare local HEAD with the live PR head: the
repair may be uncommitted or committed but not pushed. Push wanted repairs while
the PR is open, or save them elsewhere and reconcile the branch and clean
worktree to the PR head before closeout. After merge, closeout can fast-forward
a clean branch that is behind; it refuses a dirty, ahead or divergent branch.
Use `--discard` if the PR closes without merging. If you delegate the fix,
follow [Delegate a hand finish or fix](#delegate-a-hand-finish-or-fix).

A `proof-timeout` stop means every unproven named test timed out on the old
source or the build after one automatic retry. The retry doubles the first
budget, capped at 2^31−1 ms. No builder or lead turn follows. The verdict
observation names the tests, the side that timed out and the retry's
`proofTimeoutMs`.

If the environment is fixed and the saved budget is enough, return the lane.
To raise the budget, set `proofTimeoutMs` in the external project record and
restart from the brief. A finish pass keeps the original budget, and `--accept`
checks the finish evidence against it, allowing the verified automatic retry.

If the lane already has a recorded PR, `--return` refuses with
`finish-published`. It also refuses when a green publish stage shows a PR but
the PR row is missing; repair the row before closeout. Fix the PR branch by
hand while the PR is open. If you delegate the fix, follow
[Delegate a hand finish or fix](#delegate-a-hand-finish-or-fix).
Run `crew closeout <lane>` after merge, or
`crew closeout <lane> --discard` if the PR was closed without merging.

A `base-report-malformed` stop means every unproven test was green on the
build and its base runner exited 0 but wrote a JUnit report that proof could
not parse. `base-build-unmeasured` means the unproven rows instead have base
build failures without a named copied path, or a mix of such failures and
malformed reports. No builder or lead turn follows either stop.

For malformed rows, read `observation.rows[].base.reportHead` (the first 500
characters) and `reportBytes` in the stop. The temporary report is gone. If
needed, find the command in `task/lean.json` under `project.proof` and run
it on the base by hand. For build failures, read the proof's
`outputFile` in the journal. Check for stale or missing build artifacts, a
toolchain fault, or a runner that builds more than the named test's target.
Fix the environment or the runner.

On an unpublished lane, use `crew finish <lane> --return <file>` after fixing
an environment problem that does not require a record change. To change the
runner or report path, recalibrate the external record and restart. If the PR
is already recorded, fix the open PR by hand, then close the lane out when it
merges or closes. If you delegate the fix, follow
[Delegate a hand finish or fix](#delegate-a-hand-finish-or-fix).

Update crew only between lanes. A spec with an onboarding hash but no project
snapshot cannot run proof or use `--accept`, `--return` or `--rebase`. Restart
the lane from its brief. `crew show`, `crew lanes`, `--abandon` and `crew closeout`
still work.

A `seat-unmeasured` stop means the seat failed to produce a usable turn after
its existing single rerun. Inspect both sessions and their `seat-turn` rows
before choosing recovery. Read the `turnError` message on the `envelope` rows
and check for an `acp_permission_stall` row to distinguish an early permission
stall from a full `acp-seat-deadline`. `sleep_credited_s` records seconds
excluded from the wait budget; absent or zero means no measured credit. Suite
and proof credits are in `check.result`. A null credit with
`sleep_credit_reason: 'clock-unavailable'` means sampling was unavailable and
the ordinary elapsed limit still applied. Samples are at most 25 ms apart;
a gap strictly greater than 5,000 ms credits the gap minus the scheduled
interval. Long event-loop stalls can look like suspension. On macOS, start and
finish hold a PID-bound `caffeinate -i` idle-sleep assertion when available,
not a display or lid-close assertion. Neither credit nor inhibition repairs a
provider connection lost during sleep. Limits and defaults are unchanged;
a permission stall, full awake timeout or failed connection still needs the
finish procedure below, not a journal edit or an assumed automatic restart.

### Other stops

Use the last stopped verdict's stage, reason and observation, then the matching
session or check row. `LOOP_REASONS` in `crew/loop.mjs` and `CHECK_REASONS` in
`crew/checks.mjs` are the reason lists. Not every check reason stops a lane:
a `cancelled` suite can be part of an ordinary review fix. A saved outward test
can record `setup-failed` or `cleanup-unproven` as unmeasured without stopping
the lane. For `setup-failed`, read the stage-end outcome's `detail` first, as
above. A failed command or unmeasured test can also have saved output.
If an `outward-cleanup` check row records `result.kept`, remove the
worktree at that path only after confirming its processes have exited. See
above for base, CI, timeout and report failures, and below for overlap and
protected paths.

- `unsupported-shape`, `invalid-input`, `invalid-project-config`,
  `unsupported-platform`: read the lane spec and check observation. Correct the
  brief, project setup or host before retrying. A bad start spec needs a restart.
- `not-onboarded`, `onboarding-stale`: the lane's project snapshot is missing,
  invalid or inconsistent with its spec. Restart the lane from its brief.
  `crew show`, `crew lanes`, `--abandon` and `crew closeout` still work.
- `paused`: an operator ran `crew pause`. Nothing needs repair. When the operator
  wants it to continue, run `crew finish <lane> --return <file>`; an empty file
  adds no guidance. A `finish-worktree` refusal that says the checkout changed or
  cannot be read wrote nothing: restore the branch, HEAD and listed paths it
  names, then return again. Use `--abandon` if the lane should not continue.
- `authentication_failed`, `envelope-refused`, `lead-unavailable`, `lead-refused`:
  read the seat roster, sessions and journal `seat-turn` and `envelope` rows.
  Fix provider access, an invalid return or a missing lead as indicated. Do not
  edit recorded returns or the journal to make the stop look valid.
- `round-bound`, `no-progress`, `seat-escalated`, `lead-escalated`: read the open
  findings that `crew show <lane>` or `crew finish <lane>` lists, and the held
  return or question in the stop observation. Address the repeated
  blocker or answer the question in return guidance if the lane can resume. If
  the lane shows the first-review size line, split what is left or finish it by
  hand instead.
- `paths-unmeasured`, `head-moved`, `dirty-worktree`, `nothing-to-commit`,
  `commit-failed`, `rebase-conflict`, `rebase-failed`: compare Git status, HEAD
  and the diff with the recorded paths and commits. Keep wanted work before
  fixing checkout state. Check whether the base already contains the change
  before trying to finish a `nothing-to-commit` stop.
- `exit-nonzero`, `signal`, `spawn-error`, `timeout`, `output-limit`,
  `runner-threw`, `setup-failed`, `suite-lock-timeout`, `suite-lock-unavailable`,
  `proof-unproven`, `cleanup-unproven`: read the check result and available
  output, including lock holders or a kept worktree. Fix the failing command,
  test or environment. Verify cleanup before retrying; do not clear a lock
  merely because it is old. For `red-after-sleep-rerun` or
  `red-after-environment-rerun`, inspect both attempts.
- `invalid-remote-data`, `push-unmeasured`, `pr-unmeasured`: read the publish
  check, then verify the remote branch and live PR before retrying. A failed
  measurement does not prove nothing was pushed or opened. If a PR is already
  recorded, follow the hand recovery above.

Use `--return` after fixing the cause only for an eligible planning stop or a
finishable unpublished build whose plan still fits. A baseline-only stop or
post-build stop that needs a new plan must restart from the brief after safe
cleanup; abandon before discard when a finish record requires it. Read any
refusal before changing the checkout.

## Finish it

`crew finish <lane>` reports the current stop, readiness or publication. If
that stop records a checkpoint result, it includes the SHA or failure reason.
If `finish`, `record-pr` or `closeout` finds a proven dead run with no ending
row, it first records a `run-died` stop. If a green publish stage shows a PR but
the PR row is missing, closeout and `finish --return` refuse without recording
the stop; `crew record-pr` records it during repair. `crew show` and
`crew steps` label when the stop was found and the unattributed time since the
last journal row.
For an escalation, `crew finish <lane>` also prints the recorded summary and
full question. For a stop after a review, it also lists the open findings of
both seats.

Use `crew finish <lane> --rebase` only when a done lane's recorded PR is open
and GitHub reports it as conflicting. The lane checkout must be clean. A
crew-finished lane must match the journal's published head; a lane closed with
`crew record-pr` must match the live PR head. The loop pushes with a lease on
that head. The conflict builder gets the original brief and any accepted plan.
For a crew-finished lane, the builder also gets open reviewer should-fixes;
on build or mechanical tier, open tech-lead should-fixes stay under
`## Open points` and are not sent to the builder. On a PR in the repository's
template form, that section is in the marked crew comment, or in the body when
the comment could not be confirmed. `--accept` and republish edit the same
comment. They write the form only on a PR crew can show it opened (`--accept`
reads the hidden stamp); crew leaves the body of a PR recorded with
`crew record-pr` as it is. When the form and the report do not fit one body and the last edit
fails, the report stays there under the first title, and `--accept` refuses with
`finish-publish` so it can be retried.
The loop runs fast checks and runs the suite locally or waits for required PR
checks, according to the lane's gate. For a hand-finished lane it skips proof
and review, leaves the PR body alone, and stops if CI fails. If that lane's
accepted plan is invalid or inaccessible, `--rebase` warns that the conflict
builder gets the brief only.

`crew finish <lane> --return <file>` resumes a pre-build planning stop or starts
a finish pass on a finishable post-build stop, including an escalation or a
provably dead run. Pass a notes filename or `-` to read stdin through EOF, not inline text.
Empty stdin is refused as `finish-unreadable`; an empty file is accepted.
Before any build, a planning stop resumes in the same lane, worktree and branch,
keeping seeded files and prior returns and sessions. If the current planner done
return was accepted and only the lead is unresolved, the lead sees the answer
first. Otherwise the planner reruns with the previous evidence. Both receive
labelled operator guidance and the stopped lead's question; a lead bounce can
revise the plan. Guidance stays in force for the whole run; a new `--return`
replaces it. Once planning succeeds, the lane uses fresh round budgets and runs
its normal tier checks. In `lane` mode, build runs review and suite together;
judge gets reviewer and tech-lead review after a green suite. In `ci` mode,
reviews follow proof and the CI wait follows publication. The lane opens and
records the PR without `--accept`.
Merging stays with you. Another planning stop before any build can resume the
same way. Baseline-only stops still refuse.
After a build, use `--return` when the existing plan still fits, unless the lane
shows the first-review size line: then split what is left or finish it by hand.
That finish pass keeps the plan and recorded roster; it cannot return work to the planner.
If a post-build stop's lead names a plan gap or asks to reopen planning, run
`crew closeout <lane> --discard` and start again from the brief. If a returned
finish pass stopped, run `crew finish <lane> --abandon` before discarding.
Write a return note from the open findings that `crew show <lane>` or
`crew finish <lane>` lists, not from one seat's last return. The list holds both
seats' findings and any outward items still owed to the builder. If it says
`not reviewed since the last builder turn`, check whether each finding (of the
named seat, when one is named) is already fixed before asking for the fix. If it names
unread findings or records, read those seat returns and say in the note what
they held, or that they could not be read.
On an escalation, answer the operator question in the file for the whole class
of defects it covers. A `lane-overlap` stop takes a structured answer instead:
see [project record and lane settings](../../crew/README.md#project-record-and-lane-settings).
Put `chain` on the first line to leave the lane stopped without using a slot.
After the holders merge, send a new return with ordinary guidance. To accept
the overlap, put `merge-order:` followed by every ID from the question,
including this lane, exactly once on the first line. This needs a slot; put
any further guidance on later lines.

A post-build finish pass re-enters the lane in its own worktree and rebases onto
the current base, then runs builder triage, refreshes the base, proves the named
tests, reviews, runs the suite in `lane` mode, commits and rebases. A `ci` finish
pass skips the suite and stops at `finish-ready`. Each new finish pass gets one
pre-check refresh, on its first check round. Later proof retries, review fixes and
suite repairs start checks on the held base. After fast checks and any green
proof, a conflict prediction can still move the base before review. If the base
moves on the first pre-check refresh, the loop snapshots the measured lane
paths, rebases through the ignored/generated-file rules and soft-resets onto
the fresh base, leaving the build uncommitted. Proof measures old source there.
That move requires a fresh, counted review and keeps earlier findings. The
move row records the review intent. The reviewer envelope row records
continuity or full scope and any fallback reason.
It spends no publishing recheck and grants no rounds. Initial finish, pre-check,
prediction and publishing rebases share up to three builder conflict turns per run.
After the first turn, the attempted base must differ from the previous turn's base.
A conflict that gets no turn or remains unresolved stops `rebase-conflict`. A
builder that completes the rebase and escalates with a question keeps the rebased
head and stops `seat-escalated`. Failed moves restore uncommitted work only when
cleanup is proven. An unpublished planless mechanical finish that reaches a
protected path stops `raise-needs-plan`; abandon and discard it, then restart from
the brief as a build lane. If a PR is already recorded, use the hand recovery
above instead.
Only the checked tree is committed. On a post-build finish pass, a moved publishing
head still repeats proof, review and (in `lane` mode) the suite on the new base
and publishes nothing. `crew/loop.mjs` bounds these rechecks with `MAX_RECHECKS`
and stops at `recheck-bound` when the limit is reached. For republishing, it
calls `checkRepublish` in `crew/checks.mjs` to verify the checkout and live PR.
A planning resume follows the normal tier loop instead:
build and judge can repeat only proof after a clean, measured disjoint rebase.
A lock-file-only overlap can skip the suite after proof and green fast checks,
but still needs scoped review. Mechanical lanes still re-prove the rebased
commit and rerun the suite if the gate is `lane`. Under the Blood loop a
mechanical lane also skips the second suite after a clean, measured disjoint
rebase.
A red suite or proof with at least 30 seconds of run sleep credit (`sleep_credited_s`)
runs once more on the unchanged tree (ADR-054 §1). Smaller credits still extend
the time budget and are journaled, but do not trigger a sleep re-run. If the sleep
re-run is also red, the lane stops with `red-after-sleep-rerun`. If the sleep rule
does not apply, an `exit-nonzero` suite red matching a project-declared environment
signature also gets one re-run. The second check row names the triggering
`environmentSignature`. If the second attempt also ends red with `exit-nonzero`
and matches any declared signature, the lane stops with
`red-after-environment-rerun` instead of giving the builder a repair turn.
Inspect both suite check rows. First check whether the red is a code failure
that printed the signature; if it is, return it to the builder as a code
failure. Otherwise address the environment failure before resuming with
`crew finish <lane> --return <file>`.

In `lane` mode, the first repairable suite red gives the finish builder its one repair turn.
The repair repeats proof and the suite, and repeats review for each seated role
without a reusable pass on the same tree. A judge finish pass runs the reviewer
and tech-lead side by side and needs both passes before the suite or finish-ready.
An unmeasured suite stops without repair. After repair the suite must pass,
either on its first attempt or on a permitted re-run.
When that run is ready, decide once:

- `crew finish <lane> --accept [--notes <file>]` publishes the PR the run
  measured. In `ci` mode, acceptance needs no suite row and does not wait for
  required checks. Merging stays yours.
- `crew finish <lane> --return <file|->` runs one more finish pass with guidance
  from a file or stdin (`-`). Only the reviewer spends a finish round, up to
  three rounds. Needed suite-repair and post-suite moved-head recheck reviews
  are uncounted and run even when the cap is spent. Open-findings fix reviews
  are also uncounted. A return can resend an interrupted batch or act on new
  should-fixes within the lane's three-turn open-findings cap. On an identical
  checked tree, the reviewer can reuse its latest pass only within the same
  finish run. A builder-resolved publishing conflict that moved the base
  requires a fresh reviewer turn even on an identical tree. The tech-lead can
  also reuse its latest journaled pass from an earlier run.
  A first-round pre-check base move requires a fresh, counted review, so a
  spent cap stops it.
- `crew finish <lane> --abandon` ends the lane unpublished. It also decides a
  stopped lane, once per stop. It refuses if the lane has a PR, even if only
  the publish stage recorded it. Fix the branch by hand or close the PR before
  discarding the lane. If you delegate the fix, follow
  [Delegate a hand finish or fix](#delegate-a-hand-finish-or-fix).

Both `--return` and `--rebase` use `maxActiveLanes` from the lane's start snapshot,
if set, without counting the target lane. Return checks the lane state first.
Recording Chain needs no admission. A return refused with `max-active-lanes` writes
nothing: no dead-run record or decision claim. Retry when a lane reaches `ci`,
stops or finishes and a slot frees. On `lane-admission-busy`, retry after the other
admission finishes.

Read the refusal; it names the cause (`FINISH_REASONS` in `crew/finish.mjs`).
For a blocked decision claim, it names the file. Crew retries the claim only
when it can prove the owner dead. If the launcher dies during spawn and leaves
no child PID proof, the launch stays unproven and needs manual recovery.
On Linux, a `run.pid` or claim file without a boot id and start ticks (written
before crew recorded them, or ending `linux=unknown`) can stay unproven while any
process holds its PID. With such a `run.pid` on an open run, the lane keeps
listing as running, and `finish`, `record-pr` and `closeout` refuse. Such a claim
file can block a takeover without changing the lane's status. Check the PID in
the file and retry once that process exits.
A committed, unpublished build at HEAD on the lane branch is uncommitted
before launch when its remote branch is absent. A provably dead open run is a
new stop.

## Close it out

For a stopped lane with no PR or a PR GitHub reports CLOSED, use
`crew closeout <lane> --discard`. It also archives a lane ended with
`crew finish <lane> --abandon` or accepted before its PR closed. A lane without
a journal can be discarded if its run is not live. Discard removes the worktree,
local branch and checkpoint ref where available, and archives the lane. It leaves
the remote branch and visualizer unchanged. It refuses an OPEN or MERGED PR (use
plain closeout after merge or discard after close), other finish records, a run
not proven stopped, or a tip on neither a remote-tracking ref nor the base. If the
journal shows a green publish stage with a PR but no PR row, `crew finish`
(report, `--return` and `--abandon`) and both forms of closeout refuse. Once
the lane is quiet, run `crew record-pr <lane> --pr <url>` with the URL in the
refusal, then close out after merge or discard after close. For an unpublished
finish-ready lane, run `crew finish <lane> --abandon` before discarding.
Only a partial start or a stopped, abandoned or proven-dead lane qualifies for
dirty discard, which saves, prints and records the final checkpoint before
forcing removal. Acceptance or a published done verdict alone does not qualify.
Plain closeout refuses dirt and never forces removal. Both forms refuse live or
uncertain ownership and populated submodules. Inspect the worktree before
discarding. On an ordinary discard retry with no worktree left, closeout skips
removal and does not check the branch. The summary reports the checkpoint ref
as deleted with its SHA, none, or not checked.

If `crew start` left a worktree, branch and journal but no spec, use
`crew closeout <lane> --discard` from any directory after start has ended.
Closeout checks the journal's locator against Git's worktree registration.
For older starts without a locator, closeout refuses and prints the manual
cleanup commands. Identify the owning checkout and worktree before running
those commands, and save any changes before forcing removal. If closeout names
a blocking `launch.pending` marker, confirm no run is live before removing it
by hand and retrying the closeout.

Closeout and discard stop proven seat groups and report unproven ones
(`reapLaneSeats` in `crew/seat-reap.mjs`). If a Claude seat's group needs
SIGKILL, they also stop the shell commands it started in other groups, or say
those were not checked and may still be running. Before removing a present worktree,
both commands also send SIGTERM to individual processes whose executable resolves
inside it, then SIGKILL to those still running after five seconds. They print
each PID and executable and whether the process was proven stopped. A process
whose only link is its working directory is reported and left running. If working
directories cannot be checked, closeout says so. Neither unavailable checks nor
unproven stops block removal. If the worktree is already absent, its processes
are not checked.

- Finished by hand: in the lane worktree, commit every change the build made
  (`git status --short` shows nothing left), fetch, and rebase onto the base the
  lane recorded as `origin/<base>` (`base` in `task/lean.json`; a local `<base>` does not move on fetch).
  Commit any edits made after the rebase before running the builder's named tests
  against old source and build on the rebased tree, then run the suite and push
  only if both pass. If you delegate the finish, follow
  [Delegate a hand finish or fix](#delegate-a-hand-finish-or-fix).
  Then open the PR and run `crew record-pr <lane> --pr <url>`. It prints the
  last review's verdict and its must-fix, should-fix and consider findings, or
  says the lane was never reviewed. It shows only verdicts and findings recorded
  after the build that preceded the last review. It does not show reused passes
  or their findings. It records the PR regardless of the review, so the lane
  lists as `done` with the PR URL.
  `record-pr` accepts a quiet stopped or `ready-for-operator` lane with no
  recorded PR. It also repairs a missing PR row for a quiet `done` lane when a
  green publish stage shows the PR. It refuses a stopped lane while a return
  holds its stop claim. It does not check that the PR holds the build
  (`crew/record-pr.mjs`).
- After the PR merges: `crew closeout <lane>` removes the worktree (never
  forced), deletes the lane branch and checkpoint ref where available, and moves
  the lane directory to `~/.crew-journal-archive/` (`crew/closeout.mjs`). It refuses unless the
  recorded PR is merged. With the worktree present, it checks its origin and
  fast-forwards a clean lane to the exact merged PR head if the tip is behind.
  If it cannot fast-forward safely, it leaves the lane in place. With the worktree absent, it
  looks for a sibling checkout of the PR repository: if the branch is present,
  its tip must match the PR head before deletion; if the branch is gone, it
  archives the lane. If no checkout of the PR repository is found, it refuses.
  A previously archived lane name moves to `dt-<lane>.archive-<n>`, using the smallest free
  `n` from 2 and keeping the earlier archive. Plain closeout prints open
  should-fixes, unresolved outward items with any recorded check states,
  outward reviews recorded as unmeasured or with dropped items, unreadable
  outward checks, and a count of open considers. If no outward review was
  recorded, closeout prints no outward review note. `crew leftovers` reports
  that case as not measured for crew-published build and judge lanes, or as
  `tier unknown` when neither the spec nor the journal gives a tier.
  If recorded, closeout also prints the open-findings turn count and whether
  the cap ended fixing.
  For a hand-finished lane it prints only verdicts and findings recorded after
  the build that preceded the last review before publication. It does not show
  reused passes or their findings, and warns that the reported findings may
  have been fixed by hand. `--discard` prints no open points.
  With the Blood binary, closeout and discard may end with
  `order: warning: <rule> (journal row N)` or `order: not checked: <reason>`.
  Both are advice and the lane is already closed. `N` counts the rows of the
  archived lane's journal; report the line to the operator.
  Report the remaining items to the operator. Check each against main, and file
  only those that still apply and that the operator asks you to file.

Before discarding a closed PR, check whether the worktree is the only copy of the build.

## Board warnings

With a `board.json`, `crew show <lane>` prints `board: warning:` while the
lane's latest board attempt failed, and `board log unreadable` when it cannot
read `task/board.jsonl`. A warning never explains a stop: the lane's result is
unaffected. `task/board.jsonl` has the wanted value, the value read and the
reason. For a permission reason, run `gh auth refresh -s project` as the named
account. Fix `board.json` with `crew onboard --board`; the next move rereads it.
Crew does not repeat a failed move. A later move writes only its own column, and
only a start or `finish --return` assigns, so after fixing the cause set a
missing assignee or column by hand.

A killed run moves nothing. Its card stays until a later `finish --return`,
`finish --accept`, `finish --abandon`, `record-pr` or, after a merge, plain
`closeout` moves it. Bare `crew finish` and `closeout --discard` move nothing, so
move a discarded lane's card by hand, or run `finish --abandon` first where it is
accepted. Another lane for the same issue is not seen, so one that stops can put
the card in the stopped column while the other still runs.

## Delegate a hand finish or fix

Give each subagent one lane or one PR. Brief it to commit the build or wanted
repairs before rebasing early. After the rebase, commit any new edits before
running proof or the suite. A clean rebased HEAD needs no empty commit.

For an open PR fix, compare local HEAD with the live PR head first and save
that PR head SHA for the push. Bring in any commits from that head that are
missing locally before rebasing onto the fetched PR base. Push the rebased
branch with `--force-with-lease=refs/heads/<lane>:<compared-pr-head>`, using the
saved SHA. If the lease fails, stop and reconcile with the new PR head before
pushing again.

If the operator's Claude settings include a subagent tool budget hook, tell
the subagent to follow its notice and wrap up when warned rather than start
the next step. If it reports that the tool budget stopped it, treat the report
as partial. Before continuing, the next subagent runs `git status` in the lane
worktree and checks whether a rebase is in progress there. For an open PR,
also compare local HEAD with the live PR head, since `git status` may not show
unpushed commits. Use those checks, not the report alone, to decide where to resume.
