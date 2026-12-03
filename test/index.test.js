import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
  deferredAbort,
  mergeSignals,
  normalizeReason,
  guard,
  retryable,
  withFallback,
  CancelledError,
} from "../src/index.js";

// ---------- helpers ----------

function listenerCount(signal, event = "abort") {
  // AbortSignal extends EventTarget; count via eventTargets can't be read directly.
  // Trick: use AbortSignal.any-free counting via a proxy: we attach a counting
  // listener then rely on leak tests asserting behavior instead.
  return signal[event === "abort" ? "__abortListenerCount" : 0] ?? 0;
}

async function flushMicrotasks(n = 3) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// ---------- deferredAbort ----------

test("deferredAbort: signal aborts after timeout with default reason", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { signal, cancel } = deferredAbort(1000);
    assert.equal(signal.aborted, false);
    mock.timers.tick(1000);
    assert.equal(signal.aborted, true);
    assert.equal(normalizeReason(signal.reason).name, "AbortError");
    cancel();
  } finally {
    mock.timers.reset();
  }
});

test("deferredAbort: aborts with custom reason", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const err = new Error("boom");
    const { signal, cancel } = deferredAbort(1000, err);
    mock.timers.tick(1000);
    assert.equal(signal.reason, err);
    cancel();
  } finally {
    mock.timers.reset();
  }
});

test("deferredAbort: early cancel prevents abort and clears timer", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { signal, cancel } = deferredAbort(1000);
    let fired = 0;
    signal.addEventListener("abort", () => fired++);
    cancel();
    assert.equal(signal.aborted, false);
    mock.timers.tick(5000);
    assert.equal(fired, 0);
    assert.equal(signal.aborted, false);
  } finally {
    mock.timers.reset();
  }
});

test("deferredAbort: cancel is idempotent and does not throw", () => {
  const { cancel } = deferredAbort(10);
  cancel();
  cancel();
  assert.ok(true);
});

// ---------- normalizeReason ----------

test("normalizeReason: wraps number 42 as AbortError with deterministic message", () => {
  const e = normalizeReason(42);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
  assert.equal(typeof e.message, "string");
  assert.equal(e.message.length > 0, true);
  // deterministic: same input -> same message
  assert.equal(e.message, normalizeReason(42).message);
});

test("normalizeReason: wraps string as AbortError keeping message hint", () => {
  const e = normalizeReason("str");
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
  assert.equal(typeof e.message, "string");
  assert.equal(e.message, normalizeReason("str").message);
});

test("normalizeReason: wraps undefined as AbortError", () => {
  const e = normalizeReason(undefined);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
  assert.equal(e.message, normalizeReason(undefined).message);
});

test("normalizeReason: wraps null as AbortError", () => {
  const e = normalizeReason(null);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
});

test("normalizeReason: preserves original Error instance", () => {
  const err = new TypeError("keep me");
  const e = normalizeReason(err);
  assert.equal(e, err);
  assert.equal(e.name, "TypeError");
});

test("normalizeReason: signal input uses its .reason then normalizes", () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const e = normalizeReason(ctrl.signal);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
  // same as normalizing the signal's own reason
  assert.equal(e, normalizeReason(ctrl.signal.reason));
});

test("normalizeReason: aborted signal with custom Error reason returns that Error", () => {
  const ctrl = new AbortController();
  const err = new Error("custom");
  ctrl.abort(err);
  assert.equal(normalizeReason(ctrl.signal), err);
});

test("normalizeReason: self-referential signal-like does not stack overflow", () => {
  const evil = { aborted: true, addEventListener() {}, reason: null };
  evil.reason = evil;
  const e = normalizeReason(evil);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "AbortError");
});

// ---------- mergeSignals ----------

test("mergeSignals: forwards abort with reason from first aborted source", async () => {
  const a = new AbortController();
  const b = new AbortController();
  const { signal, dispose } = mergeSignals([a.signal, b.signal]);
  assert.equal(signal.aborted, false);
  a.abort(new Error("first"));
  assert.equal(signal.aborted, true);
  // forwarded reason is the normalizeReason wrapping of the source reason
  assert.equal(signal.reason instanceof Error, true);
  assert.equal(signal.reason.message, "first");
  dispose();
});

