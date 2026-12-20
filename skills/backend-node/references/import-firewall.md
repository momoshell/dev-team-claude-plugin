# First-party admissions and leaf pins

Treat an allowlist of first-party imports as a narrow firewall, not as a
dependency graph.

`crew/pi/extensions/subagent.test.mjs` checks static `from` clauses. It admits
builtins and the first-party paths listed in `zero-dep.md`.

The same test pins `crew/adapters/adapter-pi.mjs` to builtins,
`crew/acp/resolve-binary.mjs` and `crew/acp/refusal.mjs`. It pins
`crew/pi/compaction-record.mjs` to builtins, `crew/pi/context-layout.mjs` and
`crew/pi/pi-child.mjs`. It pins the resolver, the recorder's two leaves and
`crew/pi/text-bounds.mjs` to builtins only and checks that the refusal module
has no imports.

Admission and the leaf check are separate. For a new leaf, add the allowlist
entry and assert that the leaf imports only builtins.

An unknown import is a refusal, not an invitation to broaden the list.

Do not replace the leaves with a barrel import or a convenience runner.

An interrupted source read cannot establish leaf status; keep that outcome
visible to the test harness instead of converting it into approval.
Status: this interrupted-read edge is unbacked in this checkout; see
`evidence.md`.

When an admission is removed, remove its leaf assertion in the same measured
change and let the test show the boundary moved.
