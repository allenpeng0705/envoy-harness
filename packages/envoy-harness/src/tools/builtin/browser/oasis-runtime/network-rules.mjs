import { readFile, stat } from 'node:fs/promises'
import { createOasisRequestPolicy } from './request-policy.mjs'
import { isPlainObject, resolveWorkspacePath } from './util.mjs'

const RESOURCE_TYPES = new Set(['document', 'iframe', 'stylesheet', 'script', 'image', 'font', 'fetch', 'xhr', 'worker', 'websocket', 'other'])
const MAX_RULES = 50
const MAX_BODY = 1024 * 1024

export function validateHeaders(headers, label = 'headers') {
  if (!isPlainObject(headers)) throw new Error(`${label} must be an object`)
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) throw new Error(`${label}: invalid header name ${name}`)
    if (typeof value !== 'string' || /[\r\n\0]/u.test(value)) throw new Error(`${label}: invalid value for ${name}`)
    if (['host', 'content-length', 'connection', 'proxy-authorization'].includes(name.toLowerCase())) {
      throw new Error(`${label}: ${name} cannot be overridden`)
    }
    out[name] = value
  }
  return out
}

function globRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

export async function prepareNetworkRules(rules, { cwd, allowOutside = false } = {}) {
  if (!Array.isArray(rules)) throw new Error('network rules must be an array')
  if (rules.length > MAX_RULES) throw new Error(`at most ${MAX_RULES} network rules are allowed`)
  const ids = new Set()
  const out = []
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    if (!isPlainObject(rule)) throw new Error(`network rule ${i} must be an object`)
    const allowed = new Set(['id', 'url', 'contains', 'origin', 'method', 'resourceType', 'frameUrl', 'action', 'status', 'headers', 'body', 'bodyPath', 'reason'])
    for (const key of Object.keys(rule)) {
      if (!allowed.has(key)) throw new Error(`network rule ${i}: unknown field ${key}`)
    }
    const id = rule.id === undefined ? `rule-${i + 1}-${Math.random().toString(36).slice(2, 8)}` : String(rule.id)
    if (ids.has(id)) throw new Error(`duplicate network rule id: ${id}`)
    ids.add(id)
    if (!['allow', 'deny', 'fulfill', 'headers'].includes(rule.action)) {
      throw new Error(`network rule ${i}: action must be allow, deny, fulfill, or headers`)
    }
    const prepared = { id, action: rule.action }
    for (const key of ['url', 'contains', 'origin', 'method', 'frameUrl', 'reason']) {
      if (rule[key] !== undefined) {
        if (typeof rule[key] !== 'string' || !rule[key] || rule[key].length > 2000) throw new Error(`network rule ${i}: ${key} must be a non-empty string`)
        prepared[key] = rule[key]
      }
    }
    if (prepared.origin !== undefined) {
      const origin = new URL(prepared.origin)
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(origin.protocol)) throw new Error('network rule origin must be an HTTP or WebSocket origin')
      prepared.origin = origin.origin
    }
    if (rule.resourceType !== undefined) {
      const types = Array.isArray(rule.resourceType) ? rule.resourceType : [rule.resourceType]
      if (!types.length || types.some(t => !RESOURCE_TYPES.has(t))) throw new Error(`network rule ${i}: invalid resourceType`)
      prepared.resourceType = types
    }
    if (!prepared.url && !prepared.contains && !prepared.origin && !prepared.resourceType && !prepared.frameUrl) {
      throw new Error(`network rule ${i} needs a match condition (url, contains, origin, resourceType, or frameUrl)`)
    }
    if (rule.action === 'headers' && !prepared.origin) {
      throw new Error(`network rule ${i}: header rules require an origin`)
    }
    if (rule.headers !== undefined) prepared.headers = validateHeaders(rule.headers)
    if (rule.action === 'headers' && !prepared.headers) throw new Error(`network rule ${i}: headers are required`)
    if (rule.action === 'allow' && prepared.headers) throw new Error(`network rule ${i}: use action "headers" to inject request headers`)
    if (rule.action === 'fulfill') {
      const status = rule.status ?? 200
      if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error(`network rule ${i}: status must be 200-599`)
      prepared.status = status
      if (rule.body !== undefined && rule.bodyPath !== undefined) throw new Error(`network rule ${i}: use body or bodyPath`)
      if (rule.bodyPath !== undefined) {
        const file = await resolveWorkspacePath(String(rule.bodyPath), cwd, { allowOutside, mustExist: true, label: 'mock bodyPath' })
        if ((await stat(file)).size > MAX_BODY) throw new Error('mock response exceeds 1 MiB')
        prepared.bodyBase64 = (await readFile(file)).toString('base64')
      } else {
        const body = rule.body === undefined ? '' : typeof rule.body === 'string' ? rule.body : JSON.stringify(rule.body)
        if (Buffer.byteLength(body) > MAX_BODY) throw new Error('mock response exceeds 1 MiB')
        prepared.bodyBase64 = Buffer.from(body).toString('base64')
        if (rule.body !== undefined && typeof rule.body !== 'string' && !prepared.headers) {
          prepared.headers = { 'content-type': 'application/json' }
        }
      }
    }
    out.push(prepared)
  }
  return out
}

