import { t, hostMessage } from './i18n.js'

// Batch frames are previews. A closed transport is never proof of a complete listing.
export async function readDirectoryStream(response, onBatch) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let complete = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const lines = buffer.split('\n')
      buffer = done ? '' : lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        const frame = JSON.parse(line)
        if (frame.type === 'error') {
          const info = frame.error || {}
          throw Object.assign(new Error(hostMessage(info.message) || t('目录读取中断，请刷新。')), {
            code: info.code || 'SFTP_UNAVAILABLE', rawMessage: info.message, details: info.details,
          })
        }
        if (!Array.isArray(frame.entries) || typeof frame.path !== 'string') throw new Error(t('目录读取中断，请刷新。'))
        if (frame.type === 'done') {
          complete = true
          return { ok: true, path: frame.path, parent: frame.parent, entries: frame.entries }
        }
        if (frame.type === 'batch') onBatch(frame)
      }
      if (done) throw Object.assign(new Error(t('目录读取中断，请刷新。')), { code: 'SFTP_INCOMPLETE' })
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
