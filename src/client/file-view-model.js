// Bound both parsing and indentation expansion, even for a single 64 KiB page.
const MAX_JSON_LENGTH = 512 * 1024; // UTF-16 code units
const MAX_JSON_DEPTH = 64;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function formatJson(text) {
  if (typeof text !== 'string') fail('INVALID_JSON');
  if (text.length > MAX_JSON_LENGTH) fail('JSON_LIMIT');
  // Validate only. Re-serializing the parsed value would lose duplicate keys,
  // key order, escapes and numeric spelling/precision.
  try { JSON.parse(text); } catch { fail('INVALID_JSON'); }

  const tokens = /"(?:[^"\\]|\\.)*"|[a-zA-Z0-9.+-]+|\S/g;
  const parts = [];
  let previous = '', depth = 0, length = 0;
  let match;
  while ((match = tokens.exec(text))) {
    const token = match[0];
    const afterOpen = previous === '{' || previous === '[';
    const closing = token === '}' || token === ']';
    if (closing) depth--;
    const newline = closing ? !afterOpen : afterOpen || previous === ',';
    const prefix = newline ? '\n' + '  '.repeat(depth) : previous === ':' ? ' ' : '';
    length += prefix.length + token.length;
    if (length > MAX_JSON_LENGTH) fail('JSON_LIMIT');
    parts.push(prefix, token);
    if (token === '{' || token === '[') {
      if (++depth > MAX_JSON_DEPTH) fail('JSON_LIMIT');
    }
    previous = token;
  }
  return parts.join('');
}

// Fold one code point at a time (no contextual final sigma), without growing
// the string: e.g. lowercasing U+0130 would shift all subsequent offsets.
function foldCase(value) {
  if (/^[\x00-\x7f]*$/.test(value)) return value.toLowerCase();
  return value.replace(/\p{Cased}/gu, ch => {
    const lower = ch.toLowerCase();
    if (lower.length !== ch.length) return ch;
    return lower === 'ς' ? 'σ' : lower;
  });
}

/** Literal, non-overlapping [start, end) ranges in the original UTF-16 text. */
export function findMatches(text, query, caseSensitive = false) {
  if (typeof text !== 'string' || typeof query !== 'string' || !query || query.length > text.length) return [];
  if (!caseSensitive) {
    text = foldCase(text);
    query = foldCase(query);
  }

  // KMP keeps repeated-prefix misses linear even for a page-sized query.
  const prefix = new Uint32Array(query.length);
  for (let i = 1, j = 0; i < query.length; i++) {
    while (j && query[i] !== query[j]) j = prefix[j - 1];
    if (query[i] === query[j]) j++;
    prefix[i] = j;
  }
  const matches = [];
  for (let i = 0, j = 0; i < text.length; i++) {
    while (j && text[i] !== query[j]) j = prefix[j - 1];
    if (text[i] === query[j]) j++;
    if (j === query.length) {
      matches.push({ start: i + 1 - j, end: i + 1 });
      j = 0;
    }
  }
  return matches;
}
