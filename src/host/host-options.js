import { ENCODINGS } from '../shared/terminal-keys.js'
import { MAX_SELECTED_INTERFACES, validInterfaceName } from '../shared/monitor-interfaces.js'

/** Host-level overrides. No secret belongs here; keepalive, jump routing and unauthenticated proxy routing are applied to new connections. */
export const TERMINAL_OVERRIDE_CHOICES = Object.freeze({
  encoding: Object.freeze(['inherit', ...ENCODINGS]),
  term: Object.freeze(['inherit', 'xterm-256color', 'xterm', 'screen-256color', 'vt100']),
  backspace: Object.freeze(['inherit', 'ascii', 'del']),
  deleteSend: Object.freeze(['inherit', 'sequence', 'del', 'ascii']),
})
export const KEEPALIVE_SECONDS_MIN = 0
export const KEEPALIVE_SECONDS_MAX = 3600
export function isValidKeepaliveSeconds(value) { return value === 'inherit' || (Number.isInteger(value) && value >= KEEPALIVE_SECONDS_MIN && value <= KEEPALIVE_SECONDS_MAX) }
const HOST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const DEFAULT_HOST_OPTIONS = Object.freeze({ terminal: Object.freeze({ encoding:'inherit', term:'inherit', backspace:'inherit', deleteSend:'inherit', keepaliveSeconds:'inherit' }), jump: Object.freeze({ hostId: null }), proxy: Object.freeze({ mode:'direct' }), exec: Object.freeze({ enabled:true }) })
export class HostOptionsError extends Error { constructor(field, message, code = 'INVALID_TERMINAL_OVERRIDE') { super(message); this.name = 'HostOptionsError'; this.code = code; this.field = field } }
export function isValidMonitorInterfaces(names) {
  if (!Array.isArray(names) || names.length > MAX_SELECTED_INTERFACES) return false
  for (const name of names) if (!validInterfaceName(name)) return false
  return new Set(names).size === names.length
}
/** Parse persisted JSON without making a corrupted optional field block the connection catalogue. */
export function readHostOptions(raw = {}) {
  let value
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return normalizeHostOptions({}, false) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalizeHostOptions({}, false)
  // Salvage usable fields but never grant exec from incomplete or corrupted records.
  try {
    return checkHostOptions(value, { stored:true })
  } catch (error) {
    if (!(error instanceof HostOptionsError)) throw error
    return normalizeHostOptions(value, false)
  }
}
function normalizeHostOptions(value, execEnabled) {
  const terminal = value.terminal && typeof value.terminal === 'object' && !Array.isArray(value.terminal) ? value.terminal : {}
  const out = { terminal: {}, jump: { hostId: null }, proxy: { mode: 'direct' }, exec: { enabled:execEnabled } }
  if (isValidMonitorInterfaces(value.monitorInterfaces)) out.monitorInterfaces = [...value.monitorInterfaces]
  for (const [key, choices] of Object.entries(TERMINAL_OVERRIDE_CHOICES)) out.terminal[key] = choices.includes(terminal[key]) ? terminal[key] : 'inherit'
  out.terminal.keepaliveSeconds = isValidKeepaliveSeconds(terminal.keepaliveSeconds) ? terminal.keepaliveSeconds : 'inherit'
  const jump = value.jump && typeof value.jump === 'object' && !Array.isArray(value.jump) ? value.jump : {}
  if (typeof jump.hostId === 'string' && HOST_ID.test(jump.hostId)) out.jump.hostId = jump.hostId.toLowerCase()
  const proxy = value.proxy && typeof value.proxy === 'object' && !Array.isArray(value.proxy) ? value.proxy : {}
  if (['socks5','http'].includes(proxy.mode) && typeof proxy.host === 'string' && proxy.host.trim() === proxy.host && !/[\s/\\@]/.test(proxy.host) && proxy.host.length > 0 && proxy.host.length <= 255 && Number.isInteger(proxy.port) && proxy.port >= 1 && proxy.port <= 65535) out.proxy = { mode:proxy.mode, host:proxy.host, port:proxy.port }
  return out
}
/** Strict write validation: reject unknown fields and invalid override values before touching the database. */
export function validateHostOptions(raw) {
  return checkHostOptions(raw)
}
function checkHostOptions(raw, { stored = false } = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HostOptionsError('options', '高级选项必须是对象')
  if (Object.keys(raw).some(key => !['terminal', 'jump', 'proxy', 'exec', 'agent', 'loginCommandId', 'monitorInterfaces'].includes(key))) throw new HostOptionsError('options', '高级选项包含未知分区')
  if (!stored && Object.hasOwn(raw, 'monitorInterfaces') && !isValidMonitorInterfaces(raw.monitorInterfaces)) throw new HostOptionsError('monitorInterfaces', '网卡选择无效，请重新选择', 'INVALID_MONITOR_INTERFACES')
  const terminal = raw.terminal === undefined ? {} : raw.terminal
  if (!terminal || typeof terminal !== 'object' || Array.isArray(terminal)) throw new HostOptionsError('terminal', '终端覆盖必须是对象')
  for (const [key, value] of Object.entries(terminal)) {
    if (key === 'keepaliveSeconds') {
      if (!isValidKeepaliveSeconds(value)) throw new HostOptionsError(key, '保活间隔必须是继承、关闭（0）或 0–3600 之间的整数秒')
      continue
    }
    const choices = Object.hasOwn(TERMINAL_OVERRIDE_CHOICES, key) && TERMINAL_OVERRIDE_CHOICES[key]
    if (!choices) throw new HostOptionsError(key, `终端覆盖包含未知字段：${key}`)
    if (!choices.includes(value)) throw new HostOptionsError(key, `终端覆盖“${key}”的值无效，请选择继承或允许的选项`)
  }
  const jump = raw.jump === undefined ? { hostId:null } : raw.jump
  if (!jump || typeof jump !== 'object' || Array.isArray(jump) || Object.keys(jump).some(key => key !== 'hostId')) throw new HostOptionsError('jumpHostId', '跳板设置格式无效，请选择一台已保存主机或直连')
  if (jump.hostId !== null && jump.hostId !== undefined && (typeof jump.hostId !== 'string' || !HOST_ID.test(jump.hostId))) throw new HostOptionsError('jumpHostId', '跳板主机 id 无效，请重新选择已保存主机')
  const proxy = raw.proxy === undefined ? { mode:'direct' } : raw.proxy
  if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy) || Object.keys(proxy).some(key => !['mode','host','port'].includes(key))) throw new HostOptionsError('proxyMode', '代理设置格式无效，请选择直连、SOCKS5 或 HTTP 代理', 'INVALID_PROXY_CONFIG')
  const mode = proxy.mode === undefined ? 'direct' : proxy.mode
  if (!['direct','socks5','http'].includes(mode)) throw new HostOptionsError('proxyMode', '代理类型必须是直连、SOCKS5 或 HTTP', 'INVALID_PROXY_CONFIG')
  let normalizedProxy = { mode:'direct' }
  if (mode !== 'direct') {
    const host = typeof proxy.host === 'string' ? (stored ? proxy.host : proxy.host.trim()) : ''
    if (!host || host.length > 255 || /[\s/\\@]/.test(host)) throw new HostOptionsError('proxyHost', '代理主机必须是有效主机名或 IP，不含空白、斜线或 @（最多 255 字符）', 'INVALID_PROXY_CONFIG')
    if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) throw new HostOptionsError('proxyPort', '代理端口必须是 1–65535 的整数', 'INVALID_PROXY_CONFIG')
    normalizedProxy = { mode, host, port:proxy.port }
  }
  const exec = !stored && !Object.hasOwn(raw, 'exec') ? DEFAULT_HOST_OPTIONS.exec : raw.exec
  if (!exec || typeof exec !== 'object' || Array.isArray(exec) || Object.keys(exec).some(key => key !== 'enabled') || typeof exec.enabled !== 'boolean') throw new HostOptionsError('execEnabled', 'exec 通道偏好格式无效：启用值必须是布尔值', 'INVALID_EXEC_OPTIONS')
  const out = normalizeHostOptions({ terminal, jump, proxy: normalizedProxy, monitorInterfaces: raw.monitorInterfaces }, exec.enabled)
  if (raw.loginCommandId != null) {
    if (typeof raw.loginCommandId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(raw.loginCommandId)) throw new HostOptionsError('loginCommandId', '登录命令引用无效，请重新选择快捷命令', 'INVALID_LOGIN_COMMAND')
    out.loginCommandId = raw.loginCommandId
  }
  if (Object.hasOwn(raw, 'agent')) {
    const agent = raw.agent
    if (!agent || typeof agent !== 'object' || Array.isArray(agent) || Object.keys(agent).some(k => k !== 'address') || typeof agent.address !== 'string' || agent.address.length > 2048) throw new HostOptionsError('agentAddress', 'SSH Agent 配置无效，请检查地址', 'INVALID_AGENT_OPTIONS')
    out.agent = { address:agent.address }
  }
  return out
}
// Persist actual overrides only. Public drafts always receive the complete 'inherit' shape.
export function serializeHostOptions(options) {
  const terminal = Object.fromEntries(Object.entries(options.terminal).filter(([, value]) => value !== 'inherit'))
  return JSON.stringify({ ...options, terminal })
}
/** Resolve the next connection only. Existing sessions keep their own frozen snapshot. */
export function resolveTerminalOptions(hostOptions, globalSettings = {}) {
  const terminal = readHostOptions(hostOptions).terminal
  const resolve = (key, setting, fallback) => {
    if (terminal[key] !== 'inherit') return terminal[key]
    const value = globalSettings[setting]
    return value !== 'inherit' && TERMINAL_OVERRIDE_CHOICES[key].includes(value) ? value : fallback
  }
  const globalKeepalive = isValidKeepaliveSeconds(globalSettings['terminal.keepaliveSeconds']) && globalSettings['terminal.keepaliveSeconds'] !== 'inherit' ? globalSettings['terminal.keepaliveSeconds'] : 30
  const keepaliveSeconds = terminal.keepaliveSeconds === 'inherit' ? globalKeepalive : terminal.keepaliveSeconds
  return {
    encoding: resolve('encoding', 'terminal.encoding', 'utf-8'),
    term: terminal.term === 'inherit' ? 'xterm-256color' : terminal.term,
    backspace: resolve('backspace', 'terminal.backspaceSend', 'del'),
    deleteSend: resolve('deleteSend', 'terminal.deleteSend', 'sequence'),
    keepaliveSeconds,
  }
}
