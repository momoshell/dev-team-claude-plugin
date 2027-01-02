# The crew runtime in Blood

This folder holds the port of the crew runtime to the Blood language. The plan is `PLAN.md`. The work is tracked in epic #2940.

Read this file before writing Blood here.

## Toolchain

- Version 0.0.26, pinned in `package.blood`. Do not upgrade it inside a feature.
- The binary is `blood`. If it is not on `PATH`, it is at `~/.blood/bin/blood`.
- Linux needs Clang 16 or newer to run native tests and to build.
- The language is pre-alpha. Five of its eight releases from 22 to 28 December 2026 had breaking changes.

## Where to read the language

See [the Blood skill](../skills/blood/SKILL.md): what to read first, the usual compiler messages and their fixes, and the order of commands. The traps that cost earlier work are in [its trap list](../skills/blood/TRAPS.md).

## Commands

Run them in this folder.

| Command | Use |
|---|---|
| `blood test` | Every test. It compiles what the tests reach and runs them |
| `blood test -k TEXT` | Only the tests whose name contains TEXT. Exit 2 means none matched |
| `blood check` and `blood lint` | Once, before returning the work. Both must be clean, apart from the `unwired_export` that rule 7 below accepts |
| `blood build` | Builds the `crew` binary |
| `blood build crew.main -o /tmp/crew-blood && node testdata/dispatch-check.mjs /tmp/crew-blood` | The dispatch gate, run by hand on a built binary. It expects the verbs in its `PORTED` list to run natively and every other verb's malformed command line to be refused as not ported under `CREW_NO_NODE=1`, so porting a verb adds it to that list. It also expects `help`, `--help` and `-h` to print the verb list and exit 0, a bare `crew` to print it on standard error and exit 2, and any other unknown verb to get Node's refusal plus a hint to run `crew help`; Node has no help. `onboard` runs natively, `--boards` and `--board <draft.json>` too; only a roster with a muse seat goes to Node whole, with a line on standard error, and `CREW_NO_NODE=1` refuses that one case. It also runs the two board setup commands, the card moves, `record-pr` and `show` on one scripted `gh`, compares them with Node's recorded answers, and times their limits through `crew.board_gate.main`, which it builds; the hang cases take about two minutes. `start` is native up to the launch and starts the Node loop even under `CREW_NO_NODE=1`, unless `CREW_BLOOD_LOOP=1` is set or the project sets `checksBy` to `"crew"`. `lean` is checked for its usage and flag refusal. It also runs one claude `seat-turn` against `testdata/seat-replay.mjs` and one pi `seat-turn` against `testdata/pi-double.mjs`. It runs `ci-checks list` and `accept` on a synthetic project and compares them with Node's recorded answers, including the question on an open standard input and a relative `TMPDIR` |
| `node --test testdata/dispatch-check.mjs` | The checks that need no built binary: each builds `crew.main`; one compares a `crew onboard --board` install and refusal with Node's recorded answers, one has `show` read the board row `crew record-pr` wrote, one checks that `crew seat-turn` names the path and cause of a file error, and one checks that `crew finish --abandon` is refused on a decided ready row that a new stage overtook |
| `node --test testdata/lean-world.mjs` | Builds `crew.main` and compares with Node's recorded answers the Purpose and source lines of a lane's PR and the pull request form, and the stop of a hand-finished lane with red CI. It also checks that `crew show` of a stopped lane does not read a `lean.json` or `finish.json` that resolves outside the lane, that a moved-base recheck reads each list of paths once, and that a lane stopped by a file error records the path and the cause |
| `blood build crew.hook_compare.main -o /tmp/hook-compare && /tmp/hook-compare /tmp/crew-blood` | The hook gate, run by hand against the same built binary. It compares `crew hook` with the Node hooks' recorded answers |

`npm test` at the repository root runs `blood check` and every Blood test through `test/blood.test.mjs`. Before the tests start, `testdata/visualizer-setup.mjs` builds this checkout's `crew` binary for the visualizer tests and ignores a `DEVTEAM_CREW_BIN` from the shell. `npm test` fails when that build fails, when a Blood test fails, is refused or is missing, and when `blood` is not installed. It does not run the dispatch gate or the hook gate. CI runs the two gates and the first install below in steps of their own.

