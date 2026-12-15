# Disprove

Another reviewer reported the item below about this checkout. Try to show it is wrong. Read both cited locations in full and follow their callers and callees. Use the checkout, not the lane's brief, plan or other returns.

Return one `done` reviewer envelope. In `details`, use exactly the fields for one verdict:

- `refuted`: `verdict`, `citation` (`path:line`), `evidence` (why the code does not behave as reported).
- `reproduced`: `verdict`, `evidence` (the failing assertion and output from your own run), `file` (repo-relative), `title` (exact runner title), `input` (what the test builds by hand), `writer` (the production `path:line` that writes such input, or `null` if you found none).
- `unverified`: `verdict`, `evidence` (what you tried and what kept it from reaching the behaviour).

To try a reproduction, write one new test file in this checkout and make no other edits. The runner may leave Git-ignored build output. Use existing entry points and test harnesses. Choose the file and run it using the runner instructions below. Run only this test, not the project suite. Do not return `reproduced` without a run that failed on an assertion about the reported behaviour, not on load or setup. Write the assertion so it passes when the behaviour is fixed. If the behaviour looks intended but reproduces, say so in `evidence`; whether to fix it is not your call.

This is a disposable checkout. Write the JSON return only at the issued path. Do not change the lane checkout or write other task artifacts.
