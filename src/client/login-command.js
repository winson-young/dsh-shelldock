import { t } from './i18n.js'
import { inspectInput } from './input-review.js'
import { loadCommands, readAppendReturn, readLibrary } from './command-store.js'
export { DEFAULT_COMMANDS, COMMANDS_KEY, RETURN_KEY, loadCommands, saveCommands, loginChoices, readAppendReturn, saveAppendReturn, watchCommands } from './command-store.js'

export function loginPayload(command, appendReturn) {
  if (typeof command !== 'string' || command.length > 2000) return null
  const input = inspectInput(command)
  if (!input || !input.text.trim()) return null
  const enter = String.fromCharCode(13)
  const text = input.text.split(String.fromCharCode(10)).join(enter)
  return appendReturn ? text + (text.endsWith(enter) ? '' : enter) : text.endsWith(enter) ? text.slice(0, -1) : text
}

// The shared state belongs to this SSH session, not its mounted panel or socket.
// Mark before queueing, and never retry uncertain delivery on remount/SSE replay.
export async function runLoginOnce({ state, sessionId, paneId, loginPaneId = 'primary', commandId, write, isCurrent, notify, api, win }) {
  if (!state || state.sessionId === sessionId || paneId !== loginPaneId || !isCurrent()) return false
  state.sessionId = sessionId
  state.status = 'skipped'
  if (!commandId) return false
  const sequence = write.sequence
  let source
  try { source = (api ? (await readLibrary(api, win)).commands : loadCommands(win, true)).find(c => c.id === commandId) }
  catch (error) { notify?.(error.message, 'error'); return false }
  if (api && (write.sequence !== sequence || !isCurrent())) {
    if (isCurrent()) notify?.(t('登录命令未发送或结果未知，请核对终端后手动执行。'), 'warning')
    return false
  }
  if (!source) { notify?.(t('登录命令已删除或不在本机，未自动发送。'), 'warning'); return false }
  if (source.template) { notify?.(t('参数模板不能作为登录命令，未自动发送。'), 'warning'); return false }
  const appendReturn = source.appendReturn ?? readAppendReturn(win)
  const data = loginPayload(source.command, appendReturn)
  if (!data) { notify?.(t('登录命令为空或包含不支持的字符，未自动发送。'), 'warning'); return false }
  const guard = () => {
    if (!isCurrent()) return false
    if (api) return true
    try { return loadCommands(win, true).find(c => c.id === commandId)?.command === source.command && readAppendReturn(win) === appendReturn } catch { return false }
  }
  // Recheck after earlier keystrokes drain, not only when the SSH shell opens.
  const verify = api && (async () => {
    const current = (await readLibrary(api, win)).commands.find(item => item.id === commandId)
    return current && !current.template && current.command === source.command && current.appendReturn === appendReturn
  })
  state.status = 'queued'
  try {
    const sent = await write(data, guard, false, verify)
    state.status = sent ? 'sent' : 'stopped'
    if (!sent && isCurrent()) notify?.(t('登录命令未发送或结果未知，请核对终端后手动执行。'), 'warning')
    return Boolean(sent)
  } catch {
    state.status = 'stopped'
    if (isCurrent()) notify?.(t('登录命令未发送或结果未知，请核对终端后手动执行。'), 'warning')
    return false
  }
}
