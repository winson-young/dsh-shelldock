import english from './en-host.js'

// Only these two fields are host-generated labels, never file names or server text.
const actions = { 创建文件夹: 'create folder', 创建文件: 'create file', 重命名: 'rename', 删除: 'delete', 读取: 'read', 读取目录: 'read directory', 删除目录: 'delete directory' }
const kinds = { 文件夹: 'folder', 文件: 'file', 符号链接: 'symbolic link', 特殊项: 'special item' }

// Compile only trusted dictionary templates. Each has at most one free-form tail;
// other fields use bounded lengths or closed sets from the host validators.
const fields = {
  n: /[0-9]{1,16}/, name: /.{1,120}/, path: /.{1,4096}?/, raw: /.*/,
  proxy: /HTTP|SOCKS5/, endpoint: /[^\s\/@]{1,255}:[0-9]{1,5}/, auth: /privateKey|password/,
  dimension: /leftWidth|rightWidth|monitorHeight|terminalHeight|toolsSavedHeight|toolsDockWidth/,
  block: /monitor|sessions|tools/, slot: /lt|lb|rt|rb|bottom/,
  action: new RegExp(Object.keys(actions).join('|')), kind: new RegExp(Object.keys(kinds).join('|')),
  reason: /.{1,256}/, cleanup: /.{1,128}/, message: /.+/
}

const exact = new Map()
const templates = []
for (const [source, translation] of Object.entries(english)) {
  const parts = source.split(/\{([a-z]+)\}/g)
  if (parts.length === 1) {
    exact.set(source, translation)
    continue
  }
  const names = []
  const pattern = parts.map((part, index) => {
    if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    names.push(part)
    return `(${fields[part].source})`
  }).join('')
  const pathIndex = parts.indexOf('path')
  const delimiter = pathIndex < 0 ? '' : parts[pathIndex + 1]
  templates.push({ prefix: parts[0], suffix: parts.at(-1), delimiter,
    regex: new RegExp(`^${pattern}$`, 's'), names, translation })
}
// Match specific wrappers before generic suffixes, so raw server details stay opaque.
templates.sort((a, b) => b.prefix.length - a.prefix.length)

function translate(text, nested = false) {
  if (exact.has(text)) return exact.get(text)
  for (const { prefix, suffix, delimiter, regex, names, translation } of templates) {
    if (!text.startsWith(prefix) || !text.endsWith(suffix)) continue
    const match = regex.exec(text)
    if (!match) continue
    // If either the path or server detail contains the separator, do not guess the split.
    if (delimiter && text.indexOf(delimiter) !== text.lastIndexOf(delimiter)) return text
    const values = names.map((name, index) => {
      const value = match[index + 1]
      if (name === 'action') return actions[value]
      if (name === 'kind') return kinds[value]
      if (name === 'reason' || name === 'cleanup') return exact.get(value)
      // Only known host wrappers (e.g. jump host or backup) contain another message.
      if (name === 'message' && !nested) return translate(value, true)
      return value
    })
    if (values.includes(undefined)) continue
    // Insert captures once, literally, including any $&, $1 and {0} in user data.
    return translation.replace(/\{(\d+)\}/g, (_, i) => values[i])
  }
  return text
}

// Call only for ShellDock message fields, never for terminal output, commands or paths.
export function localizeHostMessage(text, language) {
  if (language !== 'en' || typeof text !== 'string' || !text || text.length > 65536) return text
  return translate(text)
}
