import { resolveRemotePath, joinRemotePath } from './file-browser-model.js';
import { quotePath } from './terminal-path.js';
import { t } from './i18n.js';

// Selection is a literal SFTP path, never a shell expression. Don't use the
// browsed directory as cwd: the user may deliberately be looking elsewhere.
export function selectedRemotePath(text, cwd) {
  if (typeof text !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  let path = text.trim();
  if (path.length >= 2 && (path[0] === "'" || path[0] === '"') && path.endsWith(path[0])) path = path.slice(1, -1);
  if (!path || path.length > 4096 || /^[a-z]+:\/\//i.test(path)) return null;
  if (path === '~') return '.';
  if (path.startsWith('~/')) return '.' + path.slice(1);
  if (path.startsWith('~')) return null;
  if (!path.startsWith('/') && (!cwd?.startsWith('/') || /[\p{Cc}\p{Cf}]/u.test(cwd))) return null;
  const target = resolveRemotePath(path, cwd);
  return target.length <= 4096 ? target : null;
}

export function pathActions(dir, entries) {
  const paths = entries.length ? entries.map(item => joinRemotePath(dir, item.name)) : [dir];
  const entry = entries[0];
  const folder = !entry || (entries.length === 1 && !entry.broken && (entry.type === 'directory' || entry.targetType === 'directory'));
  const items = [
    { id: 'copy-path', label: t('复制绝对路径') },
    { id: 'insert-path', label: t('插入路径到草稿') },
  ];
  if (folder) items.push({ id: 'cd-path', label: t('在终端进入目录…'), title: t('生成 cd 草稿，按 Enter 后才会执行。') });
  return { items, paths };
}

export function pathDraft(paths, enterDirectory) {
  if (!paths?.length || (enterDirectory && paths.length !== 1) || !paths.every(path => path.startsWith('/'))) throw new TypeError();
  return (enterDirectory ? 'cd ' : '') + paths.map(quotePath).join(' ');
}
