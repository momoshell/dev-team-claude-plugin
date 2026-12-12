# Evidence and limits

> **F28 first:** there is no independent ground truth for a real defect. Every
> rate below describes what earns a must-fix grade, not what catches a defect.
> The reviewer's verdict and grade are the same measurement, and the register
> has no post-merge defect, revert, or incident record to validate them.

The historical scout register is unavailable in this repository; its denominators are vendored below, but the F-number provenance is not independently resolvable here.
F0 records the corpus and its denominators: **274** `review_outcomes` rows,
**278** JSONL records, **339** reviewer envelopes over **228** lanes, **254**
extracted findings, **194** ledger lanes versus **227** disk lanes, and **1,879**
`gate_results` rows. These corpora are not interchangeable.

The limits are part of every interpretation:

- The ledger cannot name a finding's kind (F7, F20).
- `must_fix ≥ 1 ⟺ changes-needed` holds on **273 of 274** rows, so counting
  must-fixes adds nothing to the verdict (F2).
- The machine-readable finding corpus covers **92 of 124** `changes-needed`
  envelopes (F8); the remaining findings are only in prose.
- The classifier's single label hides overlap: **94 of 254** findings match more
  than one category and **48** match none (F9).
- F28's confound applies to every rate: these are grades, not validated defect
  catch rates.

## Rules with no exhibit

- **Divergence-as-signal — no exhibit:** nothing in the corpus records two
  reviewers on one line; the rule is design guidance.
- **Posture by tier — no exhibit:** the lean loop seats one reviewer on build lanes and
  two independent review seats on judge lanes; escalation goes to
  the lead (`references/posture.md`). The corpus predates
  that loop and carries no tier-by-tier comparison, so the tier-scaled posture
  is design guidance, not a measured yield.
- **Contract drift as an axis — no exhibit:** the nearest instrument is
  `contract-literal`, **4 must-fix of 7** (F9), too small to order by.
- **A second reviewer buys the most where the gate is quietest — no exhibit:** the
  corpus gives historical gate and review counts (ADR-055 retired that gate) but has no panel comparison for this claim.
- **Values next to every limit — no exhibit:** the corpus has no category for
  boundary values, so the check in the review order is design guidance taken
  from the upstream review skill.
