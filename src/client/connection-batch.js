import { t } from './i18n.js'

const retryCodes = new Set(['PASSWORD_REQUIRED', 'PASSPHRASE_REQUIRED', 'PASSPHRASE_INVALID'])
const phases = { queued:'等待连接', connecting:'连接中', waiting:'等待核对', connected:'已连接', failed:'失败', skipped:'已跳过' }

// Limit concurrent SSH attempts. A single FIFO owns both credential and host-key prompts.
// Secrets only live in the requesting worker, never in the progress model or another tab.
function attemptId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('')
}

export async function runConnectionBatch({ hosts, api, ask, validate, attach, progress, signal, uuid = attemptId }) {
  const post = (path, body) => api(path, { method:'POST', body })
  let index = 0, prompts = Promise.resolve()
  const inFlight = new Set(), cancellations = []
  const cancel = () => {
    for (const attemptId of inFlight) cancellations.push(post('/hosts/cancel', { attemptId }).catch(() => {}))
  }
  async function connect(host, prompt) {
    const state = status => progress(host.id, status)
    const transferKey = 'tab-' + uuid()
    let secret, message, needSecret = host.authType === 'password' && !host.credential?.configured
    while (!signal.aborted) {
      validate(host)
      if (needSecret) {
        state('waiting')
        const response = await prompt({ host, kind:host.authType === 'password' ? 'password' : 'passphrase',
          message:message || t('批量连接仅使用本次输入，不保存凭据。可跳过当前服务器。') })
        if (!response || signal.aborted) return state('skipped')
        secret = response.secret
        needSecret = false
        validate(host)
      }
      const attemptId = uuid()
      const body = { id:host.id, baseRevision:host.revision, attemptId, transferKey }
      if (secret) body[host.authType === 'password' ? 'password' : 'passphrase'] = secret
      state('connecting')
      let session, failure
      inFlight.add(attemptId)
      try { ({ session } = await post('/hosts/connect', body)) }
      catch (error) { failure = error }
      finally { inFlight.delete(attemptId) }
      if (session) {
        if (signal.aborted) {
          await post('/hosts/disconnect', { sessionId:session.sessionId })
          return state('skipped')
        }
        try { validate(host); attach(host, session, transferKey) }
        catch (error) { await post('/hosts/disconnect', { sessionId:session.sessionId }); throw error }
        return state('connected')
      }
      if (signal.aborted || failure?.code === 'CONNECT_CANCELLED') return state('skipped')
      const { code, details } = failure || {}
      if (code === 'HOST_KEY_UNKNOWN' || code === 'HOST_KEY_CHANGED') {
        state('waiting')
        const approved = await prompt({ host, kind:'fingerprint', code, details })
        if (code === 'HOST_KEY_CHANGED') throw failure
        if (!approved || signal.aborted) return state('skipped')
        validate(host)
        await post('/known-hosts/trust', { challengeId:details.challengeId })
      } else if (!details?.hopId && (details?.retryable || retryCodes.has(code))) {
        secret = undefined
        message = failure.message
        needSecret = true
      } else throw failure || new Error(t('未收到有效的会话信息。'))
    }
    state('skipped')
  }
  async function worker() {
    while (index < hosts.length) {
      const host = hosts[index++]
      // Reserve the UI until this host has finished all challenges and retries.
      let release
      const prompt = async request => {
        if (!release) {
          const previous = prompts
          prompts = new Promise(resolve => { release = resolve })
          await previous
        }
        if (signal.aborted) return null
        validate(host)
        return ask(request, signal)
      }
      try { await connect(host, prompt) }
      catch (error) { progress(host.id, 'failed', error.message) }
      finally { release?.() }
    }
  }
  signal.addEventListener('abort', cancel, { once:true })
  try { await Promise.all(Array.from({ length:Math.min(3, hosts.length) }, worker)) }
  finally { signal.removeEventListener('abort', cancel); await Promise.all(cancellations) }
}

