import { t, hostMessage, getLanguage } from './i18n.js'

let lastSource = 'auto'
const types = { auto:'自动识别', xshell:'Xshell', finalshell:'FinalShell', openssh:'OpenSSH', table:'CSV / TSV / TXT', json:'JSON' }
const matches = { xshell:/\.(?:xsh|xts)$/i, finalshell:/(?:_connect_config|^folder)\.json$/i, openssh:/^(?:config|.+\.conf)$/i, table:/\.(?:tsv|csv|txt)$/i, json:/\.json$/i }
const PAGE = 100
export function templateText(language) {
  const header = language === 'en' ? 'Name,Host,Port,Username,Folder,Notes' : '名称,主机,端口,用户名,文件夹,备注'
  return '\uFEFF' + header + '\r\nDemo,example.org,22,ops,Lab/SSH,Example\r\n'
}
function downloadTemplate() {
  const url = URL.createObjectURL(new Blob([templateText(getLanguage())], {type:'text/csv;charset=utf-8'}))
  const anchor = document.createElement('a')
  anchor.download = 'servers.csv'; anchor.href = url; anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
function encode(bytes) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(text)
}
function detect(name) { return Object.keys(matches).find(id => matches[id].test(name)) }
export function ImportDialog({ R, api, actionIcon, errorText, onClose, onImported }) {
  const {createElement:h, useState, useEffect, useRef} = R
  const [source, setSource] = useState(lastSource)
  const [fallback, setFallback] = useState('')
  const [savePasswords, setSave] = useState(false)
  const [page, setPage] = useState(0)
  const [phase, setPhase] = useState('pick'); const [request, setRequest] = useState(null); const [preview, setPreview] = useState(null); const [selected, setSelected] = useState(() => new Set());
  const [fileName, setFileName] = useState(''); const [fileSize, setFileSize] = useState(0); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [errorCode, setErrorCode] = useState(''); const [result, setResult] = useState(null);
  const ref = useRef(null); const alive = useRef(true); const labels = { skipped:t('已跳过'), ready:t('可导入'), existing:t('已存在'), duplicate:t('文件内重复'), invalid:t('不可导入') };
  useEffect(() => { alive.current = true; const prior = document.activeElement; return () => { alive.current = false; try { prior?.focus?.(); } catch {} }; }, []);
  useEffect(() => { const timer = setTimeout(() => { const target = ref.current?.querySelector('[data-autofocus]') || ref.current?.querySelector('input:not(:disabled), button.primary'); target?.focus?.(); }, 0); return () => clearTimeout(timer); }, [phase]);
  async function showPreview(nextRequest) {
    setBusy(true); setError(''); setErrorCode('');
    try { const data = await api('/imports/preview', { method:'POST', body:nextRequest }); if (!alive.current) return; setPage(0); setSave(false); setRequest(nextRequest); setPreview(data); setSelected(new Set(data.rows.filter(row => row.status === 'ready').map(row => row.index))); setPhase('preview'); }
    catch (failure) { if (alive.current) { setError(failure.message ? failure : '无法读取该文件'); setErrorCode(failure.code || '') } }
    finally { if (alive.current) setBusy(false) }
  }
  async function chooseFile(event) {
    const input = event.target, directory = input.hasAttribute('webkitdirectory')
    const items = Array.from(input.files || [])
    input.value = ''
    if (!items.length || busy) return
    setError(''); setErrorCode('')
    const kind = source === 'auto' ? detect(items[0].name) : source
    if (!kind || !directory && items.some(file => kind === 'openssh' ? /\.(?:pem|key|ppk|pub)$/i.test(file.name) : !matches[kind].test(file.name))) {
      setError('请选择同一来源的连接配置文件；Excel 和 ODS 请另存为 CSV。'); return
    }
    // Never upload a whole .ssh tree. Directory mode allowlists only supported metadata files.
    const list = directory ? items.filter(file => matches[kind].test(file.name)) : items
    if (!list.length) { setError('没有找到对应的连接配置，请核对来源和所选文件'); return }
    const size = list.reduce((n, file) => n + file.size, 0)
    if (size > 10 * 1024 * 1024 || list.length > 10000) { setError('最多 10000 个文件，合计不能超过 10 MiB。'); return }
    setBusy(true)
    try {
      const files = []
      for (const file of list) {
        if (!alive.current) return
        const path = directory ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name
        files.push({ path, base64:encode(new Uint8Array(await file.arrayBuffer())) })
      }
      const entry = kind === 'openssh' ? files.find(file => file.path === 'config')?.path || files[0].path : undefined
      setFileSize(size); setFileName(list.length === 1 ? list[0].name : t('{0} 个文件', list.length))
      await showPreview({ source:kind, files, entry, defaultUsername:fallback.trim() })
    } catch { setError('浏览器无法读取此文件；未导入。'); setBusy(false) }
  }
  function toggle(index) { if (busy) return; setSelected(current => { const next = new Set(current); if (next.has(index)) next.delete(index); else next.add(index); return next }) }
  const readyRows = preview ? preview.rows.filter(row => row.status === 'ready') : []; const allSelected = readyRows.length > 0 && readyRows.every(row => selected.has(row.index));
  async function commit() {
    if (!request || !preview || !selected.size || busy) return; setBusy(true); setError(''); setErrorCode('');
    try { const data = await api('/imports/commit', { method:'POST', body:{ ...request, token:preview.token, savePasswords, selected:[...selected].sort((a, b) => a - b) } }); if (!alive.current) return; setRequest(null); setPage(0); setResult(data.result); setPhase('done'); onImported?.(data.result); }
    catch (failure) { if (alive.current) { setError(failure.message ? failure : '导入失败，未写入任何新连接'); setErrorCode(failure.code || '') } }
    finally { if (alive.current) setBusy(false) }
  }
  function keyDown(event) { if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() } else if (event.key === 'Tab') { const nodes = [...(ref.current?.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled)') || [])]; if (!nodes.length) return; const first = nodes[0], last = nodes[nodes.length - 1]; if (event.shiftKey && (document.activeElement === first || !ref.current?.contains(document.activeElement))) { event.preventDefault(); last.focus() } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() } } }
  const rowReason = row => {
    if (row.error) return hostMessage(row.error)
    const notes = [row.needsKey ? t('待选私钥') : t('密码认证') + (row.hasPassword ? ' ••••••' : '')]
    if (row.privateKeyPath) notes.push(t('私钥文件：') + row.privateKeyPath)
    if (row.execEnabled === false) notes.push(t('监控及执行通道已关闭'))
    if (row.jumpAlias) notes.push((row.jumpId || selected.has(row.jumpIndex) ? t('跳板：') : t('跳板未选中、无法唯一匹配或成环，改为直连：')) + row.jumpAlias)
    if (row.newFolderNames?.length) notes.push(t('将新建文件夹：') + row.newFolderNames.join(' / '))
    if (row.warnings) notes.push(...row.warnings.map(hostMessage))
    if (row.note) notes.push(row.note)
    return notes.join(' · ')
  }
  const done = phase === 'done'
  const report = done ? preview.rows.filter(row => !selected.has(row.index)) : preview?.rows || []
  const pages = Math.ceil(report.length / PAGE)
  const paged = report.slice(page * PAGE, (page + 1) * PAGE)
  const passwordCount = readyRows.filter(row => row.hasPassword && selected.has(row.index)).length
  const pager = pages > 1 && h('div', { className:'sd-import-summary' },
    h('button', {className:'sd-btn ghost', disabled:!page, onClick:() => setPage(page - 1)}, t('上一页')),
    (page + 1) + ' / ' + pages, h('button', {className:'sd-btn ghost', disabled:page + 1 >= pages, onClick:() => setPage(page + 1)}, t('下一页')))
  const previewTable = report.length ? h('div', { key:page, className:'sd-import-tablewrap' },
    h('table', { className:'sd-import-table', 'aria-label':t('导入预览列表') },
      h('thead', null, h('tr', { key:'head' },
        !done && h('th', { key:'all', scope:'col' }, h('input', { type:'checkbox', 'aria-label':t('选择全部可导入连接'), checked:allSelected, disabled:!readyRows.length || busy, onChange:() => setSelected(allSelected ? new Set() : new Set(readyRows.map(row => row.index))) })),
        h('th', { key:'line', scope:'col' }, t('来源 / 行')), h('th', { key:'status', scope:'col' }, t('状态')), h('th', { key:'name', scope:'col' }, t('名称')), h('th', { key:'address', scope:'col' }, t('地址:端口')), h('th', { key:'username', scope:'col' }, t('用户名')), h('th', { key:'folder', scope:'col' }, t('文件夹 / 说明'))
      )),
      h('tbody', null, paged.map(row => h('tr', { key:row.index, 'data-status':row.status,
        onDoubleClick:event => { if (!done && row.status === 'ready' && event.target.tagName !== 'INPUT') toggle(row.index) } },
        !done && h('td', { key:'choose' }, row.status === 'ready' ? h('input', { type:'checkbox', 'aria-label':t('选择第 ') + row.line + t(' 行 ') + (row.name || ''), checked:selected.has(row.index), disabled:busy, onKeyDown:event => { if (event.key === 'Enter') { event.preventDefault(); toggle(row.index) } }, onChange:() => toggle(row.index) }) : h('span', { 'aria-hidden':true, style:{opacity:.4} }, '—')),
        h('td', { key:'line' }, row.source + ':' + row.line),
        h('td', { key:'status' }, h('span', { className:'sd-import-status ' + row.status }, done && row.status === 'ready' ? t('未勾选') : labels[row.status] || row.status)),
        h('td', { key:'name' }, row.name || '—'),
        h('td', { key:'address', style:{fontFamily:'ui-monospace,Consolas,monospace',overflowWrap:'anywhere'} }, row.address ? (row.address.includes(':') ? '[' + row.address + ']' : row.address) + ':' + row.port : '—'),
        h('td', { key:'username' }, row.username || '—'),
        h('td', { key:'folder' }, row.folderPath ? h('div', { key:'path' }, row.folderPath) : null, h('div', { key:'why', className:row.error ? 'sd-import-reason invalid' : 'sd-import-reason' }, row.status === 'ready' ? rowReason(row) : hostMessage(row.error) || rowReason(row)))
      )))
    )
  ) : null;
  return h('div', { className:'sd-overlay2', onMouseDown:event => { if (event.target === event.currentTarget && !busy) onClose() } }, h('div', { className:'sd-dialog sd-import-dialog', role:'dialog', 'aria-modal':'true', 'aria-labelledby':'sd-import-title', 'aria-describedby':'sd-import-desc', tabIndex:-1, ref, onKeyDown:keyDown },
    h('header', { className:'sd-dialog-head' }, h('div', null, h('span', { id:'sd-import-title' }, t('导入连接')), h('div', { id:'sd-import-desc', style:{fontSize:'11px',fontWeight:400,color:'var(--sd-muted)',marginTop:'2px'} }, t('先预览、再选择；只添加新条目，不覆盖已有连接'))), h('button', { type:'button', className:'sd-iconbtn', onClick:() => { if (!busy) onClose() }, disabled:busy, 'aria-label':t('关闭导入连接') }, actionIcon('close'))),
    h('div', { className:'sd-dialog-body' },
      phase === 'pick' ? h('div', { className:'sd-import-pick' },
        h('div', {className:'sd-import-inputs'},
          h('label', {className:'sd-field'}, t('导入来源'), h('select', {className:'sd-select', value:source, disabled:busy, onChange:e => { lastSource = e.target.value; setSource(lastSource); setError('') }},
            Object.entries(types).map(([id, label]) => h('option', {key:id, value:id}, t(label))))),
          h('label', {className:'sd-field'}, t('默认用户名（仅补空缺）'), h('input', {className:'sd-input', maxLength:128, autoComplete:'off', disabled:busy, value:fallback, onChange:e => setFallback(e.target.value)}))),
        h('div', {className:'sd-import-inputs'},
          h('label', {className:'sd-import-file'}, t('连接数据文件'), h('input', {type:'file', multiple:true, onChange:chooseFile, disabled:busy, 'data-autofocus':true})),
          ['finalshell','xshell','openssh'].includes(source) && h('label', {className:'sd-import-file'}, t('选择文件夹（保留层级）'), h('input', {type:'file', webkitdirectory:'', multiple:true, onChange:chooseFile, disabled:busy}))),
        h('div', {className:'sd-import-notes'},
          h('p', null, t('可多选同一来源的文件，合计 10 MiB，最多 10000 条。取消不写入。选中的配置将发给 ShellDock 宿主解析，请勿选择密钥文件。')),
          (source === 'xshell' || source === 'auto') && h('p', null, t('Xshell：选择 .xsh、未加密的 .xts 或切换到 Xshell 选择 Sessions 文件夹。')),
          (source === 'finalshell' || source === 'auto') && h('p', null, t('FinalShell：选择 *_connect_config.json 或切换到 FinalShell 选择 conn 文件夹。')),
          (source === 'openssh' || source === 'auto') && h('p', null, t('OpenSSH：选择 config，或指定 OpenSSH 后选择其他文件或文件夹。文件夹只读 config 和 .conf，Include 仅匹配所选文件，不执行命令。')),
          (source === 'table' || source === 'auto') && h('p', null, t('CSV / TSV / TXT 需含主机列，支持 UTF-8、UTF-16 和 GBK；仅在预览中主动勾选才保存表格密码。')),
          h('p', null, t('第三方客户端密码、私钥、代理与转发不会迁移。私钥路径仅供核对，导入后请重新选择。地址、端口、用户名相同或同级同名的连接不会覆盖。'))),
        h('div', {className:'sd-modal-actions'},
          source === 'openssh' && h('button', {className:'sd-btn ghost', disabled:busy, onClick:() => { setFileName('~/.ssh/config'); setFileSize(0); void showPreview({source, defaultConfig:true, defaultUsername:fallback.trim()}) }}, t('读取宿主默认 SSH 配置')),
          h('button', {className:'sd-btn ghost', disabled:busy, onClick:downloadTemplate}, t('保存 CSV 模板'))),
        error ? h('div', { className:'sd-banner error', role:'alert' }, errorText(error)) : null
      ) : phase === 'preview' && preview ? h('div', null,
        h('div', { className:'sd-import-summary', role:'status' }, h('strong', null, fileName), h('span', null, (fileSize ? (fileSize / 1024).toFixed(1) + ' KiB · ' : '') + String(preview.format || '').toUpperCase()), h('span', null, t('共 ') + preview.counts.total + t(' 条 · 可导入 ') + preview.counts.ready + t(' · 已存在 ') + preview.counts.existing + t(' · 文件内重复 ') + preview.counts.duplicate + t(' · 不可导入 ') + preview.counts.invalid + t(' · 跳过 {0}', preview.counts.skipped || 0)), h('span', null, t('将新建文件夹 ') + preview.counts.newFolders + t(' 个（仅确认后）'))),
        preview.warnings?.length ? h('ul', { className:'sd-import-warnings' }, preview.warnings.map((text, i) => h('li', { key:i }, hostMessage(text)))) : null,
        error ? h('div', { className:'sd-banner error', role:'alert', style:{marginBottom:'8px'} }, errorText(error), errorCode === 'IMPORT_SELECTION_STALE' ? h('div', { style:{marginTop:'8px'} }, h('button', { type:'button', className:'sd-btn ghost', disabled:busy, onClick:() => showPreview(request) }, t('重新预览此文件'))) : null) : null,
        passwordCount > 0 && h('label', {className:'sd-import-summary'}, h('input', {type:'checkbox', checked:savePasswords, disabled:busy, onChange:e => setSave(e.target.checked)}), t('将勾选行中的 {0} 个表格密码保存到 DSH 安全凭据服务（默认丢弃）', passwordCount)),
        previewTable, pager
      ) : done && result ? h('div', {className:'sd-import-done',role:'status'},
        h('h3', {style:{marginTop:0}}, t('已导入 ') + result.importedCount + t(' 条连接')),
        h('p', null, t('新建文件夹 {0} 个 · 跳过 {1} 条 · 失败 {2} 条 · 待选私钥 {3} 条', result.createdFolders.length, result.counts.skipped - result.counts.failed, result.counts.failed, result.counts.needsKey)),
        h('p', null, result.credentialsImported ? t('已保存 {0} 个表格密码。', result.counts.credentials) : t('密码与私钥未导入。')),
        result.createdFolders.length > 0 && h('p', null, t('新建：') + result.createdFolders.slice(0, 20).map(f => f.name).join(t('、')) + (result.createdFolders.length > 20 ? '…' : '')),
        report.length > 0 && h('h4', null, t('未导入 ') + report.length + t(' 条')), previewTable, pager) : null
    ),
    h('footer', { className:'sd-dialog-foot' }, h('span', { style:{marginRight:'auto',fontSize:'11px',color:'var(--sd-muted)'} }, phase === 'preview' ? t('已选择 {0} 条；不导入未勾选行', selected.size) : phase === 'done' ? t('导入完成 · 没有覆盖现有记录') : 'SSH · CSV · JSON'),
      phase === 'pick' ? h('button', { type:'button', className:'sd-btn ghost', onClick:onClose, disabled:busy }, busy ? t('读取并分析中…') : t('取消')) : null,
      phase === 'preview' ? h('button', { type:'button', className:'sd-btn ghost', disabled:busy, onClick:() => { setPhase('pick'); setRequest(null); setSave(false); setPreview(null); setError(''); setErrorCode(''); setSelected(new Set()) } }, t('换一个文件')) : null,
      phase === 'preview' ? h('button', { type:'button', className:'sd-btn ghost', onClick:onClose, disabled:busy }, t('取消')) : null,
      phase === 'preview' ? h('button', { type:'button', className:'sd-btn primary', disabled:busy || !selected.size, onClick:commit }, busy ? t('正在写入…') : t('导入 ') + selected.size + t(' 条连接')) : null,
      phase === 'done' ? h('button', { type:'button', className:'sd-btn primary', onClick:onClose, 'data-autofocus':true }, t('完成')) : null
    )
  ))
}
