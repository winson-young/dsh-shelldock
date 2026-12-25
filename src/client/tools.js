/** ShellDock remote tool pages: files, transfers, tunnels, processes, network, commands. Plain React.createElement so the harness bundle stays dependency-free. */

export function formatBytes(n) {
  const value = Number(n); if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return value + ' B';
  const units = ['KB', 'MB', 'GB', 'TB']; let v = value / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i];
}
export function formatRate(bps) { return formatBytes(bps); }
export function joinRemote(dir, name) {
  if (!name) return dir;
  if (dir === '/' ) return '/' + name;
  if (dir === '') return name;
  return dir.replace(/[\\/]+$/, '') + '/' + name;
}
export function parentRemote(dir) {
  if (!dir || dir === '/' || dir === '.') return '';
  const trimmed = dir.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx <= 0) return trimmed.startsWith('/') ? '/' : '';
  if (/^[A-Za-z]:[\\/]/.test(trimmed) && idx === 2) return trimmed.slice(0, 3);
  return trimmed.slice(0, idx);
}
export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer); const chunk = 0x8000; let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function errorText(error) { return (error && error.message) || String(error); }

function FilesTool({ h, R, api, sessionId, settings, notify, confirmed }) {
  const [path, setPath] = R.useState('');
  const [inputPath, setInputPath] = R.useState('');
  const [data, setData] = R.useState(null);
  const [loading, setLoading] = R.useState(false);
  const [error, setError] = R.useState('');
  const [selected, setSelected] = R.useState(null);
  const [busy, setBusy] = R.useState('');
  const fileRef = R.useRef(null);
  const load = R.useCallback(async target => {
    if (!sessionId) return; setLoading(true); setError('');
    try { const query = '/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(target || ''); const res = await api(query); setData(res); setInputPath(res.path || ''); setSelected(null); }
    catch (err) { setError(errorText(err)); }
    finally { setLoading(false); }
  }, [api, sessionId]);
  R.useEffect(() => { setPath(''); setData(null); if (sessionId) load(''); }, [sessionId, load]);
  R.useEffect(() => { setPath(''); }, [sessionId]);
  const navigate = target => { setPath(target || ''); load(target || ''); };
  const uploadFiles = async fileList => {
    const files = Array.from(fileList || []); if (!files.length || !data) return;
    setBusy('upload'); let queued = 0;
    try {
      for (const file of files) {
        const existing = (data.entries || []).find(entry => entry.name === file.name && entry.type !== 'directory');
        if (existing && settings['transfer.confirmOverwrite'] && !(confirmed && confirmed('覆盖远端文件？', '远端目录已存在同名文件「' + file.name + '」。覆盖后旧内容将被替换；取消则跳过此文件。'))) continue;
        const buffer = await file.arrayBuffer();
        await api('/transfers/upload', { method: 'POST', body: { sessionId, name: file.name, remoteDir: data.path || '.', dataBase64: arrayBufferToBase64(buffer) } });
        queued += 1;
      }
      if (queued) { notify('已加入传输队列：' + queued + ' 个上传任务。可在传输页查看进度。', ''); setTimeout(() => { if (sessionId) load(path); }, 1500); }
    } catch (err) { notify('上传未加入队列：' + errorText(err), 'error'); }
    finally { setBusy(''); if (fileRef.current) fileRef.current.value = ''; }
  };
  const downloadSelected = async () => {
    const entry = selected; if (!entry || entry.type === 'directory' || !data) return;
    setBusy('download');
    try { await api('/transfers/download', { method: 'POST', body: { sessionId, remotePath: joinRemote(data.path || '.', entry.name), name: entry.name } }); notify('已加入下载队列：' + entry.name + '。完成后在传输页保存到本机。', ''); }
    catch (err) { notify('下载未加入队列：' + errorText(err), 'error'); }
    finally { setBusy(''); }
  };
  const entries = (data && data.entries) || [];
  return h('div', { className: 'xd-tool xd-files' },
    h('div', { className: 'xd-toolbar' },
      h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => navigate(parentRemote(data && data.path || '')), disabled: !data || loading || !data.parent, title: '返回上级目录' }, '上一级'),
      h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => load(data && data.path || ''), disabled: loading }, loading ? '载入中…' : '刷新'),
      h('form', { className: 'xd-pathform', onSubmit: event => { event.preventDefault(); navigate(inputPath); } }, h('input', { className: 'sd-input xd-path-input', 'aria-label': '远端目录路径', value: inputPath, placeholder: '远端目录，例如 /home/user', onChange: event => setInputPath(event.target.value), spellCheck: false }), h('button', { type: 'submit', className: 'sd-btn ghost', disabled: loading }, '转到')),
      h('input', { ref: fileRef, type: 'file', multiple: true, className: 'xd-file-input', 'aria-label': '选择要上传的本机文件', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('button', { type: 'button', className: 'sd-btn', onClick: () => fileRef.current && fileRef.current.click(), disabled: busy === 'upload' || loading }, busy === 'upload' ? '读取文件…' : '上传文件…'),
      h('button', { type: 'button', className: 'sd-btn primary', onClick: downloadSelected, disabled: !selected || selected.type === 'directory' || busy === 'download' }, '下载所选')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '远端文件读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table xd-files-table', 'aria-label': '远端目录内容' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, '名称'), h('th', { scope: 'col' }, '大小'), h('th', { scope: 'col' }, '修改时间'))),
      h('tbody', null,
        entries.length === 0 ? h('tr', null, h('td', { colSpan: 3, className: 'xd-dim' }, loading ? '正在读取远端目录…' : '空目录或尚未连接。')) : entries.map(entry => h('tr', { key: entry.name, className: selected && selected.name === entry.name ? 'xd-selected' : '', 'aria-selected': Boolean(selected && selected.name === entry.name), onClick: () => setSelected(entry), onDoubleClick: () => { if (entry.type === 'directory') navigate(joinRemote(data.path || '.', entry.name)); else { setSelected(entry); } } },
          h('td', null, h('button', { type: 'button', className: 'xd-filename', onClick: event => { event.stopPropagation(); if (entry.type === 'directory') navigate(joinRemote(data.path || '.', entry.name)); else setSelected(entry); }, title: entry.name }, entry.type === 'directory' ? '📁 ' : '📄 ', entry.name, entry.linkTarget ? ' → ' + entry.linkTarget : '')),
          h('td', null, entry.type === 'directory' ? '—' : formatBytes(entry.size)),
          h('td', null, entry.mtime ? new Date(entry.mtime).toLocaleString() : '—')))))),
    h('div', { className: 'xd-hint' }, '当前目录：' + ((data && data.path) || '—') + ' · 共 ' + entries.length + ' 项。上传/下载通过下方传输队列执行，不阻塞终端。'));
}

