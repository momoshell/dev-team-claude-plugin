# Crew in Blood: port plan

**Status (2026-12-29).** Decisions D1 to D5 are closed. Phases 0 to 5 and 7 are built. In Blood: `lanes`, `wait`, `show`, `pause`, `steps`, `record-pr`, `leftovers` and `inbox` (F1 to F8), `onboard` with `--check` and `--seats` (F9, F13a), `ci-checks` and the `session-start` hook (F10), claude and pi seat turns with the pi `agent` tool (F11, F12, F27), `start` (F14a), the seat prompts and return checks (F14b), the claude hooks (F23, F24) and `serve`, which the visualizer server reads from (F28). F14, the thin lane loop, runs a build lane from plan to an open PR when `CREW_BLOOD_LOOP=1` is set; without it `start` launches the Node loop. No seat uses the Blood hooks until F29. `finish`, `closeout`, `update` and `where` are passed to Node. The operator decided at the checkpoint after F14 to go on (2026-12-29): F15 to F20 are built next, then F21 and F22, then phase 8. Three features are left out, see "Left out, kept for later". The work is tracked in epic #2940.

This plan moves the crew runtime from Node to [Blood](https://blood-lang.org/) on the branch `integration/blood`. Node crew on `main` stays the runtime until the last phase.

## What the spike showed

Measured on macOS arm64 with Blood 0.0.26, on the base `18f12b9f` (v0.46.0).

- `blood test` passes 11 of 11. The tests cover line framing, request and response by id, a full recorded claude turn from `test/fixtures/acp/claude-turn.ndjson`, both recorded handshakes, a signal that ends with the child and its grandchild dead, and journal append and read.
- The built binary completed a live `initialize` with the installed `claude-agent-acp` and left no process behind.
- The binary is 538 KB and links only the system library. It starts in 4.5 ms (mean of 20 runs) against 106 ms for `node bin/crew.mjs`.
- `npm test` on this branch with the spike present: 1,324 pass, 0 fail, 1 skipped.

Added in phase 0, same day:

- CI on ubuntu installs Blood 0.0.26 by archive digest and runs the suite with the Blood tests in it. The first Linux run passed every Blood test of that commit, 11 of 11, the signal and process-group tests included.
- The pi bridge works in a live pi 1.12.0 seat. The binary started pi in RPC mode with `bridges/pi/forwarder.ts`, allowed `echo`, refused `touch` (the file was not created), read the answer text and 2,402 tokens, and left no pi process. The turn took 6.8 s.
- The forwarder asks through pi's own RPC extension request on the same pipe. No socket and no extra process are needed, so `acp-server.ts` and `acp-bridge.mjs` have no Blood counterpart.
- pi reports token usage on `message_end`. Its `message_update` usage stayed 0 in the live run.
- `blood test` now passes 16 of 16.

Not measured: a seat writing Blood, `pkg/verify`, a changed tool result or a registered tool through the forwarder, and more than one live pi turn.

## Scope

The runtime is 94 source files and 26,912 lines under `crew/`, `bin/`, `hooks/`, `scripts/` and `visualizer/server/`. Test files paired by name hold 20,144 lines.

| Part | Lines | Plan |
|---|---|---|
| Runtime under `crew/` and `bin/`, without the pi extensions and the claude seat hooks | 20,418 | Port |
| `hooks/` and the three claude seat hooks | 939 | Port as subcommands of the binary |
| Visualizer server | 1,293 | Stays in Node as a bridge. Its imports of crew code are replaced by calls to the binary (decision D2) |
| pi extensions in TypeScript | 4,130 | Port. One forwarder file stays in TypeScript (see Agent bridges) |
| `scripts/factory/prose-lint.mjs` | 132 | Stays. A skill runs it |
| Svelte front end, skills, charters, docs | n/a | Stay |

That is 25,487 lines to port.

Node stays installed on every machine after the port, because `claude-agent-acp` and pi are Node programs. After cutover the only crew code that runs in Node is the pi forwarder and the visualizer server, and neither holds a crew rule.

## Agent bridges

Decided by momoshell on 2026-12-29 (decision D1): every rule and all logic live in Blood. An agent never loads crew logic into itself. Each agent gets one bridge, built for the way that agent lets outside code in. A new agent gets a new bridge. There is no generic plugin layer.

| Agent | How it lets outside code in | Bridge |
|---|---|---|
| claude | Hooks are commands. Permission requests arrive over ACP | The hooks are subcommands of the binary and the runtime answers ACP. Nothing is loaded into the agent |
| pi | Only an extension inside pi sees a tool call and can block it. pi 1.12.0 has no setting that runs a command on a tool call, and its RPC mode has no command to allow or refuse one | One forwarder extension in TypeScript. It sends each tool call, tool result and tool run to Blood and applies the answer. It holds no rule |

The visualizer server follows the same rule (decision D2, 2026-12-29). It stays a small Node server that serves the board and edits agent and skill files, code it shares with the Svelte front end. It imports no crew module. It talks to the binary over the child's standard input and output, one JSON line per message:

- A one-off answer (lane list, lane detail, sessions, inbox): run the binary and read one JSON answer.
- Streams and events: one long-running child. The server sends a line to subscribe and the binary sends a line per event, such as a journal change or a stopped lane.

The message list is a contract. It starts with what the board uses today and grows one message at a time.

Code an agent loads lives under `blood/bridges/<agent>/`; the Blood side of a bridge is a namespace file in `blood/`, such as `pi.blood` and `claude_readgate.blood`, or in `blood/bridges/<agent>/`, such as `blood/bridges/claude/`. The pi extensions today import 13 Node modules directly. With the forwarder none of them has to stay.

The forwarder exists as a spike that gates one tool call (step 0.8). F12 makes it the seat's real gate.

## Rules for every lane

1. **On-disk formats do not change.** Journals, `lean.json`, the project record and session files keep their current shape, so a lane started by Node can be read by Blood and the reverse.
2. **Node code is not edited before phase 8.** Port lanes add files under `blood/` only, the pi forwarder included. `npm test` stays green on the branch.
3. **Tests are written the standard Blood way.** Each case of the Node test file becomes a `test` block in a sibling `*_tests.blood` file. Use `provide` layers (`MemFs`, `Clock.Test`, `Stdio.Capture`, `Signals.Test`) unless the behaviour under test is the real process or file system. The PR body states how many Node cases were re-expressed out of how many, and lists each one left out with its reason.
4. **Each verb has one comparison test.** It runs the Node verb and the Blood verb on the same synthetic lane directory and compares stdout, stderr and exit code.
5. **`blood check` passes and `blood lint` reports no warning** other than `unwired_export` for code a later feature wires in.
6. **No archived journal is committed.** The repository is public and the archive holds other projects' lanes. Comparison over the archive is a drill step.
7. **The compiler stays at 0.0.26 inside a feature.** An upgrade is its own lane at a phase boundary, using `blood rewrite --to`. Five of the eight releases from 22 to 28 December had breaking changes.
8. **`main` keeps shipping with no limit** (decision D3). All port work merges into `integration/blood`. At each phase boundary `main` is merged into the branch. Port lanes do not edit Node files, so the merge does not conflict. The comparison tests that turn red after the merge are the catch-up list, and one catch-up lane clears it.

This repository's project record has an empty `proof` array, so lanes here are gated by the project suite, not by per-test proof.

## Phase 0: foundation (by hand, no lanes)

| Step | Work | Done when |
|---|---|---|
| 0.1 | Commit the spike and this plan | Done |
| 0.2 | Pin `toolchain: "0.0.26"` in `package.blood` | Done |
| 0.3 | `test/blood.test.mjs` runs `blood check` and `blood test --format=json` in `blood/` with `BLOOD_NO_VERDICT_CACHE=1` | Done. Checked by hand: it fails with no toolchain, with one failing Blood test and with a package that does not compile |
| 0.4 | CI installs Blood 0.0.26 from the release archive and checks its SHA-256 | Done. Green on ubuntu |
| 0.5 | A separate clone whose `origin/HEAD` points at `integration/blood` | Set up at `~/Dev/dev-team-blood` on the laptop. `crew start` reads the base from `origin/HEAD`, and a worktree shares that ref with the main checkout. A second clone is on the PC, where the port lanes run. F1 proves that a lane's PR targets the branch |
| 0.6 | `blood/README.md`: the rules a seat needs before writing Blood, with the idioms the spike needed | Done |
| 0.7 | ADR for the port | Done: ADR-061, proposed. `main`'s register does not list the number until the branch merges |
| 0.8 | pi bridge spike: Blood starts pi in RPC mode with a forwarder extension and answers its tool calls | Done, see the spike results. The forwarder asks over pi's RPC extension request |

## Features

Each row is one lane and one feature an operator can use end to end. Shared code lands in the first feature that needs it. The lane planner derives the steps.

"Replaces" names the Node modules whose behaviour moves, with their line counts on the base.

### Phase 1: one binary, every verb

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F1 | The Blood program is named `crew` and is built from `blood/` (decision D5). It accepts all 16 verbs. A ported verb runs in Blood. Every other verb is passed to `node bin/crew.mjs` with the same arguments, streams and exit code. `CREW_NO_NODE=1` refuses to pass through. Until F29 the `crew` on PATH stays the Node one, and the Blood one is run from its build path | `bin/crew.mjs` dispatch (158) | For each verb, usage errors match Node. With `CREW_NO_NODE=1` each unported verb is refused by name |

### Phase 2: reading lanes

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F2 | `lanes` and `wait` | `lean-source` (892), `lane-core` (317), `run-pid`, `pause-state`, `lean-journal-order`, `lanes`, `wait` | Same output as Node for a running, stopped, paused, done and unreadable lane |
| F3 | `show` | `show` (312), `checkpoint` (137) | Same output as Node for each stop class in the Node tests |
| F4 | `steps` | `steps` (260) | Same step table as Node |
| F5 | `inbox` | `inbox` (476), `ci-learning` (166), `peer-read`, `run-died` | Same rows as Node, including the peer machine row when the peer is unreachable |
| F6 | `leftovers` | `leftovers` (131) | Same open points as Node |

### Phase 3: journal writers

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F7 | `pause` | `pause` (39) | The journal row is byte-equal to Node's, and Node `lanes` shows the lane paused |
| F8 | `record-pr` | `record-pr` (130) | The journal row is byte-equal to Node's |

### Phase 4: project record and checks

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F9 | `onboard`, with `--check` | `onboard` (381), the command runner and suite run in `checks` (1,363), probe runs in `proof` (986) | The stored record and hash are byte-equal to Node's for the same draft. A stale record is refused |
| F10 | `ci-checks`, and the `session-start` hook | `ci-checks` (188), the `session-start` part of `crew-gates` | Same suggestion as Node |

### Phase 5: one seat turn

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F11 | A claude seat turn: start, prompt, permission answers from the read-only gate, usage row, teardown with group proof | the claude path of `acp/seat` (720), `acp-client` (371), `adapter-claude` (331), `acp/grants`, `acp/group-proof` | Each recorded claude fixture replays to the same session file rows as Node |
| F12 | A pi seat turn through the pi bridge: Blood drives pi over its RPC mode, and the forwarder asks Blood for each permission answer, as the phase 0 spike does (`pi.blood`). The other pi extensions load as they do today | `adapter-pi` (219), `pi/pi-child` (242), `pi/acp-bridge` (154), `acp-server.ts` (395) | A recorded pi turn replays to session file rows that Node `show` reads. One command is allowed or refused the same way in a claude seat and a pi seat |
| F13a | The seat probe behind `onboard --seats` and `--check`, for claude and pi seats | `seat-probe` (60) | For the same roster, Node and Blood print the same lines and exit alike |

### Phase 6: the lane loop

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F14a | `start`, launching the Node loop | `start` (438), `agents`, `active-lanes`, `brief-provenance`, `base-ci` | For the same brief, Node and Blood write the same lane files |
| F14b | The seat prompts and the check of what a seat returns | the prompt half of `lean`, the envelope half of `protocols`, `memory` | Every prompt is byte for byte what Node builds |
| F14 | The lane loop, thin: a lane goes from plan to an open PR on the build tier with planner, builder and reviewer. F15 to F19 fill in proof, suite, lead, second review, outward check, recheck and CI wait. The loop is written as a `pkg/verify` model and the code is checked against it | the turn half of `lean` (466), the core of `loop` (3,169) | A scripted lane with replayed seats opens a PR against a local remote. A lane without the experiment flag is refused until the switch |
| F15 | Proof step | `proof` (rest) | Red on old source and green on the build is accepted. Both green-only exceptions are reported as such |
| F16 | Suite step with suite lock and suite slots | `suite-lock` (156) | Two lanes never run the suite at once beyond the slot count |
| F17 | Review rounds: review continuity, second review on judge lanes, lead escalation | `review-continuity` (231) | The round bound and each escalation stop match Node |
| F18 | Outward check | `outward-check` (592) | Same findings rows as Node for the Node test cases |
| F19 | Rebase, recheck and publish, with the `suiteGate: ci` wait and CI repair | rest of `checks`, `base-ci` | A moved base is rechecked. A conflict stops `rebase-conflict` |
| F20 | Continuation: checkpoint, pause, resume after host sleep or a dead run | `loop-continuation` (220), `host-sleep` (80) | A paused run resumes at the recorded stage. As in Node, a killed run is recorded `run-died` and goes on through `finish` |
| F20a | Work side by side, as Node does: the suite beside the review, the two reviews, the parts of a split review, the old source's build beside the builder, a second outward checkout. Old-source proof results are reused within a run | parts of `loop` and `proof` | Stops match Node. Rows match apart from the order of overlapping work |
| F21 | `finish` | `finish` (1,594) | `--accept`, `--return`, `--abandon` and `--rebase` each match Node on the Node test cases |
| F22 | `closeout` | `closeout` (585), `reclaim` (349), `seat-reap` (117), `worktree-processes` (85) | A dirty worktree is refused. A clean one is removed and archived |

### Phase 7: seat-side code and the visualizer

Before a pi extension is ported, its brief names the seats that load it today. An extension no seat loads is not ported, and the operator is asked.

| # | Feature | Replaces | Gate line |
|---|---|---|---|
| F23 | claude bridge: hooks as subcommands of the binary, and the shell command check F11 and F12 use | `crew-gates` (160), `hooks/shell-tokenizer` (459), `acp-permission` (235), `acp-signal` (576), `claude-readonly`, `claude-turn-hooks`, the scout hook | Each hook gives the same decision as the Node hook on the Node test inputs |
| F24 | Read gate in Blood, first behind the claude hook. F12 connects it to pi | `readgate.ts` (775), `claude-readgate`, the fff hook | Same decision as the extension on its test inputs |
| F27 | pi `agent` tool in Blood. The forwarder registers the tool and passes each call to Blood | `subagent.ts` (714) | A child pi run returns the same result and usage rows as the extension |
| F28 | Visualizer bridge: the binary gives JSON answers and one event stream, and the Node server uses them in place of its crew imports | The server's imports of `lean-source`, `lane-core`, `inbox`, `peer-read`, `protocols` and `hooks/skill-gate` | The existing server tests pass with no import from `crew/` or `hooks/`. A journal change reaches the page |

### Phase 8: cutover

| # | Feature | Gate line |
|---|---|---|
| F29 | `update` builds the binary and `where` reports it. Plugin manifests and CI ship it. `update`'s busy check exempts a `wait` or `inbox` that runs in Blood | `crew update` on a clean machine ends with a working `crew` |
| F29a | Task board: assign the lane's issue, move its card and read both back. The Blood twin of #3015, which adds it to Node on `main` | For the same scenario, Node and Blood send the same `gh` calls and append the same rows |
| F30 | Live trial: 20 lanes of this repository on the Blood runtime | Stops, rounds, tokens and lane time reported next to the last 20 Node lanes |
| F31 | Delete the replaced Node modules and their tests. The pi forwarder is the only crew file left that an agent loads. Update the zero-dependency test, `README.md`, `crew/README.md`, `CLAUDE.md` and the skills. Merge to `main` | The pass-through to Node is deleted and the suite is green |

## Left out, kept for later

Decided by momoshell on 2026-12-29. These are not ported, and cutover (F31) deletes their Node code. Git history keeps it.

| # | Feature | Why it is left out | What to keep of the idea |
|---|---|---|---|
| F13 | The muse seat | It is not used any more | A new agent gets its own bridge, as above |
| F25 | The skeleton read: a seat reads a file's outline before its body | Only a muse seat could load it. In a trial on claude builders (18 runs with it and the read gate, 18 without) no seat ever used it and tokens rose 32% | Give a seat an outline first when a file is large |
| F26 | The advisor: a second model reads the builder's diff before it returns | No lane has used it since 2026-11-15, and none of the 577 lanes of the last 30 days. In 54 blind-scored runs it found no quality gain and cost 12% to 27% more tokens. When it did raise a real finding that blocked the return, all 3 of those diffs passed review, but it spoke in only 3 of 12 runs | A cheap check before the builder returns, once one catches more real defects |

If one of these comes back, it starts as a new issue with a measurement, not as a port.

## Order

A feature may start when its blockers are merged, regardless of phase.

| Feature | Blocked by |
|---|---|
| F1 | Phase 0 |
| F2, F9, F11, F23, F24 | F1 |
| F3, F4, F5, F6, F7, F8 | F2 |
| F10 | F9, F5, F23 |
| F13a | F9, F11, F12 |
| F12 | F11, F23, F24 and step 0.8 |
| F14a | F2, F9 |
| F14b | F1 |
| F14 | F2, F9, F11, F14a, F14b |
| F15 to F21 | F14 |
| F20a | F15 to F20 |
| F22 | F20, for its checkpoint. Started before F20 is merged, merged after it |
| F27 | F12 |
| F28 | F5 |
| F29 | F23, F24. Started early, merged after F20 |
| F29a | F20a, F21, and #3015 merged from `main` into this branch |
| F30 | F14 to F29a |
| F31 | F30 |

## Checkpoints

- **After F2.** F2, F9, F11, F23 and F24 start together after F1. If F2 stops at the round bound twice, stop and review before starting F3 to F8.
- **After F14.** It is the first use of `pkg/verify` and the first loop in Blood. Decide then whether phases 6 to 8 go ahead. **Decided 2026-12-29: go on with the whole plan.** The merge to `main` and the switch stay the operator's own confirmation after the 20-lane trial.
- **After F30.** Decide to switch, keep both or drop.

## Drill steps

The project record sets `verificationBoundary` to `drill`. The operator session runs these on the PR branch before merge.

- Phase 2: run each read verb in Node and Blood over every lane in the local journal archive and report the count that differ.
- Phase 5: one live turn per adapter with a real model.
- Phase 6: one real lane from a brief to an open PR, then `finish` and `closeout` on it.
- Phase 8: `crew update` on the second machine. Blood 0.0.26 and Clang 21 are there since 2026-12-29, when the operator moved the port lanes to it.

## Decisions

- **D1, 2026-12-29.** Everything lives in Blood, with one explicit bridge per agent. See Agent bridges.
- **D5, 2026-12-29.** The binary is named `crew`. The name does not depend on the implementation.
- **D4, 2026-12-29.** One epic, one epic and one milestone per phase, and one issue per feature, all filed on GitHub. The epic is #2940. The phase epics are #2941 (phase 0) to #2949 (phase 8). The features are #2950 (F1) to #2980 (F31), in order. F20a, added on 2026-12-29, is #3004. F29a, added on 2026-12-30, is #3016. A PR into `integration/blood` does not close its issue, so each one is closed by hand at merge.
- **D3, 2026-12-29.** `main` takes crew changes with no limit during the port. Everything is made ready on `integration/blood`. Measured on that day: 34 commits and 4,078 added source lines under `crew/`, `bin/` and `hooks/` in 7 days, with `loop.mjs` the most-changed file. If phase 6 cannot keep up with it, this decision is reopened at the F14 checkpoint.
- **D2, 2026-12-29.** The visualizer server stays in Node and gets its data from the binary. A move to Blood can be looked at again after cutover.

## Later, not in this plan

- **Testing.** The port is tested the standard Blood way: `test` blocks, `provide` layers, `blood check` and `blood lint`. The operator decided on 2026-12-29 to switch to his separate verification tool once that tool is complete. Nothing here depends on it.
- **Tests a lane changed or deleted.** An idea for `main`, independent of Blood: the review input names, from code, the tests a lane changed or deleted, apart from the implementation. Offered to the operator, not decided, not filed.
- **Moving the visualizer server to Blood.** Looked at again after cutover (decision D2).

## Blind spots

- F1 showed that a seat can write Blood, with one limit: a stored function value cannot have `needs`. Models were not trained on Blood, and claude seats run with project instruction files disabled, so the brief must carry the rules.
- `pkg/verify` is untried here.
- Blood has no ready-made file watcher that was found. The event stream may have to check the journals on a timer.
- The pi forwarder has run one live turn. Gating a pi tool call depends on it, because pi offers no other way to block one. A changed tool result and a registered tool have not been tried through it.
- A test that times out leaves the children it started running, when they are in their own process group.
- Blood's ownership checker "still accepts some unsafe programs" (its `SECURITY.md`).
