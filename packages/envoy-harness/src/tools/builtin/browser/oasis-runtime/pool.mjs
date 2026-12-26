import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserEnvironment, sanitize } from './events.mjs'
import { waitForExit, resolveWorkspacePath } from './util.mjs'
import { buildPdfOptions, timelineOptions } from './pdf-options.mjs'

const CHILD = fileURLToPath(new URL('./pool-child.mjs', import.meta.url))
const CONCURRENCY = 2
const MAX_QUEUE = 40
const MAX_POOLS = 4
const GLOBAL_CONCURRENCY = 4
const IDLE_MS = 2 * 60 * 1000

const pools = new Map()
let activeGlobal = 0
const globalWaiters = []

function killGroup(child, signal) {
  if (!child?.pid) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {}
}

class PoolProcess {
  constructor(key, { agentKey, cwd, request, config, dedicated }) {
    this.key = key
    this.agentKey = agentKey
    this.dedicated = dedicated
    this.pending = new Map()
    this.queue = []
    this.active = 0
    this.nextId = 0
    this.closed = false
    this.output = ''
    this.child = fork(CHILD, [], {
      cwd,
      env: browserEnvironment(),
      execArgv: ['--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
      detached: process.platform !== 'win32',
    })
    const collect = chunk => { this.output = (this.output + chunk.toString()).slice(-8000) }
    this.child.stdout?.on('data', collect)
    this.child.stderr?.on('data', collect)
    this.child.on('message', message => {
      if (message?.type !== 'result') return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        const error = new Error(message.error.message)
        error.code = message.error.code
        pending.reject(error)
      } else pending.resolve(message.result)
    })
    this.child.on('error', error => this.fail(error))
    this.child.on('exit', (code, signal) => {
      const error = new Error(`Oasis pool exited (code ${code}, signal ${signal}). ${this.output.slice(-1500)}`)
      error.code = 'OASIS_POOL_CRASHED'
      if (!this.closingPromise && process.platform !== 'win32') killGroup(this.child, 'SIGTERM')
      this.fail(error)
    })
    this.ready = this.request({
      type: 'init',
      dedicated,
      concurrency: CONCURRENCY,
      allowPrivateNetwork: request.allowPrivateNetwork === true,
      blockedHostnames: request.blockedHostnames ?? [],
      callTimeoutMs: config.printTimeoutMs ?? 120000,
    }, config.startupTimeoutMs ?? 30000)
    this.ready.catch(() => {})
  }

  request(message, timeoutMs) {
    if (this.closed || !this.child.connected) return Promise.reject(new Error('Oasis pool is closed'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error(`Oasis print timed out after ${timeoutMs}ms`)
        error.code = 'OASIS_TIMEOUT'
        reject(error)
        void this.close(true)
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

  fail(error) {
    this.closed = true
    clearTimeout(this.idleTimer)
    if (pools.get(this.key) === this) pools.delete(this.key)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const item of this.queue.splice(0)) item.reject(error)
  }

  async run(message, timeoutMs, signal) {
    if (this.closed) throw new Error('Oasis pool is closed')
    clearTimeout(this.idleTimer)
    const limit = this.dedicated ? 1 : CONCURRENCY
    if (this.active >= limit) {
      if (this.queue.length >= MAX_QUEUE) throw new Error('Oasis pool queue is full; retry after current jobs finish')
      await new Promise((resolve, reject) => {
        const item = {
          resolve: () => { signal?.removeEventListener('abort', abort); resolve() },
          reject: error => { signal?.removeEventListener('abort', abort); reject(error) },
        }
        const abort = () => {
          const index = this.queue.indexOf(item)
          if (index >= 0) this.queue.splice(index, 1)
          item.reject(new Error('Oasis print was aborted'))
        }
        signal?.addEventListener('abort', abort, { once: true })
        this.queue.push(item)
        if (signal?.aborted) abort()
      })
    } else {
      this.active++
    }

    let releaseGlobal
    const abort = () => {
      void this.close(true, new Error('Oasis print was aborted'))
    }
    try {
      releaseGlobal = await acquireGlobal(signal)
      if (signal?.aborted) throw new Error('Oasis print was aborted')
      signal?.addEventListener('abort', abort, { once: true })
      await this.ready
      if (signal?.aborted) throw new Error('Oasis print was aborted')
      return await this.request({ type: 'job', ...message, timeoutMs }, timeoutMs)
    } finally {
      signal?.removeEventListener('abort', abort)
      releaseGlobal?.()
      const next = this.queue.shift()
      if (next && !this.closed) next.resolve()
      else {
        if (next) next.reject(new Error('Oasis pool is closed'))
        this.active--
      }
      if (this.active === 0 && !this.closed) {
        if (this.dedicated) void this.close()
        else {
          this.idleTimer = setTimeout(() => { void this.close() }, IDLE_MS)
          this.idleTimer.unref?.()
        }
      }
    }
  }

  close(force = false, reason = new Error('Oasis pool is closed')) {
    if (this.closingPromise) return this.closingPromise
    this.fail(reason)
    this.closingPromise = (async () => {
      const child = this.child
      if (child.exitCode === null && child.signalCode === null) {
        if (!force && child.connected) {
          try { child.send({ type: 'close' }) } catch {}
          await waitForExit(child, 1500)
        }
        if (child.exitCode === null && child.signalCode === null) {
          killGroup(child, 'SIGTERM')
          if (!(await waitForExit(child, 1000))) {
            killGroup(child, 'SIGKILL')
            await waitForExit(child, 1000)
          }
        }
      }
      killGroup(child, 'SIGTERM')
    })()
    return this.closingPromise
  }
}

async function acquireGlobal(signal) {
  if (signal?.aborted) throw new Error('Oasis print was aborted')
  if (activeGlobal >= GLOBAL_CONCURRENCY) {
    if (globalWaiters.length >= MAX_QUEUE) throw new Error('Oasis pool queue is full; retry after current jobs finish')
    await new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => { signal?.removeEventListener('abort', abort); resolve() },
      }
      const abort = () => {
        const index = globalWaiters.indexOf(waiter)
        if (index >= 0) globalWaiters.splice(index, 1)
        reject(new Error('Oasis print was aborted'))
      }
      globalWaiters.push(waiter)
      signal?.addEventListener('abort', abort, { once: true })
    })
  } else activeGlobal++
  let released = false
  return () => {
    if (released) return
    released = true
    const next = globalWaiters.shift()
    if (next) next.resolve()
    else activeGlobal--
  }
}