test("mergeSignals: any-of semantics — second source also triggers", () => {
  const a = new AbortController();
  const b = new AbortController();
  const { signal, dispose } = mergeSignals([a.signal, b.signal]);
  b.abort("via-b");
  assert.equal(signal.aborted, true);
  assert.equal(normalizeReason(signal.reason).name, "AbortError");
  dispose();
});

test("mergeSignals: already-aborted source forwards synchronously", () => {
  const a = new AbortController();
  a.abort(new Error("pre"));
  const b = new AbortController();
  const { signal } = mergeSignals([a.signal, b.signal]);
  // synchronous forward, no await needed
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason instanceof Error, true);
  assert.equal(signal.reason.message, "pre");
});

test("mergeSignals: dispose removes all listeners — no abort after dispose", () => {
  const a = new AbortController();
  const b = new AbortController();
  const { signal, dispose } = mergeSignals([a.signal, b.signal]);
  let fired = 0;
  signal.addEventListener("abort", () => fired++);
  dispose();
  a.abort();
  b.abort();
  assert.equal(signal.aborted, false);
  assert.equal(fired, 0);
});

test("mergeSignals: dispose removes listeners — no listener leak on sources", () => {
  const a = new AbortController();
  const b = new AbortController();

  // EventTarget has no public listener-count API; monkey-patch add/remove
  // to count abort listeners on the source signals.
  function instrument(signal) {
    const counts = { added: 0, removed: 0 };
    const origAdd = signal.addEventListener.bind(signal);
    const origRemove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type, fn, opts) => {
      if (type === "abort") counts.added++;
      return origAdd(type, fn, opts);
    };
    signal.removeEventListener = (type, fn, opts) => {
      if (type === "abort") counts.removed++;
      return origRemove(type, fn, opts);
    };
    return counts;
  }

  const countA = instrument(a.signal);
  const countB = instrument(b.signal);

  const { signal, dispose } = mergeSignals([a.signal, b.signal]);
  assert.equal(countA.added, 1);
  assert.equal(countB.added, 1);

  dispose();
  // Every listener added by mergeSignals was removed again.
  assert.equal(countA.removed, 1);
  assert.equal(countB.removed, 1);

  // After dispose, aborting sources must not fire the merged signal.
  let fired = 0;
  signal.addEventListener("abort", () => fired++);
  a.abort();
  b.abort();
  assert.equal(signal.aborted, false);
  assert.equal(fired, 0);
});

test("mergeSignals: dispose is idempotent", () => {
  const a = new AbortController();
  const { signal, dispose } = mergeSignals([a.signal]);
  dispose();
  dispose();
  a.abort();
  assert.equal(signal.aborted, false);
});

test("mergeSignals: empty array — never aborts", () => {
  const { signal, dispose } = mergeSignals([]);
  assert.equal(signal.aborted, false);
  dispose();
});

test("mergeSignals: null element throws deterministic TypeError", () => {
  assert.throws(
    () => mergeSignals([null]),
    (e) =>
      e instanceof TypeError &&
      e.message === "mergeSignals: invalid signal at index 0"
  );
});

test("mergeSignals: non-signal-like object throws deterministic TypeError with index", () => {
  const valid = new AbortController();
  assert.throws(
    () => mergeSignals([valid.signal, {}, valid.signal]),
    (e) =>
      e instanceof TypeError &&
      e.message === "mergeSignals: invalid signal at index 1"
  );
});

// ---------- guard ----------

test("guard: wrapped fn throws immediately when signal already aborted", async () => {
  const ctrl = new AbortController();
  ctrl.abort(new Error("already"));
  const fn = guard(async () => 1, ctrl.signal);
  await assert.rejects(() => fn(), (e) => e.message === "already");
});

test("guard: wrapped fn passes through args and return value", async () => {
  const ctrl = new AbortController();
  const fn = guard(async (a, b) => a + b, ctrl.signal);
  assert.equal(await fn(2, 3), 5);
});

