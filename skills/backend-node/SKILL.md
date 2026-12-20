---
name: backend-node
description: >-
  Use when writing a new module under `crew/`, adding a CLI verb or flag,
  touching a `.ts` extension, declaring a closed enum, choosing an import
  boundary, or emitting a usage or cost record. Use when a backend change must
  stay dependency-light, reject unknown command input, survive both TypeScript
  loaders, or distinguish an unmeasured value from a measured zero. Use when
  reviewing tests for import boundaries, frozen data contracts, argv usage
  refusals, or complete-or-absent accounting.
---

Every rule here is an observed response to a backend failure. Read the exhibit
before relaxing the rule; the references carry the measured cost and the gap.

## Routing

| Doing… | Rule | Details |
|---|---|---|
| Importing from a backend module | Keep the dependency boundary explicit | `references/zero-dep.md` |
| Admitting a first-party import | Pin the admitted leaf separately | `references/import-firewall.md` |
| Declaring a finite data vocabulary | Freeze it and test both halves of drift | `references/closed-enums.md` |
| Adding a CLI option | Refuse every option the verb does not read | `references/cli-flags.md` |
| Editing a TypeScript extension | Use only syntax both loaders erase | `references/erasable-ts.md` |
| Returning usage or cost | Return a complete record or omit it | `references/usage-records.md` |
| Claiming a rule or enforcement exists | Keep the unbacked register visible | `references/evidence.md` |

## Critical rules

- Keep each module on `node:` builtins unless an explicit first-party allowlist admits an exception. The five-root literal scan in `crew/acp-client.test.mjs` allows relative paths; `crew/pi/extensions/subagent.test.mjs` separately checks static `from` clauses against a per-module allowlist.
- Pin each admitted first-party leaf to builtins in the test that admits it. Exhibit: `crew/pi/extensions/subagent.test.mjs` admits six first-party paths for the extension (listed in `references/zero-dep.md`). It pins the adapter's two non-builtin imports to `crew/acp/resolve-binary.mjs` and `crew/acp/refusal.mjs` and the recorder's to `crew/pi/context-layout.mjs` and `crew/pi/pi-child.mjs`. It also checks the adapter's two leaves, the recorder's two leaves and `crew/pi/text-bounds.mjs`. Without a leaf check, a module can acquire a dependency through an allowed path.
- Model a closed enum as frozen data that the code consults, and assert both its values and its frozen state. Data exhibit: `CHECK_REASONS` in `crew/checks.mjs`. `crew/checks.test.mjs` checks result-reason membership, not the vocabulary's values or frozen state. Cost: a value-only test survives a mutation that makes callers able to alter the vocabulary.
- Make every verb refuse a flag it does not read, with the refusal carrying the usage exit status. Exhibit: `crew/start.mjs` and `crew/start.test.mjs`. Cost: a mistyped flag silently dropped changes what the command does while exiting 0.
- Keep TypeScript extensions erasable-syntax-only across jiti and Node's loader, and pin the constructs the local grep does not cover. Exhibit: `crew/pi/extensions/subagent.ts` and `crew/pi/extensions/subagent.test.mjs`. Cost: there is no build step between either loader and the extension process.
- Emit usage as a complete record when measured and omit the usage key when it is absent; never manufacture a partial zero. Exhibit: `crew/pi/extensions/subagent.ts` and `crew/pi/extensions/subagent.test.mjs`. Cost: pi dereferences nested cost fields unconditionally, so a partial object fails inside its consumer.

## Key references

- `references/zero-dep.md` — builtin imports, module-local enforcement, and allowlists.
- `references/import-firewall.md` — first-party admissions and the leaf assertions.
- `references/closed-enums.md` — data enums and the two-part drift guard.
- `references/cli-flags.md` — refusal of unknown flags and exit status.
- `references/erasable-ts.md` — the two TypeScript loaders and syntax checklist.
- `references/usage-records.md` — producer-side complete-or-absent records.
- `references/evidence.md` — enforcement gaps without a local exhibit.
