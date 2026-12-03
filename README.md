# cancelry

Signal-first composition primitives for AbortController: cancellable timeouts, reason normalization, retry/fallback guards and leak-free signal merging. Zero dependencies.

## Why

`AbortController` ships with almost no composition tooling. Real-world cancellation code needs to combine multiple signals, time out operations, normalize arbitrary abort reasons into usable errors, retry with backoff that is itself cancellable, and fall back gracefully — all while avoiding the listener leaks that plain `AbortSignal.any` causes (you cannot remove its internal listeners). `cancelry` provides these primitives as small, synchronous-first, deterministic functions with explicit disposal, in one dependency-free ESM module.

## Install

```sh
npm install cancelry
```

Node >= 18. No dependencies.

## Quick Start

```js
import { deferredAbort, mergeSignals, guard, retryable } from "cancelry";

// A timeout you can cancel early
const { signal, cancel } = deferredAbort(5000);
// ... cancel() before 5s means the signal never aborts

// Merge signals without leaking listeners
const merged = mergeSignals([signalA, signalB]);
// ... merged.dispose() removes every listener on the sources

// Guard an async operation with a signal
const data = await guard(fetch(url).then((r) => r.json()), merged.signal);

// Retry with cancellable backoff
const result = await retryable(fetchData, {
  signal: merged.signal,
  retries: 3,
  backoffMs: 100,
  factor: 2,
});
```

## API

| Export | Signature | Description |
| --- | --- | --- |
| `deferredAbort` | `(ms, reason?) -> { signal, cancel() }` | Signal that aborts after `ms`. `cancel()` prevents the abort (idempotent). |
| `mergeSignals` | `(signals) -> { signal, dispose() }` | Semantics like `AbortSignal.any`, plus `dispose()` that removes all listeners on the sources to prevent leaks. Already-aborted sources forward synchronously. Unlike the native `AbortSignal.any` (which forwards reasons verbatim), this library normalizes every forwarded reason through `normalizeReason` into an `Error` (plain values are wrapped as `AbortError`). |
| `normalizeReason` | `(reason \| signal) -> Error` | `undefined`/`null`/numbers/strings are wrapped as `Error` with `name="AbortError"` and a deterministic message; `Error` instances pass through unchanged; a signal is normalized via its `.reason`. |
| `guard` | `(fn, signal) -> wrappedFn` | Wrapped async fn throws immediately if the signal is already aborted, and rejects mid-await if aborted while in flight. |
| `retryable` | `(fn, { signal, retries=3, backoffMs=0, factor=2, shouldRetry }) -> Promise` | Retries until success, budget exhausted, or abort. Backoff waits are interruptible by the signal. Exhaustion throws `CancelledError` with `.attempts` and `.lastError`; `shouldRetry(err) === false` rethrows the original error directly. |
| `withFallback` | `(fn, fallback, { signal, catchAll=false }) -> wrappedFn` | On failure, calls `fallback(err)`. Default: only `AbortError`-named errors trigger the fallback; `catchAll: true` catches everything. |
| `CancelledError` | `extends Error` | Thrown by `retryable` when the retry budget is exhausted. `name === "CancelledError"`, carries `.attempts` and `.lastError`. |

## Design notes

- **Reason normalization**: abort reasons in the wild are messy — `controller.abort()` yields `undefined` (or a DOMException), while user code may abort with strings, numbers, or anything. `normalizeReason` defines a single deterministic mapping: everything that is not an `Error` becomes an `Error` with `name="AbortError"` and a message derived stably from the input type/value, so error logging and `instanceof` checks stay predictable.
- **Leak-free merging**: `AbortSignal.any` keeps internal listeners on the source signals for their lifetime, which leaks when controllers are long-lived. `mergeSignals` registers exactly one listener per source and `dispose()` removes all of them; after disposal, aborting the sources has no effect on the merged signal.
- **Interruptible backoff**: `retryable` never sleeps blindly. Each backoff wait races an abort listener, so `signal.abort()` during a wait rejects immediately instead of waiting out the timer — cancellation latency stays at zero even with long backoffs.
- **Synchronous-first**: abort-state checks (`guard` entry, `retryable` start) are synchronous, so an already-aborted signal fails fast without scheduling a microtask.

## License

MIT — see [LICENSE](./LICENSE).
