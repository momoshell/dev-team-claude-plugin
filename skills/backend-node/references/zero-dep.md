# Zero-dependency backend modules

Keep a backend module's external imports on the `node:` builtin boundary.
Exhibit: `crew/pi/extensions/subagent.test.mjs`.

The extension test checks static `from` clauses per module. It allows `node:`
builtins and six specifiers for the extension: `'../../adapters/adapter-pi.mjs'`,
`'../compaction-record.mjs'`, `'../context-layout.mjs'`, `'../pi-child.mjs'`,
`'../text-bounds.mjs'` and `'../../acp/resolve-binary.mjs'`. Beyond builtins,
the adapter may import only `'../acp/resolve-binary.mjs'` and
`'../acp/refusal.mjs'`, and the recorder may import only
`'./context-layout.mjs'` and `'./pi-child.mjs'`. The resolver,
`crew/pi/context-layout.mjs`, `crew/pi/pi-child.mjs` and `crew/pi/text-bounds.mjs`
may import only builtins.
The refusal module has no imports.
Name each first-party exception so a reviewer can compare it with the module.
Decide explicitly before admitting a new specifier form.

The separate literal scan in `crew/acp-client.test.mjs` rejects a runtime
`dependencies` key and checks non-test `.mjs` and `.ts` files under `crew/`,
`scripts/`, `hooks/`, `bin/` and `visualizer/server/`. It checks matched literals
for `node:` or relative paths and rejects computed `import()` calls except the
checked steps loader in `bin/crew.mjs`. It is not a parser and does not replace
a new module's own import check.

A missing import is an empty result, not proof that the scan ran correctly; the
subagent test asserts the collected list is non-empty before it checks it.

A failed read or parse is recorded as an unbacked fail-closed edge here; see
`evidence.md`.

When a first-party edge is allowed, check the target's imports separately. See
`import-firewall.md`.