function stateLabel(state) { return state === 'queued' ? '排队中' : state === 'running' ? '传输中' : state === 'done' ? '已完成' : state === 'failed' ? '失败' : state === 'cancelled' ? '已取消' : String(state || '等待'); }
export function normalizeTransfer(raw) {
  const t = raw || {}; const direction = t.direction || t.kind || (t.remotePath && !t.remoteDir ? 'download' : 'upload');
  const total = Number(t.totalBytes ?? t.size ?? t.bytesTotal ?? t.total ?? 0) || 0;
  const transferred = Number(t.transferredBytes ?? t.bytesTransferred ?? t.loaded ?? t.transferred ?? (t.progress && t.progress.transferred) ?? 0) || 0;
  const state = t.state || t.status || 'queued';
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round(transferred * 100 / total))) : (state === 'done' ? 100 : 0);
  return { id: t.id || t.transferId, name: t.name || t.filename || (t.remotePath ? String(t.remotePath).split('/').pop() : '未命名'), direction, state, total, transferred, percent, error: (t.error && typeof t.error === 'object' ? (t.error.code ? t.error.code + ' · ' : '') + (t.error.message || '') : t.error) || t.errorMessage || '', sessionId: t.sessionId, remotePath: t.remotePath, raw: t };
}
function TransfersTool({ h, R, api, sessionId }) {
  const [items, setItems] = R.useState([]); const [error, setError] = R.useState('');
  const load = R.useCallback(async () => { try { const res = await api('/transfers/list'); setItems((res.transfers || []).map(normalizeTransfer)); setError(''); } catch (err) { setError(errorText(err)); } }, [api]);
  R.useEffect(() => { let alive = true; let timer = null; const tick = async () => { await load(); if (alive) timer = setTimeout(tick, 800); }; tick(); return () => { alive = false; clearTimeout(timer); }; }, [load]);
  const cancel = async id => { try { await api('/transfers/cancel', { method: 'POST', body: { id } }); await load(); } catch (err) { setError(errorText(err)); } };
  const retry = async id => { try { await api('/transfers/retry', { method: 'POST', body: { id } }); await load(); } catch (err) { setError(errorText(err)); } };
  return h('div', { className: 'xd-tool xd-transfers' },
    h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, '排队与活动任务 ' + items.filter(t => ['queued', 'running'].includes(t.state)).length + ' 个，共 ' + items.length + ' 个；并发数由选项中心“并发传输数”实时控制。'), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load }, '刷新')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '传输队列读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '传输队列' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, '方向'), h('th', { scope: 'col' }, '文件'), h('th', { scope: 'col' }, '状态'), h('th', { scope: 'col' }, '进度'), h('th', { scope: 'col' }, '操作'))),
      h('tbody', null, items.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, '暂无传输任务。可在“文件”页选择远端文件下载，或上传本机文件。')) : items.map(t => h('tr', { key: t.id },
        h('td', null, t.direction === 'download' ? '↓ 下载' : '↑ 上传'), h('td', { className: 'xd-name' }, t.name), h('td', null, stateLabel(t.state), t.error ? h('div', { className: 'xd-error-inline', role: 'status' }, t.error) : null),
        h('td', null, h('progress', { max: 100, value: t.percent, 'aria-label': t.name + ' 传输进度', style: { width: '90px', verticalAlign: 'middle' } }), ' ' + t.percent + '%', t.total ? h('div', { className: 'xd-dim' }, formatBytes(t.transferred) + ' / ' + formatBytes(t.total)) : null),
        h('td', null, ['queued', 'running'].includes(t.state) ? h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => cancel(t.id) }, '取消') : null, t.state === 'done' && t.direction === 'download' ? h('a', { className: 'sd-btn ghost', href: '/shelldock/api/transfers/download?id=' + encodeURIComponent(t.id), download: t.name }, '保存到本机') : null, t.state === 'failed' || t.state === 'cancelled' ? h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => retry(t.id) }, '重试') : null)))))));
}

