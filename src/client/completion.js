import { t } from './i18n.js';
import { fileIconKind } from './file-icons.js';
import { getFileBrowserController } from './file-browser.js';

const unsafe = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ufffd]/u;
const escape = value => value.replace(/[^\p{L}\p{N}\p{M}_./+-]/gu, '\\$&');
const canInsert = item => item && !item.disabled && typeof item.name === 'string' && item.name &&
  item.name !== '.' && item.name !== '..' && !item.name.includes('/') && !unsafe.test(item.name);

export function displayName(name) {
  return name.replace(new RegExp(unsafe, 'gu'), ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Tokenize literal fields only, without expanding variables or evaluating shell syntax.
// Filter with the part before the caret, but replace the entire field when picked.
export function completionWord(text, caret) {
  if (!Number.isInteger(caret) || caret < 0 || caret > text.length) return null;
  let start = 0, first = true, quote = '', value = '', escaped = false;
  for (let i = 0; ; i++) {
    const ch = text[i];
    if (ch === '\n' && (quote || escaped)) return null;
    if (i === text.length || ch === '\n' || (!quote && !escaped && /[ \t;|&<>]/.test(ch))) {
      if (i >= caret) {
        if (unsafe.test(value)) return null;
        const kind = first && !/^[~.]|\//.test(value) ? 'command' : 'path';
        if (value === '~' || value === '..') value += '/';
        const split = value.lastIndexOf('/') + 1;
        return { start, end: i, kind, directory: value.slice(0, split), prefix: value.slice(split) };
      }
      if (/[;|&\n]/.test(ch)) first = true;
      else if (start !== i || /[<>]/.test(ch)) first = false;
      start = i + 1; value = '';
    } else if (!escaped && ch === '\\' && quote !== "'") escaped = true;
    else if (!escaped && ch === quote) quote = '';
    else if (!escaped && !quote && (ch === '"' || ch === "'")) quote = ch;
    else {
      if (i < caret) value += ch;
      escaped = false;
    }
  }
}

export function completionBody(sessionId, word, cwd, panelPath) {
  const { kind, prefix } = word;
  let { directory } = word;
  if (kind === 'path' && !directory.startsWith('/') && !directory.startsWith('~/')) {
    const base = [cwd, panelPath].find(path => path?.startsWith('/') && !unsafe.test(path));
    if (base) directory = base.replace(/\/+$/, '') + '/' + directory;
  }
  return { sessionId, kind, directory, prefix };
}

function replace(text, word, directory, suffix) {
  const dir = directory.startsWith('~/') ? '~/' + escape(directory.slice(2)) : escape(directory);
  const before = text.slice(0, word.start) + dir + suffix;
  return { text: before + text.slice(word.end), caret: before.length };
}

export function insertCompletion(text, word, item) {
  if (!canInsert(item) || unsafe.test(word.directory)) return null;
  const relativeOption = word.kind === 'path' && !word.directory && item.name.startsWith('-');
  const reuseSpace = item.type !== 'directory' && text[word.end] === ' ';
  const separator = item.type === 'directory' ? '/' : reuseSpace ? '' : ' ';
  const next = replace(text, word, relativeOption ? './' : word.directory, escape(item.name) + separator);
  if (reuseSpace) next.caret++;
  return next;
}

export function parentCompletion(text, word) {
  const { directory } = word;
  const trimmed = directory.replace(/\/+$/, '');
  const parent = directory === '/' ? '/' : !trimmed || trimmed === '.' ? '../' :
    trimmed === '~' || /(^|\/)\.\.$/.test(trimmed) ? trimmed + '/../' :
    trimmed.slice(0, trimmed.lastIndexOf('/') + 1) || './';
  return replace(text, word, parent, '');
}

export function stepCompletion(items, index, delta) {
  for (let i = 0; i < items.length; i++) {
    index = (index + delta + items.length) % items.length;
    if (canInsert(items[index])) return index;
  }
  return -1;
}

export function useCompletion({ R, h, cache, paneId, sessionId, active, api, commandRef, commandId, store, draft, insert, notify }) {
  const [query, setQuery] = R.useState(null);
  const [result, setResult] = R.useState(null);
  const [index, setIndex] = R.useState(-1);
  const selected = R.useRef(null);
  const listId = commandId + '-completions';
  const close = () => setQuery(null);
  const current = query && active && query.sessionId === sessionId && query.channel === cache.channel && query.draft === draft;
  const ready = current && result?.query === query;
  const items = ready ? result.items : [];
  const valid = () => current && store.read() === query.draft && cache.channel === query.channel &&
    commandRef.current?.selectionStart === query.caret && commandRef.current?.selectionEnd === query.caret;

  function start(caret, typing = false) {
    const next = store.read();
    const word = completionWord(next.text, caret);
    if (!word || (typing && (word.start !== query.word.start || word.directory !== query.word.directory))) return close();
    setQuery({ word, draft: next, channel: cache.channel, sessionId, caret, typing });
  }

  R.useLayoutEffect(() => {
    if (!current) { if (query) close(); setResult(null); return; }
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const { word } = query;
        const relative = word.kind === 'path' && !word.directory.startsWith('/') && !word.directory.startsWith('~/');
        const panel = relative && !cache.cwd ? getFileBrowserController(api, sessionId, paneId) : null;
        const body = completionBody(sessionId, word, cache.cwd, panel?.getSnapshot().data?.path);
        const data = await api('/completion', { method: 'POST', body, signal });
        if (signal.aborted || !valid()) return;
        setResult({ query, items: data.items, remaining: data.remaining });
        setIndex(stepCompletion(data.items, -1, 1));
      } catch {
        if (signal.aborted || !valid()) return;
        close(); notify?.(t('补全不可用，请直接输入'), 'error');
      }
    }
    const timer = setTimeout(load, query.typing ? 160 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, current]);
  R.useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [ready, index]);

  function apply(next, again) {
    if (!valid()) return close();
    if (!next) return;
    insert(next.text, next.caret);
    if (again) start(next.caret); else close();
  }
  function pick(item) {
    apply(insertCompletion(draft.text, query.word, item), item?.type === 'directory');
  }
  function onKeyDown(event) {
    const { key, target } = event;
    if (!active || target !== commandRef.current || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
    if (key === 'Tab' && target.selectionStart === target.selectionEnd) {
      if (!event.repeat) {
        if (!valid()) start(target.selectionStart); else if (ready) pick(items[index]);
      }
    } else if (!current) return false;
    else if (key === 'Escape') close();
    else if (key === 'Enter') { if (ready && !event.repeat) pick(items[index]); }
    else if (key === 'Backspace' && !query.word.prefix && query.word.kind === 'path') {
      apply(parentCompletion(draft.text, query.word), true);
    } else if (['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(key)) {
      const delta = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1;
      setIndex(stepCompletion(items, index, delta));
    } else return false;
    event.preventDefault(); event.stopPropagation(); return true;
  }

  const inputProps = {
    'aria-autocomplete': 'list', 'aria-controls': current ? listId : undefined,
    'aria-activedescendant': ready && index >= 0 ? listId + '-' + index : undefined,
    onBlur: close, onClick: close, onCompositionStart: close,
    onSelect() { if (current && store.read() === draft && !valid()) close(); },
    onChange(event) {
      store.edit({ text: event.target.value });
      if (current && !event.nativeEvent?.isComposing) start(event.target.selectionStart, true);
    },
  };
  const label = current && (query.word.kind === 'command' ? t('命令补全') : t('路径补全'));
  const popup = current && h('div', { className: 'xd-completion', onMouseDown: e => e.preventDefault() },
    h('div', { className: 'xd-completion-status', role: 'status' }, label, ' · ',
      !ready ? t('正在读取…') : !items.length ? t('没有匹配项') : result.remaining ? t('还有 {0} 项', result.remaining) : t('方向键选择，Tab 或 Enter 填入，Esc 关闭')),
    h('div', { className: 'xd-completion-list', id: listId, role: 'listbox', 'aria-label': label },
      items.map((item, i) => {
        const name = displayName(item.name) + (item.type === 'directory' ? '/' : '');
        return h('button', { type: 'button', role: 'option', key: i, id: listId + '-' + i, tabIndex: -1,
          title: name, disabled: !canInsert(item), 'aria-selected': index === i, ref: index === i ? selected : null,
          'data-file-icon': item.type === 'command' ? 'shell' : fileIconKind(item.name, item.type),
          onClick: () => pick(item) }, name);
      })));
  return { inputProps, onKeyDown, popup };
}