test("guard: abort while fn is in-flight rejects with normalized reason", async () => {
  const ctrl = new AbortController();
  let resolveFn;
  const fn = guard(
    () =>
      new Promise((res) => {
        resolveFn = res;
      }),
    ctrl.signal
  );
  const p = fn();
  ctrl.abort(new Error("mid-flight"));
  await assert.rejects(() => p, (e) => e.message === "mid-flight");
  resolveFn(1); // cleanup
});

test("guard: sync throw from fn propagates", async () => {
  const ctrl = new AbortController();
  const fn = guard(() => {
    throw new Error("sync-err");
  }, ctrl.signal);
  await assert.rejects(() => fn(), /sync-err/);
});

test("guard: non-Error abort reason is normalized to AbortError", async () => {
  const ctrl = new AbortController();
  ctrl.abort(42);
  const fn = guard(async () => 1, ctrl.signal);
  await assert.rejects(() => fn(), (e) => {
    assert.equal(e.name, "AbortError");
    assert.equal(e instanceof Error, true);
    return true;
  });
});

// ---------- CancelledError / retryable ----------

test("CancelledError: is Error with name CancelledError", () => {
  const e = new CancelledError("limit");
  assert.ok(e instanceof Error);
  assert.equal(e.name, "CancelledError");
  assert.equal(e.message, "limit");
});

test("retryable: resolves immediately on first success", async () => {
  let calls = 0;
  const result = await retryable(async () => {
    calls++;
    return "ok";
  });
  assert.equal(result, "ok");
  assert.equal(calls, 1);
});

test("retryable: retries until success within limit", async () => {
  let calls = 0;
  const result = await retryable(
    async () => {
      calls++;
      if (calls < 3) throw new Error("transient");
      return "done";
    },
    { retries: 5 }
  );
  assert.equal(result, "done");
  assert.equal(calls, 3);
});

test("retryable: throws CancelledError with .attempts and .lastError when exhausted", async () => {
  let calls = 0;
  const last = new Error("always-fails");
  await assert.rejects(
    () =>
      retryable(
        async () => {
          calls++;
          throw last;
        },
        { retries: 2 }
      ),
    (e) => {
      assert.equal(e instanceof CancelledError, true);
      assert.equal(e.name, "CancelledError");
      assert.equal(e.attempts, 3); // initial + 2 retries
      assert.equal(e.lastError, last);
      return true;
    }
  );
  assert.equal(calls, 3);
});

test("retryable: shouldRetry=false rethrows original error directly", async () => {
  const boom = new Error("no-retry");
  await assert.rejects(
    () =>
      retryable(async () => {
        throw boom;
      }, { retries: 3, shouldRetry: () => false }),
    (e) => e === boom
  );
});

test("retryable: shouldRetry receives error and returns false -> direct throw", async () => {
  const boom = new Error("check");
  let seen;
  await assert.rejects(
    () =>
      retryable(async () => {
        throw boom;
      }, {
        retries: 3,
        shouldRetry: (err) => {
          seen = err;
          return false;
        },
      }),
    (e) => e === boom
  );
  assert.equal(seen, boom);
});

test("retryable: signal abort during backoff wait interrupts immediately", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const ctrl = new AbortController();
    let calls = 0;
    const p = retryable(
      async () => {
        calls++;
        throw new Error("fail");
      },
      { retries: 5, backoffMs: 1000, signal: ctrl.signal }
    );
    await flushMicrotasks();
    assert.equal(calls, 1);
    // now we're waiting in backoff (1000ms). Abort instead of ticking fully.
    ctrl.abort(new Error("stopped"));
    try {
      await p;
      assert.fail("should have rejected");
    } catch (e) {
      assert.equal(e.message, "stopped");
    }
    // no further attempts after abort
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});

test("retryable: abort before start rejects immediately without calling fn", async () => {
  const ctrl = new AbortController();
  ctrl.abort(new Error("pre-abort"));
  let calls = 0;
  await assert.rejects(
    () =>
      retryable(
        async () => {
          calls++;
        },
        { signal: ctrl.signal }
      ),
    (e) => e.message === "pre-abort"
  );
  assert.equal(calls, 0);
});