export function normalizeResourceType(type) {
  const t = String(type ?? 'other').toLowerCase()
  if (t === 'xhr') return 'xhr'
  if (RESOURCE_TYPES.has(t)) return t
  return 'other'
}

export function matchesRule(rule, request) {
  let url
  try { url = new URL(request.url) } catch { return false }
  if (rule.url && !globRegex(rule.url).test(url.href)) return false
  if (rule.contains && !url.href.includes(rule.contains)) return false
  if (rule.origin) {
    const comparable = url.protocol === 'ws:' ? `http:${url.href.slice(3)}` : url.protocol === 'wss:' ? `https:${url.href.slice(4)}` : url.href
    if (url.origin !== rule.origin && new URL(comparable).origin !== rule.origin) return false
  }
  if (rule.method && rule.method.toUpperCase() !== String(request.method ?? 'GET').toUpperCase()) return false
  if (rule.resourceType && !rule.resourceType.includes(normalizeResourceType(request.resourceType))) return false
  if (rule.frameUrl && (!request.frameUrl || !globRegex(rule.frameUrl).test(request.frameUrl))) return false
  return true
}

export class NetworkController {
  constructor({ allowPrivateNetwork = false, blockedHostnames = [], rules = [], onEvent = () => {} } = {}) {
    this.base = createOasisRequestPolicy({ allowPrivateNetwork, blockedHostnames })
    this.rules = [...rules]
    this.onEvent = onEvent
  }

  decide(request) {
    try {
      const base = this.base(request)
      if (base !== 'allow') {
        this.onEvent('blocked', { url: request.url, method: request.method, reason: base.reason })
        return base
      }
      const headers = {}
      let hasHeaders = false
      for (const rule of this.rules) {
        if (!matchesRule(rule, request)) continue
        if (rule.action === 'headers') {
          Object.assign(headers, rule.headers)
          hasHeaders = true
          continue
        }
        if (rule.action === 'deny') {
          this.onEvent('blocked', { url: request.url, method: request.method, rule: rule.id, reason: rule.reason ?? 'blocked by network rule' })
          return { action: 'deny', reason: rule.reason ?? `blocked by network rule ${rule.id}` }
        }
        if (rule.action === 'fulfill') {
          this.onEvent('mock', { url: request.url, method: request.method, rule: rule.id, status: rule.status })
          return { action: 'fulfill', status: rule.status, headers: rule.headers ?? {}, body: Buffer.from(rule.bodyBase64 ?? '', 'base64') }
        }
        break
      }
      return hasHeaders ? { action: 'allow', headers } : 'allow'
    } catch (error) {
      return { action: 'deny', reason: `request policy failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  set(rules) {
    if (rules.length > MAX_RULES) throw new Error(`at most ${MAX_RULES} network rules are allowed`)
    const ids = new Set()
    for (const rule of rules) {
      if (ids.has(rule.id)) throw new Error(`duplicate network rule id: ${rule.id}`)
      ids.add(rule.id)
    }
    this.rules = [...rules]
  }

  list() {
    return this.rules.map(rule => {
      const { bodyBase64, headers, ...rest } = rule
      return {
        ...rest,
        ...(headers ? { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, rule.action === 'headers' ? '[redacted]' : v])) } : {}),
        ...(bodyBase64 !== undefined ? { bodyBytes: Buffer.from(bodyBase64, 'base64').length } : {}),
      }
    })
  }
}