`blood test` caches verdicts. A cached pass is not a fresh run. Set `BLOOD_NO_VERDICT_CACHE=1` to run everything.

## Install and update

A machine gets its first `crew` from one hand build. After that, `crew update` builds and installs it. No release artifact or plugin snapshot holds a binary.

You need Git, Node with npm, and Blood at the version `package.blood` pins (on Linux, with Clang 16 or newer). The hand build needs a `main` that has the native `update`: an older one has no `blood/`, or builds a `crew` that passes `update` to Node, which builds and links nothing.

On a clean machine, clone, make a `stable` branch, build and update:

```sh
git clone <repository> ~/dev-team && cd ~/dev-team && git checkout -b stable
cd blood && blood build crew.main -o /tmp/crew-first
CREW_HOME=.. /tmp/crew-first update
```

A Node install already has a `stable` checkout. First run its own `crew update`, which brings `stable` to the `main` that has this feature. Then, in that checkout:

```sh
cd blood && blood build crew.main -o /tmp/crew-first
CREW_HOME=.. /tmp/crew-first update
```

`update` fast-forwards `stable` to `origin/main`, runs `npm ci` and the web build when they are owed, builds `bin/crew`, records its commit in `bin/crew.commit` and links `~/.local/bin/crew` to it. It compiles the committed files of `blood/`, exported to a new `bin/.crew-build-*` folder, so an edited or untracked file in the checkout is not built. Git attributes and settings of the checkout, the user or the system do not change those files. The folder of an `update` that was killed goes at the next build. It looks for processes that run from the checkout before the fetch, before the checkout moves and before `bin/crew` is replaced, and stops when it finds one, unless `--force` is given. `crew wait` and `crew inbox` do not count. A board started by a relative path, such as `node visualizer/server/server.mjs`, is not seen, as in Node. The build needs the network when Blood's package cache does not hold `verify`. `update` leaves alone a `~/.local/bin/crew` that is not a link to this checkout's `bin/crew.mjs` or `bin/crew`, such as a Node launcher script. Move that file away and run `update` again. Put `~/.local/bin` on `PATH`.

`crew update --wait` is Blood's own; Node's `update` has no such option. It does what `update` does, but where `update` would refuse because processes run from the checkout before it moves, it waits in the foreground. It lists them, lists them again only when the list changes, and looks every 15 seconds until none is left. A checkout that is not on `stable` or has local changes is refused at once, and checked again after the wait. It looks once more just before the checkout moves and goes back to waiting for anything it finds; a process that starts between that look and the move is not caught, as with plain `update`. The wait ends at the move: a process that starts during the build still stops `bin/crew` from being replaced, and the run fails. It does not stop new lanes from starting, and has no time limit, so with lanes always running the wait does not end. Ctrl-C or a stop signal during a wait ends it and leaves the branch, the tracked files, `bin/crew`, `bin/crew.commit` and the link as they were; what `git fetch` keeps for itself may have changed. A `crew update --wait` that is waiting does not hold back another Blood `update`; Node's `update` still counts one that was started by its path in the checkout. Where `pgrep` prints the newlines of a command as they are, a `--wait` started from a multi-line `sh -c` text that names the checkout's `bin/crew` can wait for its own shell, so start it from a one-line command there. `--wait` and `--force` cannot be combined.

To go back to Node, point the link at the launcher of the same checkout: `ln -sfn ~/dev-team/bin/crew.mjs ~/.local/bin/crew`. Node's `update` leaves that link alone; `bin/crew update` takes it again.

`crew where` prints the home, branch, head and the commit of the built binary. The home is `CREW_HOME`, else the checkout the program lives in. Unlike Node, `where` and `update` ignore `GIT_DIR`, `GIT_WORK_TREE` and the other variables that point Git at another repository.

## Layout

