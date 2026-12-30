import { t } from './i18n.js';
import { fileBrowserErrorMessage, resolveRemotePath } from './file-browser-model.js';
import { canAct } from './directory-view.js';

const observed = new WeakMap();

function absolute(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0') ? resolveRemotePath(path) : '';
}

// Remember the shell observation, not the path currently browsed. Remounts, ls
// and transient gaps in reporting must not take the user back from a manual visit.
export function followDirectory(controller, { paneCwd, followCwd = true, locating, onError }) {
  const previous = observed.get(controller);
  const cwd = absolute(paneCwd);
  const current = controller.getSnapshot();
  const changed = cwd && (!previous?.enabled || previous.cwd !== cwd);
  const observation = { enabled: followCwd && (!!cwd || !!previous?.enabled), cwd: cwd || previous?.cwd };
  observed.set(controller, observation);
  if (locating) return;
  if (!followCwd || !changed || (current.status === 'ready' && current.path === cwd)) {
    void controller.ensureLoaded();
    return;
  }
  const abort = new AbortController();
  let pending = true;
  void controller.navigateSafe(cwd, { signal: abort.signal, onError }).then(ok => {
    pending = false;
    if (!ok && !abort.signal.aborted) void controller.ensureLoaded();
  });
  return () => {
    abort.abort();
    // A pane switch may interrupt the first read. Retry that observation on
    // return, unless an explicit visit already superseded it.
    if (pending && observed.get(controller) === observation && controller.getSnapshot().visit === current.visit) {
      observed.set(controller, previous);
    }
  };
}

export function favoriteKey(session) {
  const id = session?.hostId;
  return !session?.quickTarget && typeof id === 'string' && id.trim() ? 'shelldock.fileFavorites.v1.' + id : null;
}

// Never consult storage for a temporary connection. Only explicit favorites,
// not the pane’s browsing history or terminal reports, are written to disk.
export function readFavorites(key, win = globalThis.window) {
  if (!key) return [];
  try {
    const items = JSON.parse(win.localStorage.getItem(key) || '[]');
    return Array.isArray(items) ? [...new Set(items.map(absolute).filter(Boolean))] : [];
  } catch { return null; }
}

export function setFavorite(key, path, add, win = globalThis.window) {
  const target = absolute(path);
  if (!key || !target) return null;
  const list = readFavorites(key, win);
  if (!list) return null;
  const next = list.filter(item => item !== target);
  if (add) next.unshift(target);
  try { win.localStorage.setItem(key, JSON.stringify(next)); return next; }
  catch { return null; }
}

export function Places({ h, R, controller, snapshot, activeSession, followCwd = true, onFollowChange, paneCwd, notify, locating }) {
  const key = favoriteKey(activeSession);
  const [open, setOpen] = R.useState(false);
  const [favorites, setFavorites] = R.useState([]);
  const trigger = R.useRef(null), panel = R.useRef(null), jump = R.useRef(null);
  const report = error => notify?.(t("无法打开目录：{0}", fileBrowserErrorMessage(error).title), 'error');
  R.useLayoutEffect(() => followDirectory(controller, { paneCwd, followCwd, locating, onError: report }),
    [controller, paneCwd, followCwd, locating]);
  R.useLayoutEffect(() => () => jump.current?.abort(), [controller]);
  R.useLayoutEffect(() => {
    if (!open) return;
    setFavorites(readFavorites(key));
    const outside = event => {
      if (!trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open, key]);

  const close = () => { setOpen(false); trigger.current?.focus(); };
  const escape = event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  };
  const go = path => {
    close();
    jump.current?.abort();
    jump.current = new AbortController();
    void controller.navigateSafe(path, { signal: jump.current.signal, onError: report });
  };
  const save = (path, add) => {
    const next = setFavorite(key, path, add);
    if (!next) notify?.(t("无法保存收藏，请检查浏览器存储权限或可用空间。"), 'error');
    else setFavorites(next);
  };
  const list = (paths, removable) => paths.map(path =>
    h('div', { key: path, className: 'xd-place-row' },
      h('button', { type: 'button', title: path, className: 'xd-place-path', onClick: () => go(path),
        'aria-current': path === snapshot.path ? 'location' : undefined }, h('bdi', { dir: 'ltr' }, path)),
      removable ? h('button', { type: 'button', className: 'xd-place-remove', title: t("取消收藏"),
        'aria-label': t("取消收藏：{0}", path), onClick: () => save(path, false) }, '×') : null));
  const recent = snapshot.recentPaths || [];
  const saved = favorites?.includes(snapshot.path);
  const title = t("最近目录与收藏");
  return h(R.Fragment, null,
    h('div', { className: 'xd-places', onKeyDown: escape },
      h('button', { type: 'button', className: 'sd-btn ghost xd-follow-cwd', role: 'switch',
        'aria-label': t("跟随终端目录"), 'aria-checked': followCwd, title: t("跟随终端目录（全局）"),
        onClick: () => onFollowChange(!followCwd) },
        h('span', { className: 'xd-follow-track', 'aria-hidden': true }), h('span', { className: 'xd-follow-label' }, t("跟随"))),
      h('button', { type: 'button', className: 'sd-btn ghost xd-icon-action xd-places-toggle', ref: trigger,
        'aria-label': title, title, 'aria-expanded': open, onClick: () => setOpen(!open) },
        h('svg', { viewBox: '0 0 24 24', width: 17, height: 17, fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.8, strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M12 2 15 8.5 22 9.5 17 14.5 18 21.5 12 18 6 21.5 7 14.5 2 9.5 9 8.5Z' })))),
    open ? h('div', { ref: panel, className: 'xd-places-panel', role: 'region', 'aria-label': title, onKeyDown: escape },
      h('section', null, h('strong', null, t("收藏目录")),
        !key ? h('p', null, t("临时连接不保存收藏。"))
        : !favorites ? h('p', null, t("无法读取收藏，请检查浏览器存储权限。"))
        : h(R.Fragment, null, h('button', { type: 'button', className: 'xd-place-save',
          disabled: !canAct(snapshot, controller.getSnapshot()), onClick: () => save(snapshot.path, !saved) },
          saved ? t("取消收藏当前目录") : t("收藏当前目录")), list(favorites, true))),
      h('section', null, h('strong', null, t("最近目录")),
        recent.length ? list(recent, false) : h('p', null, t("暂无访问记录")))) : null);
}