function BatchStatus({ R, entries, done, stop, close, endpoint }) {
  const h = R.createElement
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const node = ref.current
    node.showModal()
    return () => node.close()
  }, [])
  const count = status => entries.filter(row => row.status === status).length
  return h('dialog', { ref, className:'sd-connect-progress', 'aria-label':t('批量连接'),
    onCancel:event => { event.preventDefault(); if (done) close() } },
    h('header', null, h('strong', null, t('批量连接')), h('span', { role:'status' },
      t('共 {0} 台 · 成功 {1} · 失败 {2} · 跳过 {3}', entries.length, count('connected'), count('failed'), count('skipped')))),
    h('ol', { tabIndex:0 }, entries.map(({ host, environment, status, error }) => h('li', { key:host.id, 'data-result':status },
      h('div', null, environment && h('span', { className:'qh-env', 'data-env':environment.key }, environment.label),
        h('bdi', null, host.name), h('small', null, endpoint(host))),
      h('span', null, t(phases[status])), error && h('small', { className:'sd-error-text' }, error)))),
    h('footer', null, !done && h('small', null, t('最多同时连接 3 台。停止不会断开已成功的会话。')),
      h('button', { type:'button', className:'sd-btn ' + (done ? 'primary' : 'ghost'), onClick:done ? close : stop }, done ? t('完成') : t('停止剩余连接'))))
}

export function useConnectionBatch({ R, api, catalogRef, marks, attach, onComplete, LoginPrompt, HostKeyDialog, envName, endpoint }) {
  const h = R.createElement
  const active = R.useRef(null)
  const currentMarks = R.useRef(marks)
  currentMarks.current = marks
  const [batch, setBatch] = R.useState(null)
  const [prompt, setPrompt] = R.useState(null)
  const serial = R.useRef(0)
  R.useLayoutEffect(() => () => {
    const controller = active.current
    active.current = null
    controller?.abort()
  }, [])
  const stop = () => active.current?.abort()
  const start = selected => {
    if (active.current) return
    const hosts = [...new Map(selected.filter(host => host?.id && !host.deletedAt).map(host => [host.id, host])).values()]
    if (!hosts.length) return
    const controller = new AbortController()
    active.current = controller
    const entries = hosts.map(host => {
      const mark = marks[host.id]
      return { host, environment:mark?.env ? { key:mark.env, label:envName(mark) } : null, status:'queued' }
    })
    setBatch({ entries, done:false })
    const validate = host => {
      const latest = catalogRef.current.hosts.find(row => host.id === row.id && !row.deletedAt)
      if (!latest || host.revision !== latest.revision || (marks[host.id]?.env || '') !== (currentMarks.current[host.id]?.env || '')) {
        throw new Error(t('主机或环境标记已更改，请重新选择。'))
      }
    }
    const ask = (request, signal) => new Promise(resolve => {
      let answered = false
      const answer = result => {
        if (answered) return
        answered = true
        signal.removeEventListener('abort', cancel)
        if (controller === active.current) setPrompt(null)
        resolve(result)
      }
      const cancel = () => answer(null)
      signal.addEventListener('abort', cancel, { once:true })
      setPrompt({ request, answer, key:++serial.current })
    })
    const progress = (id, status, error) => {
      if (controller !== active.current) return
      setBatch(prev => ({ ...prev, entries:prev.entries.map(item => item.host.id === id ? { ...item, status, error } : item) }))
    }
    void runConnectionBatch({ hosts, api, ask, validate, attach, progress, signal:controller.signal }).finally(() => {
      if (controller === active.current) setBatch(prev => ({ ...prev, done:true }))
    })
  }
  const close = () => {
    if (!batch?.done) return
    active.current = null
    setBatch(null)
    onComplete(batch.entries.some(item => item.status === 'connected'))
  }
  let overlay = null
  if (prompt) {
    const { request, answer, key } = prompt
    const props = { key, marks, onCancel:() => answer(null), stopBatch:stop }
    if (request.kind === 'fingerprint') {
      const hop = request.details?.hopId && catalogRef.current.hosts.find(item => item.id === request.details.hopId)
      overlay = h(HostKeyDialog, { ...props, request:{ ...request, targetHost:request.host, host:hop || request.host }, onTrust:() => answer(true) })
    } else {
      overlay = h(LoginPrompt, { ...props, request, credentialsAvailable:false, onSubmit:secret => answer({ secret }) })
    }
  } else if (batch) overlay = h(BatchStatus, { R, ...batch, stop, close, endpoint })
  return { start, overlay, busy:!!batch }
}