- One namespace per file: `acp.blood` is `crew.acp`. There are no imports. Write the full path of another namespace's item, such as `crew.acp.write_open` or `std.json.Value.parse`.
- Tests go in the sibling file `<name>_tests.blood` as `test "what it proves" { ... }` blocks.
- The package has no C of its own. `package.blood` declares `ffi` with no symbols, because `std.sys.exec_replace`, the single-write state and journal appends through `std.os.Libc`, the board log's append through it, the `std.os.open` reads of `board.json`, `lean.json` and the board log, the admission lock's `socket`, `bind` and `listen` calls through it, the `std.os.link` calls of the suite lock and of the install of `checkpoint-repo.json` and closeout's receipt, which must not replace one, the gates hook's execute-permission check through `std.os.DirFd.access_bytes` and closeout's archive access check through it need the capability. An unported verb replaces the Blood process with Node, so there is no parent process to relay signals or the terminal.
- `test_deps` in `package.blood` holds `verify`, pinned by `package.lock`, so only tests can use it.
- `closeout_order.blood` is Blood's own, with no Node side: after a closeout or discard that succeeded, one `order: warning: <rule> (journal row N)` line for each rule broken at a `commit` row, and one `order: not checked: <reason>` line when the journal and the specs cannot settle a rule or a pull request may hold work no `commit` row records. A pass and the suite count from the last builder return marked done, the last recheck that reads again or the last `commit` row, whichever came last. The reviewer owes one, and so does the tech lead on a judge lane or a held finish whose roster seats one. A must-fix from any earlier review stays open until its seat clears it. A proof that ran and was not green breaks a rule, as does a lane suite that is not green. It changes no exit status, writes no file and is never waited for.
- `board.blood` is the board setup of `crew/board.mjs`: `board.json`, `crew onboard --boards` and `--board`, with the same `gh` calls, one 20 second limit for all of them and the same reasons. It is also Node's `moveBoard`: `crew finish --accept` and `crew record-pr` move the card to the review column, `finish --abandon` to stopped and `closeout` of a merged lane to done, each recording a row in `task/board.jsonl`, and `crew show` warns while the latest attempt failed. `crew lean` makes the lane's own moves as Node's loop does: `started`, which assigns the issue, when the run begins unless it only republishes, `review` once the `pr` row is recorded, and `stopped` once a stop other than a pause is recorded. They run one after another beside the stages, the run ends only when the last is over, and their lines are printed before the result line. A run that cannot open the stop watchers this takes goes on as without `board.json` and makes its moves once it is over. `board.json` is read at each move, so a file added or corrected while a lane runs applies to its later moves. A stop signal ends the move under way and starts no other. A move ended by a stop signal is recorded as `gh-failed`, though `gh` did not fail, and a verb that made it ends there without its remaining steps. `crew lean` instead ends where it would without `board.json`, after waiting up to ten seconds for that `gh`. A run ended this way prints no board line, and a signal that arrives while only the moves are left ends it before its result line. A killed run can leave a move made and not recorded, and a change to the card after the read-back is not seen. `board_gate.blood` runs the setup and one move with chosen limits, and an accept whose decision row fails, for the gates only.
- `crew.lane_core.real` is Node's `realpathSync`. `std.sys.Fs.resolve` also answers for a path that does not exist, so never use it alone to ask whether a file is there or inside a folder.
- Code an agent loads goes in `bridges/<agent>/`. The Blood side of a bridge is a namespace file in this folder, such as `pi.blood` and `claude_readgate.blood`, or in `bridges/<agent>/`, such as `bridges/claude/`.
- `crew hook <name>` runs one claude hook. `readonly` checks a Bash command of a read-only or repo seat, `turn` blocks one Stop until the return is written and sends the wait warning, `scout` admits only the scout subagent and spends the spawn budget, `gates` is the PreToolUse gate that refuses writes to Claude transcripts and started briefs, and a `crew start` or `crew finish` from a stale launcher, `readgate` is the read gate, `fff` is the fff search check and `session-start` notes, when a session starts, a checkout that is not onboarded or whose record is stale. A Claude seat started by Blood gets its own settings file, written from `seat_hooks.blood`, whose hooks run `crew hook <name>` of the binary that started the seat; `crew/adapters/claude-seat.settings.json` stays Node's. A seat's shell command is refused when that binary is missing or does not answer. A Blood pi seat asks the same binary, `crew hook shell`, before each shell command. The plugin's `hooks/hooks.json` runs `crew hook session-start` and `crew hook gates` from `PATH`, and stays silent when there is no such `crew`. A hook that has not answered in 5 seconds is cancelled and the call goes ahead.
- `crew pause <lane>` prints `crew pause: lane <lane> cannot be read: <path>: <cause>` and exits 1 for a lane folder, `task/lean.json` or `crew.json` that is there but cannot be read, and, when it finds no copy of the lane, for a `~/.crew/dt-<lane>` it cannot list. Node says `was not found` there. `show`, `finish`, `closeout` and `record-pr` are unchanged.
- `crew finish <lane>` runs natively in every form. A `--return` of a stopped or ready lane and a `--rebase` write `finish.json` and start the loop `crew start` would: this binary's `lean` under `CREW_BLOOD_LOOP=1` or for a lane whose project sets `checksBy` to `"crew"`, else Node's, also under `CREW_NO_NODE=1`. That run gets the caller's environment without the variables that point Git at another repository, so it works in the checkout the verb checked. A `--return` of a pause stays in the runtime that paused: a Blood pause gets `resume.json` and the Blood loop, and a Node pause is refused without writes. `--accept` publishes the ready pass's PR; when that pass measured the repository's pull request form, a PR of crew's takes the form and the report goes to the marked comment, as under `lean`.
- `crew seat-turn REQUEST.json` runs one claude or pi seat turn and prints the turn result with exit 0. A provider refusal of the prompt, such as a failed login, is a turn result with `refusal` set. When there is no turn result it prints `{"reason", "message"}` with exit 1; `reason` may be empty, and the object may also hold `usage_partial`, and for a refused `session/new` `errorKind`, `errorMessage` and `method`. For a pi seat the turn result and that object may also hold `sleep_credited_s`, the host sleep credited back to the wait, or `sleep_credited_s: null` with `sleep_credit_reason` when the clock is unavailable. A teardown that is `failed` or `unproven` is reported on standard error. The request holds `definition`, `cwd`, `taskDir`, `prompt`, `sessionFile`, `turnId`, `returnPath`, `briefText`, `planPath`, `briefPath`, `partialReturnEligible` and `binaries`. A pi seat is driven over pi's RPC mode with `bridges/pi/forwarder.ts` loaded. With a `subagent` grant Blood declares the `agent` tool and runs the scout children itself, without loading `subagent.ts`: three at once, 24 per turn and 10 minutes each. SIGINT, SIGTERM or SIGHUP during a turn ends the seat and its scouts, then prints a refusal with reason `acp-session-cancelled` and exit 1. A scout group that outlives the seat also makes the teardown `failed` or `unproven`, and `acp_teardown` lists it in `orphans`. A shell command that needs permission is put to `crew.acp_permission`: a `repo` seat may signal only its own processes, and any other seat gets the read-only list.
- `crew lean <spec.json>` runs a lane from plan to an open PR on tier `build` or `judge`, or on tier `mechanical` with the builder alone, one repair turn for a red suite and a PR that says it was not reviewed. A mechanical build that needs a plan or changes a protected path is discarded and planned on a higher tier. Each named test is run on the old source and on the build before the suite, and again on a commit the publication rebase moved. The configured suite runs on the staged tree: on a `judge` or mechanical lane before any review, and a red one goes back to the builder unread; on a `build` lane beside the review, and a red one goes back together with the review's findings. With `suiteLock` it holds one of the `suiteSlots` turns of `crew-suite-lock`, on disk as Node writes it, and `crew suite-gate` is the gate it starts behind. `laneOverlapStop` stops a planned lane that overlaps other open work. The reviewer reads the staged tree, split into parts when `reviewPartLines` is set, and on `judge` the tech-lead reviews the same tree before the builder hears either. A plan that sets `details.judge` or a path in `protectedPaths` raises a `build` lane to `judge`. A seat with no rounds left, or a builder that cannot go on, asks the lead. When the reviewer's last round asks for changes, or the suite beside its last counted review is red, it gets one reserve round, once in a lane; if that asks for changes too, the lane stops `round-bound` without asking the lead. When every review has passed, the reviewer's seat takes one uncounted outward review of what the change says to the rest of the repository. The builder then gets the open findings and those items, in at most three turns that spend no round, and a saved test for an item is run by code on the tree before the fix and on the reviewed one. Rechecks and CI repairs start no such turn. Until the switch to Blood `lean` needs `CREW_BLOOD_LOOP=1`, and `crew start` launches it only under that flag, except for a project that sets `checksBy` to `"crew"`, which gets it without. A base that moved is taken up after the build, before review and at publication; a conflict gets the builder a free turn (three per lane), and a recheck after a clean disjoint move skips the second suite, and on a reviewed lane the reviews too. A symlink the build adds, or a file it turns into one, goes back to the builder; a link that was there before is allowed. With `suiteGate: ci` the lane runs no suite and waits for the required checks of the pushed head; a red one is re-run once on an `environmentSignatures` match, stops the lane when the base fails the same job, or goes to the builder, one turn each and twice at most, as one more commit on the PR. A lane finished by hand gets no repair turn: where the failure would go to the builder, it stops `ci-red` with the result of the wait, right after the comparison with the base. With the repository's `.github/pull_request_template.md` the PR takes that form and the report goes to one marked PR comment, as [crew/README.md](../crew/README.md#the-model) describes; the `pr` row keeps `prForm`, `owned`, `legacyTitle` and `formShown` where they apply, and `reportComment` when the comment is not confirmed. A `wave` in the spec labels the PR `wave:<name>`; a label that fails is only journalled. A lane whose lead cannot be seated stops with `lead-unavailable` where it would first ask one. `crew pause` stops it before its next stage with the reason `paused`, a checkpoint commit and a `continuation-<uuid>.json` in the task folder; resume it with the `crew finish ... --return` line that `crew pause` prints, which writes a spec with `resume: {continuation, guidance}`. Node's `crew finish` cannot resume that record, and Blood refuses Node's `.bin`. A checkout that changed while paused stays paused and names the paths, and a base that moved while paused is taken up before publication. Host sleep is given back to every deadline; a proof or suite that is red after 30 s or more of it runs once more, and stops `red-after-sleep-rerun` if it is red again. To drill it, run `CREW_BLOOD_LOOP=1 crew start <brief>` with the built binary in a scratch repository, then read the lane with `crew lanes`, `crew show` and `crew steps` of both runtimes and check the report's `## Verification`, in the PR body or in the marked comment.
- On a `build` lane with a local suite, the suite and the review of the checked tree run side by side. A review that asks for changes, stops or fails cancels the suite; a red suite lets the review end. A stop signal cancels what still runs and ends the process once both have. A `judge` lane runs the suite first, then its two reviews side by side: the first stop is the one recorded, after both have ended, and a seat out of rounds asks the lead only after the other's turn. The parts and the seam of a split review run side by side as one reviewer turn. While a builder turn runs, the proof entries that have a `build` are built on the old source, one after the other, unless a result for that base can be reused; the proof takes those checkouts over. A turn that stops the lane cancels a build still running and writes `base-proof-discard`. After a base move with named tests, the build for the tests with no reusable result runs beside the fast checks instead; a check that does not pass cancels and drops it. After a stop signal nothing new starts, and the process ends once the checkouts are removed. The checkouts are dropped when the base moves, on a replan or a raise, and at a stop or a pause. Every other step runs one at a time, also the two sides of a proof. Saved outward tests are measured from one queue on up to two scratch checkouts: the second is set up after the first, a setup failure of it is an `outward-peer-unavailable` check row, a lost checkout leaves its remaining tests to the other, and one is used alone after a warm-up of unproven cleanup. HEAD, the index and `git status` of the lane's checkout are read before and after each test. With `outwardWarmup` set, the first of these checkouts is added, set up and warmed while the outward review runs; it is removed when the review leaves nothing to test, at a stop and at a pause.
- Within one run it reuses an old-source proof result while the base commit, the test and support files, the copied files, the proof commands and the project scripts are unchanged and no refusal of Node's applies; the build side is measured every time. A replan, a restart of a mechanical lane or a resume starts with none, and nothing of it is written to disk. A non-ASCII tracked link refuses reuse, since Blood does not normalize the two spellings.

### `testdata/`

Test doubles, comparisons with Node and gates. A world is a set of synthetic lanes or checkouts that a comparison runs on.

| File in `testdata/` | Stands in for or checks | Used by |
|---|---|---|
| `agents/` | Fixed seat definitions, so that a model or effort change under `crew/agents` leaves the `crew start` and `crew onboard` recordings as they are | `start-world.mjs`, `onboard_tests.blood` |
| `closeout-world.mjs` | Runs Blood's `crew closeout` on synthetic lanes and compares it with Node's recorded answers | `closeout_tests.blood` |
| `dispatch-check.mjs` | The dispatch gate | By hand and CI, on a built binary. `node --test` runs the four checks that need none |
| `finish-world.mjs` | Runs Blood's `crew finish`, and `crew show` on the stopped lanes of its report group, on synthetic lanes and compares them with Node's recorded answers. Also checks the Blood pause cases, which have no Node side | `finish_tests.blood`; `dispatch-check.mjs` runs its `undecided` group |
| `forwarder-check.mjs` | Loads the pi forwarder with a stand-in UI | `pi_tests.blood` |
| `hook-compare.mjs` | The hook gate | `hook_compare.blood` starts it; by hand and CI |
| `inbox-fixture.mjs` | Serves the loopback peers for the inbox tests | `inbox_tests.blood` |
| `lean-world.mjs` | The world of one Blood lane: a bare origin, a `gh` double and an ACP agent that does each seat's work. Compares the rows and stops of the base-move, recheck and publish steps with what Node's loop gave on the same scenarios, in `recorded/lean.json`. With no arguments, under `node --test`, it builds the checkout's binary, runs the groups for the PR's Purpose and source lines and the pull request form, and for a hand-finished lane with red CI, and for the path lists a moved-base recheck reads, and for lanes stopped by a file error, and checks that `crew show` refuses report files that resolve outside the lane | `lean_tests.blood`; `test/blood.test.mjs` runs its `cont-killed` scene; by hand |
| `leftovers-world.mjs` | Writes the synthetic checkout, lane archive and `gh` stub that the test compares on | `leftovers_tests.blood` |
| `pause-base-record.json` | A saved Blood pause record. The test checks that it still reads back whole | `lean_tests.blood` |
| `pause.test.mjs` | Builds `crew.main` and checks `crew pause` on lanes it may not read | `npm test` |
| `crew-check.test.mjs` | Builds `crew.main` and runs `crew check` as a lane's seat would | `npm test` |
| `pi-double.mjs` | Stands in for pi in RPC mode. For a whole seat it loads the forwarder. `AGENT_SCRIPT` picks an `agent` tool scenario for a granted seat. In `--mode json` the same double is the scout child | `pi_tests.blood`, `seat_tests.blood`, `onboard_tests.blood`, `dispatch-check.mjs` |
| `publish-form-oracle.mjs` | The GitHub double, and the replay of the recorded Node writer's calls, to compare the writes of the pull request form and its report | `publish_tests.blood` |
| `recorded/`, `recorded-results.mjs` | Node's recorded answers, one file per comparison, and the reader of them. See below | the world scripts and the `*_tests.blood` files that compare with Node |
| `seat-inputs.mjs` | Writes the inputs of the seat prompt comparison, whose Node answers are in `recorded/seat-prompt.json` | `seat_prompt_tests.blood` |
| `seat-replay.mjs` | An ACP agent that replays the fixture named by `SEAT_FIXTURE` for a whole seat turn | `seat_tests.blood`, `onboard_tests.blood`, `dispatch-check.mjs`, `lean-world.mjs` |
| `start-world.mjs` | Runs Blood's `crew start` on scratch checkouts and compares it with Node's recorded answers | `start_tests.blood` |
| `update-world.mjs` | Compares `where` and `update` with the recorded answers of `bin/crew.mjs` and checks the build and the link. With `--real` it runs the first install above on a scratch home with the real toolchain | `update_tests.blood`; CI runs `--real` |
| `visualizer-setup.mjs` | The `npm test` setup that builds the binary | `npm test` |
| `world-processes.mjs` | The last check of the four comparisons that start seats: a process whose command or working directory is still in the comparison's scratch folder is ended and fails the run | `closeout-world.mjs`, `finish-world.mjs`, `lean-world.mjs`, `start-world.mjs` |

### Recorded answers

A file in `testdata/recorded/` holds what the Node crew answered to the inputs of a test, so the test
needs no Node crew. The inputs are synthetic. Scratch folders, home folders, PIDs, times and the models
of the live scout definitions are replaced with fixed words, and each test compares Blood's answer after
the same replacements. A case with no recording fails.

`recorded/manifest.json` counts the cases of each file and lists the differences and the Node-side cases
that went. The answers were captured from the Node crew of commit `1fe0da3a`, while each comparison still ran both
runtimes and passed. Nothing regenerates them. A change that alters Blood's answer edits the recording in
the same change, and its pull request names the difference.

To check an entry against the Node crew it came from:

1. Make a checkout of that commit: `git worktree add /tmp/base 1fe0da3a`. Its tests and world scripts
   still run both runtimes.
2. There, find the comparison that now reads the entry's file. Make it print Node's side, after the
   replacements it already makes, and run that test or world script.
3. Compare what it prints with the entry. The words in place of scratch folders and PIDs are the ones this
   tree's reader of the file puts in. The manifest says for each listed difference whose answer the entry holds.
   `dispatch.json` compares file modes and was recorded under `umask 002`, so run that commit's
   `dispatch-check.mjs` under the same mask.

The `closeout.json` entries for macOS (`18.unprovable run, off Linux`, `18.run started late` and the two
`18.claim becomes` ones) came from that commit's `bin/crew.mjs` run on Linux with `process.platform` set to
`darwin`, through a module named by `NODE_OPTIONS=--import=`. The `working directories not checked` line that
Linux adds there is left out. No run on a Mac has checked them.

## `crew serve`

`crew serve --crew-root <dir>` answers the visualizer server. The server starts one and keeps it. The
archive is `DEVTEAM_CREW_ARCHIVE_ROOT`, else `.crew-journal-archive` beside the crew root. Each message
is one JSON object on one line: requests on stdin, answers and events on stdout, text for people on
stderr. It ends when stdin ends.

A request is `{"id", "method", "params"}`. An answer is `{"id", "result"}` or `{"id", "error"}` with the
same id; a line with no readable id is answered with a null one. An event has no id. Answers can arrive
out of order. A refusal about a lane or a map is a `result`, so it is not mistaken for a failed request.

| Method | Params | Result |
| --- | --- | --- |
| `listRuns` | `mode`, `status`, `since`, `until`, each optional; times are ISO-8601 | `{runs, sources: {lean: {readable, absent, runs}}, degraded}` |
| `identify` | `repo_slug`, `task_slug`, `adw_id` | `{lean, lane?: {lane, dir, archived}, error?}` |
| `journal` | `repo_slug`, `task_slug`, `adw_id` | `{dir, verified, rows, skipped_malformed, skipped_line_numbers, degraded, stage_evidence?, error?}` |
| `seatSessions` | `repo_slug`, `task_slug`, `adw_id`, `role` | `{status, role?, sessions, absent?, errors?, error?, source?}`; `status` is the HTTP status |
| `localInbox` | none | `{sources, rows, ci_learning?}`: this machine's part of a version 1 inbox reply |
| `boardLocalInbox` | none | `{name, sessions, checks, problems}`: this machine in the board's inbox section, without what `crew inbox snooze` hides |
| `boardPeerInbox` | `name`, `status` and `body` of a peer's `/api/inbox` reply, as the server read it | the same for that peer; it reads neither the peer nor `claude` |
| `validateSkillMap` | `map`, `root`, `requireSkillFiles` | `{valid}` |
| `parseAgent` | `text` of an agent definition | `{fields, defects}` |
| `subscribe` | `enabled` | `{subscribed}`, sent once the watches have been tried |

While subscribed, each changed lane journal is one event, `{"type":"journal","lane":<name>}`, batched over
250 ms. A watch that cannot be opened, is refused or stops working is reported on stderr and tried again,
and what changed meanwhile is sent when it takes. A root folder that is replaced is watched again.

Lane reads are answered by a fixed set of workers, two for `listRuns` and four for the others, so one slow
answer does not hold up the next. Each queue holds 64 requests; one more is answered with the error `too many
requests are waiting`. `localInbox` and `boardLocalInbox` requests that arrive while `claude` is being read
share that read. It gives `claude` 2 seconds, or `DEVTEAM_VIZ_CLAUDE_TIMEOUT_MS` milliseconds, from 1 to 9000,
which stays under the server's 12 seconds for a request and 10 for a peer's `/api/inbox`.
Answers of 1 MiB or more wait while 64 MiB of them are unwritten; none is cut.

The server refuses a request with no answer after 12 seconds, that request alone, and drops its late answer.
It then sends a `subscribe`, which no reading worker serves. It restarts the child only when the child ends,
writes something unreadable, or leaves a `subscribe` unanswered (5 seconds for this test).

## `crew check`

The one command a builder runs while it works. Node has no `check`. A project opts in with these
settings in its record, which `crew onboard` of Blood accepts:

| Setting | Meaning |
| --- | --- |
| `checksBy` | `"crew"` turns it on. Unset or `"model"` changes nothing |
| `compileCheck` | One command line, split as `fastChecks` are, with no shell. A word `{files}` becomes the files that differ from the lane's base, new ones included and deleted ones left out, each its own argument. The program comes before that word, `{files}` inside a longer word is refused, and so is a changed link or a path through one. A nested repository or submodule is no file of the checkout; where no file is left and one of them changed, nothing is run and the answer names it. Without `{files}` the command runs as written |
| `checkTimeoutMs` | The limit for one request, 300000 when unset |

Set them only once every lane of the project runs on Blood: the Node crew refuses all three as unknown keys.

`crew check` compiles the lane's changes, and `crew check --test <file> <title>` then also runs that one
test. There is no other form. The test runner is the one `proof` would use for the file: a `proof` entry
must take `{title}` in `run`, name its program (not `{title}` or `{report}`) and report only that case, and a
`.js`, `.mjs` or `.cjs` file with no entry runs under Node's test runner, filtered to the title, with
`check-reporter.mjs`, which leaves suite events out: a suite's title matches no test. It answers
`crew check: green` and exit 0, or the diagnostics and exit 1. Where it recognises failure lines, the answer
is each of those with the lines that go on from it (the next line, indented, diff and code-frame lines, and
the line after a blank one), a Python traceback's exception line among them, and a count of the other lines left out; otherwise it is the output. A long answer
is cut to its end, led by the failure lines the cut would drop: whole where they fit in half the answer, else with
the middle of the longest left out, and a count of any that still do not fit. A title that matches no test, or more than
one, is `not measured`, and so is a request over the limit. A report that is not a regular file is not
opened: `the report could not be read`.

A request over the limit ends the process group of the command it was running, Git's and the file matcher's
included, with the descendants that left the group. Those are recorded while the command runs, about every
100 ms and less often where reading the process table is slow. One that no look found, because it left the
group and lost its parent between two looks, survives with whatever it starts. The answer says when cleanup
was not proved, or when the process table could not be read to look outside the group. The group is signalled
only while its leader is unreaped, so its number is still the command's: an exited leader is read without
being reaped until the group has had its last signal, and an unreadable table does not keep the group from
being ended. A command that ends within the limit is not swept: its group gets one SIGKILL before the leader
is reaped, and a worker that left the group stays.

The same request on unchanged tracked and new files, base and commands gets the earlier answer, marked
`(reused)`, and nothing is run. The named test file's own mode and content count too, so an edit of one in a
submodule, a nested repository or an ignored folder runs it again; one that cannot be read as a regular file
is never reused. Each answer is a row in `task/crew-check.jsonl`: `at`, `request`,
`result`, `seconds`, `reused`, `key` and `said`.

It works only in a seat of an opted-in lane, which it finds from `CREW_TASK_DIR` and `CREW_CHECK_BASE`.
`crew start` and `crew finish` give such a lane the Blood loop without `CREW_BLOOD_LOOP=1`, and its seats
find the loop's own binary first as `crew` on `PATH`. A paused lane stays in the runtime that paused it.
The Blood loop has a turn for `claude` and `pi` seats only, so `crew start` refuses an opted-in project
whose roster gives a required seat another agent.

## Rules for port work

1. Add files under `blood/` only. Do not edit Node code.
2. On-disk formats do not change: journals, `lean.json`, the project record and session files.
3. Each case of the Node test file becomes a `test` block. The PR body states how many cases were re-expressed out of how many, and lists each one left out with its reason.
4. Use `provide` layers for tests (`std.sys.MemFs`, `std.sys.Clock.Test`, `std.sys.Stdio.Capture`, `std.sys.Signals.Test`) unless the behaviour under test is the real process or file system.
5. Commit no archived lane journal. Fixtures are synthetic.
6. A comparison fixture reaches every branch of the output. `lanes` passed its own tests with a wrong latest stage, because no fixture lane had a finished stage.
7. `blood lint` may report `unwired_export` for code a later feature wires in. Any other warning is fixed.
