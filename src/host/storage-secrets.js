/** Secret-pattern scanning for logs, exports and audit records. Findings never carry the matched secret text. */
export const SECRET_REDACTION = '[REDACTED]'

export class SecretLeakError extends Error {
  constructor(counts, total, label = '内容') {
    super(label + '中检测到疑似明文凭据（' + total + ' 处）；已拒绝输出，请脱敏后重试')
    this.name = 'SecretLeakError'; this.code = 'SECRET_DETECTED'; this.counts = { ...counts }; this.total = total; this.label = label
  }
}

function looksLikePlaceholder(value) {
  const trimmed = String(value).trim()
  if (!trimmed) return true
  if (trimmed.startsWith('[') || trimmed.startsWith('<') || trimmed.startsWith('${')) return true
  if (/^[*x]+$/i.test(trimmed)) return true
  return /^(?:redacted|hidden|masked|null|undefined|none|true|false|omitted|required)$/i.test(trimmed)
}

// Order matters: whole private-key blocks first, then specific token shapes, then generic key=value pairs.
const RULES = [
  { type: 'private_key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: () => '[REDACTED PRIVATE KEY]' },
  { type: 'private_key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, replacement: () => '[REDACTED PRIVATE KEY]' },
  { type: 'token', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: () => '[REDACTED TOKEN]' },
  { type: 'token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: () => 'Bearer [REDACTED TOKEN]' },
  { type: 'token', pattern: /\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{12,}/gi, replacement: () => 'Authorization: Basic [REDACTED TOKEN]' },
  // Backup checks run on the save path. Match a scheme run only once, even on long minified lines.
  // Preserve any leading digits/punctuation in the unchanged head; a letter is still required.
  { type: 'url_credential', pattern: /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, replacement: (match, head, secret, tail) => looksLikePlaceholder(secret) ? match : head + '[REDACTED]' + tail },
  { type: 'password', pattern: /\b(password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|refresh[_-]?token|auth[_-]?token)\b(["']?\s*[:=]\s*["']?)([^\s"'`,;]{6,})("?)/gi, replacement: (match, key, sep, value) => looksLikePlaceholder(value) ? match : key + sep + '[REDACTED]' + (match.endsWith('"') ? '"' : '') },
]

function toText(input) {
  if (typeof input === 'string') return input
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) return Buffer.from(input).toString('utf8')
  if (input === undefined || input === null) return ''
  return String(input)
}

/** Scan text/bytes and return a redacted copy plus per-type counts. Matched secrets are never returned. */
export function scanSecrets(input) {
  let text = toText(input)
  const counts = {}
  let total = 0
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args) => {
      const match = args[0]
      const out = rule.replacement(...args)
      if (out !== match) { counts[rule.type] = (counts[rule.type] || 0) + 1; total++ }
      return out
    })
  }
  return { clean: total === 0, total, counts, redacted: text }
}

/** Convenience wrapper returning only the redacted text. */
export function redactSecrets(input) { return scanSecrets(input).redacted }

/** Throw SECRET_DETECTED instead of returning content that still looks credential-bearing. */
export function assertNoSecrets(input, label = '内容') {
  const result = scanSecrets(input)
  if (!result.clean) throw new SecretLeakError(result.counts, result.total, label)
  return toText(input)
}
