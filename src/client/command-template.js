import { t } from './i18n.js'
import { inspectInput } from './input-review.js'
import { quotePath } from './terminal-path.js'

// Opt-in only: plain commands, including shell brace expressions, are never expanded.
// Require a complete argv word in a simple command, not shell syntax or quoted text.
export function templateNames(command) {
  const text = inspectInput(command)?.text
  if (!text || text.length > 16384) throw new Error(t('模板为空、过长或含不支持的控制字符。'))
  const names = new Set()
  if (!text.includes('{{') && !text.includes('}}')) return []
  const syntax = () => new Error(t('请将 {{参数名}} 写成单独的参数，使用简单命令，避免引号、转义、注释和命令替换。'))
  if (/["'`\\#;&|<>()]|\$\{/.test(text)) throw syntax()
  for (const line of text.split('\n')) {
    if (line.includes('{{') && line.trimStart().split(/[ \t]/, 1)[0].includes('{{')) throw syntax()
  }
  for (const word of text.split(/[ \t\n]+/)) {
    if (!word.includes('{{') && !word.includes('}}')) continue
    const match = /^\{\{([\p{L}_][\p{L}\p{N}_-]{0,39})\}\}$/u.exec(word)
    if (!match) throw syntax()
    names.add(match[1])
    if (names.size > 16) throw new Error(t('每个模板最多使用 16 个不同参数。'))
  }
  return [...names]
}

export function expandTemplate(command, values) {
  const names = templateNames(command)
  if (!names.length) throw new Error(t('请在模板中添加 {{参数名}}。'))
  const quoted = new Map()
  for (const name of names) {
    const value = values.get(name)
    if (typeof value !== 'string' || !value.trim()) throw new Error(t('请填写参数：{0}', name))
    try { quoted.set(name, quotePath(value)) }
    catch { throw new Error(t('参数不能包含换行、控制字符或超过 4096 个字符：{0}', name)) }
  }
  const expanded = command.replace(/\{\{([^{}]+)\}\}/gu, (_, key) => quoted.get(key))
  if (expanded.length > 16384) throw new Error(t('展开后的命令超过 16384 个字符，请缩短参数。'))
  return expanded
}
