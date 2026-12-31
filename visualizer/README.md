# Factory visualizer

The board reads lean lanes without changing them. Start the zero-dependency
server with `npm run viz:serve` (or pass `--port`, `--host`, `--crew-root`,
`--checkout`), and build the Svelte board with `npm run viz:build`.

| Environment variable | Default |
| --- | --- |
| `DEVTEAM_VIZ_PORT` | `4488`. Accepts `0` to let the OS pick a port, or `1`–`65535` for a fixed port. |
| `DEVTEAM_CREW_ROOT` | `~/.crew` |
| `DEVTEAM_CREW_BIN` | `crew` on `PATH`. The crew binary the server starts. |
| `DEVTEAM_VIZ_CHECKOUT` | The current working directory. `crew viz` passes it to the server unless the variable is already set. |
| `DEVTEAM_VIZ_REMOTES` | Unset. Comma-separated `name=url` pairs naming other machines, such as `hall=http://127.0.0.1:4489`. |
| `DEVTEAM_VIZ_LINK` | Unset. A shell command the server runs while it is up, such as the SSH tunnel to a remote. |
| `DEVTEAM_VIZ_PROJECTS` | Unset. Comma-separated `owner/repo=Name:colour` entries naming and colouring projects. |
| `DEVTEAM_VIZ_CLAUDE_TIMEOUT_MS` | `2000`. How long `crew serve` waits for `claude agents --json`, from 1 to 9000. |

The server reads no lane itself. It starts `crew serve`, the binary built from
`blood/`, and asks it for task journals and seat sessions; `blood/README.md`
lists the messages. The binary is `DEVTEAM_CREW_BIN`, else `crew` on `PATH`.
The `crew` command installed today is the Node launcher `bin/crew.mjs`, which
cannot serve. Build the binary with `blood build crew.main -o <path>` in
`blood/` and set `DEVTEAM_CREW_BIN=<path>`.
While it is missing, ends or answers unreadably, the routes that need it answer
503 with the reason, `/api/health` adds `crew_unavailable`, the board drops its
local rows, and the server starts it again after a growing wait.
Two routes still answer 200. `/api/skill-library` returns the skills and gives the
outage in `map_error`. `/api/board-inbox` gives it in each machine's `problems`,
and shows no machine's inbox items, since this machine's binary reads the
remotes' replies too. The board does not list lanes known only to the old
ledger. A value the server cannot read is `null` with a reason. Archiving an
open journal or detecting a dead process does not establish the end time.

## Project names and colours

A lane row shows the issue title, then the issue number and lane name, and the
project the lane belongs to. The project is the GitHub `owner/repo` the lane
saved. By default it is named after the repository, with a colour derived from
`owner/repo`, so it stays the same across reloads and machines. Two projects can
share a colour, and the name is always written out. A lane that recorded no
project is grey and says so.

`DEVTEAM_VIZ_PROJECTS` sets names and colours, as comma-separated
`owner/repo=Name:colour` entries:

```sh
DEVTEAM_VIZ_PROJECTS='acme/widget=Widgets:teal,acme/api=Public API:violet' crew viz
```

The colours are `violet`, `pink` and `teal`. None of them is a status colour.
`owner/repo` is matched without case. A name cannot contain `,`, `=` or `:`. A
malformed entry, an unknown colour or a repeated project stops the server with
exit 2 and names the entry. Quote the value when a name holds a space.

The server you are viewing applies its own setting to every row, including lanes
read from other machines.

## Lanes from several machines

One board can show this machine's lanes and those of other machines that run
crew. Each other machine runs its own `crew viz`, reached through an SSH tunnel
on loopback. With `DEVTEAM_VIZ_REMOTES` unset or empty there are no remotes and
the board has no machine labels or filter.

On the other machine:

```sh
crew viz --port 4489
```

On the viewing machine, open the tunnel and leave it running, then start the
board in another terminal:

```sh
ssh -N -L 127.0.0.1:4489:127.0.0.1:4489 user@peer
DEVTEAM_VIZ_REMOTES=hall=http://127.0.0.1:4489 crew viz
```

To open the tunnel with the board instead, set `DEVTEAM_VIZ_LINK` to its command,
for example in `.env.local`:

```sh
DEVTEAM_VIZ_LINK='ssh -N -L 127.0.0.1:4489:127.0.0.1:4489 user@peer'
```

