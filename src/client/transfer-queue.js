// Before commit the upload belongs to this browser. Keep it with the API's
// shared queue, not the Files component: changing tools only detaches a view.
import { createUploadInbox } from './upload-inbox.js';
const queues = new WeakMap();
const LOCAL_HISTORY_LIMIT = 20;

export function transferQueue(api) {
  if (queues.has(api)) return queues.get(api);
  const listeners = new Set(), preparing = new Map(), receipts = new Map();
  const inboxes = new WeakMap();
  let nextUpload = 0, revision = 0, host = [];
  let snapshot = { items: [], loaded: false, error: null };
  function publish(patch = {}) {
    // New work should be visible without scrolling past old receipts.
    const rows = [...host, ...receipts.values()].reverse();
    if (receipts.size) rows.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    snapshot = { ...snapshot, ...patch, items: [...preparing.values()].reverse().concat(rows) };
    for (const listener of listeners) listener();
  }
  async function load() {
    const token = ++revision;
    try {
      const result = await api('/transfers/list');
      if (token !== revision) return;
      host = result.transfers || [];
      publish({ loaded: true, error: null });
    } catch (error) {
      if (token === revision) publish({ error });
    }
  }
  function beginUpload(sessionId, remotePath) {
    const id = 'preparing-' + ++nextUpload;
    preparing.set(id, { id, sessionId, remotePath, direction: 'upload', preparing: true, state: 'reading' });
    publish();
    return {
      update(patch) {
        if (!preparing.has(id)) return;
        preparing.set(id, { ...preparing.get(id), ...patch });
        publish();
      },
      release() { if (preparing.delete(id)) publish(); },
      finish(state, message) {
        const entry = preparing.get(id);
        if (!entry) return; // Already handed off to the host, or settled locally.
        preparing.delete(id);
        // Explicitly copy only display data. The review/cancel closures hold File objects.
        receipts.set(id, { id, sessionId, remotePath, direction: 'upload', localReceipt: true,
          name: entry.name, size: entry.size, state, error: message, createdAt: new Date().toISOString() });
        if (receipts.size > LOCAL_HISTORY_LIMIT) receipts.delete(receipts.keys().next().value);
        publish();
      },
      accept(transfer) {
        if (!preparing.delete(id)) return;
        // A list started before commit must not erase the newly accepted row.
        // Conversely a fast poll may already have a newer state for this ID.
        revision++;
        if (!host.some(row => row.id === transfer.id)) host = [...host, transfer];
        publish();
      },
    };
  }
  const queue = {
    load, beginUpload, getSnapshot: () => snapshot,
    uploadInbox(owner) {
      if (!inboxes.has(owner)) inboxes.set(owner, createUploadInbox());
      return inboxes.get(owner);
    },
    dismiss(id) { if (receipts.delete(id)) publish(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  queues.set(api, queue);
  return queue;
}
