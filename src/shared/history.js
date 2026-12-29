// Check the original line before trimming: a leading space can mean HISTCONTROL=ignorespace.
const invalid = /^[\s]|[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ufffd]/u
const sensitive = [
  /password|passwd|passphrase|secret|token|(?:api|access|private|auth)[_-]?key|authorization|\bbearer\b|\bcookie\b|密码|口令|令牌|密钥/i,
  /(?:pass|pwd|auth|key)["']?\s*[:=]|--(?:pass|auth|key|user)\b|:\/\/[^\s/@]+@/i,
  /\b(?:sshpass|chpasswd)\b|\b(?:mysql|mysqldump|mariadb|docker\s+login)\b.*\s-p|\bcurl\b.*\s-[a-z]*[ub]|\bredis-cli\b.*\s-a|\bsudo\s+-[a-zA-Z]*S\b/,
  /-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9_-]{8,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/,
]

export function isSafeHistoryCommand(text) {
  return typeof text === 'string' && text.length > 0 && text.length <= 4096 &&
    !invalid.test(text) && !sensitive.some(pattern => pattern.test(text))
}
