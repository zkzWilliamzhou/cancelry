// cancelry — Signal-first composition primitives for AbortController.
// Zero dependencies, pure ESM, Node >= 18.

/**
 * Error thrown when retryable() exhausts its retry budget.
 * Carries .attempts (total attempts made) and .lastError (final underlying error).
 */
export class CancelledError extends Error {
  constructor(message) {
    super(message);
    this.name = "CancelledError";
  }
}

/**
 * Normalize an abort reason (or an aborted signal) into an Error.
 * - undefined / null / primitives / plain values -> Error(name="AbortError")
 *   with a deterministic message derived from the input.
 * - Error -> returned as-is.
 * - AbortSignal -> recurse on its .reason (then normalized).
 */
// Maximum depth when dereferencing signal-like reasons, to guard against
// self-referential structures (e.g. evil.reason = evil).
const MAX_REASON_DEREF_DEPTH = 5;

export function normalizeReason(reason) {
  let value = reason;
  let depth = 0;
  while (depth < MAX_REASON_DEREF_DEPTH && isSignalLike(value)) {
    value = value.reason;
    depth++;
  }
  if (isSignalLike(value)) {
    // Depth budget exhausted on a signal-like chain: treat as no reason.
    return makeAbortError(undefined);
  }
  if (value instanceof Error) return value;
  return makeAbortError(value);
}

function makeAbortError(value) {
  const err = new Error(describeReason(value));
  err.name = "AbortError";
  return err;
}

function describeReason(value) {
  if (value === undefined) return "This operation was aborted";
  if (value === null) return "This operation was aborted: null";
  if (typeof value === "string") return `This operation was aborted: ${value}`;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return `This operation was aborted: ${String(value)}`;
  }
  // Deterministic for other object types: a stable type tag, never
  // inspection-dependent content that could vary between runs.
  const tag = Object.prototype.toString.call(value); // e.g. "[object Object]"
  return `This operation was aborted: ${tag}`;
}

function isSignalLike(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    "reason" in value
  );
}

/**
 * Create a cancellable timeout signal.
 * Returns { signal, cancel() }.
 * - signal aborts after `ms` (reason: `reason` or a normalized AbortError).
 * - cancel() prevents the timeout from firing (idempotent).
 */
export function deferredAbort(ms, reason) {
  const controller = new AbortController();
  let timer = null;
  let settled = false;

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    timer = null;
    controller.abort(reason === undefined ? normalizeReason(undefined) : reason);
  }, ms);

  function cancel() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    settled = true;
  }

  return { signal: controller.signal, cancel };
}

/**
 * Merge multiple signals into one, with semantics like AbortSignal.any,
 * plus dispose() which removes every listener to avoid leaks.
 * - Any source aborting (or already aborted) forwards to the merged signal.
 * - After dispose(), aborting sources no longer affects the merged signal.
 */
export function mergeSignals(signals) {
  const controller = new AbortController();
  const list = Array.from(signals);
  for (let i = 0; i < list.length; i++) {
    if (!isSignalLike(list[i])) {
      throw new TypeError(`mergeSignals: invalid signal at index ${i}`);
    }
  }

  let disposed = false;
  let settled = false;
  const onAborts = [];

  function forward(source) {
    if (settled || disposed) return;
    settled = true;
    cleanup();
    controller.abort(normalizeReason(source.reason));
  }

  function cleanup() {
    for (const { source, handler } of onAborts) {
      source.removeEventListener("abort", handler);
    }
    onAborts.length = 0;
  }

  for (const source of list) {
    if (settled) break;
    if (source.aborted) {
      // Synchronous forward for already-aborted sources.
      forward(source);
      break;
    }
    const handler = () => forward(source);
    source.addEventListener("abort", handler);
    onAborts.push({ source, handler });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    settled = true;
    cleanup();
  }

  return { signal: controller.signal, dispose };
}

