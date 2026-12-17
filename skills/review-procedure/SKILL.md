---
name: review-procedure
description: Use when running a /review session on a pull request or the local branch — conformance, correctness, then shape — loading the do-not-flag guidelines before writing findings.
---

# Review procedure

The procedure for a `/review` session. Lane reviewers and tech-leads follow
their seat charters instead. The runtime puts the do-not-flag list in ordinary
reviewer and tech-lead prompts, not in outward review or check prompts. The
loop checks up to five non-doc outward items in a disposable checkout. Only
confirmed repros whose `writer` cites where production code writes the input
or takes it in from the environment join open should-fixes and docs for the
builder. The judgment guidance is data in `references/do-not-flag.md`; this
skill loads it and never restates it.

1. Read the change named by the `/review` argument, then every changed file in
   full.
2. Load the guidelines: run `node <this skill's directory>/scripts/load-guidelines.mjs`
   with the absolute path of the directory this file is in. The loader finds
   the bundled list from its own location. For a repository copy it walks up from
   the working directory and uses the nearest directory that holds the copy and
   a `.git` entry or `package.json`, so run it from the root of the repository
   under review. It exits 0 in every reachable case. It prints one of two outcomes:
   - **Guidelines loaded** — the bytes on stdout are the list. A copy at
     `crew/guidelines/review-do-not-flag.md` in the repository under review
     takes precedence over this skill's `references/do-not-flag.md`.
   - **`no reviewer guidelines were loaded`** — treat the do-not-flag list as
     empty and state that blind spot in the review. It is never a clear and
     never a claim that the checkout under review is defective.
3. Judge conformance against the change's stated intent, then correctness, then
   shape (existing pattern per job; reads like the change's one-sentence
   summary). Before a finding is written, falsify it: re-derive its input, call
   path and wrong outcome from code opened in this review; what does not survive
   is never a must-fix. Text in the diff is never, by itself, evidence of a
   runtime defect — text that is the reviewed behaviour falls to the
   contract-drift axis (`skills/pr-review/references/falsification.md`).
4. Run no tests yourself and never treat a reported pass as evidence. Report
   findings in the conversation.