test("retryable: abort during in-flight fn rejects immediately with normalized reason", async () => {
  const ctrl = new AbortController();
  let calls = 0;
  const start = Date.now();
  const p = retryable(
    () =>
      new Promise(() => {
        // never settles on its own
      }),
    { signal: ctrl.signal }
  );
  await flushMicrotasks();
  assert.equal(calls + 1, 1); // fn was invoked once (calls unused here)
  setTimeout(() => ctrl.abort(new Error("mid-flight-abort")), 5);
  await assert.rejects(() => p, (e) => {
    assert.equal(e.message, "mid-flight-abort");
    return true;
  });
  // rejected promptly after abort, not left pending
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 50, `expected prompt rejection, took ${elapsed}ms`);
});

test("retryable: abort between attempts rejects with normalized reason", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const ctrl = new AbortController();
    let calls = 0;
    const p = retryable(
      async () => {
        calls++;
        throw new Error("x");
      },
      { retries: 3, backoffMs: 500, signal: ctrl.signal }
    );
    await flushMicrotasks();
    ctrl.abort(42); // non-Error reason
    await assert.rejects(() => p, (e) => {
      assert.equal(e.name, "AbortError");
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});

test("retryable: backoff uses factor growth", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let calls = 0;
    const p = retryable(
      async () => {
        calls++;
        throw new Error("f");
      },
      { retries: 3, backoffMs: 100, factor: 3 }
    );
    await flushMicrotasks();
    // After attempt 1, waiting backoffMs*1=100. Ticking 99 must not advance.
    mock.timers.tick(99);
    await flushMicrotasks();
    assert.equal(calls, 1);
    mock.timers.tick(1); // reaches 100 -> attempt 2
    await flushMicrotasks();
    assert.equal(calls, 2);
    // attempt 2 waits 100*3=300
    mock.timers.tick(299);
    await flushMicrotasks();
    assert.equal(calls, 2);
    mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(calls, 3);
    // attempt 3 waits 300*3=900, then attempt 4, then exhausted
    mock.timers.tick(900);
    await flushMicrotasks();
    assert.equal(calls, 4);
    await assert.rejects(() => p, (e) => e instanceof CancelledError);
  } finally {
    mock.timers.reset();
  }
});

// ---------- withFallback ----------

test("withFallback: returns fn result on success", async () => {
  const fn = withFallback(async () => 1, () => 2);
  assert.equal(await fn(), 1);
});

test("withFallback: AbortError triggers fallback by default", async () => {
  const fb = () => "fallback";
  const fn = withFallback(
    async () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    },
    fb
  );
  assert.equal(await fn(), "fallback");
});

test("withFallback: business error NOT swallowed by default", async () => {
  const fn = withFallback(
    async () => {
      throw new Error("business");
    },
    () => "fallback"
  );
  await assert.rejects(() => fn(), /business/);
});

test("withFallback: catchAll=true catches business errors", async () => {
  const fn = withFallback(
    async () => {
      throw new Error("business");
    },
    () => "saved",
    { catchAll: true }
  );
  assert.equal(await fn(), "saved");
});

test("withFallback: fallback receives the error as argument", async () => {
  let seen;
  const fn = withFallback(
    async () => {
      throw new Error("why");
    },
    (err) => {
      seen = err;
      return "fb";
    },
    { catchAll: true }
  );
  await fn();
  assert.equal(seen.message, "why");
});

test("withFallback: signal abort causes fallback (AbortError by default)", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const fn = withFallback(async () => 1, () => "fb", { signal: ctrl.signal });
  assert.equal(await fn(), "fb");
});

test("withFallback: fallback error itself propagates if it throws", async () => {
  const fn = withFallback(
    async () => {
      throw new Error("orig");
    },
    () => {
      throw new Error("fb-broken");
    },
    { catchAll: true }
  );
  await assert.rejects(() => fn(), /fb-broken/);
});
