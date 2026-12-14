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
- For a merged lane use `crew closeout <lane>`. By hand, use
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
  with the items found, an empty list, or why the review was not measured. Crew
  adds `## Quality` after `## Open points` when both are present, or on its own
  when there are no open points. `## Quality` carries distinct items from all
  review rounds and is omitted if there are none.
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

- `crew where` prints the crew home, its branch and its commit.
- `crew update [--force]` fast-forwards the crew home to `origin/main` and
  rebuilds what changed (`bin/crew.mjs`). It refuses unless the home is on
  `stable` with no local changes, and refuses while processes run from the home
  unless `--force`; with `--force`, restart those processes afterwards.
  For this release, before `crew update`, add any former defaults your project
  relies on to `protectedPaths` in the external project record, such as
  `.github/workflows/`, `hooks/` or `docs/adr/`. Crew no longer supplies defaults.
  Before updating, finish any lane that started without those entries or restart
  it after adding them so it snapshots the new list.
  Make the review-quality update when no lane is mid-review. A seat can read
  the new charter while the running loop still uses the old validator, and
  the envelope repair turn is not known to recover every time.
