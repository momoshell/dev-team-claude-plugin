---
name: devops
description: >-
  Load when working the git and GitHub side of a lean crew lane: lane worktrees, pushing
  the lane branch, opening and checking pull requests with gh, and updating the
  crew install with crew update.
---

# Devops

## Worktrees

- `crew start` creates the lane worktree `dt-<lane>` beside the checkout, on a
  new branch named for the lane (`crew/start.mjs`).
- `git worktree list` shows worktrees that `crew lanes --all` may not list.
  If start left a lane directory and journal but no spec, use
  `crew closeout <lane> --discard` after the starter exits. It verifies the
  start locator against Git's registration. If there is no locator, closeout
  refuses and prints manual cleanup commands. Identify the owning checkout
  and worktree before using them. Inspect any other unlisted lane worktree
  before removing it.
- For a merged lane use `crew closeout <lane>`. Read open points from archived
  merged lanes in the current checkout with `crew leftovers`. By hand, use
  `git worktree remove <path>` first; add `--force` only after saving any
  changes. An eligible dirty discard saves and prints a checkpoint before
  forcing removal; see [crew recovery](../crew-recovery/SKILL.md#recover-files-from-a-stop)
  for what it saves and how to keep it.

## Pull requests

- For a hand-opened PR, use `## Summary` with a `Purpose:` line stating what
  the PR achieves, the issue number and title or quoted operator request for why,
  a `How:` line for the implementation, a `Source:` line only when the issue or
  request line does not name the source, `## Verification` for measured checks,
  and `## Open points` for unresolved should-fix findings when present.
  Follow `prose-plain` for PR prose.
- Crew lanes generate their own body. Build and judge lanes add `## Outward review`
  with the items found, an empty list, or why the review was not measured. Every
  non-doc item goes to the builder with the open should-fixes and docs; no
  session checks it first. The PR lists each item with its result: the builder's
  reason and citation for a left item, and whether the saved test resolved a
  fixed one. Build and judge PR
  bodies also state how many open-findings turns ran (up to three) and whether
  the cap ended fixing. Crew adds `## Quality` after `## Open points` when both
  are present, or on its own when there are no open points. `## Quality` carries
  distinct items from all review rounds and is omitted if there are none.
- In a repository whose template crew recognises, the body of a PR crew opened
  follows the template, and the report above is the PR's first crew comment. When
  that comment cannot be confirmed, the report stays in the body, folded under
  `Crew report` or, if both do not fit, as the whole body with one line that says
  why (a failed edit of that line is journaled as `reportComment: "unexplained"`).
  The form's title goes only with the form body; otherwise the PR keeps the
  subject it was first published under. A PR crew cannot show it opened keeps
  the report as its body.
- Push the lane branch: `git push -u origin <lane>`.
- Write the body to a file and open with an absolute path:
  `gh pr create --head <lane> --title <title> --body-file <absolute-path>`.
- Confirm with `gh pr view <number> --json state,headRefOid,mergeStateStatus` and
  `gh pr checks <number>`. The head must be the lane branch tip.
- The lane suite runs before publication by default. With `suiteGate: ci`,
  the lane reports no local suite and waits for required checks after opening
  the PR. If it stops on CI, leave the PR open for manual repair; `crew finish`
  cannot resume it. `crew closeout <lane>` works after merge, or use `--discard`
  after closing the stopped PR.
- Never merge for the operator. Report the state and stop.

## The crew install

- `crew where` prints the crew home, its branch and its commit. The Blood `crew`
  adds a `binary` line: the built binary and its commit, `not built`, or
  `commit not recorded`.
- `crew update [--force]` fast-forwards the crew home to `origin/main` and
  rebuilds what changed (`bin/crew.mjs`). It refuses unless the home is on
  `stable` with no local changes, and refuses while processes run from the home
  unless `--force`; with `--force`, restart those processes afterwards. A
  `crew wait` or `crew inbox` only reads and does not count.
- Only the Blood `crew` has `crew update --wait` (not with `--force`). Where
  `update` would refuse because processes run from the home, it waits in the
  foreground, looking every 15 seconds, and updates once none is left. It does
  not stop new lanes from starting and has no time limit, so with lanes always
  running it does not end. A process that starts during the build still makes it
  fail without replacing the built program. Stopping a wait leaves the
  checked-out branch, tracked files, built program and link as they were. A
  waiting one does not hold back another Blood `update`.
- The Blood `update` also builds the binary and links `~/.local/bin/crew` to it.
  It refuses before moving the home when the pinned Blood toolchain is missing or
  another version. A `~/.local/bin/crew` that is not a link into the home is left
  alone: the run says so and still exits 0. See `blood/README.md`, Install and
  update.
