# Blood traps

Compile errors and failed runs that cost earlier dev-team work, checked on toolchain 0.0.26.

## Writing

- **A linear value must be consumed on every exit path.** `std.sys.IoChild`, `std.r#test.TempDir` and `std.sys.SignalWatcher` are linear. A `?` that can exit before the value is consumed gives `linear_not_consumed`. Put the cleanup in a `defer` right after creating the value, such as `defer std.sys.IoChild.abort(move child)`. A trap skips defers.
- **An `errdefer` that moves a value still holds it until the block ends.** Moving the value away and then using `?` gives `use_after_move`. Moving it as the last step, or returning it, is accepted. If more can fail afterwards, keep ownership and pass it as `mut`.
- **A bare `try` with no `catch` makes a `Result` from one failure type only.** For a call with more, handle them in `try { .. } catch { .. }`.
- **A catch arm that drops the failure is a lint warning** (`silent_catch`). Name the failures you expect and rethrow the rest with `_ => ?`.
- **`get_view` returns a view.** To keep a `std.json.Value`, call `.to_owned()` on it; `.clone()` gives `type_mismatch`.
- **Name each layer in `provide`.** `provide { std.sys.Host, std.sys.Signals.Test }` is refused as `ambiguous_provider`.
- **A bare number sometimes needs a type.** `let first = if a { 1 } else { 0 }` followed by `first == 1` or `"$first"` is refused as `untyped_literal`. Write `let first: u64 = ...`.
- **`Vec.take(mut v, i)` does not shrink the vector.** It leaves the type's default value at `i`. To drop an element, use `std.Vec.remove(mut v, i)`.

## Processes, signals and tests

- **Open a signal watcher before anything can send the signal.** With `std.sys.Signals.Test`, a signal injected before `std.sys.Signals.open` is lost, and a `wait` with no timeout never ends.
- **A test that times out can leave child processes running** when they are in their own process group. After a timeout, look for them and stop them.
- **`read_stdout_within` appends** to the buffer it is given, returns 0 at end of input and fails with `TimedOut`.
- **`IoChild.abort` stops the whole process group** of a child that has its own (`own_group`, set by `SpawnOptions.piped()`), grandchildren included.
- **Writing to a child that already exited can fail with `IoKind.BrokenPipe`.** It depends on timing, so a test can pass for hours and then fail under load. In dev-team, write through `crew.acp.write_open`, which reports it as closed.
- **`cmd.env = .Some(["KEY=value"].to_vec())` replaces the child's whole environment.** Copy `std.sys.Env.vars()` in first when the child needs the rest. In dev-team, `crew.checks.clean_env()` returns the one a suite command gets.
- **In a Node test double, read standard input with a `line` handler**, not `for await`. A loop body that waits for a later line never gets it.
