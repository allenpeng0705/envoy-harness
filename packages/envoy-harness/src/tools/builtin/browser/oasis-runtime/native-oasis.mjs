import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { waitForExit, withTimeout } from './util.mjs'

const require = createRequire(import.meta.url)
const oasisPackagePath = require.resolve('@oasiswww/browser/package.json')
const oasisPackage = require('@oasiswww/browser/package.json')
const OASIS_BIN = path.resolve(path.dirname(oasisPackagePath), oasisPackage.bin.oasis)

const PAGE_TARGET_RE = /Oasis CDP page target:\s*(ws:\/\/\S+)/u

/**
 * A native `oasis serve` session: the full Oasis.* CDP surface, not the
 * six-method Playwright bridge. Used for stroke/strokeBatch, grid crops,
 * clickPoint, and the other native spatial methods.
 */
export class NativeOasisSession {
  constructor({ id, agentKey, cwd, config, launchOptions = {}, logger = null }) {
    this.id = id
    this.agentKey = agentKey
    this.cwd = cwd
    this.config = config
    this.launchOptions = launchOptions
    this.logger = logger
    this.child = null
    this.ws = null
    this.wsUrl = null
    this.pending = new Map()
    this.nextId = 0
    this.outputTail = ''
    this.startedAt = Date.now()
    this.closing = false
    this.dead = false
  }

  get actionTimeoutMs() {
    return this.config.actionTimeoutMs ?? 30000
  }

  _args() {
    const args = [OASIS_BIN, 'serve']
    if (this.launchOptions.url) args.push(this.launchOptions.url)
    args.push('--port=0')
    if (this.launchOptions.headless !== false) args.push('--headless')
    if (!this.launchOptions.profileDir) args.push('--ephemeral')
    if (this.launchOptions.profileDir) args.push(`--profile-dir=${this.launchOptions.profileDir}`)
    if (this.launchOptions.downloadsDir) args.push(`--downloads-dir=${this.launchOptions.downloadsDir}`)
    if (this.launchOptions.cookiesFile) args.push(`--cookies-file=${this.launchOptions.cookiesFile}`)
    if (this.launchOptions.viewport) {
      args.push(`--viewport=${this.launchOptions.viewport.width}x${this.launchOptions.viewport.height}`)
    }
    if (this.launchOptions.colorScheme) args.push(`--color-scheme=${this.launchOptions.colorScheme}`)
    if (this.launchOptions.userAgent) args.push(`--user-agent=${this.launchOptions.userAgent}`)
    if (this.launchOptions.proxy) args.push(`--proxy=${this.launchOptions.proxy}`)
    if (this.launchOptions.allowPrivateNetwork) args.push('--allow-private-network')
    if (this.launchOptions.strict === true) args.push('--strict')
    return args
  }

  async start() {
    if (this.ws) return
    if (this.child) throw new Error('Native Oasis session is already starting')
    const args = this._args()
    this.child = spawn(process.execPath, args, {
      cwd: this.cwd,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let endpointResolve
    let endpointReject
    let settled = false
    const endpointPromise = new Promise((resolve, reject) => {
      endpointResolve = resolve
      endpointReject = reject
    })
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const consume = chunk => {
      const text = chunk.toString()
      this.outputTail = (this.outputTail + text).slice(-16000)
      const match = PAGE_TARGET_RE.exec(this.outputTail)
      if (match) finish(endpointResolve, match[1])
    }
    this.child.stdout.on('data', consume)
    this.child.stderr.on('data', consume)
    this.child.on('error', error => finish(endpointReject, error))
    this.child.on('exit', (code, signal) => {
      this.dead = true
      if (!settled) {
        finish(endpointReject, new Error(`Native Oasis exited before its CDP endpoint was ready (code ${code}, signal ${signal}). ${this.outputTail.slice(-3000)}`))
      } else if (!this.closing) {
        this.logger?.warn?.(`Native Oasis session "${this.id}" exited unexpectedly (code ${code}, signal ${signal}).`)
      }
    })
    try {
      this.wsUrl = await withTimeout(endpointPromise, this.config.startupTimeoutMs ?? 30000, 'Native Oasis startup')
      await this._connect(this.wsUrl)
    } catch (error) {
      await this.close()
      throw error
    }
  }

  async _connect(wsUrl) {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error(`Native Oasis WebSocket failed to connect: ${wsUrl}`)), { once: true })
    })
    this.ws = ws
    ws.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id === undefined || !this.pending.has(message.id)) return
      const pending = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(`Native Oasis CDP error: ${JSON.stringify(message.error)}`))
      else pending.resolve(message.result)
    })
    ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('Native Oasis WebSocket closed'))
      this.pending.clear()
      this.dead = true
    })
    ws.addEventListener('error', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('Native Oasis WebSocket error'))
      this.pending.clear()
    })
  }

  async send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error('Native Oasis session is not connected. Use action "launch" or "open" first.')
    }
    const id = ++this.nextId
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    try {
      this.ws.send(JSON.stringify({ id, method, params }))
      return await withTimeout(promise, this.actionTimeoutMs, `Native Oasis ${method}`)
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
  }

  async close() {
    if (this.closing) return
    this.closing = true
    try {
      if (this.ws) {
        try { this.ws.close() } catch {}
        this.ws = null
      }
      if (this.child && this.child.exitCode === null) {
        try { this.child.kill('SIGTERM') } catch {}
        const stopped = await waitForExit(this.child, 2000)
        if (!stopped) {
          try { this.child.kill('SIGKILL') } catch {}
          await waitForExit(this.child, 1000)
        }
      }
    } finally {
      this.dead = true
      this.child = null
    }
  }
}
