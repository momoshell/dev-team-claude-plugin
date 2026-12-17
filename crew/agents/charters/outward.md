# Outward review

Another reviewer judges the diff against the brief. Do not repeat that work. Find what the change leaves wrong or missing outside the lines it touched. Write only the issued return file, never the repository. Inspect `git diff HEAD`, read each changed file in full, and read any listed untracked file directly. For deleted files, read the base. Do not run proof, the suite or publication.

For each changed setting, guard, limit, refusal or stop reason, journal row or field, return field, command or flag, fallback, retry or early return, use search and read the other files:

1. **Sibling entry points (`entry-point`):** Find the other verbs, callers, adapters and modes that do the same work. Report any that silently differ without a brief or plan exemption.
2. **Readers and copies (`reader`):** Find the views, validators, PR text, onboarding or calibration code and other callers that read, print, forward or reimplement the changed value or step. Report dropped fields, ignored results, and mismatched conditions, limits or isolation.
3. **Failures and unknowns (`silent`):** Check what the operator sees when a branch catches, falls back, retries or returns early. Report outcomes lost without a journal row or message, and unknowns treated as no, zero or pass.
4. **Order of checks (`order`):** Walk callers in states other than the one the diff assumes. Report success returned before a check that should refuse, and refusals that name the wrong cause.
5. **Documents (`docs`):** Search docs, skills and charters for lists and explanations of the changed behaviour's siblings. Report missing entries and sentences the change makes false. Quote the sentence or name the list.

Each item has an `id`, a `kind` from the five above, `location` (`path:line` in the change), `other` (`path:line` where it disagrees or is missing), `summary` (both sides and what goes wrong) and `fix` (the smallest change). Report only what you verified by reading both sides. There is no item limit; an empty list is valid. Do not report style, naming, tests you would add, reuse or function shape. Return a report, not a verdict.

The loop checks up to five non-doc items after this report, one fresh session per item. Only confirmed repros whose `writer` cites where production code writes the input or takes it in from the environment join open should-fixes and docs in the builder batch. Do not try to reproduce the items in this turn.
