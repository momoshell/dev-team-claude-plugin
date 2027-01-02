# crew

**A team runtime: agents do the work, code keeps it correct.**

One brief goes in; a lean lane comes out. `crew start <brief.md>` makes a
worktree and a journal, then plays five seats over ACP: a **planner** explores
the code and writes the plan, a **builder** edits the repo, a **reviewer** gives
a verdict, a **lead** answers escalations with one closed decision, and a
**tech-lead** gives judge lanes a second review. Code only checks the result: each named test normally is red on the
old source and green on the build. Both exceptions require a passing build
report and no old-source report: `base-package-absent` (a new package's manifest
is absent on the old source) and `base-test-absent` (a test file is absent there
with `newTestFile: true`). See [crew/README.md](crew/README.md). By default the
project suite must pass in the lane before publication. With `suiteGate: ci`,
the loop skips that suite and waits for the PR's required checks after it
opens the PR (ADR-054). A stopped finishable lane, including an escalated
or provably dead run, can be picked up
with `crew finish <lane> --return <file>` (use `-` to read stdin). The same flag starts another pass on a ready lane. Every seat's full session is
recorded, so any lane can be inspected afterwards, and the visualizer reads
those journals and session files.

[ADR-052](docs/adr/adr-052-agents-do-the-work.md) records the design.
[`docs/plan-lean-runtime.md`](docs/plan-lean-runtime.md) is the historical plan,
superseded by [crew/README.md](crew/README.md).

**→ [crew/README.md](crew/README.md)** for the loop, the seats, the contracts
and where each piece lives.

```bash
crew onboard [--check <draft.json> | --seats | --boards | --board <draft.json>] [--checkout <dir>] # migrate, calibrate, probe seats or set up a board
crew start /abs/path/brief.md          # worktree + journal + a detached lane
crew lanes                              # list lanes from their journals
crew inbox [--all] [--json]             # what needs you: stopped or finished lanes, waiting Claude sessions, suggested CI checks, running lanes that may be too big
crew inbox snooze <id> <duration> | unsnooze <id> # hide an item here (30m, 2h, 1d) until it changes
crew ci-checks list | dismiss <id> | accept <id> # failed CI steps of this project; accept adds a local check
crew wait <lane> [<lane>…]              # block until one of the lanes is no longer running
crew leftovers [--since YYYY-MM-DD]      # list open points from merged lanes in this checkout's repository
crew steps                              # count lane steps and repeat builder triggers
crew show <lane> [<role>]               # read a seat's recorded session
crew pause <lane>                       # stop a running lane after its current stage
crew finish <lane>                      # report a stopped or ready lane; record a proven dead run
crew finish <lane> --accept [--notes <file>] | --return <file|-> | --abandon | --rebase
crew record-pr <lane> --pr <url>         # record a hand-opened PR or repair a missing PR row
crew closeout <lane>                    # remove a quiet merged lane's worktree, branch and checkpoint ref
crew viz                                # serve the visualizer
crew where | crew update                # the crew home; fast-forward it
crew help                               # list the commands (Blood only)
crew check [--test <file> <title>]      # compile the lane's changes, run one test (Blood only; in a seat of an opted-in lane)
```

If the journal shows a successful publish but has no PR row, `crew finish`
(report, `--return` and `--abandon`) and `crew closeout` refuse cleanup. Use
`crew record-pr` once the lane is quiet. After repair, use `crew closeout` for a
merged PR or `crew closeout --discard` for a closed PR.

From a clone without the launcher, run the same verbs as `node bin/crew.mjs <verb>`.

## Install

```
/plugin marketplace add momoshell/dev-team-claude-plugin
/plugin install dev-team@dev-team
```

This brings the skills and the `/dispatch`, `/close-out`, `/status`,
`/onboard` and `/review` commands into any project. An installed copy is a
snapshot of the commit at install or update time; it moves only on a plugin
update, not with each push. `ref: main` in `.claude-plugin/marketplace.json`
names what an update fetches, not a tag. A link-mode install is the
exception: link mode loads the plugin in place so it does follow its source
directory, but link mode refuses a top-level entry that is a symlink pointing
outside the plugin directory.

There are two ways to use it:

- **Skills only.** Nothing else to set up. The knowledge skills (`pr-review`,
  `qa-test-writing`, `test-economy`, `test-strength`, `backend-node`, `frontend-svelte`, `ui-design`, `ux`, `code-less`, `prose-plain`, `blood`)
  work in any repo. Most repos stop here. The plugin registers the crew gate hooks (ADR-059); they do nothing outside a git checkout, in a crew seat, or without the Blood `crew` on `PATH`.
- **The crew runtime.** Lanes need one clone of this repo and Node 26 or newer
  (`engines` in `package.json`). Claude seats need Claude Code 2.1.295 or later.
  Lanes keep their state under `~/.crew`.
  The visualizer alone reads `DEVTEAM_CREW_ROOT` to serve journals from another root.
  Run the runtime from the clone and point it at the
  target with `--checkout`. Seats run over ACP; no terminal
  multiplexer is needed.

