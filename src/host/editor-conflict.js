/** Bounded review only: never attach document text to the session list or logs. */
const MAX_LINES = 40
const MAX_WIDTH = 240
const MAX_PREVIEW_LINES = 10000

function previewLines(bytes) {
  const text = bytes.toString('utf8')
  const rows = []
  let start = 0
  for (const match of text.matchAll(/\r\n?|\n/g)) {
    if (rows.length >= MAX_PREVIEW_LINES - 1) return null
    const end = match.index + match[0].length
    rows.push(text.slice(start, end))
    start = end
  }
  rows.push(text.slice(start))
  return rows
}

export function conflictDiff(local, remote) {
  const result = { lines: [], truncated: false, summary: '' }
  if (!remote.bytes) {
    result.summary = remote.message
    return result
  }
  if (local.binary || remote.binary) {
    result.summary = '含二进制或非 UTF-8 内容，仅比较字节数与 SHA-256。'
    return result
  }
  if (local.sha256 === remote.sha256) {
    result.summary = '当前本地与远端内容相同。'
    return result
  }
  const left = previewLines(local.bytes)
  const right = previewLines(remote.bytes)
  if (!left || !right) {
    result.summary = '行数超过预览上限，仅显示版本摘要。'
    result.truncated = true
    return result
  }
  // Trim matching context in linear time, rather than building an unbounded LCS matrix.
  let start = 0; let a = left.length; let b = right.length
  while (start < a && start < b && left[start] === right[start]) start++
  while (a > start && b > start && left[a - 1] === right[b - 1]) { a--; b-- }
  result.summary = `从第 ${start + 1} 行起，差异区间：本地 ${a - start} 行，远端 ${b - start} 行。`
  function emit(side, rows, end) {
    const limit = Math.min(end, start + MAX_LINES / 2)
    if (limit < end) result.truncated = true
    for (let i = start; i < limit; i++) {
      const raw = rows[i]
      const ending = raw.endsWith('\r\n') ? ' ␍␊' : raw.endsWith('\n') ? ' ␊' : raw.endsWith('\r') ? ' ␍' : ''
      let text = raw.replace(/(?:\r\n?|\n)$/, '')
      if (i === 0) text = text.replace(/^\uFEFF/, '⟨BOM⟩ ')
      if (text.length > MAX_WIDTH) { text = text.slice(0, MAX_WIDTH) + '…'; result.truncated = true }
      result.lines.push({ side, number: i + 1, text: text + ending })
    }
  }
  emit('local', left, a)
  emit('remote', right, b)
  return result
}
