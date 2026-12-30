const MAX_TAGS = 12
const MAX_TAG_LENGTH = 24
const ENVIRONMENTS = new Set(['dev', 'test', 'prod', 'personal'])
const INVALID_TAG = /[\p{Cc}\p{Bidi_Control}\p{Cs}]/u
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => record(value) && Object.hasOwn(value, key) ? value[key] : undefined
const tagKey = tag => tag.toLowerCase()

function tagValue(value) {
  if (typeof value !== 'string' || INVALID_TAG.test(value)) return null
  const tag = value.normalize('NFKC').trim()
  if (!tag || INVALID_TAG.test(tag) || tag.includes(',') || Array.from(tag).length > MAX_TAG_LENGTH) return null
  return tag
}

// Input validation is atomic: callers must not accidentally save only the valid prefix.
export function parseTags(text) {
  if (typeof text !== 'string' || INVALID_TAG.test(text)) return { tags: [], error: 'invalid' }
  const tags = [], seen = new Set()
  for (const part of text.normalize('NFKC').split(',')) {
    const tag = part.trim()
    if (!tag) continue
    if (INVALID_TAG.test(tag)) return { tags: [], error: 'invalid' }
    if (Array.from(tag).length > MAX_TAG_LENGTH) return { tags: [], error: 'length' }
    const key = tagKey(tag)
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length > MAX_TAGS) return { tags: [], error: 'count' }
  }
  return { tags, error: null }
}

function storedTags(value) {
  // Salvage valid entries from damaged storage without coercing arbitrary values.
  const source = Array.isArray(value) ? value : typeof value === 'string' ? value.normalize('NFKC').split(',') : []
  const tags = [], seen = new Set()
  for (const item of source) {
    const tag = tagValue(item)
    if (tag === null || seen.has(tagKey(tag))) continue
    seen.add(tagKey(tag))
    tags.push(tag)
    if (tags.length === MAX_TAGS) break
  }
  return tags
}

function normalizedMark(value) {
  const favorite = own(value, 'favorite') === true
  const rawEnv = own(value, 'env')
  const env = ENVIRONMENTS.has(rawEnv) ? rawEnv : ''
  return { favorite, env, tags: storedTags(own(value, 'tags')) }
}

export function normalizeMarks(data) {
  if (!record(data)) return {}
  const entries = []
  for (const [id, value] of Object.entries(data)) {
    if (!id || !record(value)) continue
    const mark = normalizedMark(value)
    if (mark.favorite || mark.env || mark.tags.length) entries.push([id, mark])
  }
  // fromEntries keeps arbitrary host IDs as own data properties, including __proto__.
  return Object.fromEntries(entries)
}

export function lifecycleMarks(marks, action, result) {
  const next = { ...marks }
  if (action === 'purge') {
    // Other windows may still have live shells. Never drop their production guard.
    if (marks[result.id]?.env === 'prod') next[result.id] = { env:'prod' }
    else delete next[result.id]
  } else if (action === 'clone') {
    for (const { sourceId, id } of result.copies) if (marks[sourceId]) next[id] = marks[sourceId]
  }
  return normalizeMarks(next)
}

export function matchMark(mark, filter = {}) {
  const value = normalizedMark(mark)
  if (own(filter, 'favorite') === true && !value.favorite) return false
  const env = own(filter, 'env')
  if (env && (env === 'none' ? Boolean(value.env) : value.env !== env)) return false
  const tag = own(filter, 'tag')
  if (tag) {
    const wanted = tagValue(tag)
    if (wanted === null || !value.tags.some(item => tagKey(item) === tagKey(wanted))) return false
  }
  return true
}

export function collectTags(hosts, marks) {
  if (!Array.isArray(hosts)) return []
  const tags = new Map()
  for (const host of hosts) {
    if (!record(host) || host.deletedAt || typeof host.id !== 'string' || !host.id) continue
    for (const tag of normalizedMark(own(marks, host.id)).tags) {
      const key = tagKey(tag)
      if (!tags.has(key)) tags.set(key, tag)
    }
  }
  return [...tags].sort(([a], [b]) => a.localeCompare(b)).map(([, tag]) => tag)
}
