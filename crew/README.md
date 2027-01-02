# crew — the lean runtime

One brief in, one lane out. Agents do the work; code only starts it, checks it
and records it ([ADR-052](../docs/adr/adr-052-agents-do-the-work.md)).
[`docs/plan-lean-runtime.md`](../docs/plan-lean-runtime.md) is the historical
plan, superseded by this README.

```
crew onboard [--check <draft.json> | --seats | --boards | --board <draft.json>] [--checkout <dir>] # migrate, calibrate, probe seats or set up a board
crew start <brief.md> [--checkout <dir>] [--allow-red-base] # worktree + journal + a detached lane
crew lanes [--all] [--json]                          # list lanes from their journals; Blood adds how long a running lane's stage has run
crew inbox [--all] [--json]                          # what needs the operator, here and on each peer
crew inbox snooze <id> <duration> | unsnooze <id>    # hide an item on this machine until it expires or changes
crew wait <lane> [<lane>…]                           # block until the first named lane is no longer running
crew leftovers [--since YYYY-MM-DD]                 # list open points from archived merged lanes
crew steps [--since <ISO date>] [--json]             # report lane steps, stops and conflict paths
crew show <lane> [<role>] [--json]                   # a lane's current stop, open review findings, checkpoint and seat sessions
crew pause <lane>                                    # stop a running lane after its current stage
crew finish <lane>                                   # report a stopped or ready lane; record a proven dead run
crew finish <lane> --accept [--notes <file>] | --return <file|-> | --abandon | --rebase
crew record-pr <lane> --pr <url>                     # record a hand-opened PR or repair a missing PR row
crew closeout <lane>                                 # remove a quiet merged lane's worktree, branch and checkpoint ref, archive its directory
crew closeout <lane> --discard                       # archive a stopped lane with no PR or a CLOSED PR
crew ci-checks list | dismiss <id> | accept <id> [--command <text>]  # failed CI steps of this project; accept adds a local check
crew viz                                             # serve the visualizer from the crew home
crew where                                           # the crew home, its branch and its commit; Blood adds the built binary
crew update [--force | --wait]                       # fast-forward the crew home to origin/main and rebuild what changed; Blood also builds and links the binary; --wait is Blood only
crew help | --help | -h                              # list the commands; Blood only
crew check [--test <file> <title>]                   # compile a lane's changes, run one test; Blood only, in a seat of an opted-in lane
```

`crew inbox` (`crew/inbox.mjs`) lists a lane that is stopped, ready for the
operator, done, unknown or has an unreadable journal, and a Claude session that
is waiting or a background session that is blocked. A done lane stays listed
until closeout, because the journal does not record a merge. Running lanes, busy
and idle sessions and snoozed items are counts, and `--all` lists them, except
that a running lane with the size line below is listed. A session
in a live lane's worktree is a lane's seat, as is a busy or idle one in a crew
scratch checkout, which `--all` still lists.
The text listing cuts a need after 240 characters. Sessions come from
`claude agents --json`, and an unrecognised state is listed as unknown. A source
that cannot be read is named with its reason and its counts are `null` (`unknown`
in text). It calls no model and changes no lane. `--json` prints one object with
`items`, `counts` and `sources`.

When the first review round of a lane holds 9 or more must-fixes, from the
reviewer and the tech-lead together, `crew lanes`, `crew show <lane>` and
`crew inbox` add `first review: N must-fixes; this lane may be too big, consider
splitting it`. The inbox shows it while the lane runs or is stopped, and that
item can be snoozed; a running lane's snooze also ends at a new stop or PR.
`--json` of `crew inbox` carries the count as `first_review_must_fixes`. The line
is a hint: it stops nothing and no seat sees it. It is read from the journal, so
older lanes show it too. No line does not mean the lane is small: a first round
with an unreadable or unrecorded review shows none.

