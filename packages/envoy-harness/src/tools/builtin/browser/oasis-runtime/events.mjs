import { isSensitiveSceneNode, redactOasisResult } from './redact.mjs'

const SECRET_KEY = /^(authorization|proxy-authorization|cookie|cookies|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|password|passwd|secret|client[-_]?secret|token|otp)$/iu
const SECRET_QUERY = /^(access_token|refresh_token|id_token|token|api_key|apikey|key|password|passwd|secret|code|auth|authorization|session|sessionid|sig|signature)$/iu

export function redactText(input) {
  let text = String(input ?? '')
  text = text.replace(/https?:\/\/[^\s"'<>]+/giu, raw => {
    try {
      const url = new URL(raw)
      let changed = false
      if (url.username || url.password) {
        url.username = ''
        url.password = ''
        changed = true
      }
      for (const key of [...url.searchParams.keys()]) {
        if (SECRET_QUERY.test(key)) {
          url.searchParams.set(key, '[redacted]')
          changed = true
        }
      }
      return changed ? url.toString() : raw
    } catch {
      return raw
    }
  })
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, '$1 [redacted]')
  text = text.replace(/\b(password|passwd|secret|access_token|refresh_token|api[_-]?key|authorization|set-cookie|cookie)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/giu, '$1$2[redacted]')
  return text
}

