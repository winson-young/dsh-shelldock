export const ENCODINGS = Object.freeze([
  'utf-8', 'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-jp', 'euc-kr', 'iso-8859-1', 'windows-1252',
])

export function eraseByte(backspace) { return backspace === 'ascii' ? 0x08 : 0x7f }

// Only override unmodified keys and Alt+Backspace. Leave other chords to the terminal.
export function mapTerminalKey(event, settings = {}) {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return null
  if (event.key === 'Backspace') {
    const byte = eraseByte(settings['terminal.backspaceSend'] ?? settings.backspace)
    return (event.altKey ? '\x1b' : '') + String.fromCharCode(byte)
  }
  if (event.key !== 'Delete' || event.altKey) return null
  const send = settings['terminal.deleteSend'] ?? settings.deleteSend
  return send === 'ascii' ? '\x08' : send === 'del' ? '\x7f' : '\x1b[3~'
}
