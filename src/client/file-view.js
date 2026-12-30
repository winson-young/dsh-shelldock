import { hostMessage, t } from './i18n.js'
import { findMatches, formatJson } from './file-view-model.js'

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])

function TextView({ R, data, query, setQuery, exact, setExact, searchRef }) {
  const { createElement: h, useState, useMemo, useRef, useLayoutEffect } = R
  const [pretty, setPretty] = useState(null)
  const [notice, setNotice] = useState('')
  const [wrap, setWrap] = useState(true)
  const [index, setIndex] = useState(0)
  const hit = useRef(null)
  const text = pretty ?? data.text
  const matches = useMemo(() => findMatches(text, query, exact), [text, query, exact])
  const current = matches[index]
  const step = delta => { if (matches.length) setIndex(i => (i + delta + matches.length) % matches.length) }
  useLayoutEffect(() => { hit.current?.scrollIntoView({ block: 'center', inline: 'nearest' }) }, [current, wrap])
  function toggleJson() {
    setNotice(''); setIndex(0)
    if (pretty !== null) { setPretty(null); return }
    try { setPretty(formatJson(data.text)) } catch (error) {
      setNotice(error.code === 'JSON_LIMIT' ? t('JSON 层级过深或展开过大，已保留原文。') : t('不是有效的 JSON，已保留原文。'))
    }
  }
  const prompt = data.pages > 1 ? t('搜索当前段') : t('搜索文本')
  return h(R.Fragment, null,
    h('div', { className: 'xd-view-tools' },
      h('input', { className: 'sd-input', ref: searchRef, type: 'search', value: query, placeholder: prompt, 'aria-label': prompt,
        autoComplete: 'off', spellCheck: false, maxLength: 1024, onChange: e => { setQuery(e.target.value); setIndex(0) },
        onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); step(e.shiftKey ? -1 : 1) } } }),
      h('button', { className: 'sd-btn ghost', 'aria-label': t('区分大小写'), title: t('区分大小写'), 'aria-pressed': exact, onClick: () => { setExact(!exact); setIndex(0) } }, 'Aa'),
      h('span', { role: 'status' }, query ? `${current ? index + 1 : 0} / ${matches.length}` : '—'),
      h('button', { className: 'sd-btn ghost', disabled: !current, 'aria-label': t('上一处匹配'), title: t('上一处匹配') + ' (Shift+Enter)', onClick: () => step(-1) }, '↑'),
      h('button', { className: 'sd-btn ghost', disabled: !current, 'aria-label': t('下一处匹配'), title: t('下一处匹配') + ' (Enter)', onClick: () => step(1) }, '↓'),
      h('button', { className: 'sd-btn ghost', 'aria-pressed': wrap, onClick: () => setWrap(!wrap) }, t('自动换行')),
      data.pages === 1 && data.text ? h('button', { className: 'sd-btn ghost', 'aria-pressed': pretty !== null, onClick: toggleJson }, pretty === null ? t('格式化 JSON') : t('显示原文')) : null),
    notice ? h('div', { role: 'alert', className: 'xd-view-note' }, notice) : null,
    !text ? h('div', { className: 'xd-view-state' }, t('空文件')) :
    // Render untrusted markup literally. Highlight just the active hit even on dense logs.
    h('pre', { className: 'xd-view-text', tabIndex: 0, style: { whiteSpace: wrap ? 'pre-wrap' : 'pre' } },
      current ? [text.slice(0, current.start), h('mark', { key: 'hit', ref: hit }, text.slice(current.start, current.end)), text.slice(current.end)] : text))
}

function ImageView({ R, data, path }) {
  const { createElement: h, useState } = R
  const [failed, setFailed] = useState(false)
  const [actual, setActual] = useState(false)
  if (failed || !imageTypes.has(data.mime)) return h('div', { role: 'alert', className: 'xd-view-state' }, t('图片无法解码，请检查文件内容。'))
  return h('div', { className: 'xd-view-image' },
    h('button', { className: actual ? 'actual' : '', onClick: () => setActual(!actual), 'aria-label': actual ? t('适应窗口') : t('按原始尺寸查看') },
      h('img', { src: `data:${data.mime};base64,${data.base64}`, alt: path, draggable: false, onError: () => setFailed(true) })))
}

