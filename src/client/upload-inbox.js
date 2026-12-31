// Capture browser-owned drag data immediately, but serialize upload decisions.
// A completed start may leave a conflict dialog open; only release ends its turn.
export function createUploadInbox({ limit = 16 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Upload inbox limit must be a positive safe integer');
  const waiting = [];
  let active = null, scheduled = false;
  const notify = (callback, value) => {
    try { Promise.resolve(callback?.(value)).catch(() => {}); } catch {}
  };
  const clear = item => { item.result = item.start = item.onCancel = item.onError = null; };
  const settle = item => { item.resolveDone?.(); item.resolveDone = null; };
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; drain(); });
  }
  function drain() {
    if (active || !waiting.length) return;
    const item = active = waiting.shift();
    item.state = 'active';
    const start = item.start, onError = item.onError, result = item.result;
    item.start = item.onCancel = null;
    const release = () => {
      if (item.state !== 'active') return;
      item.state = 'released';
      active = null;
      clear(item);
      schedule();
    };
    const failed = error => { notify(onError, error); release(); settle(item); };
    try { Promise.resolve(start(result, release)).then(() => settle(item), failed); }
    catch (error) { failed(error); }
  }
  return {
    get full() { return waiting.length + Number(Boolean(active)) >= limit; },
    get busy() { return Boolean(active || waiting.length); },
    submit({ capture, start, onCancel, onError }) {
      if (waiting.length + Number(Boolean(active)) >= limit) return null;
      let resolveDone;
      const done = new Promise(resolve => { resolveDone = resolve; });
      const item = { start, onCancel, onError, resolveDone, result: null, state: 'waiting' };
      // Reserve capacity before calling user code, including reentrant captures.
      waiting.push(item);
      try {
        item.result = Promise.resolve(capture()).then(
          source => item.state === 'cancelled' ? { source: undefined } : { source },
          error => item.state === 'cancelled' ? { source: undefined } : { error },
        );
      } catch (error) { item.result = Promise.resolve({ error }); }
      schedule();
      return {
        done,
        cancel() {
          if (item.state !== 'waiting') return false;
          item.state = 'cancelled';
          waiting.splice(waiting.indexOf(item), 1);
          const callback = item.onCancel, report = item.onError;
          clear(item);
          settle(item);
          try { Promise.resolve(callback?.()).catch(error => notify(report, error)); }
          catch (error) { notify(report, error); }
          return true;
        },
      };
    },
  };
}