function TunnelsTool({ h }) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'note' }, h('strong', null, '端口转发 · 能力边界'), h('p', null, '隧道页保留在六页工具中，查看入口始终可用。本地端口转发、远程转发、动态代理及其生命周期管理属于后续阶段范围，当前版本不建立任何转发规则，也不展示虚假隧道。'), h('p', { className: 'xd-dim' }, '现有 SSH 会话的终端、文件、传输、监控与进程网络视图不受影响。'));
}

function ProcessesTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/processes?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorText(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-processes' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, entries.length + ' 个远端进程' + (at ? ' · 采样于 ' + new Date(at).toLocaleTimeString() : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? '采样中…' : '刷新进程快照')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '进程快照读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '远端进程快照' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'PID'), h('th', { scope: 'col' }, '用户'), h('th', { scope: 'col' }, 'CPU%'), h('th', { scope: 'col' }, '内存%'), h('th', { scope: 'col' }, '命令'))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? '正在读取远端进程…' : '暂无进程数据；已连接后可刷新。')) : entries.map(p => h('tr', { key: String(p.pid) + String(p.command || '') }, h('td', null, String(p.pid)), h('td', null, p.user || '—'), h('td', null, p.cpu === undefined ? '—' : Number(p.cpu).toFixed(1)), h('td', null, p.mem === undefined ? '—' : Number(p.mem).toFixed(1)), h('td', { className: 'xd-name' }, p.command || p.name || '')))))));
}

function NetworkTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/network?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorText(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-network' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, entries.length + ' 条远端网络连接摘要' + (at ? ' · 采样于 ' + new Date(at).toLocaleTimeString() : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? '采样中…' : '刷新网络连接')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '网络连接读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '远端网络连接' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, '协议'), h('th', { scope: 'col' }, '本地地址'), h('th', { scope: 'col' }, '远端地址'), h('th', { scope: 'col' }, '状态'), h('th', { scope: 'col' }, '进程'))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? '正在读取远端网络连接…' : entries.length ? '' : '暂无连接摘要；已连接后可刷新。')) : entries.map((c, i) => h('tr', { key: String(i) }, h('td', null, c.proto || '—'), h('td', { className: 'xd-name' }, c.local || '—'), h('td', { className: 'xd-name' }, c.remote || '—'), h('td', null, c.state || '—'), h('td', null, c.process || '—')))))));
}