/**
 * Wrap an async fn so that it throws (immediately or mid-await) when
 * `signal` is aborted. The thrown value is normalizeReason(signal.reason).
 */
export function guard(fn, signal) {
  return async function guarded(...args) {
    if (signal && signal.aborted) {
      throw normalizeReason(signal.reason);
    }
    if (!signal) {
      return fn(...args);
    }
    let onAbort;
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(normalizeReason(signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([fn(...args), abortPromise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * Interruptible sleep: resolves after `ms`, rejects early if `signal` aborts.
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(normalizeReason(signal.reason));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(normalizeReason(signal.reason));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Retry an async fn until success, retry budget exhausted, or signal abort.
 * Options: { signal, retries=3, backoffMs=0, factor=2, shouldRetry }.
 * - abort during attempt or backoff -> immediate throw of normalizeReason(signal.reason)
 * - retries exhausted -> CancelledError with .attempts and .lastError
 * - shouldRetry(err) === false -> the original error is rethrown directly
 */
export async function retryable(fn, options = {}) {
  const {
    signal,
    retries = 3,
    backoffMs = 0,
    factor = 2,
    shouldRetry,
  } = options;

  if (signal && signal.aborted) {
    throw normalizeReason(signal.reason);
  }

  let lastError;
  let wait = backoffMs;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      if (signal) {
        // Race the attempt against abort so an in-flight fn rejects
        // immediately when the signal fires (same pattern as guard()).
        let onAbort;
        const abortPromise = new Promise((_, reject) => {
          onAbort = () => reject(normalizeReason(signal.reason));
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          return await Promise.race([fn(), abortPromise]);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
      return await fn();
    } catch (err) {
      // An abort during the attempt must propagate as the normalized reason,
      // not be swallowed as a retryable failure.
      if (signal && signal.aborted) {
        throw normalizeReason(signal.reason);
      }
      lastError = err;
      const canRetry =
        attempt <= retries &&
        (typeof shouldRetry === "function" ? shouldRetry(err) !== false : true);
      if (!canRetry) {
        if (attempt > retries) {
          // Budget exhausted -> CancelledError with metadata.
          const e = new CancelledError(
            `All ${retries + 1} attempts failed; last error: ${describeAny(lastError)}`
          );
          e.attempts = attempt;
          e.lastError = lastError;
          throw e;
        }
        // shouldRetry declined -> rethrow original error directly.
        throw lastError;
      }
      if (wait > 0) {
        await sleep(wait, signal); // interruptible by abort
      }
      wait = wait * factor;
    }
  }
  // Unreachable: loop always returns or throws.
}

function describeAny(err) {
  if (err instanceof Error) return err.message;
  return Object.prototype.toString.call(err);
}

/**
 * Wrap an async fn with a fallback. On failure, `fallback(err)` is used instead.
 * Options: { signal, catchAll=false }.
 * - Default: only errors with name "AbortError" trigger the fallback;
 *   business errors propagate.
 * - catchAll=true: every error triggers the fallback.
 * - If signal is provided and aborted, the call goes straight to fallback
 *   (the normalized reason is treated as an AbortError).
 */
export function withFallback(fn, fallback, options = {}) {
  const { signal, catchAll = false } = options;
  return async function withFallbackWrapped(...args) {
    let error = null;
    let aborted = false;
    try {
      if (signal && signal.aborted) {
        aborted = true;
        error = normalizeReason(signal.reason);
      } else {
        if (signal) {
          let rejectAbort;
          const abortPromise = new Promise((_, reject) => {
            rejectAbort = () => reject(normalizeReason(signal.reason));
          });
          const onAbort = () => rejectAbort();
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            return await Promise.race([fn(...args), abortPromise]);
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        }
        return await fn(...args);
      }
    } catch (err) {
      error = err;
      aborted = err && err.name === "AbortError";
    }
    if (catchAll || aborted) {
      return fallback(error);
    }
    throw error;
  };
}