function isReadOnlyJob(request) {
  return !(request.watchers ?? []).some(w => !['record', 'extract', 'finish'].includes(w.do?.action ?? 'record'))
}

async function getPool(opts, dedicated) {
  const { request, cwd, config, agentKey } = opts
  const security = {
    agentKey,
    cwd: path.resolve(cwd),
    allowPrivateNetwork: request.allowPrivateNetwork === true,
    blockedHostnames: request.blockedHostnames ?? [],
    proxy: request.proxy ?? null,
    useEnvProxy: request.useEnvProxy ?? null,
    allowOutside: config.allowOutsideWorkspace === true,
  }
  const key = dedicated
    ? `dedicated-${randomUUID()}`
    : createHash('sha256').update(JSON.stringify(security)).digest('hex')
  const existing = pools.get(key)
  if (existing && !existing.closed) return existing
  if (!dedicated && pools.size >= MAX_POOLS) {
    const idle = [...pools.values()].find(p => p.active === 0 && !p.closed)
    if (idle) await idle.close()
    else if ([...pools.values()].filter(p => !p.dedicated).length >= MAX_POOLS) {
      // Dedicated fallback avoids unbounded warm processes.
      return getPool(opts, true)
    }
  }
  // Another caller may have created the same pool while an idle pool closed.
  const raced = pools.get(key)
  if (raced && !raced.closed) return raced
  const pool = new PoolProcess(key, { agentKey, cwd, request, config, dedicated })
  pools.set(key, pool)
  return pool
}

