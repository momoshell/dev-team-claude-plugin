---
name: crew-onboard
user-invocable: false
description: >-
  Load when installing this plugin somewhere new or calibrating a checkout for
  lean crew lanes.
---

# Onboarding a checkout

The knowledge skills work in any repo once the plugin is installed. Lean lanes
also require a calibrated git checkout.

`commands/onboard.md` names this skill; the procedure lives here.

## Installing

```
/plugin marketplace add momoshell/dev-team-claude-plugin
/plugin install dev-team@dev-team
```

For runtime requirements, see the [README Install section](../../README.md#install).
If you only want the skills, stop here.

## Choosing seat models

Put a partial role map in `~/.crew/agents.json` for personal defaults or
`~/.crew/projects/github.com/<owner>/<repo>/agents.json` for a project. For example:

```json
{ "planner": { "model": "anthropic/my-model" } }
```

The project wins over personal values. Use `agent`, `model`, `effort`, `advisor`,
`wait_s` or per-name `tiers` entries only; tier entries can be null to unseat a role.
Like `effort`, `wait_s` can be set on a role or tier, with the tier taking precedence.
A named tier entry replaces its lower-layer run fields rather than deep-merging
those fields; the definition's non-run fields remain.

`wait_s` is a positive safe integer in seconds. Unset, it uses the seat definition's
limit or 2400 seconds. Start validates the files and freezes effective run fields
for every tier, including fallback wait limits, for the lane and its finish passes.
Later override or plugin-default edits affect only new lanes.

An `acp-seat-deadline` cut uses the full wait limit. An `acp-permission-stall` cut
can happen earlier: 120 seconds on the sleep-credited clock after a granted `edit`
with no non-usage update. Usage alone does not count as progress. There is no early
cut for `execute`, and crew does not salvage a stalled Write.

For ordinary seat turns without a valid return, either cut gets one rerun with
the original prompt and a note explaining the cut and the wait limit. Partial
changes remain in the worktree, a long-running command may have been killed, and
the seat must return before the limit. Other turn errors keep the prompt unchanged.
A second cut stops `seat-unmeasured`, or `lead-refused` for a lead turn. The
outward review classifies either cut as `turn-timeout` without rerunning the
seat. On a turn that can continue, a pi or Claude builder can get one warning
at 85% of the limit to return partial work. Claude gets the warning only when
one of the builder's own tool batches (not a scout's) completes at or after 85%
and the issued return is still missing.
See [ADR-060](../../docs/adr/adr-060-local-roster-overrides.md).

## Checking seat availability

`crew onboard --check` probes each distinct model cell in the effective roster
and refuses to record onboarding if an agent refuses a cell. It does not check
grants. After moving a role to another agent, run `crew onboard --seats
--checkout <dir>`. It probes without calibrating proof and also checks the
grants for each role and tier. It reports seats as available, unavailable with
the refusal, or unmeasured with a reason. A grant refusal lists the affected
role and tier as unavailable even if the model answers.

`crew start` fetches `origin/<base>` and refuses if the fetch fails. It does not
probe seats. The probe is implemented in `crew/seat-probe.mjs`.

## Onboarding a checkout for lean lanes

Crew uses the normalized GitHub `origin` to locate the project directory at
`~/.crew/projects/github.com/<owner>/<repo>/`. A missing or non-GitHub origin
is refused. Each directory below the crew root down to the record directory
must be a real directory, not a symbolic link. The project record and project
roster must be regular files, not links. The personal roster may be a link.
If the checkout already has `.crew/project.json` or `.crew/agents.json`, run
`crew onboard --checkout <dir>` to migrate first. It names the copies it made.
You can then delete the repository copies; crew never uses them as a fallback.
After any copy, bare `crew onboard` validates the record; if it is not
onboarded or is stale, the command exits 1 and points to
`crew onboard --check <draft.json>`. If the record is missing or the command
reports it as invalid, calibrate one.