export function sanitize(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return null
  if (value instanceof Uint8Array) return { bytes: value.byteLength }
  if (depth > 12) return '[truncated]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1, seen))
    if (value instanceof Error) return { name: value.name, message: redactText(value.message), stack: redactText(value.stack ?? '') }
    const out = {}
    const sensitive = isSensitiveSceneNode(value)
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'function' || item === undefined) continue
      if (
        key.toLowerCase() === 'cookies' &&
        Array.isArray(item) &&
        item.every(cookie => cookie && typeof cookie === 'object' && cookie.value === '[redacted]')
      ) out[key] = sanitize(item, depth + 1, seen)
      else if (SECRET_KEY.test(key)) out[key] = '[redacted]'
      else if (sensitive && ['value', 'text', 'href', 'placeholder'].includes(key)) out[key] = '[redacted]'
      else if (sensitive && key === 'state' && item && typeof item === 'object') {
        const state = { ...item }
        delete state.value
        out[key] = sanitize(state, depth + 1, seen)
      } else out[key] = sanitize(item, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** Redact a scene diff, including its textual representation. */
export function sanitizeDiff(diff, snapshots = []) {
  if (!diff || typeof diff !== 'object') return diff
  const sensitive = new Set()
  const collect = node => {
    if (isSensitiveSceneNode(node)) {
      if (node.handle) sensitive.add(node.handle)
      if (node.name) sensitive.add(String(node.name))
    }
  }
  for (const snapshot of snapshots) for (const node of snapshot?.nodes ?? []) collect(node)
  for (const node of [...(diff.added ?? []), ...(diff.removed ?? []), ...(diff.changed ?? [])]) collect(node)
  const cleaned = sanitize(redactOasisResult(diff))
  if (typeof cleaned.text === 'string' && sensitive.size > 0) {
    cleaned.text = cleaned.text.split('\n').map(line => {
      const handle = /(?:^|[\s(])(@e\d+)(?=$|[\s)\]:,])/u.exec(line)?.[1]
      if ((handle && sensitive.has(handle)) || [...sensitive].some(s => !s.startsWith('@e') && line.includes(s))) {
        return line.replace(/\b(val|value|text)=("[^"]*"|'[^']*'|\S+)/gu, '$1="[redacted]"')
          .replace(/(->|→)\s*.*$/u, '$1 [redacted]')
      }
      return line
    }).join('\n')
  }
  return cleaned
}

export class EventBuffer {
  constructor({ maxEvents = 500, maxBytes = 1024 * 1024, maxEventBytes = 16000 } = {}) {
    this.maxEvents = maxEvents
    this.maxBytes = maxBytes
    this.maxEventBytes = maxEventBytes
    this.events = []
    this.bytes = 0
    this.sequence = 0
    this.generation = 0
    this.reported = 0
    this.listeners = new Set()
  }

  push(type, data = {}) {
    if (type === 'navigate') this.generation++
    let clean = sanitize(data)
    let encoded = JSON.stringify(clean) ?? 'null'
    if (Buffer.byteLength(encoded) > this.maxEventBytes) {
      clean = { truncated: true, preview: encoded.slice(0, Math.floor(this.maxEventBytes / 4)) }
      encoded = JSON.stringify(clean)
    }
    // Coalesce consecutive scene changes while keeping the newest revision.
    if (type === 'changed') {
      const last = this.events.at(-1)
      if (last && last.event.type === 'changed' && last.event.sequence > this.reported &&
          Date.now() - last.event.timestamp < 250) {
        this.events.pop()
        this.bytes -= last.size
        clean = { ...clean, coalesced: (last.event.data?.coalesced ?? 0) + 1 }
        encoded = JSON.stringify(clean)
      }
    }
    const event = {
      sequence: ++this.sequence,
      timestamp: Date.now(),
      generation: this.generation,
      type,
      data: clean,
    }
    const size = Buffer.byteLength(encoded)
    this.events.push({ event, size })
    this.bytes += size
    while (this.events.length > this.maxEvents || (this.bytes > this.maxBytes && this.events.length > 0)) {
      const removed = this.events.shift()
      this.bytes -= removed.size
    }
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch {}
    }
    return event
  }

  append(event) {
    this.sequence = Math.max(this.sequence, event.sequence)
    this.generation = event.generation ?? this.generation
    if (event.type === 'changed' && event.data?.coalesced > 0) {
      const last = this.events.at(-1)
      if (last && last.event.type === 'changed' && last.event.sequence > this.reported) {
        this.events.pop()
        this.bytes -= last.size
      }
    }
    const size = Buffer.byteLength(JSON.stringify(event.data) ?? 'null')
    this.events.push({ event, size })
    this.bytes += size
    while (this.events.length > this.maxEvents || (this.bytes > this.maxBytes && this.events.length > 0)) {
      this.bytes -= this.events.shift().size
    }
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch {}
    }
  }

  read({ cursor = 0, types, level, contains, limit = 100, clear = false } = {}) {
    if (!Number.isInteger(cursor) || cursor < 0) throw new Error('cursor must be a non-negative integer')
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be an integer from 1 to 500')
    const wanted = types === undefined ? null : new Set(Array.isArray(types) ? types : [types])
    const first = this.events[0]?.event.sequence ?? this.sequence + 1
    const matches = []
    let next = cursor
    let more = false
    for (const { event } of this.events) {
      if (event.sequence <= cursor) continue
      const data = event.data ?? {}
      const match =
        (!wanted || wanted.has(event.type)) &&
        (level === undefined || data.type === level || data.level === level) &&
        (contains === undefined || JSON.stringify(data).toLowerCase().includes(String(contains).toLowerCase()))
      if (match && matches.length >= limit) {
        more = true
        break
      }
      next = event.sequence
      if (match) matches.push(event)
    }
    if (!more) next = Math.max(next, this.sequence)
    const result = {
      events: matches,
      cursor: next,
      dropped: cursor + 1 < first,
      hasMore: more,
    }
    if (clear) this.clear()
    return result
  }

  wait(predicate, { timeoutMs = 30000, cursor = this.sequence } = {}) {
    for (const { event } of this.events) {
      if (event.sequence > cursor && predicate(event)) return Promise.resolve(event)
    }
    return new Promise((resolve, reject) => {
      const listener = event => {
        if (predicate(event)) {
          cleanup()
          resolve(event)
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`Timed out waiting for browser event after ${timeoutMs}ms`))
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.listeners.delete(listener)
      }
      this.listeners.add(listener)
    })
  }

  summary() {
    const counts = {}
    for (const { event } of this.events) {
      if (event.sequence <= this.reported) continue
      const d = event.data ?? {}
      let key = null
      if (event.type === 'pageerror') key = 'pageErrors'
      else if (event.type === 'console' && (d.type === 'error' || d.level === 'error')) key = 'consoleErrors'
      else if (event.type === 'requestfailed') key = 'failedRequests'
      else if (event.type === 'response' && Number(d.status) >= 400) key = 'httpErrors'
      else if (event.type === 'diagnostic') key = 'diagnostics'
      else if (event.type === 'download') key = 'downloads'
      else if (event.type === 'dialog') key = 'dialogs'
      else if (event.type === 'blocked') key = 'blockedRequests'
      else if (event.type === 'watch') key = 'watcherEvents'
      if (key) counts[key] = (counts[key] ?? 0) + 1
    }
    this.reported = this.sequence
    return Object.keys(counts).length ? { ...counts, cursor: this.sequence } : null
  }

  clear() {
    this.events = []
    this.bytes = 0
  }
}

export function browserEnvironment(extra = {}) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1', ...extra }
  delete env.OASIS_ALLOW_PRIVATE_NETWORK
  return env
}
