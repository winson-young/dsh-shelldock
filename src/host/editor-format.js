import { createHash } from 'node:crypto'
import { TextDecoder } from 'node:util'

const decodeUtf8 = new TextDecoder('utf-8', { fatal: true })
const mixedOrder = Symbol('mixedOrder')

/** The editor enforces its byte limit separately, before reading the entire file. */
export function textIssue(bytes) {
  if (bytes.includes(0)) return 'NOT_TEXT'
  try { decodeUtf8.decode(bytes); return null } catch { return 'NOT_UTF8' }
}

/** Inspect validated UTF-8 bytes without stripping a BOM or normalizing endings. */
export function textFormat(bytes) {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const trailing = bytes.at(-1) === 10 || bytes.at(-1) === 13
  let lf = 0; let crlf = 0; let cr = 0
  // One byte per break (not raw CR/LF pairs: CR + text + LF is two breaks).
  const order = Buffer.alloc(bytes.length)
  let count = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) {
      lf++; order[count++] = 1
    } else if (bytes[i] === 13) {
      if (bytes[i + 1] === 10) {
        i++; crlf++; order[count++] = 2
      } else {
        cr++; order[count++] = 3
      }
    }
  }
  const eol = !count ? 'none' : lf === count ? 'LF' : crlf === count ? 'CRLF' : cr === count ? 'CR' : 'mixed'
  const format = { bom, eol, lf, crlf, cr, trailing }
  if (eol === 'mixed') {
    // Bound retained session metadata even for 2 MiB of mixed line breaks.
    Object.defineProperty(format, mixedOrder, { value: createHash('sha256').update(order.subarray(0, count)).digest('hex') })
  }
  return format
}

function summary({ bom, eol, lf, crlf, cr, trailing }) {
  return { bom, eol, lf, crlf, cr, trailing }
}

export function formatChange(before, after) {
  const changes = []
  if (before.bom !== after.bom) changes.push('bom')
  // No ending to convert in a one-line file. A final newline is a separate decision.
  if (before.eol !== 'none' && after.eol !== 'none' &&
      (before.eol !== after.eol || before[mixedOrder] !== after[mixedOrder])) {
    changes.push('eol')
  }
  if (before.trailing !== after.trailing) changes.push('trailing')
  return changes.length ? { before: summary(before), after: summary(after), changes } : null
}
