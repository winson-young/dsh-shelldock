// Ordinary polls share an in-flight read; remote invalidations also request
// one trailing read so a notification cannot be hidden by an older response.
export function createRefreshCoordinator(read) {
  let pending = null, running = false, invalidated = false, disposed = false;
  function request(invalidate = false) {
    if (disposed) return Promise.resolve();
    if (pending) {
      if (invalidate && running) invalidated = true;
      return pending;
    }
    pending = Promise.resolve().then(async () => {
      try {
        do {
          if (disposed) return;
          invalidated = false;
          running = true;
          await read();
        } while (invalidated && !disposed);
      } finally { pending = null; running = false; }
    });
    return pending;
  }
  return { request, dispose() { disposed = true; invalidated = false; } };
}

// Bound only idempotent refresh reads. Reject locally as well as aborting fetch,
// so a transport that ignores abort can never hold the queue or publish late data.
export function readRefreshSnapshot(api, path, { signal, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  let timer, onAbort;
  const result = new Promise((resolve, reject) => {
    onAbort = () => {
      reject(Object.assign(new Error("Refresh aborted"), { name: "AbortError", code: "REFRESH_ABORTED" }));
      controller.abort();
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      reject(Object.assign(new Error("Refresh timed out"), { code: "REFRESH_TIMEOUT" }));
      controller.abort();
    }, timeoutMs);
    try { Promise.resolve(api(path, { signal: controller.signal })).then(resolve, reject); }
    catch (error) { reject(error); }
  });
  return result.finally(() => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); });
}

// API snapshots are JSON values. Compare every field, including removed keys,
// before retaining identity and avoiding a render for an unchanged response.
function equalSnapshot(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && equalSnapshot(a[key], b[key]));
}

export function retainUnchanged(previous, next) {
  return equalSnapshot(previous, next) ? previous : next;
}
