import { existsSync } from 'node:fs'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 })

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function requireString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string`)
  }
  return value
}

export function optionalString(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

export function optionalBoolean(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
  return value
}

export function optionalNumber(value, name, { integer = false, min, max } = {}) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`)
  if (integer && !Number.isInteger(value)) throw new Error(`${name} must be an integer`)
  if (min !== undefined && value < min) throw new Error(`${name} must be at least ${min}`)
  if (max !== undefined && value > max) throw new Error(`${name} must be at most ${max}`)
  return value
}

export function normalizeUrl(input) {
  const trimmed = requireString(input, 'url').trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function normalizeNavigableUrl(input) {
  const value = normalizeUrl(input)
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Browser URLs must use http or https')
  }
  if (url.username || url.password) throw new Error('Browser URLs must not contain credentials')
  return value
}

export function sanitizeSessionId(value) {
  const id = value === undefined || value === null ? 'default' : String(value).trim()
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(id)) {
    throw new Error('sessionId must use 1-40 characters from A-Z, a-z, 0-9, dot, underscore, or hyphen')
  }
  return id
}

export function truncateText(text, maxChars = 24000) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const suffix = `\n… [truncated ${value.length - maxChars} characters]`
  return value.slice(0, Math.max(0, maxChars - suffix.length)) + suffix
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function safeJsonValue(value, maxChars = 24000) {
  try {
    const encoded = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return item.toString()
      if (typeof item === 'undefined') return null
      return item
    })
    if (encoded === undefined) return null
    if (encoded.length > maxChars) {
      return { truncated: true, preview: truncateText(encoded, maxChars) }
    }
    return JSON.parse(encoded)
  } catch {
    return truncateText(String(value), maxChars)
  }
}

/**
 * DSH tool outputs must be lossless JSON: no undefined object properties, no
 * non-finite numbers, and no function/symbol values. Strip those recursively
 * at the tool boundary so optional result fields never fail output validation.
 */
export function cleanJson(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => cleanJson(item) ?? null)
  if (isPlainObject(value)) {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      const cleaned = cleanJson(item)
      if (cleaned !== undefined) result[key] = cleaned
    }
    return result
  }
  return value
}

function isWithin(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function realpathOfNearestExisting(target) {
  let probe = path.resolve(target)
  while (!existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return realpath(probe)
}

/**
 * Resolve a user/model supplied path inside the session workspace unless the
 * plugin config explicitly allows host-wide paths. Existing symlinks are
 * resolved, so a link inside the workspace cannot escape it silently.
 */
export async function resolveWorkspacePath(raw, cwd, {
  allowOutside = false,
  mustExist = false,
  ensureParent = false,
  label = 'path',
} = {}) {
  const input = requireString(raw, label)
  const root = path.resolve(cwd)
  const target = path.resolve(root, input)
  if (!allowOutside) {
    if (!isWithin(root, target)) {
      throw new Error(`${label} must stay inside the session workspace (${root}); set allowOutsideWorkspace to permit other host paths`)
    }
    const rootReal = await realpath(root)
    let targetInfo
    try {
      targetInfo = await lstat(target)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (targetInfo?.isSymbolicLink()) {
      let resolved
      try {
        resolved = await realpath(target)
      } catch {
        throw new Error(`${label} must not be a dangling symlink: ${target}`)
      }
      if (!isWithin(rootReal, resolved)) {
        throw new Error(`${label} resolves through a symlink outside the session workspace`)
      }
      if (!mustExist) {
        throw new Error(`${label} must not be a symlink for writing: ${target}`)
      }
    } else {
      const probe = mustExist ? target : path.dirname(target)
      const probeReal = await realpathOfNearestExisting(probe)
      if (!isWithin(rootReal, probeReal)) {
        throw new Error(`${label} resolves through a symlink outside the session workspace`)
      }
    }
  }
  if (mustExist) {
    const info = await stat(target)
    if (!info.isFile()) throw new Error(`${label} must be an existing file: ${target}`)
  }
  if (ensureParent) await mkdir(path.dirname(target), { recursive: true })
  return target
}

export async function resolveWorkspaceDirectory(raw, cwd, {
  allowOutside = false,
  create = true,
  label = 'directory',
} = {}) {
  const input = requireString(raw, label)
  const root = path.resolve(cwd)
  const target = path.resolve(root, input)
  if (!allowOutside) {
    if (!isWithin(root, target)) {
      throw new Error(`${label} must stay inside the session workspace (${root}); set allowOutsideWorkspace to permit other host paths`)
    }
    const rootReal = await realpath(root)
    const probeReal = await realpathOfNearestExisting(target)
    if (!isWithin(rootReal, probeReal)) {
      throw new Error(`${label} resolves through a symlink outside the session workspace`)
    }
  }
  if (create) await mkdir(target, { recursive: true })
  return target
}

export function defaultExportPath(cwd, prefix, extension) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const nonce = randomBytes(3).toString('hex')
  return path.join(path.resolve(cwd), '.oasis', 'exports', `${prefix}-${stamp}-${nonce}.${extension}`)
}

export function safeFileStem(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'default'
}

export async function withTimeout(promise, timeoutMs, label = 'operation') {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolve(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}