async function localizedJob({ request, cwd, config, signal }) {
  const { NativeOasisSession } = await import('./native-oasis.mjs')
  if (!request.url) throw new Error('Localized Oasis printing requires a URL; inline HTML cannot use locale or timezone.')
  if (request.watchers?.length || request.dialog || request.extract?.length) {
    throw new Error('Locale and timezone cannot be combined with SDK watchers, dialogs, or element extraction.')
  }
  if (request.waitForFinish === true) {
    throw new Error('Locale and timezone cannot be combined with waitForFinish.')
  }
  for (const condition of request.waits ?? []) {
    if ((condition.ms === undefined && condition.event === undefined) || condition.frame !== undefined) {
      throw new Error('Localized printing supports only time and event waits. Use the SDK backend for other waits.')
    }
  }
  if (request.storageState?.origins?.length) {
    throw new Error('Localized printing cannot restore localStorage. Remove locale and timezone to use the SDK backend.')
  }
  const release = await acquireGlobal(signal)
  let session
  try {
    session = new NativeOasisSession({
      id: 'localized-print',
      agentKey: 'localized-print',
      cwd,
      config,
      launchOptions: {
        ...request,
        headless: true,
        locale: request.locale,
        timezone: request.timezone,
      },
    })
  } catch (error) {
    release()
    throw error
  }
  const abort = () => { void session.close() }
  let stopped = false
  signal?.addEventListener('abort', abort, { once: true })
  let timer
  try {
    const work = (async () => {
      await session.start()
      if (request.waitSelector !== undefined || request.waitScript !== undefined) {
        throw new Error('Localized printing supports waitMs; selector and script waits require the SDK backend.')
      }
      if (request.waitMs > 0) await session.invoke('wait', { ms: request.waitMs })
      for (const condition of request.waits ?? []) {
        await session.invoke('wait', condition)
      }
      const outputs = Array.isArray(request.outputs)
        ? request.outputs
        : [{ format: request.format ?? 'pdf', outputPath: request.outputPath }]
      const results = []
      for (const output of outputs) {
        const observation = await session.send('Oasis.observeSpatialScene', {
          mode: request.fullDocument ? 'document' : 'viewport',
          includeSnapshot: true,
          ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
        })
        const base = {
          ok: true,
          format: output.format,
          url: observation.url ?? observation.snapshot?.url ?? request.url,
          title: observation.title ?? observation.snapshot?.title ?? '',
          revision: observation.revision ?? observation.provenance?.revisionToken,
        }
        let data
        let result = { ...base }
        if (output.format === 'pdf') {
          const options = { ...(request.options ?? {}), ...(request.frames === undefined ? {} : { frames: request.frames }) }
          if (timelineOptions(options)) throw new Error('Localized PDF timelines are unavailable on the serve backend.')
          const pdf = buildPdfOptions(options)
          const raw = await session.send('Page.printToPDF', pdf)
          data = Buffer.from(raw.data, 'base64')
          result = { ...result, bytes: data.byteLength, options: pdf }
        } else if (output.format === 'png') {
          const raw = await session.send('Oasis.captureViewportImage', {
            fullDocument: request.fullDocument === true,
            ...(request.scale === undefined ? {} : { scale: request.scale }),
          })
          data = Buffer.from(raw.data, 'base64')
          result.bytes = data.byteLength
        } else if (output.format === 'sdl' || output.format === 'sdl-json') {
          const { redactSensitiveSketch, redactSensitiveSnapshot } = await import('./redact.mjs')
          if (output.format === 'sdl') {
            data = redactSensitiveSketch(observation.sketch ?? '', observation.snapshot?.nodes ?? [])
            result.text = data
          } else {
            result.json = redactSensitiveSnapshot(observation.snapshot)
            data = JSON.stringify(result.json, null, 2)
          }
        } else {
          throw new Error(`Localized ${output.format} output is unavailable on the serve backend.`)
        }
        if (output.outputPath) {
          const file = await resolveWorkspacePath(output.outputPath, cwd, {
            allowOutside: config.allowOutsideWorkspace === true,
            ensureParent: true,
            label: 'output path',
          })
          if (stopped || signal?.aborted) throw new Error('Oasis print was stopped')
          await mkdir(path.dirname(file), { recursive: true })
          if (stopped || signal?.aborted) throw new Error('Oasis print was stopped')
          await writeFile(file, data)
          result.outputPath = file
        } else if (output.format === 'pdf' || output.format === 'png') {
          throw new Error(`${output.format} output requires an output path`)
        }
        results.push(result)
      }
      const result = Array.isArray(request.outputs)
        ? { ok: true, url: results[0]?.url ?? request.url, title: results[0]?.title ?? '', outputs: results }
        : results[0]
      if (request.diagnostics) result.diagnostics = sanitize(session.events.read({ limit: 100 }).events)
      return result
    })()
    const timeoutMs = config.printTimeoutMs ?? 120000
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Oasis print timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
      new Promise((_, reject) => {
        if (signal?.aborted) reject(new Error('Oasis print was aborted'))
        else signal?.addEventListener('abort', () => reject(new Error('Oasis print was aborted')), { once: true })
      }),
    ])
  } finally {
    stopped = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    await session.close().catch(() => {})
    release()
  }
}

export async function runPooledPrint(opts) {
  const { request, cwd, config, signal } = opts
  if (signal?.aborted) throw new Error('Oasis print was aborted')
  if (request.locale !== undefined || request.timezone !== undefined) {
    if (request.waitSelector !== undefined || request.waitScript !== undefined) {
      throw new Error('Localized printing supports waitMs; selector and script waits require the SDK backend.')
    }
    return localizedJob(opts)
  }
  const dedicated = Boolean(
    request.dedicatedPrint || request.storageState || request.profileDir || request.cookiesFile || request.downloadsDir,
  )
  const attempts = isReadOnlyJob(request) ? 2 : 1
  for (let attempt = 1; ; attempt++) {
    const pool = await getPool(opts, dedicated)
    try {
      return await pool.run({
        request,
        cwd,
        dedicated: pool.dedicated,
        allowOutside: config.allowOutsideWorkspace === true,
      }, config.printTimeoutMs ?? 120000, signal)
    } catch (error) {
      const crashed = error?.code === 'OASIS_POOL_CRASHED' || error?.code === 'OASIS_WORKER_CRASHED'
      if (!crashed || attempt >= attempts || signal?.aborted) throw error
      // A crashed worker may leave the pool usable; Oasis replaces crashed workers.
      if (pool.closed) await pool.close(true)
    }
  }
}

export async function closeOasisPools(agentKey) {
  const selected = [...pools.values()].filter(pool =>
    agentKey === undefined || pool.agentKey === agentKey ||
    String(pool.agentKey).startsWith(`${agentKey}\u0000`),
  )
  await Promise.allSettled(selected.map(pool => pool.close()))
}

export function oasisPoolStats() {
  return [...pools.values()].map(pool => ({
    agentKey: pool.agentKey,
    dedicated: pool.dedicated,
    active: pool.active,
    queued: pool.queue.length,
    pid: pool.child.pid,
  }))
}

process.once('exit', () => {
  for (const pool of pools.values()) killGroup(pool.child, 'SIGTERM')
})
