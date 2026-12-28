# CLAUDE.md

Operating instructions for this repo. The doctrine lives in the documents this
file points at; what is written out here is only what a session gets wrong when
it has to rediscover it.

## What this is

`dev-team` — a Claude Code plugin whose subject is a **team runtime**. One brief
starts a lane (`crew start`): a planner, builder and reviewer, and a lead on
escalation, and a tech-lead gives judge lanes a second review. They play their seats over ACP. Code only checks the result: each test the
builder names is normally red on the old source and green on the build (with the
green-only exceptions below). By default the project suite must also pass
before publication. With `suiteGate: ci`, the loop skips the lane suite and
waits for the required checks after opening the PR (ADR-054). Unpublished,
finishable stops use `crew finish`; after a CI stop, fix the open PR by hand.

`README.md` is the map. `crew/README.md` is the full model, verbs, seats and
contracts.

## Commands

```bash
npm test              # node --test over **/*.test.mjs, the default lane suite
npm run viz:build     # release-time check: operator runs it on main before tagging
npm run viz:serve     # local visualizer, reads .env.local
crew lanes            # lane state, from the lane journals
crew inbox            # what needs the operator: lanes, Claude sessions and suggested CI checks
crew wait <lane>…     # block until one of the lanes stops running
crew leftovers        # open points from archived merged lanes in this checkout
```

`npm test` is the project suite in `lane` mode. `npm run viz:build` and the prose-drift
audit (read every skill, charter and doc against the code) are release-time checks the
operator runs on main before tagging; neither is ever a lane's done-means.

## Rules that are easy to get wrong

**Run this repo's own scripts from the local checkout, never from
`$CLAUDE_PLUGIN_ROOT`.** The installed plugin cache is version-pinned and can
sit dozens of versions behind `main`. Prefer `node bin/crew.mjs <verb>` from the repo root, and treat any
finding from a cache-path invocation as unverified until cross-checked against
HEAD. (`docs/conventions.md`, entry 2026-08-08.)

**`.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` must always
agree.** `test/version-agreement.test.mjs` enforces it. Bump both or neither.
Do **not** bump on a feature commit — bump on release; per-commit bumps were
easy to miss.

**Grep `docs/adr/README.md` before minting an ADR number.** A number is burned
once *proposed*, and the register lists proposed and abandoned numbers for
exactly that reason. ADR numbers are
cited from shipped code as the authority for invariants, so a citation that
resolves to nothing is a real defect.

**The runtime ships zero dependencies; the visualizer may take build-time ones.** `package.json` has no
`dependencies` key at all and `crew/acp-client.test.mjs` refuses one. The test scans non-test `.mjs` and `.ts`
files under `crew/`, `scripts/`, `hooks/`, `bin/` and `visualizer/server/`. It allows `node:` and relative
specifiers and rejects nonliteral `import()` calls except the checked `bin/crew.mjs` steps loader. The scan
is not a parser, so review still checks the boundary. `crew/pi/extensions/subagent.test.mjs` separately pins
which first-party paths specific modules may import.
`devDependencies` exist only for the visualizer, which vite bundles into `dist/`
(see the 2026-09-15 entry in `docs/conventions.md`). A visualizer
dependency is still a decision: name it there with the page that needs it.
Do not depend on `jq` in repo code or shell recipes; use `node -p` for JSON there.
Read-only Bash refuses `node` but allows `jq` with an inline filter where it is installed,
subject to the seat's Bash rules.

## Honesty doctrine

This codebase treats measurement as load-bearing, and the rules below are
enforced by tests, not just preferred:

- **Unknown is never a guess and never a zero.** An unmeasured cell carries
  `null` and one closed reason. A null beats a value nobody measured — the
  visualizer says "heartbeat unavailable" rather than inventing one.
- **A test normally proves a change when it is red on the old source and green on
  the build.** If the old-source run writes no report, a green build report can
  prove a new package's own test when the configured `manifest` is absent from
  the old-source commit (`base-package-absent`), or a test in a file absent from
  that commit when `newTestFile: true` (`base-test-absent`). Neither exception has
  a red side: a vacuous test can pass. Neither is a kill proof, and a PR never
  calls it one. A seat may still mutate code by hand to test its own tests;
  nothing requires it.
- **Never report a rate without its denominator.**
- **Instrumentation is never load-bearing.** Writing the lane journal and the
  session files does not normally throw into the caller. One exception: a failed
  session-file write fails the turn (`crew/lean.mjs`, `guardedAppend`). The
  operator decided on 2026-11-12 to keep it: a turn with no recording cannot be
  inspected with `crew show`.
- **A blind spot is stated, not omitted.** Tools here print what they could not
  measure and refuse to call that a clear.

## Working on a lane

Lanes start from a brief, not from hand edits. `skills/lane-brief/SKILL.md` owns
writing the brief and starting the lane; `/dispatch` names it.

- **Scope is context, not enforcement** (ADR-045). A lane may write any file;
  worktrees isolate lanes and `rebase` resolves them.
- Rebase onto `main` before opening the PR.

## Where the doctrine lives

| Looking for | Read |
|---|---|
| The model, verbs, seat charters | `crew/README.md` |
| Cross-cutting conventions | `docs/conventions.md` |
| Architecture decisions | `docs/adr/` (register in `README.md`) |
| Review rubric and findings shape | `skills/pr-review/` |
| Writing briefs, tiers and starting a lane | `skills/lane-brief/` |
| Lane recovery and closeout | `skills/crew-recovery/` |
| Worktrees, PRs, orphans | `skills/devops/` |
| Test authoring | `skills/qa-test-writing/` |
| The review *procedure* layer | `skills/review-procedure/` |

`docs/conventions.md` holds only binding entries. Earlier-runtime history is in
`docs/archive/conventions-earlier-runtimes.md`. Read the conventions header
before citing an entry.

## Commit conventions

Conventional-commit subjects (`feat(crew):`, `fix(factory):`, `test(viz):`,
`chore(roster):`, `docs(adr):`). No `; bump x.y.z` suffix — see the versioning
rule above. Do not add a `Co-Authored-By: Claude` trailer.