1. Pick the checkout's full suite command, such as `npm test`, and time it on a
   clean tree. If that measured cost is slow enough to matter and CI runs the
   full suite on every PR, propose a project-owned affected-only lane suite
   using [the affected-suite guide](references/affected-suite.md). Without that
   CI, keep the lane suite full. Get operator approval before onboarding the
   chosen command. Commands are split on whitespace without a shell; quotes,
   backslashes, pipes and shell operators cannot be used as shell syntax.
   Suite, proof (`setup`, `build`, `run`, `list`), `fastChecks` and
   `worktreeSetup` can use an absolute script path or `{projectDir}`, such as
   `node {projectDir}/suite.mjs`. Crew expands the token when starting the
   command, without changing its working directory. The project directory
   cannot contain whitespace. In proof and `worktreeSetup` commands, prefer
   `{projectDir}/...` or checkout-relative paths: an absolute path there makes
   the row measure the old source in every proof. See
   [reusing an old-source result](../../crew/README.md#reusing-an-old-source-result).
2. Write a draft JSON file outside the checkout. Set `suite` to that command and
   `proof` to an array of runner entries. Node's built-in test runner is the
   default for JavaScript tests, so use `proof: []` if it covers all proof tests.
   Unknown project keys are refused in drafts and records. `onboarded` is
   written by the command, not supplied in the draft.
   Optionally set `suiteGate` to `lane` (the default) or `ci`. Use `ci` only
   when the required PR checks run the suite; the lane then skips the local
   suite and waits after opening the PR. `ciTimeoutMs` is validated in either
   mode: a safe integer from 1 to `2**31-1` ms, default 3,600,000, used as an
   awake-time budget only in `ci` mode. Personal `~/.crew/settings.json` can
   force `suiteGate: "lane"` for all new lanes on the machine; any other
   personal `suiteGate` value refuses start. Start snapshots the effective
   gate and CI timeout for the lane, including resumes and finish passes.
   Optionally set `maxActiveLanes` to a positive safe integer in the external
   project record. `crew start` reads the current value; `crew finish --return`
   and `crew finish --rebase` use the cap saved at the lane's start. All three
   refuse with `max-active-lanes` without writing when all slots are taken.
   Retry when a slot frees. They count live runs sharing the
   same Git common directory, excluding archived lanes, CI waits and inactive
   lanes. Start reserves a slot in its journal before fetching and holds it
   while the starter is live, until the run takes over. Rebase reserves a slot
   before the child journals activity. Return and rebase do not count the target
   lane. Return checks lane state first; recording Chain needs no admission.
   A missing journal does not count; another read error blocks admission and
   names the affected lane. The commands wait up to 30 seconds for the admission
   lock, not a free slot. On `lane-admission-busy`, retry after the other
   admission finishes. On Linux,
   the lock uses an abstract socket and does not serialize processes in
   different network namespaces that share the repository and crew root.
   Omit the setting for no cap or admission lock.
   Optionally set `reviewPartLines` to a positive safe integer to split reviews
   above that many changed non-test lines. See `crew/README.md` for the count.
   Optionally set `suiteTimeoutMs` to a safe integer from 1 to `2**31-1` ms;
   if absent, the suite timeout is `SUITE_TIMEOUT_DEFAULT_MS` (`crew/onboard.mjs`).
   Optionally set boolean `suiteLock: true` to queue project suites across this
   checkout's lane processes and worktrees using its shared Git common directory.
   Absent or false leaves the lock off unless the personal `suiteLock` is true.
   Non-boolean lock values are refused. Optionally set the project-only
   `suiteSlots` to an integer from 1 to 8 (default 1). It is
   validated even with the lock off, where it has no effect. A locked lane
   takes any free slot up to its count. Slot 1 keeps the old directory and
   records, so older runners still share it and cannot take higher slots.
   The lock covers only project suites, not proof, worktree setup, onboarding
   or builder checks. Lane concurrency does not change. Acquisition has a
   separate two-hour awake-time bound; `suiteTimeoutMs` starts after acquisition.
   The journal result's `suite_lock_wait_s` records total measured elapsed
   acquisition seconds, including suspension. `suite_lock_sleep_credited_s`
   records acquisition sleep credit separately from subprocess `sleep_credited_s`.
   Measured zero may be absent. If sampling is unavailable, acquisition credit
   is `null` with `suite_lock_sleep_credit_reason: 'clock-unavailable'`, and
   ordinary elapsed-time enforcement remains in effect. `suite_lock_slot` names
   the acquired slot. Bounded waiting stops unmeasured with `suite-lock-timeout`
   and `suite_lock_holders`, an observation for each eligible slot.
   `suite_lock_holder` still reports slot 1 on lock failures. Lock I/O or
   resolution failures stop with `suite-lock-unavailable`.
   Only proven-dead ownership is reclaimed, never by age; uncertain/unreadable
   holders stay unknown, and a surviving suite group prevents reclamation.
   To clear an unknown or wrongly live-judged holder, ensure no suite in any
   worktree is running or waiting, then remove `<git-common-dir>/crew-suite-lock/`
   to clear all slots. Resolve the common directory with `git rev-parse --git-common-dir`.
   Start snapshots the effective lock and project count for planning resumes,
   finish passes and publishing-rebase rechecks. Edits do not affect running
   lanes or require re-onboarding.
   Suite, proof (both sides, setup and listing), `fastChecks`, `worktreeSetup` and
   `outwardWarmup` commands receive `CREW_LANE`, the lane name, overriding an
   inherited value only in the child environment. A script can name per-lane services instead of
   queueing. This is separate from affected-package selection. Onboarding and
   `crew ci-checks accept` have no lane name to supply.
   Optionally set `environmentSignatures` to a list of non-blank strings such as
   `PoolTimedOut`. The loop matches each string verbatim as a literal substring
   in either stdout or stderr of an `exit-nonzero` red suite. A match allows one
   unchanged-tree re-run unless the host-sleep rule takes precedence. Pick a
   string that only an environment failure prints: a code failure that prints
   a declared signature on both attempts stops the lane and never reaches the
   builder. Omit the
   list or use `[]` to leave suite behavior unchanged. Onboarding validates and
   keeps the list without hashing it. Start snapshots it for the lane and its
   finish passes.
   Ask the operator which paths should require judge review, such as CI
   configuration, migrations, auth or billing. Set `protectedPaths` to that
   list; Crew supplies no defaults. Use literal repo-relative entries, not
   globs. For example, `["migrations/", "config/billing.toml"]` protects the
   entire migrations directory and only the billing file under config.
   An absent or empty list protects nothing. Onboarding validates and keeps the
   list without hashing it. Start snapshots it for the lane and its finish
   passes and planning resumes.
   Set `laneOverlapStop: true` to check accepted planner scopes against other
   open lanes' branch diffs and recorded scopes, and the files of open PRs in
   the same GitHub repository. Branch diffs do not include uncommitted peer
   worktree edits. Crew logs and journals unreadable sources and stops only
   for a confirmed overlap. Unset or `false` leaves the check off.
   Onboarding keeps this boolean without hashing it. Start snapshots it for
   planning resumes and finish passes. At a stop, use `crew finish <lane>
   --return <file>`: enter `chain` on the first line to stay stopped, then send
   a new return with ordinary guidance after the holders merge. Crew creates
   no dependency or automatic release. To continue, enter `merge-order:
   <ordered holder IDs>` on the first line, using every ID in the question,
   including this lane. Add any guidance on later lines. `crew lanes` shows
   all recorded orders. They are advisory; crew does not merge PRs for you.
   Optionally set top-level `proofTimeoutMs` to a safe integer from 1 to
   `2**31-1` ms for each proof command, including `proof[].build`; if absent,
   it defaults to `PROOF_TIMEOUT_DEFAULT_MS` (`crew/proof.mjs`). Allow enough
   time for a cold compile even when it runs in the background. This budget
   is not set per runner entry. During calibration it applies to each build,
   entry setup and probe run separately. Git and `worktreeSetup` have separate
   budgets during calibration. For the outward check, `proofTimeoutMs` applies
   to each Git command, runner build, runner setup, `outwardWarmup` command and
   test run.
   Optionally set `worktreeSetup` to a non-blank command, split on whitespace
   without a shell like proof `setup`. `crew start` runs it once in the new
   worktree before launch, with a 10-minute timeout. Failure or timeout is
   printed and journaled but does not stop the lane. Changed or untracked paths
   reported by git cause start to refuse; ignored paths are allowed. The proof
   runs it before an old-source entry builds or runs. Once named paths are
   known, proof skips setup in a tree with no runnable rows. A setup failure
   that blocks a runnable row stops proof unmeasured as `setup-failed`, with
   the command's reason in `setupReason`. Code measures the tests the builder
   saved for outward items up to two at once, each in its own disposable
   checkout, first on the tree before the fix and then on the fixed tree. Each
   fresh checkout runs `worktreeSetup` once with the same 10-minute timeout.
   Warm-ups run one at a time per lane, also in a second checkout. If the second
   checkout cannot be prepared, the first runs the tests in order. A proof
   command must therefore tolerate two runs at once with the same `CREW_LANE`. A
   setup failure leaves the tests unmeasured as `setup-failed: <detail>` without
   stopping the lane.
   Staging a change or moving HEAD in the disposable checkout also counts as a
   setup failure, even if the command exits successfully.
   Optionally set `outwardWarmup` to compile the changed packages during the
   outward review. It uses the same command syntax and `{projectDir}` as
   `worktreeSetup`, gets `CREW_LANE`, and has the `proofTimeoutMs` deadline.
   It runs after setup in a fresh outward checkout, including one created for a
   finish rerun. A reused checkout does not warm up again, even on a changed
   tree. `git diff HEAD^ HEAD` shows the checked changes. Only ignored outputs
   from a successful, clean warm-up are kept. On failure, crew can measure from
   the pre-warm state if it verifies cleanup and restore. Without
   `outwardWarmup`, scratch setup still waits for a saved test to run. Changing
   the command does not require recalibration.
   Optionally set `builderChecks` to a list of non-empty, one-line commands,
   such as a lint or one package's tests. The builder runs them before returning
   and reports each result in `notes`; the loop does not run them or read results.
   Optionally set `checksBy` to `"crew"` so the builder checks its work with
   `crew check` alone. It is then not given `builderChecks`. Set `compileCheck`
   to the one-line command that compiles or type-checks the changes, where
   `{files}` as its own word stands for the changed files, and optionally
   `checkTimeoutMs` (300000 when unset). These three settings are Blood only:
   Node refuses a record that has any of them.
   Optionally set `verificationBoundary` to an object with a required `policy`
   (`"ask"` or `"drill"`) and an optional one-line string `note`. No other keys
   are allowed. Unset or `"ask"` leaves the verification-boundary question in
   place. With `"drill"`, the planner plans offline proof and records unproved
   live steps for the phase gate drill, without asking whether to split the lane.
   Start snapshots the setting for planning and planning resumes.
   Optionally set `baseGaps` to an object with a required `policy` (`"build"`
   or `"prerequisite"`) and an optional one-line string `note`. No other keys
   are allowed. Unset means `"build"`: missing mechanisms the gate needs,
   including time-bound paths, stay in the lane. Separate features go under
   `## Follow-ups` in the plan for the operator to file without blocking the
   lane. Set `"prerequisite"` to opt in to the prerequisite question. With
   either policy, `drill` puts live-only mechanisms under `## Drill steps`;
   only mechanisms the offline proof needs are base gaps. Start snapshots
   the checkout setting for the lane, including resumes and finish passes.
   Use `fastChecks` instead for cheap checks the loop should run itself. Set it
   to a list of nonblank, NUL-free commands; omit it or use an empty list to
   skip the stage. Onboarding validates and keeps the fields. Start snapshots
   them for the lane and its finish passes. The loop runs the commands in order
   in the lane worktree after a builder turn, the path and symlink check, and
   any first-round base refresh, before per-test proof. This includes lanes
   that require no proof tests. A conflict-prediction move reruns fast checks
   and any required proof, including during a publishing recheck. Otherwise,
   only lock-file publishing rechecks run fast checks, after proof, on
   the clean, committed rebased head, so a command that scopes itself to the
   change must run everything on a clean tree. Unchanged-tree proof re-runs do not
   repeat fast checks. Commands split on whitespace without a shell and do not take
   the suite lock. Each attempt gets 120 seconds by default. Set `fastChecksTimeoutMs`
   to a safe integer from 1 to `2**31-1` to override the deadline in milliseconds.
   Each attempt writes a `fast-check` check row with the command, status, reason
   and elapsed seconds. After a builder turn, a green list continues to proof.
   A nonzero exit skips the rest of the list, proof, review and suite on that tree, and returns the
   command and bounded output to the builder as one must-fix item, spending
   rounds like a red proof. The first timeout gets one immediate retry with the
   same deadline. A second timeout or other unmeasured result continues to the
   next command, except on republish where it stops the pass. The loop reuses an
   exhausted timeout on the same measured input tree. Verification names each
   command with its latest unmeasured reason, or says it did not run.
   `crew lanes` and the `crew show` lane overview warn
   about any recorded fast-check timeout, even after a later pass. Fast checks
   do not replace the initial suite. A lock-file recheck can skip the second suite only if all
   commands pass without changing the Git worktree or `HEAD`. See
   [ADR-054 §1](../../docs/adr/adr-054-each-tier-runs-its-own-loop.md#1-the-rule)
   for the measured cost of finding cheap failures in the suite.
   With `suiteGate: "ci"`, crew can also suggest `fastChecks`. It records the
   failed steps of the CI each lane waits for, on that machine, and `crew inbox`
   suggests a step once two lanes have failed it without listing failing tests.
   A project with the default `lane` gate records nothing, and neither do lanes
   started under a personal `suiteGate: "lane"`. A test suite that
   fails before it names a test can be suggested too. `crew ci-checks list`
   shows the records and `crew ci-checks dismiss <id>` drops one.
   `crew ci-checks accept <id>` prints the script and asks first, since its text
   comes from a CI log that a pull request can influence; `--command <text>`
   overrides it. The script must pass in a scratch checkout of HEAD within
   `fastChecksTimeoutMs`, leaving its `git status` and HEAD unchanged, before one
   entry is appended to `fastChecks`. A `worktreeSetup` that moves HEAD there
   refuses the accept. `--check` keeps accepted entries that the
   draft lacks. Lanes
   started after that run it on uncommitted changes, so a step that compares with
   git (for example `git diff --exit-code`) needs a `--command` that does not.
3. For each other runner, add `match` (a file glob), `run`, and `calibrate`.
   `calibrate` holds `file` (a literal relative path matched first by this entry),
   `text` (the throwaway test source), and distinct `pass` and `fail` test titles. The source must contain a passing test and a test that
   fails in its own body. The runner must write JUnit XML to `{report}`. Its
   command can use `{file}`, `{title}`, `{report}` and `{stem}` as substitutions.
   Both absence exceptions require the old-source run to write no report and
   the build report to show a pass. Optionally set `manifest` to a bare file name
   such as `Cargo.toml`. If the nearest manifest above a test in the build is
   absent from the old-source commit, the new package's own test can prove
   (`base-package-absent`). With `newTestFile: true`, a test can prove if its file
   is absent from the old-source commit (`base-test-absent`). Neither exception
   has a red side: a vacuous test can pass. Commands are whitespace-split
   without a shell. Optional `setup` runs after tests are copied to the base.
   Optional `build` prepares runner artifacts alongside the builder, in entry
   order with one detached old-source checkout per build entry. Like `setup`,
   it takes literal arguments except for `{projectDir}`, with no title, file or report substitutions. It
   runs after `worktreeSetup` and before named tests are copied. `run` must pick
   up new or changed tests, recompiling as needed rather than replaying an old
   binary. Once a run holds a reusable old-source result for the base, nothing
   is prebuilt before the test names are known, and an entry whose named tests
   all reuse a result is not built. Proof waits for build results only for
   entries selected by the named tests with no reusable result. Crew skips or cancels setup and builds for unselected entries,
   but does not cancel a worktree add in progress. Proof and lane stops wait for
   that add to finish or reach `proofTimeoutMs`. Unconsumed builds started before
   test selection can survive builder retries on the same base; a base move or
   consumption discards them. There is no build-side prebuild.

   Rows without a warm build share a cold checkout. If a runnable row's build
   fails or is missing, all runnable rows fall back to that checkout. Each
   checkout runs `worktreeSetup` unless it is already known to have no runnable
   rows. Setup or cleanup failures are not bypassed. Builds use the effective
   `proofTimeoutMs`; a qualifying timeout retry prepares again at twice the
   first budget, capped at `2**31-1` ms. The proof check records the build
   outcome separately from the test rows, even if the cold proof passes.
   Omit `build` to keep the cold path.
   The only entry keys are `match`, `run`, `setup`, `build`, `list`, `manifest`,
   `newTestFile` and the draft-only `calibrate`. For example:

   ```json
   {
     "suite": "npm test",
     "proof": [{
       "match": "probe/**",
       "run": "node --test --test-reporter=junit --test-reporter-destination={report} {file}",
       "calibrate": {
         "file": "probe/calibrate.mjs",
         "text": "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('passes', () => {})\ntest('fails', () => assert.fail())\n",
         "pass": "passes",
         "fail": "fails"
       }
     }]
   }
   ```

4. Run `crew onboard --check <draft.json> --checkout <dir>`. Each entry with
   `build` gets its own scratch worktree, with the build run before its probes.
   Entries without `build` share a scratch worktree. Onboarding runs configured
   `worktreeSetup` in each tree before builds or probes, even with `proof: []`.
   It writes `project.json` in the project directory only when each passing title reads green,
   each failing title reads red by JUnit `<failure>`, and cleanup succeeds.
   No probe is left in the checkout. If cleanup fails, onboarding names the
   path it kept.
5. Write a brief with `skills/lane-brief/SKILL.md`, then run
   `crew start <brief>` in the checkout. No crew file needs to be committed.
   Start checks the hash against the external record, then saves the record,
   its directory, effective settings (including personal `suiteGate` and
   `suiteLock`), and the roster in `task/lean.json`. Proof measures old source
   using the saved `project.proof`, not configuration from that revision.
   Planning resumes, finish passes and publishing rechecks keep the snapshot,
   including `maxActiveLanes` and check budgets. `--accept` verifies the saved
   hash, suite and budgets, the finish evidence and the measured HEAD.

   Re-run `--check` after changing `suite`, `proof` or `worktreeSetup`. Other
   settings do not need recalibration. Changes affect new lanes only; keep
   scripts used by active lanes intact. Update crew only between lanes. If a
   lane saved only a hash, restart it from its brief. Inspection, abandon and
   closeout still work on such a lane.

## Setting up the project board (optional)

`board.json` in the project directory makes crew assign a lane's issue and move
its card. `crew/README.md`, "Project board and assignee", has the format and the
moves. No calibration is involved, and `project.json` stays as it is.

1. Run `crew onboard --boards --checkout <dir>`. It reads only: the linked
   boards with their columns, the signed-in account, whether its token may write
   boards, and a proposed `board.json` per board. Columns it cannot match by name
   are left out.
2. Show the operator the proposal and ask them to confirm or change the board,
   the assignee and the four columns. Never pick a mapping for them.
3. Write the confirmed draft outside the checkout and run
   `crew onboard --board <draft.json> --checkout <dir>`. It refuses, writing
   nothing, on a missing board or column, a login that cannot be assigned, or a
   token without the `project` scope (`gh auth refresh -s project`). Permission
   it cannot measure is reported as unmeasured and does not refuse.

`crew` on `PATH` is a launcher you set up; installing the plugin does not add
one. Without it, run `node <dev-team clone>/bin/crew.mjs` with the same verbs.
