import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { waitForExit, withTimeout } from './util.mjs'
import { EventBuffer, browserEnvironment } from './events.mjs'
import { NetworkController } from './network-rules.mjs'

const require = createRequire(import.meta.url)
const oasisPackagePath = require.resolve('@oasiswww/browser/package.json')
const oasisPackage = require('@oasiswww/browser/package.json')
const OASIS_BIN = path.resolve(path.dirname(oasisPackagePath), oasisPackage.bin.oasis)

const PAGE_TARGET_RE = /Oasis CDP page target:\s*(ws:\/\/\S+)/u

// oasis serve stores portable cookies when the destination is given as a URL.
function serveCookie(cookie) {
  if (cookie.url || !cookie.domain) return cookie
  const host = String(cookie.domain).replace(/^\./u, '')
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const { domain: _domain, ...rest } = cookie
  const result = {
    ...rest,
    url: `${cookie.secure ? 'https' : 'http'}://${hostname}${cookie.path || '/'}`,
  }
  if (String(cookie.domain).startsWith('.')) result.domain = cookie.domain
  if (result.expires === -1) delete result.expires
  if (result.sameSite === 'Unspecified') delete result.sameSite
  return result
}

async function setServeCookie(session, cookie) {
  const result = await session.send('Network.setCookie', serveCookie(cookie))
  if (result?.success === false) throw new Error(`Oasis could not set cookie "${cookie.name}"`)
}

