// One request per visible mount. Invalidating its token also protects against
// fetch shims which resolve successfully after abort or a quick tab switch.
export function createPoller(read, publish, invalidCode = 'PROCESS_INVALID_OUTPUT') {
  let active = false, pending, timer
  async function refresh(reset = true) {
    if (!active || pending) return
    clearTimeout(timer)
    const token = pending = new AbortController()
    const began = Date.now()
    publish({ loading: true })
    const timeout = setTimeout(() => {
      if (pending !== token) return
      pending = null
      token.abort()
      publish({ loading: false, stale: true, error: 'MONITOR_TIMEOUT' })
      timer = setTimeout(() => refresh(), 2000)
    }, 15000)
    token.signal.addEventListener('abort', () => clearTimeout(timeout), { once:true })
    let succeeded = false
    try {
      const data = await read(token.signal, reset)
      if (token.signal.aborted) return
      if (!Array.isArray(data?.entries) || !Number.isFinite(Date.parse(data.sampledAt))) throw Object.assign(new Error(), { code: invalidCode })
      publish({ data, stale: false, loading: false, error: null })
      succeeded = true
    } catch (error) {
      if (!token.signal.aborted) publish({ stale: true, loading: false, error: error?.code || 'FAILED' })
    } finally {
      clearTimeout(timeout)
      if (token === pending) {
        pending = null
        timer = setTimeout(() => refresh(!succeeded), Math.max(500, 2000 - (Date.now() - began)))
      }
    }
  }
  function visible(next) {
    if (next === active) return
    active = next
    if (active) return refresh()
    clearTimeout(timer)
    pending?.abort()
    pending = null
  }
  return { refresh, visible }
}

export function watch(root, poll, onPause) {
  let exposed = !globalThis.IntersectionObserver
  const sync = () => {
    const visible = exposed && !document.hidden
    if (!visible) onPause()
    poll.visible(visible)
  }
  const observer = globalThis.IntersectionObserver && new IntersectionObserver(entries => {
    exposed = entries.at(-1).isIntersecting
    sync()
  })
  observer?.observe(root)
  document.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    document.removeEventListener('visibilitychange', sync)
    observer?.disconnect()
    poll.visible(false)
  }
}

export function RowMenu({ h, R, menu, close, children }) {
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const panel = ref.current
    panel.showPopover?.()
    panel.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - panel.offsetWidth)) + "px"
    panel.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - panel.offsetHeight)) + "px"
    panel.querySelector('button:not(:disabled)')?.focus()
    function dismiss(e) { if (!panel.contains(e.target)) close() }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [menu])
  return h('div', { ref, className:'xd-proc-menu', role:'menu', popover:'manual',
    onKeyDown:e => { if (e.key === 'Escape') { e.stopPropagation(); close(); menu.trigger.focus() } },
    onBlur:e => { if (!e.currentTarget.contains(e.relatedTarget)) close() } },
    children)
}
