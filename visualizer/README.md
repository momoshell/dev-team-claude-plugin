# Factory visualizer

The board reads lean lanes without changing them. Start the zero-dependency
server with `npm run viz:serve` (or pass `--port`, `--host`, `--crew-root`,
`--checkout`), and build the Svelte board with `npm run viz:build`.

| Environment variable | Default |
| --- | --- |
| `DEVTEAM_VIZ_PORT` | `4488`. Accepts `0` to let the OS pick a port, or `1`–`65535` for a fixed port. |
| `DEVTEAM_CREW_ROOT` | `~/.crew` |
| `DEVTEAM_VIZ_CHECKOUT` | The current working directory. `crew viz` passes it to the server unless the variable is already set. |

`crew/lean-source.mjs` and `server/journal-source.mjs` read task journals and
seat sessions from disk. The board does not list lanes known only to the old
ledger. A value the server cannot read is `null` with a reason. Archiving an
open journal or detecting a dead process does not establish the end time.

Registered routes: `/api/sessions`, `/api/journal`,
`/api/seat-sessions`, `/api/plugin-write-mode`, `/api/agent-library`,
`/api/agent-library/save`, `/api/skill-library`,
`/api/skill-library/save`, `/api/skill-rules`,
`/api/agents/propose`, `/api/health` and `/api/stream`.

The board shows required CI checks from the lane journal, not from GitHub.
`/api/stream` watches live and archived lane journals. If a root watch cannot
be installed, the server logs the failure and tries watching its parent. If
an active watch errors, the server logs it and tries to restore the watch.
About one second after the first client subscribes, the server checks the live
root once for writes the watch may have missed. It does not scan the archive
for this catch-up. With auto-refresh on, the board still polls 30 seconds
after a read when no notice arrives and the page is visible.
`/api/health` reports `loaded_commit` and `current_commit` for the visualizer's
own checkout. Restart the server if the board reports a mismatch.

Read routes have no authentication. When bound to a non-loopback host such as
`--host 0.0.0.0`, the server exposes lane journals, seat sessions and agent
definitions to any peer that can reach the port. Write routes still refuse
non-loopback peers.

Harness capabilities are read-only. The board checks for executables on `PATH`
and lists capabilities from `visualizer/coding-agents.json` without changing
launch settings.

The server permits agent definitions, skill definitions and skill selection
rules to be saved only when its plugin root resolves to a git-bearing location
outside the real home `~/.claude/plugins/` tree. Otherwise it reports
`installed-plugin-read-only` and refuses those writes. Agent edit proposals
remain available because they do not write files.
