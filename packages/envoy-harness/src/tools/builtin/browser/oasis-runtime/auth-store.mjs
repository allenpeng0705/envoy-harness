import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isPlainObject } from './util.mjs'

const DAY = 24 * 60 * 60 * 1000

function checkName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/u.test(name) || name === '.' || name === '..') {
    throw new Error('auth name must use 1-64 letters, digits, dots, underscores, or hyphens')
  }
  return name
}

export function cookieMetadata(cookies = []) {
  return cookies.map(({ name, domain, path: cookiePath, expires, httpOnly, secure, sameSite }) => ({
    name, domain, path: cookiePath, expires, httpOnly, secure, sameSite, value: '[redacted]',
  }))
}

export function validateCookies(cookies) {
  if (!Array.isArray(cookies) || cookies.length > 500) throw new Error('cookies must be an array of at most 500 entries')
  return cookies.map((cookie, i) => {
    if (!isPlainObject(cookie) || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') {
      throw new Error(`cookies[${i}] requires name and value`)
    }
    if (cookie.url === undefined && cookie.domain === undefined) throw new Error(`cookies[${i}] requires url or domain`)
    if (cookie.url !== undefined) {
      const url = new URL(String(cookie.url))
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`cookies[${i}].url must be HTTP or HTTPS`)
    }
    return cookie
  })
}

export function validateStorageState(state) {
  if (!isPlainObject(state) || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    throw new Error('storage state must contain cookies and origins arrays')
  }
  validateCookies(state.cookies)
  for (const origin of state.origins) {
    if (!isPlainObject(origin) || typeof origin.origin !== 'string' || !Array.isArray(origin.localStorage)) {
      throw new Error('invalid storage state origin')
    }
    for (const item of origin.localStorage) {
      if (!isPlainObject(item) || typeof item.name !== 'string' || typeof item.value !== 'string') {
        throw new Error('invalid localStorage entry')
      }
    }
  }
  return state
}

export class AuthStore {
  constructor({ cwd, agentKey, scope = 'session' }) {
    if (scope !== 'session' && scope !== 'workspace') {
      throw new Error('auth scope must be "session" or "workspace"')
    }
    this.cwd = cwd
    this.agentKey = agentKey
    this.scope = scope
  }

  async workspace() {
    let workspace = path.resolve(this.cwd)
    try { workspace = await realpath(workspace) } catch {}
    return workspace
  }

  async directory() {
    const workspace = await this.workspace()
    const root = process.env.ENVOY_OASIS_AUTH_DIR || path.join(os.homedir(), '.config', 'envoy-harness', 'oasis-auth')
    // Absolute workspace paths cannot start with NUL, so shared logins occupy
    // a separate namespace from existing session-scoped logins.
    const identity = this.scope === 'workspace'
      ? `\0workspace\0${workspace}`
      : `${workspace}\0${this.agentKey}`
    const scope = createHash('sha256').update(identity).digest('hex').slice(0, 32)
    const dir = path.join(root, scope)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('invalid authentication storage directory')
    if (process.platform !== 'win32') await chmod(dir, 0o700)
    return dir
  }

  async save(name, state, ttlHours = 24 * 7) {
    checkName(name)
    validateStorageState(state)
    if (typeof ttlHours !== 'number' || !Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 90) {
      throw new Error('ttlHours must be greater than 0 and at most 2160')
    }
    const dir = await this.directory()
    const file = path.join(dir, `${name}.json`)
    const now = Date.now()
    const record = {
      version: 1,
      name,
      savedAt: now,
      expiresAt: now + ttlHours * DAY / 24,
      workspace: await this.workspace(),
      scope: this.scope,
      state,
    }
    const temp = path.join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
    return this.metadata(record)
  }

  metadata(record) {
    return {
      name: record.name,
      savedAt: new Date(record.savedAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      cookieCount: record.state.cookies.length,
      origins: record.state.origins.map(o => o.origin),
    }
  }

  async read(name) {
    checkName(name)
    const dir = await this.directory()
    const file = path.join(dir, `${name}.json`)
    let info
    try { info = await lstat(file) } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`No saved Oasis authentication named "${name}"`)
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('invalid authentication file')
    const record = JSON.parse(await readFile(file, 'utf8'))
    if (record.expiresAt <= Date.now()) {
      await rm(file, { force: true })
      throw new Error(`Saved Oasis authentication "${name}" has expired`)
    }
    validateStorageState(record.state)
    return record
  }

  /** Load a launch-time login. "workspace:<name>" selects a login shared by this workspace. */
  async loadForLaunch(value) {
    if (typeof value !== 'string') throw new Error('options.auth must be a saved authentication name')
    if (value.startsWith('workspace:')) {
      return new AuthStore({ cwd: this.cwd, agentKey: this.agentKey, scope: 'workspace' })
        .load(value.slice('workspace:'.length))
    }
    return this.load(value)
  }

  async load(name) {
    return (await this.read(name)).state
  }

  async list() {
    const dir = await this.directory()
    const out = []
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue
      try { out.push(this.metadata(await this.read(file.slice(0, -5)))) } catch {}
    }
    return out
  }

  async delete(name) {
    checkName(name)
    const dir = await this.directory()
    await rm(path.join(dir, `${name}.json`), { force: true })
    return { deleted: name }
  }
}
