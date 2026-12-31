---
name: blood
description: Use when writing, testing or reviewing `.blood`, `package.blood` or `workspace.blood` files. What to read first, the usual compiler messages with their fixes, and the cheap order of commands.
---

# Blood

Models were not trained on Blood; do not write or judge it from memory. Paths here are for toolchain 0.0.26, which `blood/package.blood` pins in dev-team; elsewhere use the version the manifest names.

## What to read

Read `~/.blood/toolchains/v0.0.26/share/skill/SKILL.md` first: syntax, "write this, not that" and everyday signatures.

Before writing or reviewing, read [`TRAPS.md`](TRAPS.md) beside this file: traps that have already cost a round.

Open one topic when you need it: `~/.blood/toolchains/v0.0.26/share/guide/<topic>.md`. `blood guide <topic>` prints the same card; `topics.tsv` there lists the rest.

| Topic | When |
|---|---|
| `effects` | writing `needs`, `fails`, `try`, `provide` or `defer` |
| `ownership` | a borrow, `move`, view or linear value is refused |
| `concurrency` | tasks, `fork`, `Channel` or `Mutex` |
| `ffi` | declaring C code or an `ffi` manifest field |
| `testing` | writing tests or using `blood test` flags |
| `traps` | a refusal or runtime trap you do not recognise |
| `packages` | changing a manifest or looking for a library |
| `style` | choosing idioms and file layout |

Before calling a function, search `~/.blood/toolchains/v0.0.26/share/skill/std.sig` for its exact signature, or `pkg.sig` beside it for a package.

## The usual messages

- **`moved_read_param`** (`cannot move out of read parameter`): parameters are read borrows; you handed on an owned piece of one. `.clone()` it, or declare `move x: T` and pass `move x` at each call.
- **`unhandled_failure`** (`is not handled here`): an error is neither caught nor declared. Write `f()?` and add `fails { E }` after the return type, or handle it with `try { f()? } catch { E { .. } => v }` or `f() ?? v`. `test` blocks need no `fails`.
- **`[load] rejected ...`** (`unclosed_delimiter`, `old_syntax` and other parse errors): nothing after loading was checked, so more errors may follow. Fix and rerun.
- **`view_escapes`** (`borrowed view`): a slice of a local outlives the local. Return an owned value (`s[0..3].clone()` with return type `str`), or slice a parameter the caller owns (`fn head(s: str) -> view str`).
- **`dot_call`** (`leading-dot call .Some has no expected type`) and **`unsupported_type`** (`.None has no expected type`): annotate the binding (`let x: Option<u64> = .None`) or name the type (`Option.Some(x)`).
- **`type variable ?0 is still open`** (`type_mismatch`, from `Vec.new()`, `Map.new()` or `[]`): annotate the binding, or write `Vec.new<u64>()`.
- **`type_argument`** (`takes 1 type argument, but 0 were written`, or arguments that settle after a `try`): write them at the call, `std.json.decode<u64>(s)`.
- **`non_exhaustive_match`** (`no arm matches X`): add the arm for `X`. Use `_ =>` only if the remaining cases behave the same.
- **A red test count** (`failed=1`): the `fail` block above gives reason, file, line, a `rerun:` command and, for `==`, both values. `refused=1` means a test did not run, or `-k` matched none (exit 2); see the `refused` line.
- **`needless_clone`** (`copy of str at its last use`): remove the `.clone()`; the value moves for free.

## The cheap order of commands

For the editing seat. A read-only seat cannot run `blood`; it reviews from source and guides.

1. While editing, run the narrowest `blood test -k TEXT`. It compiles what those tests reach.
2. At the end, run `blood check` and `blood lint` once each. Lint exits 1 on a warning. In dev-team, rule 7 in `blood/README.md` accepts `unwired_export` for code a later feature wires in.
3. Run a Node comparison only when the change touches what it compares. In dev-team, see the Commands table there.