The listing also shows this machine's pending CI-check suggestions (see
[CI checks learned from failures](#ci-checks-learned-from-failures)) and those
its peers report. They count toward `needs_you`, and `--json` puts them in
`ci_learning`, beside `items` and `sources`. A project whose history cannot be
read, or a peer whose suggestions are malformed, is named and makes `needs_you`
`null`. So does a peer whose suggestions would take its reply past 4 MiB: it
sends its lanes and sessions, and `crew inbox` on that machine lists them. When
not even that note fits in the reply, the reply omits `ci_learning`, so the
reader's total leaves those suggestions out with no warning. A peer running an
older crew shows none, and an older crew ignores the field. They cannot be
snoozed; dismiss one instead.

Item ids start with the machine: `.local` for this one, else the peer's name.
Peers are the `DEVTEAM_VIZ_REMOTES` entries, exported or in the crew home's
`.env.local`. Each peer must run a visualizer new enough to serve
`GET /api/inbox`, reachable over your loopback tunnel; an older one is reported
as unread (HTTP 404). Peers are read in parallel with a 10 second deadline each,
so a silent peer holds a listing for up to 10 seconds.
`DEVTEAM_INBOX_REMOTE_TIMEOUT_MS` changes the deadline (1 to 60000 ms). Snoozes
are kept in `~/.crew/inbox-snoozes.json` on this machine and never written to a
lane or a peer. A snooze ends early when a listing sees a new stop, question,
PR, `waitingFor` or session start time. A change that reverts between two
listings goes unseen. A session whose id another session
shares, or that has only a directory to tell it by, is listed and cannot be
snoozed.

`crew wait` (`crew/wait.mjs`) reads this machine's journals only. It returns at
once for a settled lane and prints every named lane that has settled. It counts
waiting for CI and a requested pause as running, and refuses an unknown name
before waiting. It has no timeout; ending it has no
effect on a lane. For a lane on another machine, run it there over SSH.

Both can differ from `crew lanes`. When a later launch (such as a rebase) died
before it recorded anything, they report `run-died` while `crew lanes` and
`crew finish` keep the earlier result. When `crew start` could
not launch a run, they report the lane as unknown rather than running. When a
returned run has started a stage and its decision is not yet recorded, they
report it as running while `crew lanes` still reads ready for the operator.

`crew` is `bin/crew.mjs`, or the binary that a Blood `crew update` builds in the
home's `bin` folder and links (`blood/README.md`, Install and update). The crew home is the checkout it
lives in (symlinks resolved), or `CREW_HOME` when set. The Blood `crew where`
adds a `binary` line: the built binary and its commit, `not built`, or
`commit not recorded`. State lives under `~/.crew/dt-<lane>/<lane>/`:
the brief, the task directory, the lane journal and every seat's session file.

`crew onboard --seats` uses seat startup's grant checks for each seated role and
tier. It checks adapter support, grant assets such as skills and `fff-mcp`, and
whether an advisor is a valid Pi cell. It judges the checkout you run it in (or
pass with `--checkout`): Pi MCP grants check for project MCP config and validate
the base Pi agent directory, and Muse `task-dir` seats need a readable Git
worktree. Startup still checks the lane journal, accepted plan and scope-based
skills, and prepares the seat's runtime files. A grant refusal is reported as
`unavailable` with its role, tier and reason, even if another role can use that
model. There is one model probe per distinct agent, model and effort, including
the advisor cell. The probe does not exercise tools or compaction. `--check`
still calibrates the project's proof commands and probes models without the
grant check.

`crew leftovers` reads archived lanes for the current checkout's GitHub `origin`,
newest published PR first. It uses the last PR row's time, not the merge time:
the last 14 days by default, or from `--since YYYY-MM-DD` at midnight UTC.
It shows open should-fixes, considers and unresolved outward items with any
recorded check states. For hand-finished lanes it shows verdicts and findings
recorded after the build that preceded the last review before publication.
It does not show reused passes or their findings. The reported findings,
including must-fixes, may have been fixed by hand. A lane whose commit row
records open-findings turns also gets an `Open-findings turns: N.` line, even
when N is 0; that line alone does not count the lane as listed.

Closeout records whether the copy was merged or discarded. For older copies
without a receipt, `leftovers` uses `gh pr view` to admit only merged PRs. It
also checks PRs recorded by hand after a discard without a PR. The final line
names lookup failures and unreadable journals separately from lanes with no
items. An unmeasured outward review, dropped outward items, unreadable outward
checks, or no recorded outward review on a lane that should have one (above the
mechanical tier and not hand-finished) are reported for that lane and not
counted as empty. A crew-published lane with no outward report and no tier in
its spec or journal gets `Outward review: tier unknown` and is not counted as
empty. Copies with neither a lane journal nor a receipt are counted as `no lane
journal`, outside the window totals.

`changed since` means the local default-branch ref for `origin` has commits
touching the cited file in the range after the published head. A squash or
rebase merge can count the PR's own commits as `changed since`. `unknown` means
Git could not measure that range or file. None of these labels says whether the
item still applies. The command does not fetch, run checks or act on items.

`crew steps` counts each live and archived run separately, including older `.archive-N` copies.
It includes runs whose first journal row is at or after `--since` (for example,
`2026-11-20`), or within the last seven days by default. `--json` prints the same
report as one object. Unreadable journals and journals with no usable first-row
time are listed with a reason and contribute no steps, stops or paths.

Each lane shows seat turns by role, suite runs and red suites, proof runs, and
hand decisions by choice. A minimal lane has one builder turn, no hand decision
and no extra seat turns. It has one suite run in `lane` mode, or no suite runs
and exactly one green CI check in `ci` mode. Build and judge lanes allow at most
one planner turn and one outward review in addition to the required ordinary
reviewer turn. Judge also requires one tech-lead turn.
Mechanical lanes have no planner or reviewer turn. The per-lane flag does not
require a PR.

After the first builder turn, the report lists each repeat and its journaled
trigger: `suite-red`, `fast-check-red` (a measured red fast check),
`proof-unproven`, `rebase-conflict`, `review-changes`, `finish-triage`, `replan`,
`ci-red`, `builder-continue`, `lead-bound-refund`, `lead-bounce`, `finish-return`,
`open-findings` or `unclassified` when the journal does not establish one.
A recorded `builder-continue`, `lead-bound-refund` or `lead-bounce` takes
precedence over the `open-findings` mark. If the lead sends the open-findings
fix back to the planner, the next builder turn counts as `replan`, not
`open-findings`.
Totals show minimal lanes out of lanes with a PR, repeats by trigger out of
all builder turns, red suites out of suite runs, red CI checks out of all CI
checks, and the number of excluded lanes.

**Stops by kind** counts stopped verdicts by reason, stage and observation role
when known. A verdict with no stage uses the last preceding stage start. Each
kind shows its stop count, distinct lane count, first and last recorded stop
times, and how many stops recorded each non-pass check bucket. Two stops of the
same kind in one lane count as two stops and one lane. Totals show lanes that
stopped at least once and lanes that stopped more than once, both out of all
listed lanes (including exclusions).

A kind is `new` if it did not occur in a readable lane whose first row falls in
the equal-length window just before `--since`. By default this compares lanes
started in the last seven days to lanes started in the preceding seven days.
These windows select lanes by their first row, not by when individual stops
occurred. JSON also lists each stop with lane, time, reason, stage, role and any
recorded operator question.

**Rebase-conflict paths** counts each path once per lane, out of lanes whose
journal has any `conflicts` list, including an empty list. Text shows up to ten
paths in descending lane count; JSON includes every path.

The command writes nothing and starts no child processes.

`crew closeout <lane> --discard` archives a stopped lane with no PR or a PR
GitHub reports CLOSED, clearing it from the default visualizer list. It also
archives a lane ended with `crew finish <lane> --abandon` or accepted before its
PR closed. A quiet lane without a journal can also be discarded. If the
journal shows a green publish stage with a PR but no PR row, `crew finish`
(report, `--return` and `--abandon`) and both forms of closeout refuse. Once
the lane is quiet, run `crew record-pr <lane> --pr <url>` with the URL in the
refusal, then close out after merge or discard after close. This repair also
works for a `done` lane. Both forms refuse live or uncertain ownership.
Discard refuses OPEN or MERGED PRs (merge then close out, or close then
discard), other finish records, and branch tips on neither a remote-tracking
ref nor the base. Plain closeout refuses dirt; discard forces removal only
after saving and journaling the final checkpoint. An absent worktree is
skipped on an ordinary discard retry; its branch is not checked.
The summary reports the checkpoint ref as deleted with its SHA, none, or not
checked. The remote branch and visualizer are unchanged. Closeout and discard
stop proven seat groups and report unproven ones (`reapLaneSeats` in
`crew/seat-reap.mjs`). If a Claude seat's group needs SIGKILL, they also stop
the shell commands it started in other groups, or say those were not checked
and may still be running. Before removing a present worktree, both commands also
send SIGTERM to individual processes whose executable resolves inside it, then
SIGKILL to those still running after five seconds. They report the PID,
executable, and whether the process was proven stopped. They report but do not
signal processes whose only link is their working directory, and say when working
directories could not be checked. Unproven stops and unavailable checks do not
block removal. If the worktree is already absent, its processes are not checked.

If closeout or discard names a `launch.pending` marker, confirm no run is live before
removing it by hand. With `maxActiveLanes` set, `crew start`, `crew finish --return`
and `crew finish --rebase` refuse and name any unreadable candidate journal.
A missing journal does not block admission.

`crew update` refuses unless the crew home is on branch `stable` with no tracked changes; `--force` only overrides the refusal when processes still run from the home. `crew wait` and `crew inbox` only read and do not count. The Blood `crew update --wait` waits for those processes instead of refusing, and a waiting one does not count for another Blood `update`; see `blood/README.md`, Install and update. The Blood `update` also refuses, before it moves the home, when the Blood toolchain that the fetched `main` pins is missing or another version; `--force` does not override that.

### Stop checkpoints

On each recorded stop, crew snapshots the lane's tracked files and non-ignored
untracked files at `refs/crew/<lane>/checkpoint`. This is a local commit with the
lane's HEAD as its parent. It does not move the lane branch, stage files, or
publish anything. `crew finish <lane> --return <file>` still uses the worktree.
A `run-died` stop recorded after a crash does not create a checkpoint. A failed capture leaves the stop unchanged
and records `checkpoint: null` and `checkpointReason` in the verdict.

`crew show <lane>` reports the last recorded checkpoint, including a newer
discard checkpoint, and flags a failed latest capture. `crew finish <lane>`
reports the SHA or failure reason on the current stop. In the repository that
owns the lane, use
`git show refs/crew/<lane>/checkpoint` to inspect the ref and
`git diff <older-sha> <newer-sha>` to compare two SHAs from the journal. To restore
files, run `git worktree add --detach <fresh-path> refs/crew/<lane>/checkpoint`
(or use the wanted SHA). Inspect that checkout and copy the files you want back
into the lane worktree before returning. Save wanted work before closing out.
Before forcing removal, discard saves the dirty worktree, checks its contents
again after reaping worktree and seat processes, and records the final SHA in
the journal before removal. Discard prints the saved SHA, which may be the same
as the stop checkpoint, and prints it again if it changes. Checkpoints omit
ignored files, index-only changes and files inside submodules. Either form of
closeout can delete the checkpoint ref. The archive records the SHA but does
not keep its commit alive. Run `git branch <name> <sha>` in the owning repository
before Git collects it.

### Open review findings at a stop

When the current stop came after a review, `crew show <lane>` and `crew finish
<lane>` list the open findings that a finish pass from that stop would import
from both seats: must-fixes, then should-fixes, each with seat, severity, ID,
location and the first line of its summary. Considers are only counted. A split
review shows the findings of all its parts. A paused lane gets the same list,
but `--return` resumes its own record. A lane with a recorded PR gets it too,
but `--return` refuses that lane.

The heading says `not reviewed since the last builder turn` when a builder turn
ended after the last review: the findings may be fixed, and no review has
checked it. When only one seat with listed findings has not reviewed since, the
heading names that seat. Findings that cannot be read, including omitted ones,
are listed as unread. A review or split part with no recorded verdict is named
as an unread record, because its findings are unknown.

While the outward review's batch is still owed to the builder, its open items
follow under `Open outward items`. After the batch they are not listed; those
still open go to the PR. An unmeasured or partly unreadable outward report is
named. An outward review whose report was not recorded is named as an unread
record. A lane that stopped before any review has no list. `--json` output is
unchanged.

## The model

**Agents do the work; code keeps it correct.** A lane starts from one P1 brief
(`source`, `closes`, `shape`, optional `out_of_scope`, `mechanical`, `generated`, `regenerate` and `wave`; absent `out_of_scope` means none. The
body has the quoted operator ask and bare Context pointers, or bare Context pointers alone for an issue; `crew start` quotes the issue body as the ask). `crew/loop.mjs` runs it. Default (`suiteGate: lane`) paths:

```
build:      plan -> rebase -> build -> refresh base -> [fast checks] -> per-test proof -> (project suite || review) -> outward review -> builder batch -> PR
judge:      plan -> rebase -> build -> refresh base -> [fast checks] -> per-test proof -> project suite -> (review || second review) -> outward review -> builder batch -> PR
mechanical: rebase -> build -> refresh base -> [fast checks] -> per-test proof -> project suite -> PR
```

A brief may name a sweep with `wave: <name>`: 1 to 40 lowercase letters,
digits and hyphens, starting with a letter or digit. When the lane opens or
reuses its PR, in the loop or through `crew finish --accept`, the PR gets the
label `wave:<name>`, and the label is created if the repository lacks it.
Labeling is best-effort: a failure changes no result, the journal records it
and `crew show <lane>` reports it. Without `wave` no label command runs. List a
sweep with `gh pr list --state all --label wave:<name>`.

Authors write bare `issue N` pointers in `## Context`, not a `## Referenced issues` section. For both issue and operator-request briefs, `crew start` fetches each distinct Context issue other than the source and puts its title and whole quoted body in that section immediately after Context. Planner, reviewer and tech-lead prompts include the section, as do mechanical builder prompts. Lead and non-mechanical builder prompts omit it. A Pi builder's compaction reminder can point to the started brief, which keeps the section. Referenced issues are context, not asks; only `closes` binds an issue. An unreadable reference refuses start before worktree creation and names the issue. An empty or whitespace-only body appears as `empty body` with its title. `PR N` pointers are not fetched. Finish passes use the same enriched run brief.

Ordinary reviewer and tech-lead prompts include a `## Do-not-flag list`: the reviewed repository's own copy when it has one, otherwise the plugin's `skills/review-procedure/references/do-not-flag.md`, which names the override path.

A done ordinary reviewer or tech-lead return includes `quality`, even when empty. It holds up to three report-only items under the [reviewer charter](agents/reviewer.md). Items do not affect findings, verdicts or builder feedback. The PR body shows distinct items from all review rounds in `## Quality`, after `## Open points` if present. For the same class and location, the latest item and reporting role win. Reuse items show both locations. The body has no cap of its own and omits the section if no review reported an item. An empty list or reused pass does not erase earlier items. A finish-ready body includes only quality reported in that finish pass. A mechanical lane has no quality list.

When the published commit holds `<repo>/.github/pull_request_template.md` with the `| Where | Before | Now | Proof |` header, a `**Needs` line and a `**Not covered:**` line, the PR takes that form ([`pr-template.mjs`](pr-template.mjs)). The builder returns the parts in `details.prForm` on every builder turn (the parts belong to the build in force, and a build without them falls back); a row says `test` only when the loop proved every test it names, otherwise `**none**`. The body described in this file then goes, unchanged, into one marked PR comment that later writes edit. If the comment cannot be written or confirmed, the same text stays in a folded `Crew report` block in the body. The `publish` or `pr-body` check row, and a `pr` row written after it, then record `reportComment: "unconfirmed"`, or `"unexplained"` when the edit that adds the line saying why there is no form failed too. That includes an earlier comment crew could not list or edit. A template crew cannot read or recognise, or missing or invalid parts (a NUL, an unpaired surrogate, or a title over 256 characters), leaves today's body with one line that says why. If crew had no recognised template when the builder of the build in force ran, the line says that the builder was not asked.

Crew does this only on a PR it can show it opened: its `gh pr create` came back green, or the body carries this lane's hidden stamp. The body is read together with the PR list, and another lane's stamp is no evidence. A CI repair uses what its own run found when it published. A republish relies only on a `pr` row marked `owned`: a row written before this change has no mark, and such a PR keeps today's body. `crew finish --accept` has no `pr` row. A `crew record-pr` row or a hand-finished row is no evidence, and such a PR gets the writes it gets without a template. An open PR listed without a readable body stops the publication before any write. A stamped PR found after a failed create is updated like a reused one. The form's title is on the PR only with the form body. Any other body crew writes over a form goes with the subject the PR was first published under, which the `pr` row keeps as `legacyTitle`; with the template gone, this lane's stamp is enough. The `pr` row also keeps `formShown` when a form was written or a PR of crew's was reused, so a later CI repair or republish still updates its title and comment. When the form and the folded report are too long for one body together (65,536 characters, or 131,072 bytes as one argument), the report is written first, then the comment, then the form, and a failed or dropped last edit is `pr-unmeasured`. When either one is too long on its own, the body stays today's with one line that says so. The journal's `body` stays crew's own text, with `prForm` beside it.

On judge lanes, review rounds start the reviewer and tech-lead independently on the same checked tree after a green suite (after proof in `ci` mode), including raised lanes and full moved-head rechecks. A lock-file recheck starts both seats after proof and fast checks instead. A proof-only publishing rebase starts neither seat. The tech-lead stage remains `second-review`. The loop waits for both returns before giving the builder both seats' findings and omission notices in one feedback list, or publishing after both pass. A halt from either seat drains and journals its sibling before the loop returns stopped. Ordinary publishing rechecks are free. Build and mechanical lanes do not seat the tech-lead by default.

A fixed-plan `crew finish --return` pass starts the reviewer and tech-lead together when both are seated, before the finish suite in `lane` mode. Each seat independently reuses its own pass on the same checked tree. Both must pass before the loop runs the suite or marks the finish ready. Only the reviewer spends a finish round; open-findings fix reviews stay free. A judge `crew finish --rebase` pass on a crew-finished lane seats both reviewers when review runs and counts those turns against its own budget.

In judge and finish rounds, including open-findings fix reviews, the tech-lead starts with what changed since its own last reviewed tree and what the change affects. The earlier verdict may be `pass` or `changes-needed`. The tech-lead can skip unchanged code it has no reason to doubt and may raise a must-fix anywhere in the lane diff. This reading order does not carry across runs, base moves or conflict turns. A publishing recheck keeps its existing instructions and limits.

On non-finish build lanes in `lane` mode, once all reviews return a valid `changes-needed` verdict, the loop requests cancellation of a still-running suite. Before another builder turn, it proves the POSIX process group absent and its pipes closed; if cleanup cannot be proven, it keeps the ordinary wait/completion/deadline path. Completed suites, red or green, keep their results, and passing reviews still wait for the suite. A cancelled suite journals `status: 'cancelled'` with elapsed `seconds` and retained output, not green or red. It adds no suite-repair finding and cannot supply the PR's suite citation; publication still needs a later green suite. The cost is potentially learning of a red-suite failure one round later. This cancellation rule does not apply to judge, mechanical, finish, proof or setup runs. See the dated issue-2459 amendment in [ADR-054 §2](../docs/adr/adr-054-each-tier-runs-its-own-loop.md).

A fix turn carries the red results back to the builder, then repeats configured fast checks, proof, the suite in `lane` mode, and any needed reviews. In build, judge and finish runs, each review role reuses its own latest verdict and findings if it passed the same tree id earlier in that run. When a review carries the builder's answers to outward items, no pass is reused: each seat gives a fresh review. A finish pass also reuses the tech-lead's latest journaled pass and its open findings on the same checked tree from before the stop, unless the stop was `published-rebase` or the pre-check refresh moves the base. Reuse journals `review-reused` with the role, tree and `pass` verdict, without seating the role or spending a review round or reserve review. A changed tree, a base move before review, or a latest verdict of `changes-needed` still requires review. A builder-resolved publishing conflict on a moved base also requires a fresh reviewer turn, even on the same checked tree. Tech-lead reuse and clean publishing rechecks are unchanged. When the tree changes, the earlier tech-lead should-fixes stay open until the tech-lead closes them, even if no fresh tech-lead review runs. If a fresh review runs, the tech-lead receives those points. Under [ADR-054 §1](../docs/adr/adr-054-each-tier-runs-its-own-loop.md), a red suite or proof with at least 30 seconds of run sleep credit (`sleep_credited_s`) gets one unchanged-tree re-run. Smaller credits still extend the time budget and are journaled, but do not trigger a sleep re-run. Both attempts are journaled. If the sleep re-run is also red, the lane stops with `red-after-sleep-rerun`.

Optional `environmentSignatures` in the project record lists non-blank strings such as `PoolTimedOut`. If a suite ends red with `exit-nonzero` and a literal signature occurs in stdout or stderr, the loop re-runs the suite once on the unchanged tree before spending a builder turn. Host sleep takes precedence and the two rules never stack. Another matching `exit-nonzero` red stops with `red-after-environment-rerun`; other second results follow their ordinary paths. The second check row names the triggering `environmentSignature`, and a green re-run is reported in the PR. This applies in `lane` mode in every tier and finish, including publishing rechecks, not to proof. An absent or empty list changes nothing. `crew onboard` validates and keeps the list without hashing it. `crew start` snapshots it for the lane and its finish passes; edits do not affect lanes already started.

Only the first check round of each start run or finish pass refreshes the base before proof. An unchanged base adds only fetch and base measurement, and still consumes that run's refresh. Later proof retries, review fixes and suite repairs start checks on the held base, including repairs after a publishing recheck. A new finish pass gets its own first-round refresh. If the base moved, the loop temporarily commits the measured lane paths, rebases through the existing ignored/generated-file rules, then soft-resets onto the new base, leaving the build uncommitted. Proof's old source is that fresh base. The next review stays counted; earlier findings remain, but delta/reserve/recheck limits do not. The `pre-check-base-move` journal row records old/new base and review intent. This move grants no rounds and spends none of `MAX_RECHECKS`. A dropped change stops `nothing-to-commit` before checks; a terminal fetch failure stops before snapshotting, with the existing ref-lock retries.

Once per review round, after configured fast checks and any required green proof, the loop fetches the base and predicts conflict on the checked tree without changing the checkout. On ref-lock errors it retries the prediction fetch up to twice, after one and two seconds. Unlike a terminal failure of the pre-check refresh, a terminal failure of the prediction fetch does not stop the round. The `conflict-prediction` row names the base commit (`null` if unknown) and the result. It includes paths on conflict, or the failing step and reason if unmeasured. Clean and unmeasured predictions leave the round alone. A conflict uses the measured base and the shared conflict-turn policy. The loop repeats configured fast checks, repeats proof if tests were named, and takes a fresh review with the same budget. This includes finish and lock-file reviews even when no tests were named, but not proof-only rechecks, mechanical rounds without review, or post-push CI repairs.

In a fixed-plan `--return` pass (except for a clean publishing recheck), after either pre-review base move, or after a builder resolves a conflict, the reviewer starts with what changed in the lane since its last complete ordinary review. The journal saves that review's base and checked tree after an accepted verdict, including `changes-needed`. For a split, every part and the seam, if present, must be complete. Outward review and pass reuse do not replace the snapshot. On a moved base, the prompt separates lane changes from new base commits and asks where they meet. A must-fix may be anywhere in the lane diff. If the snapshot is absent, unreadable or the comparison cannot be measured, the reviewer takes the full diff. The reviewer envelope row records the scope and any fallback reason. Planning resumes do not import a snapshot.

After ordinary reviews pass and local checks clear, build and judge lanes run one fresh, read-only, unsplit [outward review](agents/charters/outward.md) on the reviewer seat. Its done return contains only `details.items`, not a verdict. It checks sibling entry points, readers and copies, failures and unknowns, check order, and documentation. `## Outward review` lists valid items, says the list was empty, or names why the turn was not measured. Resolved items keep both locations and show only the first sentence, without `Fix:`. All other items keep the full summary and fix. A mixed report keeps the valid items and records how many were dropped and why, both in the PR body and in the journal. A nonempty list with no valid item is refused. The report cannot block publication on its own.

Every non-doc item goes to the builder unchecked, with no limit on their number. For each, the builder writes one test that fails because of the item, fixes it, and saves the test's bytes under the task folder. It may leave an item with a reason (`no-writer`, `item-wrong`, `unreachable-by-test`) and a `path:line` citation. If it fixes an item and cannot write a test for it, it gives the reason and the production `writer`: that item is fixed without a test, not left, and stays unresolved. A return that leaves an item out goes through the ordinary envelope repair, whose prompt shows the items and their candidate paths again. If a continued builder does not save a test again, code takes the latest one saved for that item. After the last fix clears checks, code runs each saved test on the tree from before the fix, where it must be red, and on the fixed tree, with the project's proof runner or Node fallback. This uses no model. A test that is green or unmeasured before the fix is recorded as such, and its item is not called reproduced. A batch resumed by `crew finish` is still measured on the tree from before it was first sent. If that tree is not known, its saved tests are recorded as unmeasured before the fix (`pre-fix-tree-unknown`) and its items stay unresolved; they still run on the fixed tree.

Saved tests run in disposable worktrees of the pre-fix tree and of the checked tree, with project worktree setup run once per checkout. They run up to two at a time, each in its own checkout, with warm-ups one after the other. A checkout that is retired or cannot be restored is dropped, and the other one runs the remaining tests. No seat is given these checkouts. Shell and test processes are not filesystem-sandboxed. If process cleanup is unproven the loop retires that checkout without reuse or removal. The loop compares lane HEAD, index and the Git worktree fingerprint around each run. It stops on an unmeasured or changed lane without restoring it. This comparison does not measure ignored lane files, shared Git refs, restored edits or paths outside the lane.

The initial builder batch contains all open `should-fix` findings from both seats, outward `docs` and every non-doc item. The reviewer and any tech-lead get the items and the builder's answers as `contextOnly: true` feedback in each fresh review until all participating seats pass, including across finish passes. A lane stopped in the old flow before its batch sends every non-doc item, with any recorded check as context. A batch that had already run keeps its recorded results, and code reruns its saved repros. The lead cannot accept a builder return in place of those answers: it bounces the builder or escalates. A saved test's rerun counts only for the tree it ran on. A later repair, or a rebase onto a moved base, can change the tree of the published commit. The PR then says the test passed on an earlier tree and was not rerun. If that commit's tree cannot be read, the PR says the published tree was not measured and the lane continues. In both cases the item stays unresolved in the PR, in `crew leftovers`, at closeout and on the board.

After deciding whether to send the initial batch, a review can trigger another batch by leaving open a `should-fix` whose normalized ID was absent from that seat's open `must-fix` and `should-fix` feedback at review start. This includes reviews after ordinary repairs and on a returned finish pass. The seat is shown its open findings, and a finish tech-lead's first prompt also shows the imported blockers as context, not feedback. Reporting an open ID again as a `should-fix` or `consider` updates that finding; a `must-fix` under that ID leaves the open point until a closure. A different defect takes a new ID. When a blocker hides the finish reviewer's open should-fix with the same ID, closing the blocker leaves that should-fix open. A closed ID can be used for a new finding, and `consider` never reserves an ID. Carried IDs and reused passes do not trigger a turn. The new batch includes all open review `should-fix` findings, but no docs or repros. Must-fix repairs take precedence. The loop allows at most two repeats, three turns total. The journal and PR body record the count and whether the cap prevented another turn.

A turn counts when it starts. An accepted builder return completes the batch. So does a measured no-op on a batch without outward items. A batch with outward items owes their answers, so a measured no-op does not complete it. If the turn stops first, finish can resend the work still pending, including docs and outward items for an interrupted initial batch. Publishing rechecks do not start another turn in the live run, but if the lane stops, finish can act on new should-fixes from those reviews within the same cap.

Reviewer findings and docs still need reviewer closure evidence. Only a measured pass of a saved test on the fixed tree (after a red run before the fix) resolves an item. Other items stay listed in `## Outward review`; `## Open points` shows unresolved review findings, docs and the latest `consider` findings. There is no second outward review or check stage. A non-doc item that no builder answered, for example because the turn cap ended first, is listed as not answered by the builder. This also applies before `finish-ready` and after a planning resume, without refilling the fix allowance. Mechanical lanes skip it. Publishing rechecks, CI repairs and `crew finish --rebase` retain the report without running new checks. If finish or rebase cannot replay the recorded checks, it keeps the report, notes that the checks were unreadable, and leaves non-doc items unchecked without checking or rerunning them.

`## Open points` groups points with the same location after trimming and
folding line breaks, in first-seen order. A single point uses
`- <severity>: <summary> (<location>)`. When a location has several points, the
first line uses `- <severity> <ID>: <summary> (<location>)`. Docs points use
`outward docs` as the label and, when shown, the public outward item ID.
If the location matches an outward item's location, the first line shows both
IDs and only the point's first sentence. Each additional point keeps its ID,
severity and first sentence on an indented line.
A first sentence ends at the first period followed by a space, or uses the whole
summary if there is none. It is capped at 200 Unicode code points, including
`…` if cut.

Before publishing, each lane still commits and rebases. If Git still reports added-then-deleted (`AD`) paths after commit, `publish-unstage` removes only those entries from the index. The publishing rebase still refuses any other uncommitted changes. Initial finish, pre-check, prediction and publishing rebases share up to three builder conflict turns per run. After the first turn, the attempted base must differ from the previous turn's base. A conflict that gets no turn or remains unresolved stops `rebase-conflict`. After a successful conflict rebase, a gapless `insufficient` continues on measured progress under the lane's shared cap, or goes to the lead with its envelope. The follow-up keeps the resolution and spends no conflict slot. An escalation without a question goes back to the builder under the normal bounds. An escalation with a question stops `seat-escalated` without undoing the rebase. Failed moves restore uncommitted work only when cleanup is proven. If Git drops the commit as already upstream, the lane stops.

Build and judge lanes, including planning resumes, may publish a moved head without repeating the suite or reviews. The rebase must need no builder conflict turn, all three path lists must be measured, the lane must touch the same paths before and after the rebase, and the base's changes must share none of those paths. Both names of a rename count. The loop keeps the rebased commit, repeats proof against the new base if the lane named tests, and requires a clean worktree at that exact head before publishing. It does not fetch again or spend a recheck or review round. The `recheck-scope` row and PR Verification identify the reviewed commit, both bases and the rebased commit.

If the rebase meets the same conditions but shares only lock files, build and judge can keep the rebased commit and skip only the suite. The loop repeats proof, requires every configured fast check to pass without changing the Git worktree or `HEAD`, and starts a new scoped review in each required seat. The `recheck-scope` row records `suite: "skipped"`, `reason: "lockfile-only"` and the shared paths. PR Verification names both bases, the rebased commit, the lock files and the green fast checks. In `lane` mode it names the commit the suite checked. The final clean-worktree and exact-head check still applies. If review asks for changes, the loop soft-resets onto the new base and the builder's next change needs the suite again in `lane` mode.

The loop stops `recheck-bound` if it needs another counted publishing recheck after spending three (`MAX_RECHECKS`). A lock-file recheck counts toward this bound. A lock-file candidate falls back to the full recheck if fast checks are absent, proof or a fast check is not green, or a check changes the Git worktree or head. On either shortcut, `red-after-sleep-rerun`, `proof-timeout`, `base-build-unmeasured`, `base-report-malformed` and `base-red` stop the lane instead of falling back. Rebases that qualify for neither shortcut also take the full recheck. On that path each seat can reuse only its latest pass on the same tree, except the reviewer after a builder-resolved conflict that moved the base. Clean publishing recheck reviews cover unresolved findings, lane code altered by the rebase, and where the base's changes meet the lane diff. After a builder-resolved publishing conflict, the judge tech-lead keeps this recheck scope, including lane code altered by the conflict turn, when it can be measured. The reviewer starts from continuity or takes the full fallback. The `recheck-scope` row records `review: "fresh"` and, on judge, the tech-lead's scope in `techLeadReview`. A clean recheck falls back to a full scope in two cases, and the `recheck-scope` row says which: the scope is unmeasured (`scope: "unmeasured"`, `reason: "scope-unmeasured"`), or a fast check on a lock-file candidate changed the worktree or head (`scope: "measured"`, `reason: "fast-check-write"`). After a fast-check write no seat reuses an earlier pass. Finish returns still repeat checks on a moved head and do not take the publishing shortcuts. Mechanical lanes still re-prove the committed rebased head and rerun the suite in `lane` mode, except that the [Blood loop](../blood/README.md) skips the suite after a clean disjoint rebase. See [ADR-055](../docs/adr/adr-055-planner-defines-the-work.md#amendment-2026-11-22-skip-the-suite-after-a-lock-file-only-publishing-rebase-2538) for the built-in lock-file names.

### Choose the suite gate

Set `suiteGate` in the project record to `lane` (the default) or `ci`. Choose
`ci` only when required PR checks run the suite. Personal `~/.crew/settings.json`
can force `lane` for all new lanes with `{"suiteGate": "lane"}`; any other
personal `suiteGate` value makes `crew start` refuse before creating a worktree.
`ciTimeoutMs` is a safe integer from 1 to `2**31-1` ms (default 3,600,000).
Onboarding validates the gate and timeout without hashing them. Start snapshots
both for the lane, including planning resumes and finish passes. Edits affect
only new lanes.

Before creating a worktree in `ci` mode, `crew start` gives GitHub 30 seconds
to list push runs for the fetched base commit. It refuses a measured red as
`base-red: <sha> <run url>`. Use `--allow-red-base` for a lane that fixes the
base. Start does not wait for running checks and allows an unmeasured read.
It records the result in a `base-ci` journal row when it boots. In `ci` mode the
loop appends another `base-ci` row after a pre-check move, a conflict prediction
move or a publishing rebase onto a new base commit, including a hand `--rebase`. A failed read is recorded
as `unmeasured` and never stops the lane. `lane` mode records none, and only
start refuses.

`crew lanes` and the visualizer show the newest recorded state per base,
not live CI, and count lanes stopped on each matching base run. `crew lanes
--json` includes the lane's `base_ci` snapshot or `null` if none was recorded.
The start refusal is separate from the post-PR `ci-base-red` stop.

In either suite gate, a measured red from the [base fast checks](#project-record-and-lane-settings)
stops the lane as `base-red` without another seat turn. Fix the base before
returning a finishable unpublished lane.

`ci` lanes never run the local suite, including on a publishing rebase or in a
finish pass. They keep fast checks, proof and the applicable reviews. Commit
Measurements and PR Verification say that the required checks gate the change
and that no suite ran in the lane. `crew finish --accept` does not need a suite
check row or wait for CI.

After opening and recording its PR, the loop reads required checks immediately
and every 30 seconds, within `ciTimeoutMs` of awake time. A nonempty report of
only `pass` or `skipping` on the pushed head ends the lane `done` if the PR
is open or merged. While the PR is open, a pending check keeps it waiting
and a settled `fail` on that head goes to CI failure handling. A settled
`cancel` counts as `fail` if its linked Actions job reports a failed step. If
no required check failed, the loop looks for a failed step in cancelled or
failed non-required jobs in those same linked runs. A confirmed failure is
`ci-red`; the `check: ci` wait row records the job link, original bucket and
failed step's name, and marks non-required jobs with `required: false`. A
settled cancellation without a confirmed failed step stops as `ci-unmeasured`,
as do a moved head or a merged PR without a green report. A closed, unmerged
PR stops as `ci-unmeasured` with `pr-not-open` even if the checks pass. The loop
waits within the ten-minute grace if GitHub still reports the parent of the
confirmed repair commit. With no required checks reported ten awake minutes
after push or remote confirmation, a measured empty read stops as
`ci-no-required-checks`, or `ci-unmeasured` if the PR reports a merge conflict.
Failed reads retry; an undecided wait stops at `ci-timeout`.

The loop reads failed Actions logs and strips terminal controls. A literal
`environmentSignatures` match reruns those runs' failed jobs once per head with
a fresh timeout. The completed attempt's job list can settle stale failed or
cancelled required checks and supply the recorded job ID and link, but only
the required rollup can turn green.
Another match stops `red-after-environment-rerun`. Before a
repair, the loop compares the failure with the newest completed push run of the
same workflow on the base that was not cancelled; a failed run with cancelled
runs above it counts as missing evidence. A failed base run with all of the same test names
(or, when the PR log has no test names, the same failed job name) stops
`ci-base-red`. Missing logs or different base evidence can still lead to repair.

For a repairable red, the builder gets check names and links, failing tests and
files when extracted, and bounded logs. The loop repeats fast checks, proof and
the tier's reviews (reusing passes on the same tree), then pushes a new commit
without rebasing. After pushing a reviewed repair, the loop updates and confirms
`## Open points`, `## Quality` and the existing `## Outward review` report, including check results, in the same PR body before waiting again.
The same display rules apply as on initial publication.
A reviewless mechanical repair leaves the body alone. With the repository's
template form, those sections are in the crew comment, and a repair updates the
form and that comment, on a mechanical lane too. The builder's CI repair
turn is free, as is any fresh review on an ordinary CI repair. A fresh review
on republish counts against that pass's three-round review budget.
A non-done repair return stops the lane. There are
at most two CI repair turns; a third repairable red stops `ci-red`. `check: ci`
rows separate waits, reruns and base comparisons. `crew steps` counts only waits
as CI checks. `crew lanes` keeps the PR URL visible throughout.

After a terminal CI stop, fix the branch by hand. Then use
`crew closeout <lane>` once merged or `crew closeout <lane> --discard` once closed.

If a **done** lane's recorded PR is still open and now conflicts with its base,
run `crew finish <lane> --rebase`. The checkout must be clean on the lane
branch. The push uses a lease on the admitted PR head, so it cannot replace a
newer remote commit. The conflict builder gets the lane's brief and its plan
if available. For a crew-finished lane, the builder also gets open reviewer
should-fixes; on build or mechanical tier, open tech-lead should-fixes stay
under `## Open points` and are not sent to the builder.
The pass runs fast checks and the local suite in lane mode, or
fast checks and the required PR checks in CI mode. `--rebase` does not resume a
stopped lane.

`crew start` uses the project record's current `maxActiveLanes`. Return and
rebase use the cap saved at the lane's start and do not count that lane against
it. Return checks lane state before admission. On
`max-active-lanes`, retry when a slot frees. On `lane-admission-busy`, retry after
the other admission finishes. The 30-second wait is for the admission lock, not
a free slot. With no cap set, no admission lock is taken.

For a crew-finished lane, admission uses the head recorded in the journal. A
builder-resolved conflict gets fresh proof and reviewer continuity or full fallback; a clean rebase uses the publishing recheck scope. The loop updates the PR body with open review
points, quality items carried from earlier reviews and updated by this pass,
and builder notes. It updates the body again when required CI checks pass.
On initial publication and updates, `How:` shows up to 300 Unicode code
points of joined builder summaries, ending with `…` if cut. `## Builder notes`
shows notes in full if they fit within 1,500 code points and GitHub's
65,536-code-point body limit. When notes need to be cut, the preview also ends
before the first line containing ```` ``` ```` or `~~~`. If that is the first
line, only the cut notice appears. The notice names the task file with the full
notes.

For a lane closed with `crew record-pr`, admission pins the live PR head only
if it matches the local tip. If an accepted plan is invalid or inaccessible,
`--rebase` warns and gives the conflict builder the brief only. If
added-then-deleted paths appear after admission, the pass stops `dirty-worktree`
and lists the paths without unstaging them. The loop skips proof and review and
leaves the PR body alone. CI still gets the signature rerun and base comparison,
but no builder repair turn.

### Project record and lane settings

Crew stores project settings in `~/.crew/projects/github.com/<owner>/<repo>/project.json`.
The directory comes from the checkout's GitHub `origin`, with owner and repo
lowercased. Missing or non-GitHub origins are refused. The record directory
and each component below the crew root must be real directories, not symbolic
links. The project record and project roster must be regular files, not links.
The personal roster may still be a link. Run `crew onboard` to copy legacy
`.crew/project.json` and `.crew/agents.json` without overwriting any external
files. Once copied, the repository files can be deleted. After any copy,
bare `crew onboard` validates the record; if it is not onboarded or is stale,
the command exits 1 and points to `crew onboard --check <draft.json>`. Use
that command for a fresh record or changed commands; see the
[onboarding guide](../skills/crew-onboard/SKILL.md). No crew files are needed in
the repository.

Start validates the external record and saves it, its directory, the effective
settings and the roster in `task/lean.json`. Planning resumes, proof, rechecks
and finish use that snapshot. Recalibration affects only fresh starts. Update
crew only between lanes. A lane that saved an onboarding hash without a valid
snapshot must restart from its brief to run proof or use finish `--accept`,
`--return` or `--rebase`. Inspection, `--abandon` and `closeout` still work.

Set `maxActiveLanes` in the project record to a positive safe integer to cap
active lanes sharing a Git common directory. Return and rebase use the cap
saved at start. Crew counts
live or unproven starters, reserved launches and active runs, including returns
and rebase claims. Ordinary `ci` waits and ended lanes without an active claim
do not count. At the cap, admission refuses with `max-active-lanes`.

With a cap set, `crew start` holds the project admission lock from counting
slots until it reserves one with a `start-locator` journal row. It releases the
lock before launching the lane. The lock serializes admission, not execution:
`lane-admission-busy` means the lock wait expired, not that all slots are taken.
On Linux the lock is an abstract socket, which is scoped to one network
namespace: processes in different namespaces that share the repository and
crew root are not serialized, so each can take the last slot.

Set `suiteLock` to `true` in the project record to queue project suites across lane processes and worktrees. For every lane started on this machine, set `{"suiteLock": true}` in `~/.crew/settings.json`. Either key being `true` enables the lock; a missing or `false` personal key leaves the project value in charge. The preference applies across repositories, but the lock lives in the Git common directory, so repositories with separate common directories do not queue each other.

Set `suiteSlots` only in the project record, to an integer from 1 to 8 (default 1). With the lock on, a suite takes any free slot up to its lane's count or waits without a guaranteed order. Without the lock, the count is still validated but has no effect. Slot 1 keeps the original directory and epoch records; older runners use only that slot. With different counts, the largest count among the locked lanes bounds concurrency.

Set `reviewPartLines` in the project record to a positive safe integer to split large reviews. Unset, or at or below the limit, the reviewer takes one turn. The limit counts added plus deleted lines in the checked diff, or in the review delta in later rounds. A continuity review counts and assigns only the change in the lane's own code; new base commits do not count. If continuity falls back to the full diff and its size is unmeasured, the review runs in one turn. Paths in directories named `test`, `tests` or `__tests__`, and files named like `*.test.*`, `*.spec.*`, `test_*.py` or `*_test.*`, count zero but are still assigned. Binary and mode-only changes also count zero. Renames are counted as a deletion and an addition.

Above the limit, the loop packs changed paths by directory up to the limit and gives an oversized file its own part. If this yields only one part, the review runs unsplit. Otherwise, each part gets a concurrent reviewer turn. The reviewer inspects the tracked diff and reads files in full only for the assigned paths, including untracked and deleted files. The reviewer reads other code only to check a caller, callee or contract of assigned code. For earlier findings in Feedback, the reviewer may also read their locations and the code needed to carry or close them. The seam gets one extra turn to check cross-part behaviour with the whole diff as context. Each turn lists every `must-fix` and at most five `should-fix` and `consider` findings together, and `findings_omitted` counts only the omitted `should-fix` and `consider` findings; any must-fix blocks the round. All of those turns spend one review round together. The loop takes the first three quality items in assignment order for the logical reviewer. The judge's tech-lead review is not split.

`crew start` reads the personal file once and snapshots the effective lock and project count for the lane, including planning resumes, finish passes and publishing-rebase rechecks. Edits do not affect running lanes or require re-onboarding. A missing personal file is fine. If the file cannot otherwise be read, is not a JSON object, or has a non-boolean `suiteLock`, start names the file and key and refuses before creating a worktree. `suiteGate` is validated separately. Onboarding does not read the personal file. Proof, worktree setup, onboarding and builder checks are not locked, and lane concurrency is unchanged.

Acquisition waits at most two hours of awake time, separately from `suiteTimeoutMs`, which starts after acquisition. The suite's journal `check.result.suite_lock_wait_s` records total measured elapsed acquisition seconds, including suspension. `suite_lock_sleep_credited_s` records acquisition sleep credit separately from the suite subprocess's `sleep_credited_s`. Measured zero may be absent. If sampling is unavailable, acquisition credit is `null` with `suite_lock_sleep_credit_reason: 'clock-unavailable'`, and ordinary elapsed-time enforcement remains in effect. An acquired lock records `suite_lock_slot` (1-based). A bounded wait stops unmeasured with `suite-lock-timeout` and `suite_lock_holders`, the last observed holder or unknown state for each eligible slot. `suite_lock_holder` still reports slot 1 for lock failures, including `suite-lock-unavailable` on I/O or resolution failures. Holder details include lane, host, PID/start identity, process group and live/dead/unknown state when available. Only proven-dead ownership is reclaimed, never an old timestamp. An unreadable or uncertain owner stays unknown and is not reclaimed; a surviving suite process group also prevents reclamation after its launcher dies. To clear an unknown or wrongly live-judged holder, first ensure no suite in any worktree is running or waiting, then remove `<git-common-dir>/crew-suite-lock/` to clear all slots (resolve the common directory with `git rev-parse --git-common-dir`).

Suite, proof (base/build, setup and listing), `fastChecks`, `worktreeSetup` and `outwardWarmup` commands receive `CREW_LANE`, the lane name, overriding an inherited value only in the child environment. Project scripts can use it to name separate databases, ports or containers. This is independent of suite queueing and affected-package selection; onboarding and `crew ci-checks accept` have no lane name to supply. These commands can use `{projectDir}`
for an absolute script path, for example `node {projectDir}/suite.mjs`. Crew
substitutes the path without a shell or a change to the working directory. The
project directory cannot contain whitespace. Keep scripts used by running lanes
intact; the snapshot saves the commands, not the scripts' contents.

Optional `builderChecks` in the project record is a list of non-empty, one-line commands. Its lines appear verbatim in a `## Project checks` section of build, suite-repair, CI repair and finish builder prompts. Builders run them and report each result in `notes`. The loop never runs them or reads their results; no journal row or PR line reports them, and they do not replace the configured gate. Editing the list does not require re-onboarding.

Optional `verificationBoundary` in the project record accepts only a `policy` of `"ask"` or `"drill"` and an optional one-line string `note`. Unset or `"ask"` keeps the planner's question when the gate cannot verify a live step. With `"drill"`, the planner and lead do not raise that question or propose a separate task. The planner plans offline proof and lists the remaining live steps under `## Drill steps` for the phase gate drill. The PR copies that section with the usual issue-token rewrite. `crew start` validates the object before creating the worktree and snapshots it for the lane, including planning resumes. Edits do not affect running lanes or require re-onboarding. For phase planning before a lane starts, use the external record.

Optional `baseGaps` in the project record is an object with a required `policy` of `"build"` or `"prerequisite"` and an optional one-line string `note`. No other keys are allowed. Unset means `"build"`. With `"build"`, the planner and lead keep missing mechanisms the gate needs, including time-bound paths, in the lane and record the decisions in the plan. They list separate features under `## Follow-ups` for the operator to file without blocking the lane. The PR copies that section with the usual issue-token rewrite. Set `"prerequisite"` to opt in to the prerequisite question. With either policy, `verificationBoundary: {policy: "drill"}` limits base gaps to mechanisms the offline proof needs; live-only mechanisms belong under `## Drill steps`. Changes to decided semantics or caller-visible behaviour, and needs only the operator can meet, still require escalation. Onboarding and `crew start` validate the object. Start snapshots the setting for planning, resumes and finish passes; edits do not require re-onboarding or affect running lanes.

Optional `fastChecks` in the project record lists nonblank, NUL-free commands for the loop to run. An absent or empty list does nothing. `crew onboard` validates and keeps the settings; `crew start` snapshots them for the lane and its finish passes. Editing them does not change the onboarding hash or affect lanes already started.

After a builder turn passes the worktree path and symlink check, and after any first-round base refresh, the loop runs the commands in order before proof, even when no tests are named. A conflict-prediction move reruns fast checks and any required proof without another build turn, including during a publishing recheck (see the issue 2671 amendment in [ADR-055 §6](../docs/adr/adr-055-planner-defines-the-work.md#6-the-loops)). The loop splits each command on whitespace without a shell and runs it in the lane worktree without the suite lock. The default deadline is 120 seconds per attempt. Set `fastChecksTimeoutMs` to a safe integer from 1 to `2**31-1` to override it in milliseconds. Publishing-only checks otherwise skip fast checks except on lock-file rechecks, which run them after proof. A lock-file recheck runs fast checks on the clean, committed rebased head, so a command that scopes itself to the change must run everything on a clean tree. Unchanged-tree proof re-runs do not repeat fast checks.

Each attempt writes a `check` journal row with `check: 'fast-check'`, the configured `command`, input `tree` (`null` with a `treeReason` if unmeasured), `result.status`, `result.reason` and elapsed `seconds`. After a builder turn, if all commands are green, the loop continues to proof. The first nonzero exit returns to the builder with one must-fix item naming the command and carrying bounded output, under the same round rules as a red proof, unless the base checks below stop the lane. No remaining command, proof, review or suite runs on that tree. The first timeout gets one immediate retry with the same deadline. The retry row records `retry: true`. A second timeout or other unmeasured result continues to the next command without a must-fix item. On republish, an unmeasured result stops the pass. The loop reuses an exhausted timeout for the same command and measured input tree without writing another check row. A changed or unknown tree requires a new attempt. Verification in the PR body or finish report lists each unmeasured fast check with its latest reason and names any configured command that did not run. A later green result clears the warning in Verification. `crew lanes` and the `crew show` lane overview warn if any fast-check attempt timed out, even after a later pass. Fast checks do not replace the lane suite or required CI checks. See [ADR-054 §1](../docs/adr/adr-054-each-tier-runs-its-own-loop.md#1-the-rule) for the measurements behind the stage.

Before publication, a red fast check or a qualifying proof failure triggers
configured fast checks in a detached checkout of the base. A proof with no
build-side report for any unproven test is one such failure. The `base-fast-check`
stage covers setup, checks and cleanup and runs at most once per `onto` commit
per run. Its `check` row has `onto` and an inline `result` with `status` and
`reason`, plus `command` and `outputTail` if a command fails or `kept` if checkout
cleanup cannot be proven. There is no separate output file. Only red stops the
lane as `base-red`; green or unmeasured leaves routing unchanged.

#### CI checks learned from failures

`fastChecks` are written at onboarding, and CI changes later. Crew records the
failed steps of CI that a lane already waits for, so only a project with
`suiteGate: "ci"` learns anything. A project with the default `lane` gate records
nothing and gets no suggestion. Nothing watches CI after a lane ends. A project
that changes to `suiteGate: "ci"` needs no other step, unless the machine's
personal `~/.crew/settings.json` sets `suiteGate: "lane"`: that turns learning
off for every lane started there, and `crew ci-checks list` says so.

When a lane's CI is red, each failed job that is not shown to fail the same way
on the base goes into
`~/.crew/projects/github.com/<owner>/<repo>/ci-learning.json`, on the machine
that ran the lane: lane, time, workflow, job, step, job link, the step's `run:`
script, its duration in CI and whether the lane's diagnosis listed failing
tests. No model is called and no log is kept. A
value that could not be read is `null` with a reason, as is a script that holds a
control or format character other than newline and tab. A failure whose log was
not read or was empty has `tests: null`: it still counts, and the list and inbox
say that its failing tests are unknown. A failed required check
with no verified Actions job is kept with what is known and is never suggested.
Past 200 rows the history is compacted: the oldest rows that no suggestion reads
are dropped first (failures with failing tests, incomplete rows and a lane's
earlier failures of a step). The latest qualifying failure of each step and lane
stays, so the file can hold more than 200 rows. A failed read or write is noted
as `learningError` on the lane's `ci` `stage-end` journal row and changes nothing
else. The CI repair prompt names each failed step.

A step is suggested once two different lanes of the project have failed it. The
same step means the same workflow, job and step names, so a renamed step counts
as new. A failure that listed failing tests never counts. That is the only test
exclusion: a test suite that fails before it names a test can be suggested.

`crew ci-checks` (`crew/ci-checks.mjs`) finds the project from the checkout's
origin (`--checkout <dir>`, else the current directory). `list` shows the
recorded steps, and how many lanes have failed an accepted or dismissed step
since that decision. `dismiss <id>` stops a suggestion. `accept <id>` prints the
exact script and asks before it runs anything, because the text comes from a CI
log that a pull request can influence. `--command <text>` replaces the recorded
text, and is required when none was recorded or it holds a masked secret
(`***`). The script runs with `bash` under `set -eo pipefail`, and first prints the
step's workflow, job and step names. It runs in a scratch checkout of the current
HEAD after `worktreeSetup`, within `fastChecksTimeoutMs` (120 seconds by
default). A scratch checkout is not a
sandbox: the command runs as you. `worktreeSetup` must leave HEAD on that
commit, or the command is not run. Only a green run that leaves the checkout's
`git status` and HEAD as they were changes anything: the script is saved in the project folder and one `bash {projectDir}/…` entry is appended to
`fastChecks`. Lanes started after that run it, on the builder's uncommitted
changes, so a step that compares with git (for example `git diff --exit-code`)
needs a `--command` that does not. `crew onboard --check` keeps accepted entries
that the draft lacks. To remove an accepted check for good, delete
its entry from the project record and then dismiss the step, or its old failures
suggest it again.

`DEFAULT_ROUNDS` in `crew/loop.mjs` bounds seat rounds. When the reviewer's last round returns `changes-needed` or a red suite, `reservePending` and `reserveSpent` grant a reserve re-review after repair; once spent, the loop stops at `round-bound` before another builder turn. `MAX_ENVELOPE_REPAIRS` in `crew/loop.mjs` permits one envelope repair turn.

A brief may choose `mechanical: true` for a change with no behaviour to judge. With no named test, its PR states `proof: none, mechanical lane, not reviewed`; the operator reviews the diff before merging. In the ordinary unpublished loop, protected paths restart it as judge and builder insufficiency restarts it as build.

Optional `worktreeSetup` in the project record is a non-blank command split on whitespace without a shell, like a proof entry's `setup`. `crew start` runs it once in the new worktree before launching the lane, with a 10-minute timeout. Failure or timeout is printed and recorded in the journal as red or unmeasured but does not stop the lane. If git reports changed or untracked paths after setup, start names them and refuses to launch; ignored paths are allowed. Proof uses the same budget in each old-source checkout, before its prebuild or, in the cold checkout, before running tests. Once named rows are known, a tree with no runnable rows skips setup. Any setup failure that blocks a runnable row stops proof unmeasured with `setup-failed`; `setupReason` retains the command's reason. Saved outward tests run up to two at once, each in its own disposable checkout, which runs `worktreeSetup` once with the same budget. A proof command must tolerate two runs at once with the same `CREW_LANE`. A setup failure records the run as unmeasured with `setup-failed` without stopping the lane. Changing or adding the command requires onboarding again.

Optional `outwardWarmup` uses the same command syntax and `{projectDir}` as
`worktreeSetup`. Use it to compile the changed packages. It runs after setup in
a fresh outward checkout, with `CREW_LANE` and the `proofTimeoutMs` deadline.
The first checkout starts during the outward review, on the tree from before the
fix. A reused checkout does not warm up again when it moves to the fixed tree.
After a warm-up with unproven cleanup, later checkouts of the lane run are
prepared without a warm-up.
`git diff HEAD^ HEAD` shows the checked changes. A successful warm-up that only changes ignored outputs makes
them part of the restore point. If the command fails or changes other
files, the run can continue from the pre-warm state once crew has verified
cleanup and restore. Crew skips the warm-up in Git reftable checkouts.
Without the setting, scratch setup waits for a check.
Changing it does not require onboarding again.

Optional personal `~/.crew/settings.json` key `runEndCommand` names a non-blank,
NUL-free command. Project settings and lane specs cannot select it. The runtime
reads it when a run ends, splits it on whitespace without a shell, and appends
four separate arguments: lane name, ending, payload, and checkout path. It runs
once in that checkout. Endings and payloads are `stopped` with the stop reason,
`pr` with the opened PR URL, and `finish-ready` with literal `finish-ready`.
A finish-ready notification does not mean a PR opened; a later successful
`crew finish <lane> --accept` sends the `pr` notification after recording acceptance.
For a loop-published `ci` lane, notification waits for the CI result: `pr` on
green, `stopped` with the reason otherwise. Reporting, return/abandon decisions
and refused publication do not notify.

The command uses `runSuite` with a five-second awake-time budget and bounded
process-group cleanup (up to 150 ms TERM grace plus 1,000 ms reap wait). Output
is bounded and discarded, not printed or included in the lane result. A separate
`run-end-command` journal event records the ending, payload, configured command,
timestamp and execution status, reason, exit code, signal and timeout flag.
Settings, execution and notification-journal failures never change the lane's
result. Invalid or unreadable settings get a best-effort unmeasured event;
unknown measurements are null. An absent file or key does nothing and adds no
event. No notifier program is supplied. A run whose process dies cannot notify;
dead-run recovery does not send a notification retroactively.

The lane name is the brief's file name. `crew start` runs the `standard` shape
only; `finish` (ADR-051) is the second entry path. `crew finish <lane> --return <file>`
resumes a planning stop before any build, or starts a finish pass on a finishable
post-build stop, provably dead run or ready lane. Pass a notes filename or `-`
to read stdin through EOF, not inline text. Empty stdin is refused as
`finish-unreadable`; an empty file is accepted. The guidance stands for the
whole run and a new return replaces it.
A pre-build planning stop resumes in the same lane, branch and worktree, preserving
seeded files and previous returns and sessions. An accepted current planner done
return with an unresolved lead decision resumes at the lead; otherwise the planner
reruns with the previous evidence. Planner and lead receive labelled operator guidance
and the stopped lead's question. A lead bounce can revise the plan. Once the plan
is accepted, the lane runs its normal tier checks with fresh round budgets and
the start-time gate. The lane opens and records the PR without `--accept`. Merging stays with the
operator. Another planning stop before any build can resume the same way.
Baseline-only stops still refuse. Post-build passes stop at `finish-ready` for
`--accept` and cannot reopen planning: abandon, close out with `--discard` and
restart from the brief when the build needs a new plan (ADR-051).

`crew pause <lane>` records a pause request and returns at once. It signals no
process, so work under way finishes. The loop reads the request before it starts
the next stage, and between stages also before another seat turn or a suite or
proof re-run. Work running side by side (suite with review, reviewer with
tech-lead, the parts of a split review) is one unit: it runs to its ordinary end,
with its own re-runs, repair turns and lead consults, and the request is read
after it. The saved outward tests, run before and after the fix, are one unit. The
lane then stops with reason `paused`, names the last finished stage, and releases
locks and seats as for any stop. `crew lanes` shows `(pause requested)` until
then. A checkout that cannot be read at the pause stops the lane `runner-threw`
instead, naming what could not be read. The command refuses, and writes nothing,
for a lane that is not running or already has a recorded PR. A lane that
finishes or stops for another reason first keeps that outcome, and the request
has no effect on a later run.

Resume a paused lane with `crew finish <lane> --return <file>`; an empty file adds
no guidance, and plain `crew finish <lane>` only reports the stop. The lane goes on from its
next stage with the same plan, results and round budgets; this is not a finish
pass. An ordinary lane publishes by itself, without `--accept`. A paused finish
pass still stops at `finish-ready` and waits for `--accept`.

Leave the checkout alone while the lane is paused. `--return` compares it with
the record made at the pause: branch, HEAD, index (with intent-to-add and its
per-file flags), tracked files (content and file mode) and untracked files that
are not ignored. It reads every tracked file, including those Git is told not to
check, and compares submodules and nested repositories by their own HEAD, index
and files. A warning from Git, or a name that is not UTF-8, counts as
unreadable. If any of these differ, or cannot be read, it refuses with
`finish-worktree` and writes nothing. It names a changed branch or HEAD and lists
up to 40 unreadable and 40 changed paths. Restore them and return again; the lane
stays paused. The resumed run compares once more before it does live
work. If the checkout changed in between, it stops `paused` again without a reset,
clean, uncommit or seat turn, so the edits are kept. The resumed run ignores
inherited Git repository and index settings, `GIT_CONFIG_COUNT` and
`GIT_CONFIG_PARAMETERS`, as the comparison does, and turns off
`GIT_GLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS`. A base that moved during the
pause is not a checkout change: the lane fetches it and rebases before it
publishes. `--abandon` and `crew closeout <lane> --discard` work as for other
stops.

A `--return` pass whose branch equals its base after the initial rebase still runs the build; a later pre-check move that drops the change, or the commit stage, can stop `nothing-to-commit`.
In a `lane` mode finish pass, the first repairable suite red after applying ADR-054 §1's re-run rules gives the builder its one repair turn. The repair repeats proof and the suite, and repeats review for each seated role without a reusable pass on the same checked tree. The finish report lists only reviews actually performed. After repair, the suite must pass, either on its first attempt or on a permitted re-run. An unmeasured suite stops without repair.
`crew finish`, `crew record-pr` and `crew closeout` record a `run-died` stop
before continuing if the run is proven dead and has no ending row. If a green
publish stage shows a PR but the PR row is missing, closeout and
`finish --return` refuse without recording the stop; `crew record-pr` records
it during repair. The stop records when the death was found, not when it
happened. `crew show` and `crew steps` label the interval since the last
journal row as unattributed.
A claim whose run is provably gone is taken over. A committed
build with no remote branch is uncommitted and finished if HEAD is the commit or
its journal-recorded one-commit rebase. The latter is reset onto the rebase base;
the journal records `finish-uncommit`. A return that needs a slot and hits
`max-active-lanes` refuses without writing, before recording a dead run or
claiming the decision. Retry when a lane reaches `ci`, stops or finishes and a
slot frees. `--return` also refuses with `finish-rounds-spent` once the review rounds in
`FINISH_REVIEW_ROUNDS` in `crew/checks.mjs` are spent. If review cannot be reused
after the one suite-repair turn, it is free. The repair starts checks on the held
base; a conflict prediction can still move it before review without charging a
round. A first-round pre-check move still requires a fresh, counted review, so a
spent cap stops it. A post-suite moved-head recheck review remains free and runs even when the cap is spent. On `--accept`, issue tokens in the measured
text and notes are rewritten; issue numbers appear only on trailer lines.

If a builder turn in the `build` stage leaves HEAD at a different commit, the lane stops `head-moved` before proof. The verdict records the held checkout commit (`base`) and the observed HEAD (`head`). Conflict turns are exempt.

If every unproven named test timed out on the old source or the build, the loop retries proof once at twice the first budget, capped at 2^31−1 ms. A test whose build side is measured red does not count as timed out: the proof stays red and goes back to the builder. The journal records both attempts. If the retry also times out, the lane stops `proof-timeout` without another builder or lead turn. The verdict observation shows each timed-out test, which side timed out, and the retry's `proofTimeoutMs`. To raise `proofTimeoutMs`, edit the external record and restart the lane from its brief. During build proof, if any unproven test has another reason, the proof stays red and builder feedback includes the timeout rows too.

The proof check records selected old-source prebuild outcomes in `result.build` as `{entry, status, reason}`, with a zero-based `proof[]` index. A failed build or `missing-prebuilt-index` can fall back to a cold run. The record remains even if the cold run proves the tests. It is separate from `rows[].build`, which describes the test on the build side. When prebuild disposal fails during a stop, `cleanup-unproven` remains the verdict reason. Its observation keeps cleanup evidence, `stoppedFor` and the original nested `observation`. `crew finish` still prints the original escalation summary and question.

For a configured `proof[]` runner, after the package and test-file absence checks, `proveTests` (`crew/proof.mjs`) classifies a base build failure by the paths named in that run's stdout or stderr. A mention of the row's own test file or support path gives `base-test-uncompilable`. If only another row's path copied into the same base checkout is named, the reason stays `base-does-not-build`. If no copied path is named, the reason is `base-build-unmeasured`. Paths match as literal repo-relative strings, including within absolute paths. None of these reasons proves a test. Target selection remains the project runner's responsibility.

If a configured base runner exits 0 and writes a JUnit report that proof cannot parse (one that is not valid UTF-8, whose XML declaration names another encoding or XML 1.1, with a testcase anywhere other than directly in a suite, or with a `failure`, `error` or `skipped` element wrapped inside another element of its testcase, included), the row gets `base-report-malformed`, not a base build failure. This comes before the package, test-file and named-path checks above. Those checks explain a base run that failed; this runner reported success. A written report rules out both absence exceptions regardless of exit code, and so does a report that cannot be read. The row records `reportBytes` (the file size in bytes) and `reportHead` (the first 500 characters). The temporary report is deleted after proof.

If every unproven row has no base state, has either of these two reasons and is green on the build, the proof is unmeasured. A proof with at least 30 seconds of sleep credit runs once more first, as a red one does. If the lane's fast checks fail on the base, it stops `base-red` instead. Otherwise it stops with no builder turn: `base-report-malformed` if all unproven rows carry that reason, `base-build-unmeasured` otherwise, including when the reasons are mixed. If any unproven row fails the stop conditions, normal proof handling continues.

For malformed rows, read `observation.rows[].base.reportHead` and `reportBytes` in the stop. If needed, use `task/lean.json` → `project.proof` to run the same command on the base by hand. For build failures, read stdout and stderr in the proof's check artifact. After fixing the environment, resume an unpublished lane with `crew finish <lane> --return <file>`. If the command itself must change, recalibrate and restart. After publication, fix the PR by hand instead.

An onboarded finish pass uses the saved suite and proof budgets and journals each effective timeout. `--accept` validates the saved record against the lane's hash, suite and budgets. It requires green evidence from the current round at those budgets (or a verified automatic proof retry), and HEAD must still be the measured commit. The decision row records the start and finish onboarding hashes.

Every loop is bounded, every envelope is
validated against a closed protocol (P2) and refused if it does not parse, and
the loop adds no other gate: no host-load gate, no dispatch-time baseline, no measurement that holds work. Journal writes do not throw into the caller. A failed session-file write fails the turn (`crew/lean.mjs`, `guardedAppend`). The operator decided on 2026-11-12 to keep it: a turn with no recording cannot be inspected with `crew show`.

ADR-055 §12 routes a builder escalation or a done lead escalation without `details.question` back to the same seat. As an operator-selected exception, planner, reviewer and tech-lead `insufficient` or `escalate` returns stop `seat-escalated` with a valid `details.question`, falling back to `summary`. No usable planner artifact or completed review is required. A non-done lead `decision: escalate` stops `lead-escalated` with the same fallback; valid bounce/accept decisions keep their routing. On build and judge and in finish runs, a builder's `insufficient` goes to the lead with its envelope unless it names no `details.gap` after a turn that changed the worktree, in which case it continues without a round up to the lane's progress cap. Finish suite-repair turns, CI repair turns in any tier, and all non-finish mechanical builder turns do not continue this way. A non-done finish suite-repair or CI repair return stops with `round-bound`, or with `seat-escalated` for an escalation with a question. Outside CI repair, non-finish mechanical insufficiency restarts as build. The lead routes other builder insufficient returns to the builder or planner where available, or escalates a §12 case. A choice the lead supplies in a bounce must already be made by the base or the issue; a new interface or harness shape is a §12 escalation. The lead's last consult in a phase is marked last; a phase reset or refunded bounce can reopen consults, and a spent lead bound stops for the operator with a question drawn from the held envelope and lead decision. A builder bounce after a changed builder turn refunds the lead round up to the shared cap of 6 continuations and refunds. For a builder held at its round bound, the last completed turn can refund once, unless the held feedback carries a must-fix id from the same seat in the previous consult. A planner bounce or an unchanged or unmeasured turn spends the bound; finish runs follow the same rule. Repeated failures with the same evidence stop as `no-progress` without a seat decision. On build and judge lanes the planner's P2 `details.tests` decides whether P3 proof is required; an empty list means no criterion is machine-checked. A mechanical builder may name no test.

Seat definitions are `crew/agents/<role>.md`; their frontmatter supplies the
default model, agent (`claude`, `pi` or `muse`), effort, skills, `requires`
and extensions, and the body is the charter. Tiers are
`mechanical`, `build` and `judge`; a tier entry overrides how a seat runs there
or unseats it. `crew/agents.mjs` resolves a tier and `crew/protocols.mjs` holds
the brief, envelope and agent-definition validators. ADR-055 §7 raises lanes to judge for the planner's reason or a match against the project's protected paths; it never lowers them.

`protectedPaths` in the project record is the only source of protected paths. An absent or empty list protects nothing. Use literal repo-relative entries, not globs. For example, `["migrations/", "config/billing.toml"]` protects the entire migrations directory and only the billing file under config. `crew onboard` validates and keeps the list without hashing it. `crew start` snapshots it for the lane, including planning resumes and finish passes. Later edits affect only new lanes and do not require re-onboarding.

Set `laneOverlapStop: true` in the project record to check a planner's accepted
file list before the next build. Crew compares it with other open lanes'
branch diffs against their bases, their recorded planner scopes, and the files
of open PRs in the same GitHub repository. Trailing slashes are ignored. A path
matches itself or anything under it, in either direction: `crew` overlaps
`crew/loop.mjs` but not `crew-tools`. The question lists the longer path.
Branch diffs do not include uncommitted peer worktree edits. A source crew
cannot read is named in the run log and journal. Only a confirmed overlap stops
the lane. Unset or `false` leaves the check off. `crew onboard` keeps the setting
without hashing it. `crew start` snapshots it for the lane, including planning
resumes and finish passes. A finish pass that reuses the plan does not scan it
again.

At a `lane-overlap` stop, use `crew finish <lane> --return <file>` (or `--return -`
for stdin). The question lists the shared paths and holder IDs. Put one of these
on the first line:

- `chain`: record the choice and leave the lane stopped. Chain does not wait
  for admission or use a slot under `maxActiveLanes`. Crew creates no dependency.
  `crew finish <lane>`, `crew show <lane>` and `crew lanes` report Chain in place
  of the question. After the named holders merge, run
  `crew finish <lane> --return <file>` again with ordinary guidance. Crew does
  not resume the lane for you.
- `merge-order: lane:other pr:42 lane:this`: accept the overlap. Use exactly the
  IDs from the question, including this lane, ordered first to last. Put any
  guidance on later lines. This return needs a slot when `maxActiveLanes` is set.
  You can replace Chain with a merge order on the same stop without requesting a
  new plan first. Once accepted, the order cannot be changed on that stop.
  `crew lanes` shows all recorded orders even before this lane opens a PR. The
  orders are advisory. The resumed lane follows its usual checks and publishing
  rules. New holder/path pairs on a revised plan can stop the lane again.

Local roster files layer project `~/.crew/projects/github.com/<owner>/<repo>/agents.json` over personal `~/.crew/agents.json` over the committed defaults. They may change only `agent`, `model`, `effort`, `advisor`, `wait_s` and `tiers`; the charter and other fields stay with the plugin. Start validates the layers and records the effective run fields for every tier, even without override files. Later plugin or override changes do not reseat that lane, including finish passes. Like `effort`, `wait_s` can be set on a role or tier; tier values win over role values. A named tier entry replaces that tier's lower-layer run fields rather than deep-merging them, while retaining the definition's non-run fields. The journal records file hashes and effective cells. See [ADR-060](../docs/adr/adr-060-local-roster-overrides.md).

A frontmatter tier override replaces only the fields it names and keeps a raw override model id exactly as written, with no namespace translation. A provider failure does not reseat the seat on another cell: the retry ladder in `crew/acp/provider.mjs` backs off and retries, and once the retry bound is exhausted the lane stops with the provider failure named.

### Project board and assignee

Crew can assign a lane's issue and move its card on a GitHub project board. It is off until `board.json` sits beside the project record in `~/.crew/projects/github.com/<owner>/<repo>/`. With no file, crew makes no `gh` call for it, writes nothing and prints nothing.

```json
{
  "assignee": "@me",
  "project": { "owner": "octo-org", "number": 5, "field": "Status" },
  "columns": { "started": "In progress", "review": "In review", "stopped": "Blocked", "done": "Done" }
}
```

`assignee` is a login or `@me` (the default, the account `gh` uses on that machine). `project` and `columns` come together; without both, crew only assigns. `field` defaults to `Status`, and each column may be left out. Unknown keys, wrong types and a symbolic link make the file invalid: crew warns and the lane goes on. Crew reads the file at each move, so a correction reaches running lanes. Set it up with `crew onboard --boards` (reads only, proposes a file) and `crew onboard --board <draft.json>` (checks the draft against GitHub, then writes it). Neither recalibrates the project record.

The issue is the brief's `closes`. With `closes: null` and `source: issue N`, issue N gets the `started` move only. It is always in the repository the project directory names. When the number names a pull request or an issue moved elsewhere, crew writes nothing and warns `wrong-issue`.

| Move | When |
|---|---|
| `started`, and the assignment | The run that `crew start` or `crew finish --return` launched makes it first, beside its first stage. Not on a `chain` answer or `--rebase` |
| `review` | The PR is recorded: by the loop (beside the CI wait), `finish --accept` or `record-pr` |
| `stopped` | A run ends `stopped` for any reason but `paused`, or `finish --abandon` |
| `done` | `crew closeout` archived a merged lane and the issue is closed |

Assigning adds the login and removes nobody. A missing card is added. A closed issue gets no move but `done`, and an open issue gets no `done`. `review` and `stopped` leave a card in the `done` column; `started` moves it when the issue is open. Archived cards are left alone.

One run makes its moves one after another, so a run that stops while `started` is still under way ends with its card in the `stopped` column. The run ends only when its last move has ended or run out of time. No move looks at other lanes, processes, claims or journals.

Crew rereads the issue's state and the card before each column write, and reads the issue and card back after. A column that differs is written once more. A move gets 20 seconds in all and never changes an exit code, verdict, journal or PR. Every `gh` call, `crew onboard` included, gets `GH_REPO=<owner>/<repo>` of the lane's repository, so a `gh` wrapper that picks the account by repository picks the right one.

Each attempt is one row in `task/board.jsonl`, with the wanted value, the value read and a reason for each of the assignment and the column. The run writes the lines of its own moves to its log. `finish --accept`, `finish --abandon`, `record-pr` and `closeout` print one line, and `crew show <lane>` warns while the latest attempt failed, or when it cannot read the log.

Assigning needs the `repo` scope. Boards need `project` too (`read:project` is not enough): run `gh auth refresh -s project`.

Not seen: another lane for the same issue, on this machine or another (when one of them stops, the card can show the stopped column while the other still runs); an earlier run of the same lane (a stopped run can still be finishing its `stopped` move when a quick `crew finish --return` launches the next run, so the card can show the stopped column while the returned run works); a run that is killed (its card stays until a later `finish --return`, `finish --accept`, `finish --abandon`, `record-pr` or, after a merge, plain `closeout` moves it; bare `crew finish` and `closeout --discard` move nothing, so move a discarded lane's card by hand, or run `finish --abandon` first where it is accepted); and a change someone or a GitHub workflow makes after the read-back.

## Runtime feature map
| Feature | Where it lives | ADR | Doc |
|---|---|---|---|
| Readgate | Shared policy: `crew/pi/extensions/readgate.ts`; Claude hooks: `crew/adapters/claude-readgate.mjs` | - | - |
| FFF | `crew/adapters/adapter-pi.mjs` | - | - |
| Advisor | `crew/pi/extensions/advisor.ts`, `crew/agents/builder.md` (advisor model) | [ADR-047](../docs/adr/adr-047-the-advisor-is-a-roster-seat.md) | - |
| Skeletonread (Muse) | `crew/pi/extensions/skeletonread.ts`, `crew/mcp/crew-extras.mjs` | - | - |
| Subagent | `crew/pi/extensions/subagent.ts`; Claude native scout: `crew/adapters/claude-scout.json`, hook in `crew/adapters/adapter-claude.mjs` | - | - |
| Per-test proof | `crew/proof.mjs` | [ADR-055](../docs/adr/adr-055-planner-defines-the-work.md) | - |
| Seat skills | `hooks/skill-gate.mjs` (skill-map selector, not a registered hook) | ADR-050 ([decision](../docs/adr/adr-050-seat-skills-are-granted-not-pasted.md)) | [Seat skills](../docs/adr/adr-050-seat-skills-are-granted-not-pasted.md) |
| Memory | `crew/memory.mjs` | - | - |
| Visualizer | `visualizer/web/src/lib/LeanRunDetail.svelte`, `visualizer/web/src/lib/LeanWaterfall.svelte` | - | [Visualizer](../visualizer/README.md) |
| ACP | `crew/acp-client.mjs` | ADR-036 ([decision](../docs/adr/adr-036-acp-seat-transport.md)) | [ACP decision](../docs/adr/adr-036-acp-seat-transport.md) |

A Muse seat with the `subagent` grant needs an executable `pi`, either an
explicit binary or one found in an absolute `PATH` directory. If none resolves,
the seat refuses to start with `grant-unsupported`.

**The seats** (ACP sessions configured by `crew/agents/<role>.md`):

| Seat | Job | Repo writes |
|---|---|---|
| `planner` | explores the code and writes the plan: criteria, properties with tests, and tasks | none (task dir only) |
| `builder` | edits the repo and names tests to prove | lane checkout |
| `reviewer` | ordinary verdict and findings, outward report | none |
| `lead` | answers an escalation with one closed decision | none |
| `tech-lead` | judge loop's automatic second review | none |

`requires` is validated and carried in the definition, but no check reads it since the required-skill proof was removed (#2323). Scope is context, not enforcement
(ADR-045): a lane may write any file. Pi and Claude seats refuse `skeletonread`; Muse offers it through the `skeleton` and `retrieve` tools. Pi scouts skip automatic loading of repository context files.

Readgate tracks delivered ranges through the last real line, not the blank after a trailing newline. For whole-file reads and shell file operands, missing paths are left to the tool to report. Readgate still records inspection errors such as permission failures.

A seat's `wait_s` must be a positive safe integer in seconds. When no override sets it, the seat definition supplies it, or it defaults to 2400 seconds. Start freezes the effective limit for each tier, including this fallback, for the lane and its finish passes. The timer in `crew/acp/seat.mjs` starts after ACP setup; setup has its own budget, `ACP_SETUP_TIMEOUT_MS` plus `ACP_FIFO_WAIT_MS` in `crew/acp-client.mjs`, as a fixed cost on top of `wait_s`. A Claude seat's prompt states its limit. Eligible Pi and Claude builder turns can also get a warning near the limit.

Claude Code 2.1.295 or later is required for these hooks to block calls on
failure: the read-only/signal Bash hook (on both read-only and repo seats) and
the scout Agent/Task hook. When enabled, each blocks its matched calls if it
cannot run. The FFF and readgate hooks keep their existing failure behavior.

### Claude readgate and compaction

Claude seats with `readgate` use the same whole-read, direct Bash read and
repeat-read rules as Pi. Each seat turn tracks its own delivered ranges. Claude
Code applies its own Read result limit; the hook does not change the output.
After compaction, the hook clears the ranges and pending reads and writes a
`claude_compaction` row to the lane journal. Claude does not report token counts
to the hook. A builder gets the absolute path to its brief and, if one exists,
to its accepted plan on the compact restart. Claude seats still refuse
`skeletonread` and advisor grants.

Only Claude builders set `CLAUDE_CODE_AUTO_COMPACT_WINDOW=233000`, aiming for
compaction around 200,000 tokens with the documented 33,000-token margin. The
actual trigger can vary. Other Claude seats use Claude Code's default, even if
the operator's environment sets that variable.

### Pi compaction

Crew does not set or enforce Pi's context limit. To set a threshold for one
model, merge this into your Pi settings (normally `~/.pi/agent/settings.json`):

```json
{
  "compaction": {
    "modelOverrides": {
      "openai-codex/gpt-6.2-sol": { "reserveTokens": 300000 }
    }
  }
}
```

With Sol's 500,000-token window, Pi automatically compacts above about 200,000
context tokens (500,000 minus 300,000). The override applies to every Pi session
using that model and those settings, not just builders. It also applies to
other seats and scouts using those settings, including when Crew copies the
settings into a Pi MCP seat's agent directory.

After a saved compaction, readgate forgets all delivered ranges. Reads already
in flight still obey the byte cap, but their results do not count as delivered
in the new stretch. Failed or aborted compactions leave the ledger alone. The
line and byte limits, handed-file exceptions, and repeat rule between
compactions are unchanged.

After a saved compaction in a working Pi ACP builder prompt, readgate steers a
short reminder to re-read the task instructions if needed. It lists the absolute
paths of the started brief and selected plan only if those files exist. A final
compaction does not start another model turn just to send the reminder.

Readgate tries to append a `compaction_reminder` row to `journal.jsonl` with
`turn_id` and the `brief` and `plan` inclusion flags. The outcome is `sent`,
`failed`, or `skipped-final`. `sent` means Pi accepted the message, not that the
model received it.

In the lane's `journal.jsonl`, count distinct `pi_compaction.attempt_id` values
by `turn_id` (and `spawn_id` for a scout). Recording is best effort and
failures are not reported. A turn with no rows may still have had compactions.
This includes turns from before recording was added. Start and end rows share
an ID. If only a start was recorded, its `outcome` is `null`: the end was not
observed. A `null` `tokens_before` or `summary_usage` is unmeasured; the
accompanying `_reason` field says why. Seat and scout spend totals exclude
compaction summary tokens. Add measured `summary_usage` from end rows
separately.

### Host sleep

On macOS, `crew start` and `crew finish` launch `caffeinate -i -w <run-pid>` after the detached run starts. This blocks idle sleep only, for that run's lifetime. It does not keep the display on or prevent lid-close sleep. Other platforms, or a missing `caffeinate`, start normally without an assertion.

Seat waits, the CI wait, suite-lock acquisition and all `runSuite` subprocesses (suites, proofs, fast checks, worktree setup, onboarding, and git/gh checks) sample a monotonic elapsed clock at intervals of at most 25 ms (shorter for the remaining budget). A gap strictly greater than 5,000 ms credits the gap minus the scheduled interval before testing expiry. Clocks that exclude suspension produce no suspended gap and need no credit. This is a heuristic: a sufficiently long event-loop stall can also earn credit. Seat setup deadlines and provider backoff budgets are unchanged, as are the values and defaults of `wait_s`, `suiteTimeoutMs` and `proofTimeoutMs`. Work that spends its budget awake still times out.

Credited seconds appear as `sleep_credited_s` on `seat-turn` rows and in suite, proof, fast-check and CI `check.result` objects. Proof sums credit once across its subprocesses, including setup, probes and cleanup. Measured zero may be absent. If sampling is unavailable, `sleep_credited_s` is `null` with `sleep_credit_reason: 'clock-unavailable'`, and ordinary elapsed-time enforcement remains in effect. A proof containing any unavailable measurement reports an unknown total. Seat `seconds` remains wall duration, not the credited budget. Suite-lock acquisition has a separate two-hour awake budget: `suite_lock_wait_s` includes suspension, while `suite_lock_sleep_credited_s` reports its credit without adding it to subprocess credit. Acquisition uses the same zero/unavailable conventions, with `suite_lock_sleep_credit_reason: 'clock-unavailable'` when credit is `null`.

Sleep does not repair a lost provider connection: that turn fails normally and gets the existing single rerun. A genuine `seat-unmeasured` stop still needs inspection and recovery, not a larger limit.

An `acp-seat-deadline` cut means the turn used its full wait limit. An `acp-permission-stall` cut can happen earlier: a granted `edit` is followed by 120 seconds on the sleep-credited clock without a non-usage update. Usage updates alone don't count as progress. There is no early cut for `execute`, and crew does not salvage a stalled Write. The early cut writes a row with no `event` to the lane journal: `at` and an `acp_permission_stall` object holding `role`, `tool`, `permission_at` (wall-clock milliseconds) and `silence_s` (credited seconds).

For ordinary seat turns without a valid return, either cut gets one rerun with the original prompt plus a note explaining the cut and the wait limit. Partial changes remain in the worktree, a long-running command may have been killed, and the seat must return before the limit. Other turn errors keep the original prompt unchanged. A second cut stops `seat-unmeasured`, or `lead-refused` for a lead turn. The outward review classifies either cut as `turn-timeout` without rerunning the seat.

A pi builder turn the progress continuation can take (not held, not single-turn, and on a finish run or a non-mechanical tier) can get one warning at 85% of its wait limit (`WAIT_WARNING_FRACTION` in `crew/acp/wait-warning.mjs`, shared with Claude seats). The callback steers a working turn and, when a task directory is set, tries to record `wait_warning` as `sent`, `skipped-idle` or `failed` in the lane journal. On receiving the warning the builder returns `insufficient` with no `details.gap` and `details.notes` saying what is built, verified and left. Other Pi seats and turns get no warning (#2613).

Claude seats set `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and set both `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` to `wait_s` in milliseconds, overriding inherited values. The `Stop` hook blocks once per turn if the issued return file is missing. It asks Claude to finish running work and write the return. If the check fails or no return was issued (for example, in `crew onboard --seats`), it lets the turn end. The hook tries to record check failures as `claude_turn_hook_failure` in an eventless journal row.

Claude builders with the same eligibility get the same return instruction on the builder's own first tool batch that completes once Crew's sleep-aware seat budget reaches 85%, if the issued return is still missing. A scout's batch neither gets nor uses up the warning. There is no warning while a batch is still running or if none of the builder's own batches completes before the cut. The hook tries to record `wait_warning` as `sent` or `failed` in an eventless journal row. Hook and journal failures do not fail the turn.

## Test selection

A lane adds no test by default, in every checkout. A bug fix gets one regression
test. A change where a failure would lose data, cross a security boundary, or
break a wire or file format another program reads gets one test when no existing
test already covers that path. For the format exception, a separate executable
or code in another repository must read the format, or a person must keep and
edit the file. A reader in the same repository does not qualify on its own;
update it in the same lane instead of adding a test solely for it.

The brief's ask governs test selection only when adding or changing tests is
the purpose of the lane. A test merely named or listed
within a behaviour change, including in a referenced issue, follows the same
no-test rule and its exceptions. Add an assertion or table row to an existing test
already driving the path before writing a new test. Repairing or removing an
existing test that the change breaks is maintenance, not an added test.

The [builder](agents/builder.md), [reviewer](agents/reviewer.md) and
[tech-lead](agents/tech-lead.md) charters own the rule: for test files that
existed on the base, builders list each assertion or test removed or loosened in
`notes` with the changed behaviour that requires it, and reviewers check every
changed file's diff for lost assertions about behaviour the brief does not change.

The planner lists only selected changed behaviour in Properties, with the
applicable exception or explicit test ask and the test's file and title. Other
changed criteria go under Not machine-checked because the rule calls for no test.
When omitting a test named in the source or a referenced issue under this rule,
the planner names the test there and explains why the rule calls for no test.
Properties with none means `tests: []`. Characterization and test-hardening suite
regression locks need an explicit ask or an applicable exception. The builder
writes only plan-named tests; a mechanical builder applies the rule without a
plan. Reviewers (including the tech-lead) require removal as a `must-fix` of a new
unplanned test whose builder notes justify neither exception, respecting explicit
test asks for test-purpose lanes and existing-test maintenance. An unmet ask for
such a lane remains an unmet requirement. A missing test is otherwise a finding
only when an exception applies and no existing test covers the path. Reviewers do
not report a test omitted under the rule as an unmet requirement merely because
the source or a referenced issue names it.

This is a charter rule, not a project setting or engine change. Proof, the suite
gate, review and the PR's proof lines stay unchanged. After 20 planned lanes per
checkout on the new charters, repeat the test counts from issue #2437, targeting
a median of 0 named tests per lane. Also count bug-fix lanes repairing defects
introduced by lanes with no test. The reported baseline and measurement recipe
are in [ADR-055's 2026-11-17 amendment](../docs/adr/adr-055-planner-defines-the-work.md#amendment-2026-11-17-no-test-by-default).
That follow-up has not run.

## Checks

`crew/proof.mjs` and `crew/checks.mjs` own what code verifies:

- **Proof:** Each named test normally must fail in its own body on the old source and pass on the build. Both exceptions require the old-source run to write no report and the build report to show a pass. A runner's optional `manifest` file name lets a new package's own test prove when its manifest is absent from the old-source commit (`base-package-absent`). With `newTestFile: true`, a test can prove when its file is absent from that commit (`base-test-absent`). Neither has a red side: a vacuous test can pass. Neither is a kill proof.
- **Suite** — the project-defined command runs with a timeout and a process-group kill. Commit measurements and PR or finish verification name the command; green does not imply full coverage.
- **Commit, rebase, PR** — only on green; with `suiteGate: ci` the PR opens before its required checks, and the loop waits for them. The PR is opened, never merged.

Optional `proof[].build` prebuilds runner artifacts before proof copies any
named tests. Crew prepares detached old-source checkouts in entry order, one
per build entry, speculatively alongside the builder. Proof waits for build
results only for the named tests' first matching runners. Crew skips or cancels
setup and builds for unselected entries, but does not cancel a worktree add in
progress. Proof and lane stops wait for that add to finish or reach
`proofTimeoutMs`. If a prepared checkout still needs disposal or an add or
prebuild is still running, the loop starts a stateless `base-proof-discard` row
before waiting for discard. On a stop the row names the reason in `stoppedFor`.
Proof's own wait for a selected checkout writes no such row, and neither does
discard after proof has removed the checkouts. A checkout kept after failed
cleanup is reported as `cleanup-unproven` without a new discard row.
Unconsumed speculative builds can survive builder retries on the same base.
Crew disposes of them on consumption or a base move. Each runnable checkout
gets `worktreeSetup`, including the shared cold checkout for rows without a warm
build. If a runnable row's prebuild fails or is missing, runnable rows fall back
together to the cold checkout; setup and cleanup failures are not bypassed. Builds
use the effective `proofTimeoutMs`. Only the qualifying
timeout retry re-prepares at the doubled, capped budget. There is no build-side
prebuild.

#### Reusing an old-source result

Within one run of a lane, a proof reuses a named test's old-source result while
its inputs are unchanged: the resolved old-source commit, the test's file and
title, the paths, bytes and permission bits of the test file and its `support`
files, the first matching `proof[]` entry, `worktreeSetup`, and, for a row that
runs any of those commands, the bytes and permission bits of every file under the
project directory except crew's own CI learning record with its claim and
temporary files. The named files
copied into the same old-source checkout, and the entry setups run there, must
be the same too, with none added or removed. Rows whose entry has `build` share
a checkout per entry and all other rows share one, so naming or editing one test
file can measure its neighbours again. Only a result that proved the test is
kept: red, `base-package-absent` or `base-test-absent`. Green, unmeasured,
timed-out, cancelled and malformed runs are measured again, as is an absence
whose `list` command was unmeasured or cancelled. A Node row is not kept either
when the old-source runner output has a line that cannot be read or an event
with its title cannot be placed in a file. A proof that credited any host
sleep, or could not read the clock, at any point of the attempt (setup, prebuild, tests or checkout
removal) keeps none of its new results; what an earlier proof kept stays. A proof
that fails as a whole (in setup, the runner or checkout cleanup) keeps none
either. When a failed prebuild puts its rows in the shared checkout, every row
there is measured again and nothing from that checkout is kept. A row is also
measured again when its inputs, or the files of another row in its checkout,
cannot be read (a symlink in the project directory, for one).

The commands are `worktreeSetup`, the setups of the row's checkout and the
entry's `run`, `build` and `list`. They are checked on the arguments they expand
to, title included, and a row is measured again when a path cannot be shown to
be inside the checkout or project directory:

- a `/` that does not continue a relative path (`/x`, `@/x`, `cc -I/opt`, `$x/y`);
- a `..` segment or a `~`;
- text joined to `{projectDir}` (`{projectDir}-shared/x`, `a/{projectDir}`);
- a `$` or backtick in the command as written;
- the path of a symlink tracked in the old-source commit, or a path through one,
  or a link list Git could not give.

Each path those arguments can name is also resolved in the prepared checkout, as
each command starts and ends and again before a result is kept, from the checkout
root and from every directory the arguments name (`env -C ui`). A path can
resolve outside the checkout and project directory (a link that setup installed,
or a virtual environment's interpreter). When a check at a command's start or end
finds one, nothing from that checkout is kept. When the check before a result is
kept finds one, only that row's result is not kept. The same holds for an
argument that can name more than 10,000 paths, such as a long comma-separated
title inside an option.

Each check also makes at most 10,000 lookups over all its arguments and
directories. A lookup is one name resolved from one directory, so the count grows
with names times directories. A check that needs more has not shown the paths to
be covered, and counts as one that found a path outside, with the same scope. A
result that is not kept is not reused, and its row says `path-not-covered`. The
check before a result is kept takes the arguments of all the row's commands
together, so it can pass the limit when no single command does.

The check reads text, so some inside paths are refused too. Tools found on
`PATH` and files a script opens by itself are not compared. Neither is a tracked
link the command reaches without spelling it, such as Node resolving an
extensionless path, or a path relative to a directory no argument names.

The build side always runs, also when the old-source run timed out. A proof
where every test has a reusable result creates and prepares no old-source
checkout. With only some, only the others run on the old source, and a checkout
they need still gets every file and setup it would have had. The Node runner
still selects by file, and a reused title keeps its earlier result and location.
While a run holds a result measured on the builder's base, the loop does not
prepare checkouts alongside the builder before it knows the test names.

The result lives in memory. A new run, `crew finish` and a resumed lane measure
again, and a replan or a mechanical lane's restart drops it. Each proof `check` row
carries `proofId`; each of its rows carries `oldSource` (`measured`,
`reused` or `not-run`) and, when reused, `measuredBy`, the `proofId` that
measured it. A row that could not reuse for a reason other than a changed input,
or whose proving result was measured here but not kept, so that the next proof
measures it again, also carries `oldSourceReason`: `project-dir-unreadable`,
`inputs-unreadable`, `base-unresolved`, `command-expands` (a `$` or backtick),
`path-not-covered`, `tracked-link`, `links-unlisted`, `absence-unconfirmed` (the
absence could not be checked again, or a manifest was added), `sleep-credited`,
`prebuild-failed` or `prebuild-scripts-changed`. A row has one, the first found.
A refusal found at lookup is set before anything runs, so it can sit beside an
old-source result that did not prove the test. Otherwise none is set for a
changed input, a result that did not prove the test, a row rejected with its own
`reason`, an absence whose `list` command was unmeasured or cancelled, or a
proof that failed as a whole without sleep credit. `baseSeconds` and
`buildSeconds` are the command time of each side, `null` for a side that ran
nothing. `baseSeconds` includes the checkout, setup and prebuild this proof used;
a prebuild runs alongside the builder, so it can exceed the row's `seconds`. The
commit and PR body mark a reused old-source result.

### Suite Git state

On lane or finish suite invocations, the lane change is uncommitted
over the held base commit at `HEAD`, not necessarily the latest remote tip.
Only the first check round refreshes the base before proof. A new finish pass
refreshes on its first check round again. A conflict prediction can move the
build after fast checks and any proof, before review.
The same uncommitted state holds after first-round pre-check base moves,
conflict prediction moves and full build, judge or finish publishing-rebase
rechecks: the loop soft-resets to
the new base before checks. There are no lane commits above `HEAD` at those checks.
Proof-only and lock-file publishing rechecks on build or judge, or under Blood a proof-only one on a mechanical lane, run no second suite when their checks pass.
The loop stages measured lane paths before the suite, but a project script
should discover staged and unstaged tracked changes against `HEAD` plus
nonignored untracked paths, using NUL-delimited Git output.

Exception: a mechanical lane's publishing-rebase recheck runs on the committed
rebased head, without a soft reset. A clean tree must therefore select the full
suite, as it must during onboarding or a hand run with no lane change. Do not
infer a base from a branch comparison or expect a base environment variable.
The project script owns affected-package selection, not the plugin. See the
[onboarding guide](../skills/crew-onboard/references/affected-suite.md) for
selection rules, full-run fallbacks and approval trials.

## Contracts

Everything durable is a file; session chat is never the record.

`JOURNAL_EVENTS` in `crew/lean-journal-order.mjs` owns journal event names and
whether they carry lane state by default. Add new names there; the literal
writer scan in `crew/acp-client.test.mjs` checks both directions. For a new lane
ending, add a row with each reader's expected result in
`crew/journal-endings.test.mjs`.

- **P1 brief** and **P5 agent definition**: markdown with frontmatter.
- **P2 envelope**: one JSON object per seat turn at the path the loop issued,
  `{ role, id, status: done|insufficient|escalate, summary, details }`; the
  loop reads it back from that path and checks the id. For planner, reviewer,
  tech-lead and lead `insufficient`/`escalate` returns, unknown, empty or invalid
  detail fields are dropped; valid nonempty allowed fields survive. A valid
  question survives, otherwise the summary carries it. The lead still needs a
  valid `details.decision`. Root fields and the details object remain validated;
  done and builder returns remain strict. Each journal `envelope` row names
  dropped keys in `dropped` (empty when none), including repair attempts, and
  preserves the raw return in `parsed`. Routing uses the sanitized envelope.
- **P3 gate**: retired by ADR-055; proof reads builder `details.tests`.
- **P4 journal and sessions**: one append-only JSONL per lane and one session
  file per seat turn holding its full ACP update stream, under
  `<task>/lean/<role>/`. ACP client diagnostics, including failed or unproven
  teardown, go to the lane journal as rows with no `event`. They do not change
  lane state or go into the session file. Each `seat-turn` journal row carries
  `role`, `id`, `agent`, `model`, `effort`, `seconds`, `tool_calls`, `stop_reason`, `status`,
  `usage`, `worktree_changed` and `unmeasured`; each null field has one reason
  in `unmeasured`: `not-reported`, `turn-failed`, `usage-unavailable`,
  `no-return`, `clock-unmeasured`, `not-repo-seat` or `worktree-unmeasured`.
  Pi records `cost: null` with `not-reported` in `unmeasured.cost` on the
  journal row and `cost_reason` on the session's turn record. A prompt refusal's
  `envelope.turnError.message` carries the provider text when available, or the
  protocol fallback, capped at 1,024 Unicode code points.
  `tool_calls` counts the distinct `toolCallId`s of the `tool_call` updates relayed into the turn's session file (`crew/lean.mjs`); it is null when a session-file write failed.
  An interrupted or refused prompt with running measurements but no final usage
  also carries `usage_partial`: `{ kind: 'tokens', ...reportedTokenFields }`
  for token snapshots (pi), or `{ kind: 'context', used, cost? }` for context
  snapshots (Claude). Token fields use the same ACP names as `usage`; context
  `cost`, when reported, is `{ amount, currency }`. The last snapshot replaces
  earlier ones; context size is not token spend. `usage` stays null with its
  existing unmeasured reason. Normal completion and turns with no running
  measurement omit `usage_partial`; unknown is not zero. Pi needs all four
  token classes on every assistant message for a final total. A missing or
  invalid class also stops running updates for that prompt, leaving the last
  complete snapshot. Snapshots do not carry into another prompt or attempt.
  `crew show` reports final seat usage and attributable scout usage separately.
  Pi scout rows report `usage: null` with a reason when spend is unavailable or
  incomplete, or the spawn budget was spent. Non-`ok` rows mark `usage_partial`
  even when they retain an observed fold; `crew show` and the lane usage summary
  count these scouts but not their tokens. Scout journal rows can name the
  parent recording, and older rows count only when the
  recording can be identified. Unmeasured usage or incomplete attribution is
  marked in the readout. Scout totals also say `journal incomplete` if the
  journal is missing or any nonblank rows could not be read. Pi turns show
  `cost unmeasured`, including older turns
  without a cost field. `crew show --json` leaves the recorded bytes untouched.
  Suite and proof `check` rows record elapsed `seconds` around the runner, excluding
  output-file writes. Unknown timing is `seconds: null` with
  `secondsReason: 'clock-unmeasured'`. Non-green checks save captured output as
  JSON `{stdout, stderr}` in the task directory; the row's `outputFile` names it
  relative to that directory. A stream the runner did not return is `null`, and a
  runner that returned neither (it threw, for one) writes no file: `outputFile: null`
  with `outputError.code: 'output-uncaptured'`. Decode both strings to read the full capture,
  including lines before the journal's unchanged 4096-character tails and byte
  counts. Capture is still bounded by the runner's existing 64 MiB output limit
  per subprocess. Green suites and proofs create no output artifact. A failed write does
  not stop the lane: `outputFile: null` and `outputError: {code, message}` mean
  unavailable output, not empty streams. Closeout archives these files with the
  task directory; resolve `outputFile` beside the archived `journal.jsonl` too.
  In `outward-check` and `outward-rerun` stage-end outcomes, `setup-failed`
  has a short `detail` naming the failed step and any safe cause code. Older
  rows omit `detail`.
  `outward-command` rows record failed Git, build, setup or snapshot copy commands, including
  commands cancelled when scratch preparation is discarded.
  `outward-test` rows record repro runs that did not measure the named test,
  including red runs without a usable report or named result. Both record
  `command`, `args`, and captured output the same way, but no `seconds`.
  `outward-test` records `measurementReason` and, when available, the named
  test's `testReason`. A measured red repro writes no diagnostic row.
  `outward-peer-unavailable` rows record why a second checkout could not be
  prepared; the first one then runs the tests alone.
  `outward-published-tree` rows record the queried `head` and the tree read from it.
  `outward-warmup` check rows have `stage: null`, the configured `command`,
  `status`, `reason` and `seconds` (`null` with `secondsReason: 'clock-unmeasured'`
  when unknown). `kept` and `discardReason` say whether crew accepted the output.
  Each row describes one fresh checkout. A second row can come from preparing
  a fresh peer; a finish rerun can also prepare fresh checkouts. A reused
  checkout does not warm again on a fixed tree. Non-green rows record the result
  and retain captured output the same way.
  An `outward-scratch-discard` row records why the loop is waiting for pending
  scratch preparation to finish before removing it.

  Each `finish-decision` row with `choice: 'return'` names its own guidance copy
  in `notesFile`. Resolve the name beside `journal.jsonl`, in the live or archived
  task directory. The file's SHA-256 digest matches `notesSha256`. A failed copy
  does not stop the return: `notesFile: null` and `notesError: {code, message}`
  report the write failure. Older return rows omit `notesFile`; accept and abandon
  rows do not use these fields.

## Files

- `start.mjs` — `crew start`: checks the brief, creates the worktree, starts the detached run.
- `lean.mjs` — the detached entry; plays each seat turn over ACP and writes the session files.
- `lean-source.mjs`: read-only view of live and archived lanes.
- `lean-journal-order.mjs`: journal row ordering and superseded returns.
- `run-pid.mjs`: run PID records and liveness probes.
- `lane-core.mjs`: shared lane validation and repository state helpers.
- `outward-check.mjs`: disposable checkout and one-test runner for saved outward tests.
- `loop.mjs` — the loop: bounded rounds, lead consults, the `finish` shape, journal rows.
- `proof.mjs` — per-test proof.
- `checks.mjs` — suite, commit, rebase, PR.
- `agents.mjs`, `protocols.mjs` — agent definitions, tiers, and the closed protocols.
- `seat-definition.mjs`: builds the effective role and tier definition for `lean.mjs` and `seat-probe.mjs`.
- `acp/`, `acp-client.mjs`, `acp-permission.mjs`, `acp-signal.mjs` — the ACP seat transport, grants and permission handling.
- ACP modules: `crew/acp/export-entries.mjs`, `crew/acp/grants.mjs`,
  `crew/acp/group-proof.mjs`, `crew/acp/process-identities.mjs` (with
  `crew/acp/darwin-process-identities.rb`), `crew/acp/provider.mjs`, `crew/acp/refusal.mjs`,
  `crew/acp/resolve-binary.mjs`, `crew/acp/seat.mjs`,
  `crew/acp/wait-warning.mjs`, `crew/acp/wire.mjs`.
- `show.mjs`, `lanes.mjs`, `inbox.mjs`, `wait.mjs`, `leftovers.mjs`, `steps.mjs`, `pause.mjs`, `finish.mjs`, `record-pr.mjs`, `closeout.mjs`, `ci-checks.mjs`: the other verbs.
- `ci-learning.mjs`: each project's record of failed CI steps and the suggestions drawn from it.
- `peer-read.mjs`: the bounded loopback GET shared by `crew inbox` and the visualizer's federation.
- `reclaim.mjs` — token-fenced locks and the per-seat reservation markers the ACP client takes (`reserve`, `advance`, `clear`, `probeEvidence`).
- `adapters/adapter-*.mjs` — per-agent launch shapes for `claude`, `pi` and `muse`.
- `crew/adapters/seat-skills.mjs`, `crew/adapters/claude-readonly.mjs`, `crew/adapters/claude-readgate.mjs`, `crew/adapters/claude-turn-hooks.mjs`: skill grants, Claude read-only settings, the Claude readgate and compaction hook, and the Claude Stop and wait-warning hook.
- `crew/mcp/crew-extras.mjs`: Muse MCP server for skeletonread and subagent tools.
- Pi helpers: `crew/pi/acp-bridge.mjs`, `crew/pi/compaction-record.mjs`,
  `crew/pi/context-layout.mjs`, `crew/pi/pi-child.mjs`, `crew/pi/text-bounds.mjs`.
- `pi/extensions/`: pi arms (readgate, subagent, advisor), the ACP server (`pi/extensions/acp-server.ts`), advisor helpers (`pi/extensions/advisor-diff.ts`, `pi/extensions/advisor-redaction.ts`), and shared code for Muse skeletonread.
- `memory.mjs` — lane memory.
- `agents/*.md`: seat definitions and default instructions.
- `crew/agents/charters/outward.md`: outward review instructions.
- `active-lanes.mjs`: count active lanes and serialize project admission.
- `base-ci-summary.mjs`: summarize recorded base CI and base-red CI stops.
- `base-ci.mjs`: read GitHub push runs for a base commit.
- `brief-provenance.mjs`: match brief asks to typed or queued operator messages.
- `checkpoint.mjs`: capture worktree contents in local checkpoint commits.
- `host-sleep.mjs`: credit host sleep in deadlines and block idle sleep on macOS.
- `json-leaf.mjs`: distinguish absent, unreadable and readable JSON files.
- `lane-overlap.mjs`: measure overlap with peer lanes and open PRs.
- `loop-continuation.mjs`: record stage results, replay them on resume and compare a paused checkout.
- `memory-md.mjs`: read Markdown memory and its linked files within a byte budget.
- `board.mjs`: assign a lane's issue and move its card, and set up `board.json`.
- `onboard.mjs`: validate project settings and calibrate proof runners.
- `pause-state.mjs`: read and write a lane's pause request.
- `proof-reporter.mjs`: emit Node test events for proof.
- `review-continuity.mjs`: measure the lane change since the reviewer's last complete review.
- `run-died.mjs`: record proven dead runs and claim their stops.
- `run-end-command.mjs`: run the personal end-of-run notifier.
- `seat-probe.mjs`: probe the configured seat roster during onboarding.
- `seat-reap.mjs`: clean up a lane's recorded seat processes.
- `suite-lock.mjs`: acquire and release project suite slots.
- `worktree-processes.mjs`: find and stop processes executing from a worktree.
- Tests sit beside the code as `*.test.mjs`.

## Posture

Seats run unattended, so the enforced tool boundary is each seat's grants, not
a prompt. Only the builder is granted repo writes; other seats write their
envelope and task-dir artifacts. Worktree isolation separates lanes, not seats
within a lane. The loop opens a PR after a green suite (with `suiteGate: ci`, after proof and
review, then waits for the required checks) and never merges.

Claude seats use `default` permission mode. `Write`, `Edit` and `NotebookEdit`
are not auto-approved, even for repo seats. File changes that ask for permission
are checked against the seat's write grant. Repo Bash still uses its hook.

A repo seat may signal only processes descended from its own agent. The gate
checks ancestry with `ps` at call time and refuses when `ps` cannot tell. It
reads shell command text only: `node -e`, `python -c` and other interpreters,
a script file the seat writes and then runs, and aliases or functions defined
in an earlier call can still signal any process. It guards against a seat
stopping another lane's process by mistake; it does not contain a seat that
means to. The gate refuses unquoted wildcard syntax, or any brace other than a
plain `{word}`, in a segment's own command word and in commands it can locate
after `builtin`, `command`, `env`, `exec`, `nice`, `nohup`, `setsid`, `sudo`,
`time`, `timeout` and `xargs`. The check is stricter than Bash, so some braces
Bash leaves literal are refused too.
Brace and wildcard arguments to ordinary commands are allowed: `e{ch,}o ready`
is refused, but `echo {a,b}` and `echo *.txt` are allowed.
The gate refuses unescaped `$$(` inside double quotes or in an unquoted heredoc
body even without a signalling word, because shells disagree on where the
string ends; single quotes or a quoted heredoc delimiter avoid this refusal.
It also refuses a pair of apostrophes spanning the end of `${...}` in double
quotes or in an unquoted heredoc body, because shells disagree on where the
string ends. Escaping the apostrophe inside `${...}` or quoting the heredoc
delimiter avoids this refusal.

The gate also checks commands in these runner forms:

- `sh -c`, `bash -c` and `zsh -c` strings are checked as shell text, directly
  or after a listed wrapper or runner whose command the gate can locate.
  Other shells' `-c` strings, such as `dash -c` and `ksh -c`, are not checked.
  Nor is `-c` text after a command word that is entirely an expansion, as in
  `$SHELL -c`, unless `flock`, `script`, `su` or `runuser` could own the option.
  Shell text that contains `$`, a backtick or wildcard characters is refused
  when the gate cannot scan it, for example process substitution `<(...)`, a
  `<<<` here-string or a wildcard `case` pattern.
- `eval` and default `watch` join arguments as shell text. `watch -x`,
  `doas`, `stdbuf`, `ionice`, `caffeinate`, `unshare` and `nsenter` pass
  argument vectors. `chroot` and `taskset` have a root or CPU mask/list before
  the command. `find` checks `-exec`, `-execdir`, `-ok` and `-okdir` actions,
  not the search patterns. find passes each name in a `{}` word as one
  argument, so `-exec {} \;` is allowed. Inside `sh -c` text, `{}` is shell
  source: in a command word it is refused as brace syntax. Pass the name as an
  argument instead, as in `sh -c '"$1" --help' sh {}`.
- `su` and `runuser` handle explicit shell command strings; `runuser -u`
  passes an argument vector. `flock` accepts either form with a lock operand,
  and `script` checks `-c` shell text before or after the log file, or a
  BSD-style command after the log file.
- `trap` action strings, `alias` definitions and option-free GNU `parallel`
  templates with `:::` or `::::` are checked as shell text.

If an unquoted expansion can split into several words or none, the gate treats
any later word as a possible command start. This applies to option values,
wrapper assignments, `timeout` durations, the operands before commands in
`flock`, `script`, `chroot`, `taskset`, `su` and `runuser`, and expansions in
the command position itself. It does not apply to a splitting `trap` action
operand. The gate refuses later patterns that can spell `kill`, `pkill` or
`killall` and checks the shell text of possible commands.
If a shifted `-c` or `--command` could belong to `flock`, `script`, `su` or
`runuser` or to another command, including a command word that can split,
the gate keeps a failed parse only if it cannot rule out a signal command
anywhere in the text. It uses the same check on possible replacement text
when a `-c` value can split away. Default `watch` keeps
the strict check at its known start and checks joined text at later starts,
where an unrelated leading glob can be data. Other unambiguous shell text
keeps the strict check.
A quoted expansion counts as one word, so the walk continues past it in the
option values, assignments, durations and runner operands above. When an
expansion supplies a single command word, quoting it avoids the split check,
as in `"$RUN" tests/*`.
An unrecognized literal option still stops the walk. An unrecognized option
with an unquoted expansion triggers the full split check, including later
shell text. With a quoted expansion, it triggers only the later pattern
check. Literal signal checks still apply.
The gate counts `"$@"` and `"${name[@]}"` as one word, though the shell can
expand them to several.
The gate refuses a chain deeper than 64 wrapper, runner or nested shell steps. `env -S`
splits a new argument vector and `xargs` replacement options can build one from
input, so neither is checked for brace or wildcard commands. `sudo` and `doas` shell
modes and implicit `su` and `runuser` shell arguments depend on the selected
shell. Other `script` dialects can change which argument names the log file.
`parallel` can read commands from input when the template is omitted, as in
`parallel ::: ...`, or when there is no explicit input separator. The gate
checks literal brace and wildcard syntax beside recognized replacement fields
but does not infer command words from the values those fields supply. Like
other deliberately hidden kill spellings, quotes inside the command word
(`k'i'll`) in an `env -S` split string are outside its scope.

## Environment

| Variable | Read by | Default | Effect |
|---|---|---|---|
| `CREW_READGATE_MAX_LINES` | `pi/extensions/readgate.ts`, `pi/extensions/skeletonread.ts` | 350 | Sets the whole-read line limit and skeletonread's source-line threshold; it does not limit skeleton output. |
| `CREW_READGATE_MAX_BYTES` | `pi/extensions/readgate.ts` | 24576 | Sets the cat refusal threshold on all readgate seats and the Read output byte cap on Pi only. Directly handed files have an exception. |
| `CREW_ACP_PERMISSION_TIMEOUT_MS` | `pi/extensions/acp-server.ts` | 300000 | Sets the permission request timeout in milliseconds. |
| `CREW_ACP_BRIDGE_STARTUP_MS` | `pi/acp-bridge.mjs` | 120000 | Sets the ACP bridge startup timeout in milliseconds. |
| `CREW_MEMORY_DIR` | `lean.mjs` | `<checkout>/.claude/dev-team/memory` | Selects the memory directory loaded for a seat. |
