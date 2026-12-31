# ADR-061: The crew runtime moves to Blood, with one bridge per agent

**Status:** Proposed 2026-12-29 on `integration/blood`, operator decisions of the same day (epic #2940). It takes effect on `main` only when the branch merges, after the trial in #2979.

## Context

The crew runtime is Node: about 25,500 lines under `crew/`, `bin/` and `hooks/`, plus 4,130 lines of pi extensions in TypeScript. The operator asked to rewrite it in the Blood language (https://blood-lang.org, version 0.0.26, pre-alpha) and to test the idea on a separate branch.

A spike under `blood/` replayed a recorded claude turn, stopped a child process group on a signal and appended journal rows: 11 of 11 Blood tests pass. The binary starts in 4.5 ms; `node bin/crew.mjs` starts in 106 ms (20 runs each, macOS arm64).

Three programs outside the crew cannot move: `claude-agent-acp` and pi are Node programs, and pi loads extensions only as TypeScript.

## Decision

1. **The runtime is written in Blood** under `blood/` and builds one binary named `crew`. The name does not depend on the implementation.
2. **Every rule and all logic live in the binary.** An agent never loads crew logic into itself.
3. **Each agent gets one bridge**, built for the way that agent lets outside code in. A new agent gets a new bridge. There is no generic plugin layer.
   - claude: hooks are subcommands of the binary, and the runtime answers permission requests over ACP.
   - pi: one forwarder extension in TypeScript passes each tool call, tool result and tool run to the binary and applies the answer. It holds no rule and imports no crew module.
   - muse (dropped from the port on 2026-12-29, as were the skeleton read and the advisor): the launch spec and the MCP server are Blood. Until cutover (F31, #2980) deletes it, a pi builder can still be granted the TypeScript advisor.
4. **The visualizer server stays a small Node server.** It imports no crew module. It keeps one long-running `crew serve` child, which gives it both one-off answers and events, one JSON line per message.
5. **On-disk formats do not change.** Journals, `lean.json`, the project record and session files keep their shape, so a lane started by one runtime can be read by the other.
6. **The work lands on `integration/blood`.** `main` takes crew changes with no limit meanwhile and is merged into the branch at each phase boundary.
7. **Tests are Blood `test` blocks**, run by `blood test`. `npm test` runs them through `test/blood.test.mjs` and fails when the toolchain is missing.
8. **The compiler version is pinned** in `blood/package.blood`, and CI installs that version by archive digest. An upgrade is its own change.
9. **The zero-dependency rule carries over**: the binary uses the Blood standard library and nothing else. Tests may also use `pkg/verify`, from the toolchain's own repository, for the lane loop model. Any other package is its own decision. (Operator, 2026-12-29.) The one exception: the binary may use Blood's own `watch` package, and `walk` and `git.config` which it brings, so `crew serve` can tell the visualizer that a journal changed. (Operator, 2026-12-29.)

## Not decided

- Whether the branch merges. The operator decides after the 20-lane trial (#2979).
- Whether the visualizer server moves to Blood later.

## Known limits

- Blood can limit a package to tests only: `blood/package.blood` declares `pkg/verify` under `test_deps`, apart from the runtime `deps`.
- Blood had breaking changes in five of its eight releases from 22 to 28 December 2026.
- Its `SECURITY.md` says the ownership checker "still accepts some unsafe programs".
- Node stays installed on every machine, for `claude-agent-acp`, pi and the Svelte build.