const DEFAULT_COMMANDS = [
  { name: '系统信息', command: 'uname -a' },
  { name: '磁盘使用', command: 'df -h' },
  { name: '内存概览', command: 'free -m' },
  { name: '当前用户', command: 'whoami' },
];
const COMMANDS_KEY = 'shelldock.quickCommands.v1';
function loadCommands() { try { const raw = JSON.parse(window.localStorage.getItem(COMMANDS_KEY) || 'null'); if (Array.isArray(raw)) return raw.filter(x => x && typeof x.name === 'string' && typeof x.command === 'string').slice(0, 50); } catch {} return DEFAULT_COMMANDS.map(x => ({ ...x })); }
function CommandsTool({ h, R, api, sessionId }) {
  const [commands, setCommands] = R.useState(loadCommands); const [name, setName] = R.useState(''); const [command, setCommand] = R.useState(''); const [result, setResult] = R.useState(null); const [busy, setBusy] = R.useState(''); const [error, setError] = R.useState('');
  const persist = next => { setCommands(next); try { window.localStorage.setItem(COMMANDS_KEY, JSON.stringify(next)); } catch {} };
  const add = event => { event.preventDefault(); const n = name.trim(), c = command.trim(); if (!n || !c) return; persist([...commands, { name: n, command: c }]); setName(''); setCommand(''); };
  const run = async cmd => { if (!sessionId) return; setBusy(cmd.command); setError(''); try { const res = await api('/commands/run', { method: 'POST', body: { sessionId, command: cmd.command } }); setResult({ ...res, label: cmd.name, command: cmd.command }); } catch (err) { setError(errorText(err)); } finally { setBusy(''); } };
  return h('div', { className: 'xd-tool xd-commands' },
    h('div', { className: 'xd-quicklist', role: 'list', 'aria-label': '快捷命令' }, commands.map((cmd, index) => h('div', { key: index, className: 'xd-quickrow', role: 'listitem' }, h('button', { type: 'button', className: 'sd-btn', disabled: !sessionId || Boolean(busy), onClick: () => run(cmd), title: cmd.command }, busy === cmd.command ? '执行中…' : '运行 ' + cmd.name), h('code', { className: 'xd-quickcmd' }, cmd.command), h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': '删除快捷命令 ' + cmd.name, onClick: () => persist(commands.filter((_, i) => i !== index)) }, '×')))),
    h('form', { className: 'xd-quickadd', onSubmit: add }, h('input', { className: 'sd-input', 'aria-label': '快捷命令名称', placeholder: '名称', value: name, onChange: event => setName(event.target.value), maxLength: 40 }), h('input', { className: 'sd-input xd-quickadd-cmd', 'aria-label': '快捷命令内容', placeholder: '要执行的命令，例如 uptime', value: command, onChange: event => setCommand(event.target.value), maxLength: 2000, spellCheck: false }), h('button', { type: 'submit', className: 'sd-btn ghost', disabled: !name.trim() || !command.trim() }, '添加快捷命令')),
    h('div', { className: 'xd-hint' }, '快捷命令通过当前 SSH 会话执行并返回退出码与标准输出；完整交互式操作请使用右上终端。'),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '命令执行失败：' + error) : null,
    result ? h('div', { className: 'xd-result' }, h('div', { className: 'xd-result-head' }, h('strong', null, result.label || ''), h('code', null, result.command || ''), h('span', { className: 'sd-pill' }, '退出码 ' + (result.code === null || result.code === undefined ? '—' : result.code))), h('pre', { className: 'xd-output', tabIndex: 0, 'aria-label': '命令输出' }, (result.stdout || '') + (result.stderr ? (result.stdout ? '\n' : '') + '[stderr]\n' + result.stderr : '') || '（无输出）')) : null);
}

export function execDisabledNotice(h, label) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'status' },
    h('strong', null, label + '已停用 · 此主机的 exec 通道已关闭'),
    h('p', null, '如需使用，请在连接编辑器中启用“exec 通道（服务器监控）”并重新连接。终端和 SFTP 仍可使用。'));
}

export function ToolsPane(props) {
  const { h, tool, activeSession } = props; const sid = activeSession && activeSession.sessionId; const connected = activeSession && activeSession.status === 'connected';
  if (tool.id === 'transfers') return h(TransfersTool, props);
  if (tool.id === 'tunnels') return h(TunnelsTool, props);
  if (!connected || !sid) return h('div', { className: 'xd-tool xd-placeholder', role: 'status' }, h('strong', null, tool.label + ' · 等待已连接的 SSH 会话'), h('p', null, tool.hint + '。建立连接后此页自动载入当前会话的数据；尚未连接时不会展示模拟内容。'));
  if (tool.id === 'files') return h(FilesTool, { ...props, sessionId: sid });
  if (activeSession.execEnabled !== true && ['processes', 'network', 'commands'].includes(tool.id)) {
    return execDisabledNotice(h, tool.label);
  }
  const bound = { ...props, key: sid, sessionId: sid };
  if (tool.id === 'processes') return h(ProcessesTool, bound);
  if (tool.id === 'network') return h(NetworkTool, bound);
  if (tool.id === 'commands') return h(CommandsTool, bound);
  return h('div', { className: 'xd-tool xd-placeholder' }, tool.label + ' · 此工具页暂无内容。');
}
