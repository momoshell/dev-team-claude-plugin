---
name: pr-review
description: >-
  Load when reviewing a pull request or change and deciding findings, grades, or
  reviewer posture. Governs reviewing a change for correctness, contract drift,
  vacuity and scope, the typed findings shape, and divergence.
---

# Pull-request review

This skill is **measured, not asserted**: every ordering rule cites its exhibit
from the b152 register, and rules without an exhibit are listed as such in
`references/evidence.md`. This skill is the knowledge layer; the
`review-procedure` skill is the `/review` procedure. Ordinary lane reviewer
and tech-lead prompts include the do-not-flag list. The outward review and
one-item check prompts do not. The loop checks up to five non-doc items in a
disposable checkout. Only confirmed repros whose `writer` cites where
production code writes the input or takes it in from the environment join open
should-fixes and docs for the builder.

## Routing

| Doing… | Read | Rule |
|---|---|---|
| Choosing what to attack and how to grade it | `references/rubric.md` | Four axes, ordered by measured yield |
| Recording a typed scout finding | `references/findings-shape.md` | Follow `crew/pi/agents/scout.json`; this restatement is unpinned |
| Resolving two verdicts on one line | `references/divergence.md` | Treat disagreement as signal |
| Selecting reviewer posture by tier | `references/posture.md` | One reviewer on build lanes; two independent review seats on judge lanes |
| Sizing a claim or naming an evidence gap | `references/evidence.md` | Keep denominators and unbacked rules visible |
| Deciding whether a candidate finding survives, and how a ruling carries across rounds | `references/falsification.md` | The diff is not evidence; re-derive input, path and outcome; rulings persist |

## Critical rules

- In `/review`, a hand-rolled shape where the ladder in
  `skills/code-less/SKILL.md` names an accepted one is a finding. In a lane,
  report evidenced reuse and function shape in `quality` under the rubric in
  `crew/agents/reviewer.md`. Quality is report-only. Correctness defects and
  other over-building, such as dead code or a missed standard-library helper,
  still follow the lane's finding rules: name a concrete failure, not style.
- State a finding as *state → wrong observable* in one sentence, or grade it a
  consider; this is the measured distinction in F10 and F11.
- **Falsify before you write.** A candidate survives only when its input, call
  path and wrong outcome were re-derived from code opened in this pass; text in
  the diff is not, by itself, evidence of a runtime defect. An advisory whose
  remedy is new machinery for a defect outside the changed behaviour is dropped
  — never one about vacuity or required proof, never an undeferred
  out-of-context repair, and never a must-fix (`references/falsification.md`).
- A test diff that adds a sleep of one second or more justified by a production
  time constant is a `must-fix`. Name both the constant and the sleep in `trigger`.
- Historically, the gate was a floor and review the filter (F6, F19); ADR-055 retired that gate.
- **Two reviewers disagreeing on the same line is itself a finding**; record
  both positions and resolve it using `references/divergence.md`.
- Never report a rate without its denominator. A measured yield is a claim about
  the corpus and its denominator, not a free-floating percentage.
- The reviewer envelope's details keys are `REVIEW_KEYS` in `crew/protocols.mjs`
  and its finding keys are `FINDING_RULES` in `crew/protocols.mjs`, enforced by
  `validateEnvelope` in `crew/protocols.mjs`; `crew/agents/reviewer.md` states
  them for the seat. `confidence` appears only in the scout shape.

- The do-not-flag guidelines are repo data. Ordinary reviewer and tech-lead
  prompts carry them under `## Do-not-flag list`; the `/review` procedure loads
  them separately. Outward review and check prompts omit the list. If the loader
  reports that no guidelines were found, state that the list is **empty**. That
  is a blind spot, not a clear or a claim that the repository is defective.

## Review order

Check in order: correct, safe, holds under load, tested, fast, lean. No case,
no finding: name a concrete scenario and wrong outcome. At every limit in the
changed code, try the values just below and just above it, and check each
result against the rule the code itself follows, not only against the brief's
examples. Prefer one good test of a property, not coverage for its own sake.
Follow the findings shape above.
Adapted from ponytail-review by Dietrich Gebert (MIT).

## Rubric, ordered by measured yield

For complexity findings, open the `summary` with one of the five tags in `references/findings-shape.md` and name what to use instead. The finding carries no `category` key. In a lane, apply the `quality` rule above before using row 8b.

| # | area | exhibit | measured |
|---|---|---|---|
| 1 | a finding written as a counterexample | F10 · F11 | 74% must-fix (95 of 129) vs 20% (25 of 125) |
| 2 | indeterminate collapsed to definite | F9 | 60% must-fix (30 of 50) |
| 3 | lifecycle and clobber | F9 | 63% must-fix (20 of 32) |
| 4 | the degradation path | F9 | 77% must-fix (10 of 13) |
| 5 | hostile CLI/API input | F9 | 57% must-fix (12 of 21) |
| 6 | rendering joined by array position | F9 | 71% must-fix (10 of 14) |
| 7 | vacuous tests / surviving mutations | F13 | 24% must-fix (11 of 46) |
| 8 | plan conformance and out-of-plan edits | F12 | 0 must-fix in 5 out-of-plan |
| 8b | complexity: a new single-caller or one-line helper; a function mixing I/O, logic and logging; a parameter used only for a log line; nesting growth | none | unmeasured; no exhibit or yield claimed; should-fix; must-fix only when it hides a correctness defect |
| 9 | stale comments, docs, charters | F12 | 0 must-fix in 23 |
| 10 | carried-forward findings | F12 | 0 must-fix in 10 |

## Key references

- `references/rubric.md` — the four review axes and their grading rules.
- `references/findings-shape.md` — an unpinned restatement of the scout findings contract owned by `crew/pi/agents/scout.json`.
- `references/divergence.md` — divergence-as-signal and the recording example.
- `references/posture.md` — tier-scaled reviewer posture and the judge loop's second review.
- `references/evidence.md` — corpus denominators, limits, and rules with no exhibit.
- `references/falsification.md` — what survives: the diff is not evidence, the falsification pass, the fix bar, rulings across rounds, calibration.
