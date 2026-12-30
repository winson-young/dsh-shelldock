/** One handed-off file, not a directory sync. Directory events also catch atomic replacement. */
import fs from 'node:fs'
import path from 'node:path'

export const EDITOR_DEBOUNCE_MS = 500
export const EDITOR_MAX_WAIT_MS = 2000
export const EDITOR_MISSING_GRACE_MS = 1000
export const EDITOR_FALLBACK_POLL_MS = 2000

export function createLocalSaveMonitor({
  filePath, maxBytes, fingerprint, getToken, initialSha, signal, now = Date.now,
  debounceMs = EDITOR_DEBOUNCE_MS, maxWaitMs = EDITOR_MAX_WAIT_MS, missingGraceMs = EDITOR_MISSING_GRACE_MS,
  fallbackPollMs = EDITOR_FALLBACK_POLL_MS, watchFactory = fs.watch,
  onObserved, onStable, onInvalidate, onMissingChange, onError,
}) {
  const basename = path.basename(filePath)
  const directory = path.dirname(filePath)
  let watcher, poll, timer, eventTimer
  let stopped = false
  let scanning = false
  let again = false
  let missing = false
  let missingAt = null
  let deadline = null
  let quietAt = null
  let token = getToken()
  let key = initialSha
  let warned = false

  function schedule(at) {
    clearTimeout(timer)
    timer = setTimeout(scan, Math.max(1, at - now()))
    timer.unref?.()
  }

  function invalidate() {
    clearTimeout(timer)
    deadline = quietAt = key = null
    onInvalidate()
  }

  function absent() {
    if (missing) return
    if (missingAt === null) {
      invalidate()
      missingAt = now() + missingGraceMs
    }
    // Re-read at the deadline, even when the replacement event was lost.
    if (now() < missingAt) return schedule(missingAt)
    missing = true
    onMissingChange(true)
  }

  function present(fp, epoch) {
    warned = false
    missingAt = null
    if (missing) { missing = false; onMissingChange(false) }
    const next = fp.tooLarge ? 'oversized:' + fp.size : fp.sha256
    const time = now()
    if (epoch !== token || next !== key) {
      onInvalidate()
      onObserved?.(fp)
      if (epoch !== token) deadline = null
      token = epoch
      key = next
      deadline ??= time + Math.max(debounceMs, maxWaitMs)
      quietAt = time + debounceMs
    }
    if (quietAt === null) return
    const due = Math.min(quietAt, deadline)
    if (time < due) return schedule(due)
    clearTimeout(timer)
    quietAt = deadline = null
    // The upload path freezes and checks these exact bytes again before any remote write.
    onStable(fp, epoch)
  }

  async function scan() {
    if (stopped) return
    if (scanning) { again = true; return }
    scanning = true
    const epoch = getToken()
    try {
      const fp = await fingerprint(filePath, { maxBytes })
      if (stopped) return
      if (epoch !== getToken()) { again = true; return }
      present(fp, epoch)
    } catch (error) {
      if (stopped) return
      if (epoch !== getToken()) { again = true; return }
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return absent()
      invalidate()
      missingAt = null
      if (!warned) onError(error)
      warned = true
    } finally {
      scanning = false
      if (again && !stopped) { again = false; void scan() }
    }
  }

  // Let a burst of Windows rename events finish before opening a read handle.
  // Do not restart this timer: a busy editor must not starve the maximum wait.
  function hint() {
    if (stopped || eventTimer) return
    eventTimer = setTimeout(() => { eventTimer = null; void scan() }, Math.min(40, debounceMs / 2))
    eventTimer.unref?.()
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    clearTimeout(eventTimer)
    clearInterval(poll)
    signal.removeEventListener('abort', stop)
    watcher?.close()
  }

  if (!signal.aborted) {
    signal.addEventListener('abort', stop, { once: true })
    try {
      watcher = watchFactory(directory, { persistent: false, recursive: false }, (_, name) => {
        if (name == null || String(name) === basename) hint()
      })
      watcher.once('error', () => { watcher.close(); watcher = null; if (!stopped) onError() })
    } catch { onError() }
    if (fallbackPollMs > 0) {
      poll = setInterval(scan, fallbackPollMs)
      poll.unref?.()
    }
    hint() // the editor may have saved before watch registration
  }
  // A mismatched frozen read may already have reverted to the observed hash.
  function recheck() { if (!stopped) { invalidate(); hint() } }
  return { stop, scan, recheck }
}
