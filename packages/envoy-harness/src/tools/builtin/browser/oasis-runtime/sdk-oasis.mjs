import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { EventBuffer, browserEnvironment } from './events.mjs'
import { waitForExit } from './util.mjs'

const CHILD = fileURLToPath(new URL('./sdk-oasis-child.mjs', import.meta.url))

export class SdkOasisSession {
  constructor({ id, agentKey, cwd, config, launchOptions = {}, logger = null }) {
    this.id = id
    this.agentKey = agentKey
    this.cwd = cwd
    this.config = config
    this.launchOptions = launchOptions
    this.logger = logger
    this.backend = 'sdk'
    this.child = null
    this.ws = null
    this.pending = new Map()
    this.nextId = 0
    this.dead = false
    this.closing = false
    this.paused = false
    this.events = new EventBuffer()
    this.outputTail = ''
    this.startedAt = Date.now()
  }

  isActive() {
    return !this.dead && !this.closing && Boolean(this.child?.connected)
  }

  async start() {
    if (this.child) throw new Error('Oasis SDK session is already started')
    const child = fork(CHILD, [], {
      cwd: this.cwd,
      env: browserEnvironment(),
      execArgv: ['--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
      detached: process.platform !== 'win32',
    })
    this.child = child
    const collect = chunk => { this.outputTail = (this.outputTail + chunk.toString()).slice(-12000) }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('message', message => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'event') {
        this.events.append(message.event)
        return
      }
      if (message.type !== 'result') return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        const error = new Error(message.error.message)
        if (message.error.code) error.code = message.error.code
        pending.reject(error)
      } else pending.resolve(message.result)
    })
    child.on('error', error => this._fail(error))
    child.on('exit', (code, signal) => {
      this._fail(new Error(`Oasis SDK session exited (code ${code}, signal ${signal}). ${this.outputTail.slice(-2000)}`))
    })

    const l = this.launchOptions
    const launch = {}
    for (const key of ['url', 'html', 'baseUrl', 'headless', 'viewport', 'colorScheme', 'profileDir', 'downloadsDir', 'cookiesFile', 'userAgent', 'proxy', 'useEnvProxy', 'strict', 'allowPrivateNetwork']) {
      if (l[key] !== undefined) launch[key] = l[key]
    }
    launch.callTimeoutMs = this.config.actionTimeoutMs ?? 30000
    try {
      await this._request({
        type: 'start',
        init: {
          cwd: this.cwd,
          launch,
          blockedHostnames: this.config.blockedHostnames ?? [],
          allowOutside: this.config.allowOutsideWorkspace === true,
          networkRules: l.networkRules ?? [],
          watchers: l.watchers ?? [],
          dialog: l.dialog,
          storageState: l.storageState,
          readOnly: l.readOnly === true,
        },
      }, Math.max(this.config.startupTimeoutMs ?? 30000, this.config.actionTimeoutMs ?? 30000))
      // Authentication is only needed during startup.
      delete this.launchOptions.storageState
    } catch (error) {
      await this.close()
      throw error
    }
  }

  _request(message, timeoutMs = this.config.actionTimeoutMs ?? 30000) {
    if (!this.isActive()) return Promise.reject(new Error('Oasis SDK session is not connected. Use action "launch" or "open" first.'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Oasis SDK ${message.method ?? message.action ?? message.type} timed out after ${timeoutMs}ms`))
        void this.close()
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.send({ ...message, id }, error => {
          if (error && this.pending.has(id)) {
            clearTimeout(timer)
            this.pending.delete(id)
            reject(error)
          }
        })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  send(method, params = {}) {
    return this._request({ type: 'send', method, params }, (this.config.actionTimeoutMs ?? 30000) + 5000)
  }

  async invoke(action, params = {}) {
    const base = this.config.actionTimeoutMs ?? 30000
    const wait = action === 'wait'
      ? Math.max(params.timeoutMs ?? 30000, params.ms ?? 0)
      : action === 'act' && params.wait === true
        ? (params.timeoutMs ?? 30000) + base
        : 0
    const result = await this._request(
      { type: 'invoke', action, params },
      Math.max(base, wait) + 5000,
    )
    if (action === 'viewer') this.paused = result?.paused === true
    return result
  }

  setReadOnly(readOnly) {
    if (this.isActive()) {
      try { this.child.send({ type: 'permissions', readOnly }) } catch {}
    }
  }

  _fail(error) {
    this.dead = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    if (!this.closing && this.child) this.logger?.warn?.(error.message)
  }

  async close() {
    if (this.closing) return this._closingPromise
    this.closing = true
    this._closingPromise = (async () => {
      const child = this.child
      if (child && child.exitCode === null && child.signalCode === null) {
        try { if (child.connected) child.send({ type: 'close' }) } catch {}
        if (!(await waitForExit(child, 1500))) {
          this._kill(child, 'SIGTERM')
          if (!(await waitForExit(child, 1000))) {
            this._kill(child, 'SIGKILL')
            await waitForExit(child, 1000)
          }
        }
      }
      // Remove any remaining Oasis workers, including those left by a crashed child.
      if (child && process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGTERM') } catch {}
      }
      this.dead = true
      this._fail(new Error('Oasis SDK session closed'))
      this.child = null
    })()
    return this._closingPromise
  }

  _kill(child, signal) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      try { child.kill(signal) } catch {}
    }
  }
}