The server runs it in a shell once it is listening and sends SIGTERM to it and
everything it started on exit, unless the server is killed with `SIGKILL`. It logs a command that fails and does not
restart it, so a command that must survive a dropped connection reconnects by
itself.

The port must be the same on both ends of the tunnel. A server refuses a
request whose `Host` port differs from its own (`read host refused`). Give each
remote a port that is free on both machines and differs from the viewing
server's own.

A name uses letters, digits, `-` and `_`. A URL is a plain `http` origin on a
loopback host (`127.x.x.x`, `[::1]` or `localhost`). A malformed entry or a
repeated name stops the server with exit 2 and names the entry.

Federation only reads. The server sends a configured remote GETs for the lane
list, journals, seat sessions, journal events and its inbox. It follows no redirect and
does not follow a remote's own remotes. Writes and the agent and skill pages
stay local. Read routes have no authentication, so anyone who can reach a
forwarded port can read that machine's lanes.

`crew inbox` on another machine also sends a GET to `/api/inbox` here. It
returns this machine's lane names, states, stop questions and summaries, PR
links and the first-review must-fix count of a lane that may be too big, and
its Claude Code session names, directory names, states and `waitingFor` text. If the machine has suggested CI checks, it also returns their
project, workflow, job and step names, lane counts, CI time and recorded command.
The route answers only a request with the federation header,
a loopback peer and a loopback `Host`, so a forwarded port exposes it and a
non-loopback bind does not.

The Tasks page shows above the lanes what `crew inbox` lists as waiting Claude
sessions and suggested CI checks, for this machine and each remote, through
`/api/board-inbox`. An item snoozed with `crew inbox snooze` on the viewing
machine is left out. A machine or source that cannot be read is named with its
reason. The page only shows: snoozing, accepting and dismissing stay in the
terminal. The route answers only a loopback peer with a loopback `Host`, so a
forwarded port exposes it, including the items of that machine's own remotes,
and a non-loopback bind does not.

A remote that refuses, does not answer in full within 10 seconds, returns
something unreadable or reports another API `schema` shows as unavailable with
the reason and no lane count. The board lists local lanes first and adds each
remote's when it answers.

## Routes and records

Registered routes: `/api/sessions`, `/api/journal`,
`/api/seat-sessions`, `/api/plugin-write-mode`, `/api/agent-library`,
`/api/agent-library/save`, `/api/skill-library`,
`/api/skill-library/save`, `/api/skill-rules`,
`/api/agents/propose`, `/api/health`, `/api/stream`, `/api/inbox` and
`/api/board-inbox`.

The board shows required CI checks from the lane journal, not from GitHub.
`/api/stream` relays the binary's notices for live and archived lane journals,
and says when the binary is lost or back. While a stream is open, it is back
only once it holds the subscription again. A root that does not exist yet is
looked for by name until it appears. About one second after the first client
subscribes, the live root is checked once for writes the watch may have missed.
With auto-refresh on, the board still polls 30 seconds after a read when no
notice arrives and the page is visible.
With `DEVTEAM_VIZ_REMOTES` set, the stream also relays journal notices from
each remote, and says when a remote's crew binary is lost or back: the board
drops that machine's rows alone. The server reconnects to a remote's stream after a refusal, close
or 60 seconds of silence, and logs one line when the stream fails. Changes
missed while it is down appear at the next poll.
`/api/health` reports `loaded_commit` and `current_commit` for the visualizer's
own checkout. Restart the server if the board reports a mismatch.

Read routes have no authentication. When bound to a non-loopback host such as
`--host 0.0.0.0`, the server exposes lane journals, seat sessions and agent
definitions to any peer that can reach the port. With `DEVTEAM_VIZ_REMOTES`
set, that bind also exposes the lane list, journals and seat sessions of every
configured remote. Write routes still refuse non-loopback peers.

Harness capabilities are read-only. The board checks for executables on `PATH`
and lists capabilities from `visualizer/coding-agents.json` without changing
launch settings.

The server permits agent definitions, skill definitions and skill selection
rules to be saved only when its plugin root resolves to a git-bearing location
outside the real home `~/.claude/plugins/` tree. Otherwise it reports
`installed-plugin-read-only` and refuses those writes. Agent edit proposals
remain available because they do not write files.
