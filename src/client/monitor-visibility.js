import { MONITOR_SECTIONS } from '../shared/monitor-sections.js';

const route = '/monitor/preferences';
export const allVisible = Object.freeze(Object.fromEntries(MONITOR_SECTIONS.map(key => [key, true])));

// One writer per workbench, independent of the mounted footer, current tab and sampler.
// Coalesce rapid changes by section. A response can only retire the edit it acknowledged.
export function createVisibilityStore(api, publish, notify) {
  let saved = allVisible, error = null, refreshing = false, running = false;
  const pending = new Map();
  const emit = () => {
    const visible = { ...saved };
    for (const [key, edit] of pending) visible[key] = edit.visible;
    publish({ visible, error, saving: pending.size > 0 });
  };
  async function flush() {
    if (running) return;
    running = true;
    try {
      while (pending.size || refreshing) {
        const edit = pending.values().next().value;
        if (!edit) refreshing = false;
        try {
          const { preferences } = await api(route, edit ? { method: 'POST', body: edit } : {});
          if (!MONITOR_SECTIONS.every(k => typeof preferences?.visible?.[k] === 'boolean')) throw Error('Invalid monitor preferences');
          saved = preferences.visible;
          if (edit) notify?.();
          else error = null;
        } catch {
          error = edit ? 'save' : 'read';
        }
        if (edit && pending.get(edit.section) === edit) pending.delete(edit.section);
        emit();
      }
    } finally { running = false; }
  }
  return {
    refresh() { refreshing = true; return flush(); },
    change(section, visible) {
      pending.set(section, { section, visible });
      error = null; emit(); return flush();
    },
  };
}

export function useMonitorVisibility(R, api, ready) {
  const [state, setState] = R.useState({ visible: allVisible });
  const controller = R.useRef(null);
  R.useEffect(() => {
    if (!ready) return;
    let active = true, channel;
    try { channel = new BroadcastChannel('shelldock.monitor.visibility.v1'); } catch {}
    const store = createVisibilityStore(api, next => { if (active) setState(next); }, () => {
      try { channel?.postMessage('refresh'); } catch {}
    });
    controller.current = store;
    if (channel) channel.onmessage = store.refresh;
    window.addEventListener('focus', store.refresh);
    store.refresh();
    return () => {
      active = false; controller.current = null;
      window.removeEventListener('focus', store.refresh);
      channel?.close();
    };
  }, [api, ready]);
  return { ...state, change: (key, visible) => controller.current?.change(key, visible),
    refresh: () => controller.current?.refresh() };
}