/**
 * A native `oasis serve` session with the full Oasis.* CDP surface.
 * Used for stroke/strokeBatch, grid crops,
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
    this.backend = 'serve'
    this.paused = false
    this.events = new EventBuffer()
    this.stderrLine = ''
    this.intercepting = false
    this.pausedRequests = new Set()
    this.network = new NetworkController({
      allowPrivateNetwork: launchOptions.allowPrivateNetwork === true,
      blockedHostnames: config?.blockedHostnames ?? [],
      rules: launchOptions.networkRules ?? [],
      onEvent: (type, data) => this.events.push(type, data),
    })
  }

  isActive() {
    return !this.dead && this.ws?.readyState === 1
  }

  get actionTimeoutMs() {
    return this.config.actionTimeoutMs ?? 30000
  }

  _args() {
    const args = [OASIS_BIN, 'serve']
    if (this.launchOptions.url && !this._deferInitialNavigation()) args.push(this.launchOptions.url)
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
    if (this.launchOptions.locale) args.push(`--locale=${this.launchOptions.locale}`)
    if (this.launchOptions.timezone) args.push(`--timezone=${this.launchOptions.timezone}`)
    args.push('--diagnostics')
    return args
  }

  _deferInitialNavigation() {
    const l = this.launchOptions
    return Boolean(
      (l.networkRules && l.networkRules.length) ||
      l.storageState ||
      (this.config?.blockedHostnames && this.config.blockedHostnames.length),
    )
  }

  async start() {
    if (this.ws) return
    if (this.child) throw new Error('Native Oasis session is already starting')
    const args = this._args()
    this.child = spawn(process.execPath, args, {
      cwd: this.cwd,
      env: browserEnvironment(),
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
    this.child.stderr.on('data', chunk => {
      consume(chunk)
      this.stderrLine += chunk.toString()
      const lines = this.stderrLine.split('\n')
      this.stderrLine = (lines.pop() ?? '').slice(-16000)
      for (const line of lines) {
        const index = line.indexOf('oasis evidence: ')
        if (index < 0) continue
        try {
          const evidence = JSON.parse(line.slice(index + 'oasis evidence: '.length))
          if (evidence.kind === 'console') {
            const data = evidence.details?.data ?? {}
            this.events.push('console', {
              type: data.level ?? 'error',
              text: Array.isArray(data.values) ? data.values.map(v => typeof v === 'string' ? v : JSON.stringify(v)).join(' ') : evidence.message,
            })
          } else {
            this.events.push('diagnostic', evidence)
          }
        } catch {
          // Ignore incomplete or non-JSON diagnostic output.
        }
      }
    })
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
      try {
        const deferred = this._deferInitialNavigation()
        await this.send('Page.enable')
        if (this.launchOptions.storageState) {
          for (const cookie of this.launchOptions.storageState.cookies) {
            await setServeCookie(this, cookie)
          }
          delete this.launchOptions.storageState
        }
        await this._syncInterception()
        if (this.launchOptions.url && deferred) {
          await this.send('Page.navigate', { url: this.launchOptions.url })
        }
      } catch (error) {
        await this.close()
        throw error
      }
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
      if (message.id === undefined) {
        if (typeof message.method === 'string') this._onEvent(message)
        return
      }
      if (!this.pending.has(message.id)) return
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

  _onEvent(message) {
    const params = message.params ?? {}
    switch (message.method) {
      case 'Fetch.requestPaused':
        void this._handlePaused(params)
        return
      case 'Page.frameNavigated':
        this.events.push('navigate', { url: params.frame?.url, frameId: params.frame?.id })
        return
      case 'Page.loadEventFired':
        this.events.push('load', params)
        return
      case 'Network.requestWillBeSent':
        this.events.push('request', {
          requestId: params.requestId,
          url: params.request?.url,
          method: params.request?.method,
          headers: params.request?.headers,
          resourceType: params.type,
        })
        return
      case 'Network.responseReceived':
        this.events.push('response', {
          requestId: params.requestId,
          url: params.response?.url,
          status: params.response?.status,
          headers: params.response?.headers,
          resourceType: params.type,
        })
        return
      case 'Network.loadingFailed':
        this.events.push('requestfailed', params)
        return
      default:
        this.events.push('cdp', { method: message.method, params })
    }
  }

  async _handlePaused(params) {
    const requestId = params.requestId
    this.pausedRequests.add(requestId)
    try {
      const request = params.request ?? {}
      const decision = this.closing
        ? { action: 'deny', reason: 'session closing' }
        : this.network.decide({
            url: request.url,
            method: request.method ?? 'GET',
            resourceType: params.resourceType,
            frameUrl: null,
            resolvedAddresses: [],
          })
      if (decision === 'allow') {
        await this.send('Fetch.continueRequest', { requestId })
      } else if (decision.action === 'allow') {
        const headers = { ...(request.headers ?? {}) }
        for (const [name, value] of Object.entries(decision.headers ?? {})) {
          for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing]
          }
          headers[name] = value
        }
        await this.send('Fetch.continueRequest', {
          requestId,
          headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })),
        })
      } else if (decision.action === 'fulfill') {
        await this.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: decision.status,
          responseHeaders: Object.entries(decision.headers ?? {}).map(([name, value]) => ({ name, value: String(value) })),
          body: Buffer.from(decision.body ?? '').toString('base64'),
        })
        this.events.push('response', {
          url: request.url,
          status: decision.status,
          headers: decision.headers ?? {},
          resourceType: params.resourceType,
          mocked: true,
        })
      } else {
        await this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      }
    } catch (error) {
      this.events.push('error', { message: `Request interception failed: ${error instanceof Error ? error.message : String(error)}` })
      try { await this.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }) } catch {}
    } finally {
      this.pausedRequests.delete(requestId)
    }
  }

  async _syncInterception() {
    const needed = this.network.rules.length > 0 || (this.config?.blockedHostnames?.length ?? 0) > 0
    if (needed && !this.intercepting) {
      await this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
      this.intercepting = true
    } else if (!needed && this.intercepting) {
      for (const requestId of [...this.pausedRequests]) {
        try { await this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) } catch {}
      }
      await this.send('Fetch.disable')
      this.intercepting = false
    }
  }

  async invoke(action, params = {}) {
    switch (action) {
      case 'network_set': {
        const previous = this.network.rules
        this.network.set(params.rules)
        try {
          await this._syncInterception()
        } catch (error) {
          this.network.rules = previous
          await this._syncInterception().catch(() => {})
          throw error
        }
        return { rules: this.network.list() }
      }
      case 'network_list':
        return { rules: this.network.list() }
      case 'network_raw':
        return { rules: this.network.rules }
      case 'cookies_get':
        return this.send('Network.getCookies', params.urls ? { urls: Array.isArray(params.urls) ? params.urls : [params.urls] } : {})
      case 'cookies_set':
        for (const cookie of params.cookies) await setServeCookie(this, cookie)
        return { updated: params.cookies.length }
      case 'cookies_clear':
        await this.send('Network.clearBrowserCookies')
        return { cleared: true }
      case 'storage_get': {
        const result = await this.send('Network.getCookies')
        return {
          state: {
            cookies: (result.cookies ?? []).map(c => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path ?? '/',
              expires: c.expires ?? -1,
              httpOnly: c.httpOnly === true,
              secure: c.secure === true,
              sameSite: c.sameSite ?? 'Unspecified',
            })),
            origins: [],
          },
          cookiesOnly: true,
        }
      }
      case 'storage_set':
        for (const cookie of params.state.cookies) await setServeCookie(this, cookie)
        return {
          restored: true,
          ...(params.state.origins.length ? { warning: 'The serve backend restores cookies only; localStorage was not restored.' } : {}),
        }
      case 'configure':
        if (params.colorScheme !== undefined) {
          throw new Error('Changing color scheme in a live session requires the SDK backend.')
        }
        if (params.viewport !== undefined) {
          await this.send('Emulation.setDeviceMetricsOverride', {
            width: params.viewport.width,
            height: params.viewport.height,
            deviceScaleFactor: 1,
            mobile: false,
          })
        }
        return { viewport: params.viewport }
      case 'frames':
        if (params.frame !== undefined) throw new Error('Inspecting an iframe requires the SDK backend.')
        return this.send('Page.getFrameTree')
      case 'wait': {
        if (params.ms !== undefined) {
          await new Promise(resolve => setTimeout(resolve, params.ms))
          return { waitedMs: params.ms }
        }
        if (params.event !== undefined) {
          return {
            event: await this.events.wait(
              e => e.type === params.event && (params.contains === undefined || JSON.stringify(e.data).toLowerCase().includes(String(params.contains).toLowerCase())),
              { timeoutMs: params.timeoutMs ?? 30000, cursor: params.cursor ?? this.events.sequence },
            ),
          }
        }
        throw new Error('The serve backend supports waiting for ms or event. Use the SDK backend for element, selector, and script waits.')
      }
      default:
        throw new Error(`${action} requires the SDK backend. Open a new session with options.backend="sdk".`)
    }
  }

  close() {
    if (this.closing) return this._closingPromise ?? Promise.resolve()
    this.closing = true
    this._closingPromise = this._close()
    return this._closingPromise
  }

  async _close() {
    try {
      for (const requestId of [...this.pausedRequests]) {
        try { await this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) } catch {}
      }
      if (this.ws) {
        try { this.ws.close() } catch {}
        this.ws = null
      }
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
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
