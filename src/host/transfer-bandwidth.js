// One FIFO per direction, shared by all sessions. Bound idle credit to one SFTP block.
export function createBandwidthGate(blockBytes, clock = () => performance.now()) {
  let rate = 0, credit = 0, last = clock(), timer
  const waiting = []

  function pump() {
    clearTimeout(timer)
    const now = clock()
    credit = Math.min(blockBytes, credit + Math.max(0, now - last) * rate / 1000)
    last = now
    while (waiting.length) {
      const { bytes, resolve, cleanup } = waiting[0]
      if (rate && bytes > credit) {
        timer = setTimeout(pump, Math.ceil((bytes - credit) * 1000 / rate))
        return
      }
      if (rate) credit -= bytes
      waiting.shift()
      cleanup()
      resolve()
    }
  }

  return {
    setLimit(kib) {
      const next = Number.isInteger(kib) && kib > 0 ? kib * 1024 : 0
      if (rate === next) return
      rate = next
      last = clock()
      credit = 0
      pump()
    },
    get limited() { return rate > 0 },
    acquire(owner, bytes, signal) {
      signal?.throwIfAborted()
      if (!rate) return
      if (!Number.isInteger(bytes) || bytes < 0 || bytes > blockBytes) throw new RangeError('Invalid transfer block length')
      return new Promise((resolve, reject) => {
        const cleanup = () => signal?.removeEventListener('abort', abort)
        const request = { owner, bytes, resolve, reject, cleanup }
        function abort() {
          const index = waiting.indexOf(request)
          if (index < 0) return
          waiting.splice(index, 1)
          reject(signal.reason)
          pump()
        }
        signal?.addEventListener('abort', abort, { once: true })
        waiting.push(request)
        pump()
      })
    },
    cancel(owner) {
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].owner !== owner) continue
        const [request] = waiting.splice(i, 1)
        request.cleanup()
        request.reject(Object.assign(new Error('Transfer cancelled'), { code: 'TRANSFER_CANCELLED' }))
      }
      pump()
    },
  }
}