function Pages({ R, data, go }) {
  const { createElement: h } = R
  const { page, pages } = data
  return h('form', { className: 'xd-view-pages', onSubmit: event => { event.preventDefault(); go(Number(event.currentTarget.elements.segment.value) - 1) } },
    h('button', { className: 'sd-btn ghost', type: 'button', disabled: !page, onClick: () => go(0) }, t('首段')),
    h('button', { className: 'sd-btn ghost', type: 'button', disabled: !page, onClick: () => go(page - 1) }, t('上一段')),
    h('input', { className: 'sd-input', type: 'number', name: 'segment', min: 1, max: pages, required: true, defaultValue: page + 1, 'aria-label': t('输入段号，按回车跳转') }),
    h('span', null, '/ ' + pages),
    h('button', { className: 'sd-btn ghost', type: 'button', disabled: page + 1 === pages, onClick: () => go(page + 1) }, t('下一段')),
    h('button', { className: 'sd-btn ghost', type: 'button', disabled: page + 1 === pages, onClick: () => go(pages - 1) }, t('末段')))
}

export function FileView({ R, api, sessionId, path, sessionName, onClose }) {
  const { createElement: h, useState, useEffect, useRef, useLayoutEffect } = R
  const root = useRef(null)
  const searchRef = useRef(null)
  const [request, setRequest] = useState({ page: 0 })
  const [result, setResult] = useState(null)
  const [query, setQuery] = useState('')
  const [exact, setExact] = useState(false)
  useLayoutEffect(() => {
    const dialog = root.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    api('/files/view', { method: 'POST', signal, body: { sessionId, path, ...request } }).then(
      data => { if (!signal.aborted) setResult({ data }) },
      error => { if (!signal.aborted) setResult({ error }) })
    return () => controller.abort()
  }, [api, sessionId, path, request])
  function load(page, version) {
    setResult(null)
    setRequest({ page, version })
  }
  function keyDown(e) {
    e.stopPropagation()
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && searchRef.current) {
      e.preventDefault(); searchRef.current.focus(); searchRef.current.select()
    }
  }
  const { data, error } = result || {}
  const segmented = data?.pages > 1
  const title = sessionName ? `${sessionName} · ${path}` : path
  return h('dialog', { className: 'xd-view', ref: root, 'aria-label': t('只读查看'), onKeyDown: keyDown, onCancel: e => { e.preventDefault(); onClose() },
    onClick: e => { if (e.target === root.current) onClose() }, onDragOver: e => e.preventDefault(), onDrop: e => e.preventDefault() },
    h('div', { className: 'sd-dialog xd-view-panel' },
      h('header', { className: 'sd-dialog-head' },
        h('strong', null, t('只读查看')), h('bdi', { title }, title),
        h('button', { className: 'sd-iconbtn', 'aria-label': t('关闭查看'), onClick: onClose }, '✕')),
      !result ? h('div', { className: 'xd-view-state', role: 'status' }, t('正在读取…')) :
        error ? h('div', { className: 'xd-view-state', role: 'alert' }, hostMessage(error.rawMessage) || error.message) :
        data.kind === 'image' ? h(ImageView, { R, data, path }) : h(TextView, { R, data, query, setQuery, exact, setExact, searchRef }),
      h('footer', { className: 'sd-dialog-foot' },
        h('div', { className: 'xd-view-meta' },
          data ? h('span', null, data.mime || 'UTF-8', ' · ', segmented ? t('字节 {0}–{1} / {2}', data.start + 1, data.end, data.size) : t('{0} 字节', data.size)) : null,
          h('span', null, segmented ? t('仅搜索本段 · 不监听、不回传') : t('不监听、不回传'))),
        segmented ? h(Pages, { R, data, go: page => load(page, data.version) }) : null,
        result ? h('button', { className: 'sd-btn ghost', onClick: () => load(0) }, t('重新读取')) : null)))
}
