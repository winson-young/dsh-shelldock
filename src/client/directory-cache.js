import { t } from './i18n.js';

// One cache per transport + SSH session. Panes own their UI state, never the network request.
const transports = new WeakMap();
const MAX_DIRECTORIES = 24, MAX_ROWS = 50_000;
export const LISTING_TTL = 5_000;
const MAX_AGE = 60_000;

export function directorySession(api, sessionId) {
  let sessions = transports.get(api);
  if (!sessions) transports.set(api, sessions = new Map());
  if (!sessions.has(sessionId)) sessions.set(sessionId, new DirectorySession(api, sessionId, () => sessions.delete(sessionId)));
  return sessions.get(sessionId);
}

class DirectorySession {
  pages = new Map();
  rows = 0;
  nextPrefetch = 0;
  requests = new Map();
  panes = new Set();
  editorReceipts = new Map();

  constructor(api, sessionId, release) {
    this.api = api;
    this.prefix = '/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=';
    this.release = release;
  }

  detach(pane) {
    this.cancelPrefetch(pane);
    if (!this.panes.delete(pane) || this.panes.size) return;
    this.invalidate(() => true);
    this.release();
  }

  drop(path) {
    const page = this.pages.get(path);
    if (page) this.rows -= page.data.entries.length;
    this.pages.delete(path);
  }

  peek(path, maxAge = MAX_AGE) {
    const page = this.pages.get(path);
    if (!page) return null;
    const age = Date.now() - page.time;
    if (age >= MAX_AGE || age < 0) this.drop(path);
    else if (age < maxAge) {
      this.pages.delete(path);
      this.pages.set(path, page);
      return page.data;
    }
    return null;
  }

  store(data) {
    this.drop(data.path);
    if (data.entries.length > MAX_ROWS) return;
    this.pages.set(data.path, { data, time: Date.now() });
    this.rows += data.entries.length;
    while (this.pages.size > MAX_DIRECTORIES || this.rows > MAX_ROWS) this.drop(this.pages.keys().next().value);
  }

  cancel(job) {
    if (this.requests.get(job.path) !== job) return;
    this.requests.delete(job.path);
    job.abort.abort();
  }

  invalidate(matches) {
    for (const path of this.pages.keys()) if (matches(path)) this.drop(path);
    for (const [path, job] of this.requests) if (matches(path) || matches(job.preview?.path)) this.cancel(job);
  }

  // Invalidate before notifying panes. All resulting reloads can share a fresh request.
  change(source, change) {
    const { parents, roots } = change;
    const matches = path => {
      if (path == null) return false;
      if (!path.startsWith('/') || parents.has(path)) return true;
      for (let cursor = path; cursor; cursor = cursor.slice(0, cursor.lastIndexOf('/'))) {
        if (roots.has(cursor)) return true;
      }
      return false;
    };
    this.invalidate(matches);
    let result;
    const reloads = [];
    for (const pane of this.panes) {
      const work = pane.changed(change, matches, pane === source);
      if (change.operation) reloads.push(work);
      if (pane === source) result = work;
    }
    // A batch dialog stays busy until every affected pane has settled.
    return change.operation ? Promise.all(reloads).then(() => result) : result;
  }

  // No queue: hover/keyboard intent goes stale very quickly. Foreground reads
  // always win, either by adopting the speculative read or aborting it.
  async prefetch(pane, path) {
    if (this.requests.size || Date.now() < this.nextPrefetch || this.peek(path, LISTING_TTL)) return false;
    this.nextPrefetch = Date.now() + 450;
    try { return Boolean(await this.read(path, null, pane).promise); }
    catch { return false; } // Speculative failures never enter the pane's error state.
  }

  cancelPrefetch(pane) {
    for (const job of this.requests.values()) if (job.owner === pane) this.cancel(job);
  }

  read(path, preview, owner = null, force = false) {
    if (!owner) {
      for (const job of this.requests.values()) {
        if (job.owner && (force || job.path !== path)) this.cancel(job);
      }
    }
    let job = this.requests.get(path);
    const consumer = { preview };
    if (!job) {
      job = { path, owner, abort: new AbortController(), consumers: new Set(), preview: null };
      this.requests.set(path, job);
      job.promise = this.fetch(job);
    }
    if (!owner) {
      job.owner = null;
      job.consumers.add(consumer);
      if (job.preview) preview?.(job.preview);
    }
    return {
      path,
      promise: job.promise,
      release: () => {
        job.consumers.delete(consumer);
        if (!job.consumers.size) this.cancel(job);
      },
    };
  }

  async fetch(job) {
    const { path, abort: { signal } } = job;
    // Publish a first view immediately, then progressively larger snapshots. Avoid
    // sorting every prefix of a large directory on each small wire chunk.
    const rows = []; let next = 1;
    const onBatch = batch => {
      if (signal.aborted || this.requests.get(path) !== job || !Array.isArray(batch?.entries)) return;
      for (const entry of batch.entries) rows.push(entry);
      if (rows.length < next) return;
      next = Math.max(256, rows.length * 2);
      job.preview = { path: batch.path || path, entries: rows.slice() };
      for (const consumer of job.consumers) consumer.preview?.(job.preview);
    };
    try {
      const res = await this.api(this.prefix + encodeURIComponent(path), { signal, onBatch });
      if (signal.aborted) return null;
      if (!Array.isArray(res?.entries) || res.ok === false || res.entries.some(entry => entry?.pending)) throw new Error(t('远端文件读取失败'));
      const data = { ...res, path: res.path || path || '/' };
      // A second path (e.g. a symlink or the initial home lookup) must not
      // replace a concurrent canonical read with a late alias response.
      if (path !== data.path) this.drop(path);
      if (path === data.path || (!path && !this.pages.has(data.path) && !this.requests.has(data.path))) this.store(data);
      return data;
    } catch (error) {
      if (signal.aborted) return null;
      this.drop(path);
      throw error;
    } finally {
      if (this.requests.get(path) === job) this.requests.delete(path);
    }
  }
}
