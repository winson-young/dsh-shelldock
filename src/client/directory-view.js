// Fixed-height windows share the full model's indices. Only rows and spacers in this
// window enter React; keyboard focus may pin one more row outside the viewport.
export const FILE_HEIGHT = 38;
export const TREE_HEIGHT = 29;
const OVERSCAN = 8;
const positions = new WeakMap();

export function rowWindow(count, top, height, stride, pinned = -1) {
  const virtual = count > 96;
  const page = Math.max(1, Math.ceil(height / stride));
  const first = Math.min(Math.max(0, count - page), Math.max(0, Math.floor(top / stride)));
  const start = virtual ? Math.max(0, first - OVERSCAN) : 0;
  const end = virtual ? Math.min(count, first + page + 1 + OVERSCAN) : count;
  function render(row, spacer) {
    const nodes = [];
    let cursor = 0;
    function fill(until) {
      if (until > cursor) nodes.push(spacer(cursor, (until - cursor) * stride));
      cursor = until;
    }
    function append(index) {
      fill(index);
      nodes.push(row(index));
      cursor++;
    }
    if (pinned >= 0 && pinned < start) append(pinned);
    for (let i = start; i < end; i++) append(i);
    if (pinned >= end && pinned < count) append(pinned);
    fill(count);
    return nodes;
  }
  return { virtual, first, start, end, render };
}

export function revealTop(top, height, stride, index) {
  const edge = index * stride;
  return Math.min(edge, Math.max(top, edge + stride - height));
}

function remember(owner, path, top) {
  let paths = positions.get(owner);
  if (!paths) positions.set(owner, paths = new Map());
  paths.delete(path);
  paths.set(path, top);
  if (paths.size > 32) paths.delete(paths.keys().next().value);
}

export function useRowWindow(R, ref, count, stride, { owner, path, pinned, partial } = {}) {
  const saved = () => positions.get(owner)?.get(path) || 0;
  const [viewport, setViewport] = R.useState(() => ({ top: saved(), height: 570 }));
  const restored = R.useRef(null);
  const rows = rowWindow(count, viewport.top, viewport.height, stride, pinned);
  const measure = () => {
    const el = ref.current;
    if (!el || !el.clientHeight) return;
    const top = Math.floor(el.scrollTop / stride) * stride;
    const height = Math.max(stride, el.clientHeight - (el.querySelector('thead')?.offsetHeight || 0));
    setViewport(last => last.top === top && last.height === height ? last : { top, height });
  };
  R.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [stride]);
  // The first batch can be much shorter than the saved offset; retry after completion.
  R.useLayoutEffect(() => {
    if (owner && ref.current) {
      ref.current.scrollTop = saved();
      restored.current = ref.current.scrollTop;
    }
    measure();
  }, [owner, path, partial]);
  const onScroll = event => {
    const top = event.currentTarget.scrollTop;
    if (owner && top !== restored.current) remember(owner, path, top);
    restored.current = null;
    if (rows.virtual) measure();
  };
  const reveal = index => {
    const el = ref.current;
    if (!el || index < 0 || index >= count) return;
    if (!rows.virtual) {
      el.querySelector('[data-file-index="' + index + '"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } else {
      const height = el.clientHeight - (el.querySelector('thead')?.offsetHeight || 0);
      el.scrollTop = revealTop(el.scrollTop, Math.max(stride, height), stride, index);
      measure();
    }
  };
  return { ...rows, onScroll, reveal, hasPosition: positions.get(owner)?.has(path) ?? false };
}

// An event queued before a navigation must not run against a new directory, even
// when both paths contain an identically named entry or the user has navigated back.
export function currentListing(snapshot, now) {
  return Boolean(snapshot?.status === 'ready' && !snapshot.disconnected && snapshot.data &&
    now?.status === 'ready' && !now.disconnected && snapshot.path === now.path &&
    snapshot.visit === now.visit && snapshot.data === now.data);
}

export function canAct(snapshot, now = snapshot) {
  return currentListing(snapshot, now) && !snapshot.refreshing && !snapshot.partial && !now.refreshing && !now.partial;
}

export function useDirectoryDisplay(R, snapshot) {
  const last = R.useRef(null);
  const loading = snapshot.status === 'loading' || snapshot.status === 'idle';
  const pending = Boolean(loading || snapshot.refreshing || snapshot.partial);
  const [delayed, setDelayed] = R.useState(false);
  R.useLayoutEffect(() => {
    if (!loading || delayed) last.current = snapshot.status === 'ready' ? snapshot : null;
  }, [loading, snapshot, delayed]);
  R.useEffect(() => {
    if (!pending) { setDelayed(false); return; }
    const timer = setTimeout(() => setDelayed(true), 150);
    return () => clearTimeout(timer);
  }, [pending]);
  // Frozen rows are a visual placeholder, never an input to selection or commands.
  const listing = loading && !delayed ? last.current : snapshot.status === 'ready' ? snapshot : null;
  return { listing, loading, pending, showProgress: pending && delayed };
}

// Hover and keyboard focus share one dwell timer; tearing down a recycled row
// need not emit mouseleave, so verify its node and directory again before launch.
export function directoryIntent(controller, enabled = true) {
  let timer, source;
  function cancel(event) {
    if (event && event.currentTarget !== source) return;
    clearTimeout(timer);
    timer = source = undefined;
  }
  function schedule(event, path) {
    cancel();
    if (!enabled || !path || !controller?.prefetch) return;
    const listing = controller.getSnapshot();
    if (!canAct(listing) || path === listing.path) return;
    source = event.currentTarget;
    timer = setTimeout(() => {
      const row = source;
      timer = source = undefined;
      if (row?.isConnected !== false && canAct(listing, controller.getSnapshot())) void controller.prefetch(path);
    }, 180);
  }
  return { schedule, cancel };
}

export function useDirectoryIntent(R, controller, enabled) {
  const intent = R.useMemo(() => directoryIntent(controller, enabled), [controller, enabled]);
  R.useLayoutEffect(() => {
    controller?.setPrefetchEnabled?.(enabled);
    return () => { intent.cancel(); controller?.setPrefetchEnabled?.(false); };
  }, [controller, enabled, intent]);
  R.useEffect(() => {
    if (!controller?.revalidate) return;
    const check = () => {
      if (typeof document === 'undefined' || !document.hidden) void controller.revalidate();
    };
    check();
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    window.addEventListener?.('focus', check);
    document.addEventListener?.('visibilitychange', check);
    return () => {
      window.removeEventListener?.('focus', check);
      document.removeEventListener?.('visibilitychange', check);
    };
  }, [controller]);
  return intent;
}