You do not need the operator's pinned worktree or a `crew` launcher on your
PATH (`bin/crew.mjs`) to run lanes. Both are the operator's own setup for running
lanes from a frozen copy. A clone run with `node bin/crew.mjs` is enough. The
plugin's gate hooks are the exception: they gate nothing without the Blood `crew`
on `PATH`.

An optional operator setup keeps a stable worktree at ~/Dev/dev-team-stable installed user-scope through a local link-mode marketplace, with ~/.local/bin/crew linked to its bin/crew.mjs on a Node install, or to the built bin/crew after a Blood `crew update`; `crew update` fast-forwards that home to origin/main, rebuilds what changed, and refuses unless it is on branch stable and clean and, without --force, runs no process other than `crew wait` or `crew inbox`. The Blood `crew update --wait` waits for those processes to end instead of refusing, and a waiting one does not count for another Blood `update`. The Blood update also needs the pinned Blood toolchain: see `blood/README.md`, Install and update, for it and for the switch from Node.

[`skills/crew-onboard/`](skills/crew-onboard/SKILL.md) covers the rest:
deciding what a target can use, and profiling and ratifying a foreign checkout
before its first lane.

## What's in this repo

- **`crew/`** — the runtime: `start.mjs` (lane start), `lean.mjs` and
  `loop.mjs` (the loop), `proof.mjs` (per-test proof), `checks.mjs` (suite, commit, rebase,
  PR), `agents.mjs` and `protocols.mjs` (seat definitions and the closed
  protocols), `acp/` and `acp-client.mjs` (the ACP seat transport), and the
  verbs `show`, `pause`, `finish`, `record-pr`, `closeout`, `lanes`, `inbox`, `wait`,
  `leftovers` and `steps`. Seat definitions
  live in `crew/agents/*.md`. Outward review uses the reviewer seat with its own
  [charter](crew/agents/charters/outward.md). No session checks its non-doc
  items: they go to the builder with the open should-fixes and docs. The builder
  writes a failing test for each before fixing it, or leaves it with a reason and
  a citation, and code reruns the saved tests.
- **`skills/`, `commands/`** — the operating knowledge as Claude Code surfaces.
  The knowledge skills (`pr-review`, `qa-test-writing`, `test-economy`, `test-strength`, `backend-node`,
  `frontend-svelte`, `ui-design`, `ux`, `code-less`, `prose-plain`, `blood`)
  work in any repo the moment the plugin is installed; the runtime skills
  (`lane-brief`, `crew-recovery`, `devops`) drive the crew CLI and need
  this source tree. Use [`phase-plan`](skills/phase-plan/SKILL.md) to cut a phase,
  milestone or epic into lanes before `lane-brief` starts an individual lane.
  The operator invokes the runtime skill
  [`lane-lessons`](skills/lane-lessons/SKILL.md) to read lane journals and
  propose rules or checks for approval.
  `crew-onboard` owns the split and the foreign-checkout
  procedure. Commands are thin entry points that name the skill owning each
  procedure: `/dispatch`, `/close-out`, `/status`, `/onboard`, `/review`.
- **`bin/crew.mjs`** — the crew launcher: start, show, record-pr, finish,
  closeout, lanes, inbox, wait, leftovers, steps, viz, where, update, onboard.
- **`hooks/`** — the skill-map selector (`hooks/skill-gate.mjs`) and the
  crew gate hooks (ADR-059): `hooks/hooks.json` runs `crew hook session-start`
  and `crew hook gates`, and `hooks/crew-gates.mjs` is the Node version.
- **`visualizer/`** — the local visualizer over lane journals (see Visualizer
  below).
- **`docs/`** — the live design record: [`docs/adr/`](docs/adr/) is the
  architecture decision register (**grep it before minting an ADR number**);
  [`docs/decisions-needed.md`](docs/decisions-needed.md) is the historical
  owner-decision register; [`docs/conventions.md`](docs/conventions.md) the
  cross-cutting conventions. `docs/archive/` holds design records of the
  retired driver.
  [`CLAUDE.md`](CLAUDE.md) is the operating brief a session should read first —
  it carries only the rules that are expensive to rediscover and points at
  everything else.

## Versioning

**Bump on release, not per commit.** Earlier history bumped
`.claude-plugin/plugin.json` on essentially every feature commit; with several
crews landing multi-file features in a day, that convention stopped paying for
itself and was missed five times in two days (#137). Feature commits no longer
carry a `; bump x.y.z` subject suffix.

What is enforced instead is the thing that actually shipped wrong metadata:
`plugin.json` and `.claude-plugin/marketplace.json` must always agree.
`test/version-agreement.test.mjs` asserts it, so it fails in the same
`node --test` run that gates every crew commit in `lane` mode — bump both files or neither.

## Visualizer

Build and start the local visualizer. The server needs the Blood `crew` binary;
the Node `crew` launcher cannot serve it.

```bash
(cd blood && blood build crew.main -o /tmp/crew-blood)
export DEVTEAM_CREW_BIN=/tmp/crew-blood
npm run viz:build
npm run viz:serve
```
