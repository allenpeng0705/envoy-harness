import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { browserEnvironment } from './events.mjs'
import { attachPlaywrightExtensions, executePlaywrightExtension, PLAYWRIGHT_EXTENSIONS } from './playwright-extensions.mjs'
import { isSensitiveSceneNode, redactOasisResult, redactSensitiveSketch, redactSensitiveSnapshot } from './redact.mjs'
import { sanitizeDiff } from './events.mjs'
import {
  DEFAULT_VIEWPORT,
  defaultExportPath,
  formatBytes,
  isPlainObject,
  normalizeNavigableUrl,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireString,
  resolveWorkspacePath,
  safeJsonValue,
  truncateText,
  waitForExit,
  withTimeout,
} from './util.mjs'

const BRIDGE_CHILD = fileURLToPath(new URL('./dsh-bridge-child.mjs', import.meta.url))

const HEADING_KINDS = new Set(['HEADING', 'SECTION', 'ARTICLE', 'HEADER', 'MAIN', 'NAV', 'FOOTER'])
const EDITABLE_KINDS = new Set(['INPUT', 'TEXTAREA'])
const BLOCKED_CDP_METHODS = new Set([
  'Target.createTarget',
  'Target.createBrowserContext',
  'Browser.setDownloadBehavior',
  'Page.setDownloadBehavior',
  'Oasis.setDownloadBehavior',
])

function escapeHtmlAttribute(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function addBaseUrl(html, baseUrl) {
  if (!baseUrl || /<base\b/iu.test(html)) return html
  const tag = `<base href="${escapeHtmlAttribute(baseUrl)}">`
  if (/<head\b[^>]*>/iu.test(html)) return html.replace(/<head\b[^>]*>/iu, match => `${match}${tag}`)
  return `${tag}${html}`
}

function buildCdpSceneParams(options = {}) {
  const params = {}
  if (options.mode !== undefined) params.mode = options.mode
  if (options.handle !== undefined) params.handle = options.handle
  if (options.camera !== undefined) params.camera = options.camera
  if (options.maxBytes !== undefined) params.maxBytes = options.maxBytes
  if (options.includeSnapshot !== undefined) params.includeSnapshot = options.includeSnapshot
  if (options.includeOffscreenSummary !== undefined) params.includeOffscreenSummary = options.includeOffscreenSummary
  if (options.includeUnpainted !== undefined) params.includeUnpainted = options.includeUnpainted
  if (options.includeNestedFrames !== undefined) params.includeNestedFrames = options.includeNestedFrames
  if (options.settle !== undefined) params.settle = options.settle
  if (options.pageIndex !== undefined) params.pageIndex = options.pageIndex
  return params
}

export function searchSceneNodes(nodes, { query = '', kind, maxResults = 25, rect, visibleOnly = false, minWidth, minHeight } = {}) {
  const needle = String(query ?? '').trim().toLowerCase()
  const wantedKind = kind === undefined || kind === null || kind === '' ? undefined : String(kind).toUpperCase()
  const ranked = []
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]
    if (wantedKind !== undefined && node.kind !== wantedKind) continue
    if (visibleOnly && node.visibility !== 'visible' && node.visibility !== 'partially-clipped') continue
    if (rect !== undefined) {
      const box = node.cssRect
      if (!box || box.x < rect.x || box.y < rect.y || box.x + box.w > rect.x + rect.w || box.y + box.h > rect.y + rect.h) continue
    }
    if (minWidth !== undefined && !(node.cssRect?.w >= minWidth)) continue
    if (minHeight !== undefined && !(node.cssRect?.h >= minHeight)) continue
    const haystack = [node.name, node.text, node.state?.value, node.state?.placeholder, node.state?.href]
      .filter(value => typeof value === 'string')
      .join('\n')
      .toLowerCase()
    if (needle.length > 0 && !haystack.includes(needle)) continue
    let score = 1
    if (node.kind === 'HEADING' || HEADING_KINDS.has(node.kind)) score = 10
    if (node.kind === 'LINK') score = 2
    if (needle.length > 0 && String(node.name ?? '').toLowerCase() === needle) score += 5
    ranked.push({ node, index, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.index - b.index)
  const limited = ranked.slice(0, Math.max(1, Math.min(100, Number(maxResults) || 25)))
  return {
    totalMatches: ranked.length,
    matches: limited.map(({ node }) => ({
      handle: node.handle,
      kind: node.kind,
      name: node.name,
      text: node.text,
      ...(node.state?.href === undefined ? {} : { href: node.state.href }),
      ...(node.sourceId === undefined ? {} : { sourceId: node.sourceId }),
      ...(node.clippedCssRect === undefined ? {} : { clippedCssRect: node.clippedCssRect }),
      ...(node.visibility === undefined ? {} : { visibility: node.visibility }),
      ...(node.visual === undefined ? {} : { visual: node.visual }),
      ...(node.state === undefined ? {} : { state: node.state }),
      cssRect: node.cssRect,
      visibleInViewport: node.visibility === 'visible' || node.visibility === 'partially-clipped',
      scrollTargetY: Math.max(0, Math.round(node.cssRect.y - 80)),
    })),
  }
}

function compactSceneNode(node, scroll) {
  const rect = node.cssRect
  const viewportRect = rect === undefined ? undefined : {
    x: rect.x - Number(scroll?.x ?? 0),
    y: rect.y - Number(scroll?.y ?? 0),
    w: rect.w,
    h: rect.h,
  }
  return {
    handle: node.handle,
    kind: node.kind,
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.text === undefined || node.text === node.name ? {} : { text: node.text }),
    ...(node.sourceId === undefined ? {} : { sourceId: node.sourceId }),
    ...(rect === undefined ? {} : { cssRect: rect, viewportRect }),
    ...(node.clippedCssRect === undefined ? {} : { clippedCssRect: node.clippedCssRect }),
    ...(node.visibility === undefined ? {} : { visibility: node.visibility }),
    ...(node.visual === undefined ? {} : { visual: node.visual }),
    ...(node.state === undefined || Object.keys(node.state).length === 0 ? {} : { state: node.state }),
  }
}

function snapshotNodeSummary(node) {
  return {
    handle: node.handle,
    kind: node.kind,
    name: node.name,
    ...(node.sourceId === undefined ? {} : { sourceId: node.sourceId }),
    ...(node.cssRect === undefined ? {} : { cssRect: node.cssRect }),
    ...(node.visibility === undefined ? {} : { visibility: node.visibility }),
  }
}

function diffSnapshots(beforeSnapshot, afterSnapshot) {
  const beforeNodes = beforeSnapshot?.nodes ?? []
  const afterNodes = afterSnapshot?.nodes ?? []
  const keyOf = node => node.sourceId ?? `handle:${node.handle}`
  const before = new Map(beforeNodes.map(node => [keyOf(node), node]))
  const after = new Map(afterNodes.map(node => [keyOf(node), node]))
  const added = []
  const removed = []
  const changed = []
  for (const [key, node] of after) {
    if (!before.has(key)) added.push(snapshotNodeSummary(node))
  }
  for (const [key, node] of before) {
    if (!after.has(key)) {
      removed.push(snapshotNodeSummary(node))
      continue
    }
    const previous = node
    const current = after.get(key)
    const fields = []
    for (const field of ['kind', 'name', 'text', 'visibility', 'cssRect', 'clippedCssRect', 'visual', 'state', 'handle']) {
      const left = previous[field]
      const right = current[field]
      if (JSON.stringify(left) !== JSON.stringify(right)) fields.push(field)
    }
    if (fields.length > 0) {
      changed.push({
        sourceId: previous.sourceId,
        fields,
        before: snapshotNodeSummary(previous),
        after: snapshotNodeSummary(current),
      })
    }
  }
  return {
    added,
    removed,
    changed,
    unchangedCount: before.size - removed.length - changed.length,
    totalBefore: before.size,
    totalAfter: after.size,
  }
}

function rectMovedBeyond(a, b, tolerance = 2) {
  if (!a || !b) return false
  return Math.abs(a.x - b.x) > tolerance
    || Math.abs(a.y - b.y) > tolerance
    || Math.abs(a.w - b.w) > tolerance
    || Math.abs(a.h - b.h) > tolerance
}

export class BridgeBrowserSession {
  constructor({ id, agentKey, cwd, config, launchOptions = {}, logger = null }) {
    this.id = id
    this.agentKey = agentKey
    this.cwd = cwd
    this.config = config
    this.launchOptions = launchOptions
    this.logger = logger
    this.child = null
    this.browser = null
    this.context = null
    this.page = null
    this.cdp = null
    this.lastRevision = null
    this.lastSnapshot = null
    this.snapshotHistory = new Map()
    this.startedAt = Date.now()
    this.dead = false
    this.closing = false
    this.exitInfo = null
    this._stderrTail = ''
    this._stdoutTail = ''
    this._endpointSent = false
    this._tagCounter = 0
    this.queue = Promise.resolve()
    this.scriptInFlight = null
  }

  get viewport() {
    return this.launchOptions.viewport ?? DEFAULT_VIEWPORT
  }

  clip(text) {
    return truncateText(text, this.config.maxOutputChars)
  }

  ok(text, extra = {}) {
    return { ok: true, text: this.clip(text), ...extra }
  }

  fail(reason, message, extra = {}) {
    return { ok: false, reason, text: this.clip(message), ...extra }
  }

  async runExclusive(fn) {
    const previous = this.queue
    let release
    this.queue = new Promise(resolve => { release = resolve })
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
    }
  }

  _buildArgs() {
    return ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', BRIDGE_CHILD]
  }

  _wireChild(endpointPromise) {
    const consume = (chunk, stream) => {
      const text = chunk.toString()
      if (stream === 'stderr') this._stderrTail = (this._stderrTail + text).slice(-12000)
      else this._stdoutTail = (this._stdoutTail + text).slice(-12000)
      const all = `${this._stdoutTail}\n${this._stderrTail}`
      const match = /"wsEndpoint"\s*:\s*"(ws:\/\/[^"]+)"/u.exec(all)
        ?? /(?:Playwright CDP listening on|DevTools listening on|WebSocket endpoint:)\s+(ws:\/\/\S+)/u.exec(all)
      if (match && !this._endpointSent) {
        this._endpointSent = true
        endpointPromise.resolve(match[1])
      }
    }
    this.child.stdout.on('data', chunk => consume(chunk, 'stdout'))
    this.child.stderr.on('data', chunk => consume(chunk, 'stderr'))
    this.child.stdin.on('error', () => {})
    this.child.on('error', error => {
      if (!this._endpointSent) endpointPromise.reject(error)
    })
    this.child.on('exit', (code, signal) => {
      this.dead = true
      this.exitInfo = { code, signal, at: Date.now() }
      if (!this._endpointSent) {
        endpointPromise.reject(new Error(`Oasis bridge exited before it was ready (code ${code}, signal ${signal}). ${this._stderrTail.slice(-2000)}`))
      } else if (!this.closing) {
        this.logger?.warn?.(`Oasis bridge session "${this.id}" exited unexpectedly (code ${code}, signal ${signal}).`)
      }
    })
  }

  async start() {
    if (this.browser) return
    if (this.child) throw new Error('Oasis bridge session is already starting')
    const viewport = this.viewport
    if (!Number.isInteger(viewport.width) || !Number.isInteger(viewport.height) || viewport.width < 1 || viewport.height < 1) {
      throw new Error('viewport width and height must be positive integers')
    }
    const args = this._buildArgs()
    this.child = spawn(process.execPath, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...browserEnvironment(),
        OASIS_BRIDGE_OPTIONS: JSON.stringify({
          ...Object.fromEntries(Object.entries(this.launchOptions).filter(([key]) => key !== 'storageState')),
          blockedHostnames: this.config.blockedHostnames,
        }),
      },
    })
    let resolveEndpoint
    let rejectEndpoint
    const endpointPromise = new Promise((resolve, reject) => {
      resolveEndpoint = resolve
      rejectEndpoint = reject
    })
    this._wireChild({ resolve: resolveEndpoint, reject: rejectEndpoint })
    try {
      const wsEndpoint = await withTimeout(endpointPromise, this.config.startupTimeoutMs, 'Oasis bridge startup')
      this.browser = await chromium.connectOverCDP(wsEndpoint, { timeout: this.config.startupTimeoutMs })
      this.context = this.browser.contexts()[0] ?? await this.browser.newContext({ viewport })
      this.page = this.context.pages()[0] ?? await this.context.newPage()
      await this.page.setViewportSize({ width: viewport.width, height: viewport.height })
      this.page.setDefaultTimeout(this.config.actionTimeoutMs)
      this.page.setDefaultNavigationTimeout(this.config.actionTimeoutMs)
      this.cdp = await this.context.newCDPSession(this.page)
      this.wsEndpoint = wsEndpoint
      attachPlaywrightExtensions(this)
      this._restrictPlaywrightSurface()
      if (this.launchOptions.locale !== undefined || this.launchOptions.timezone !== undefined) {
        await executePlaywrightExtension(this, 'emulate', {
          options: {
            ...(this.launchOptions.locale === undefined ? {} : { locale: this.launchOptions.locale }),
            ...(this.launchOptions.timezone === undefined ? {} : { timezone: this.launchOptions.timezone }),
          },
        })
      }
      if (this.launchOptions.storageState) {
        await executePlaywrightExtension(this, 'auth', {
          options: { operation: 'restore_internal' },
          storageState: this.launchOptions.storageState,
        })
        delete this.launchOptions.storageState
      }
      if (this.launchOptions.url !== undefined || this.launchOptions.html !== undefined) {
        await this.open({
          url: this.launchOptions.url,
          html: this.launchOptions.html,
          baseUrl: this.launchOptions.baseUrl,
        })
      }
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop() {
    if (this.closing) return
    this.closing = true
    try {
      if (this.browser) {
        try { await withTimeout(this.browser.close(), 5000, 'closing Oasis browser') } catch {}
        this.browser = null
      }
      if (this.child && this.child.exitCode === null) {
        try { this.child.stdin.end() } catch {}
        const ended = await waitForExit(this.child, 2000)
        if (!ended) {
          try { this.child.kill('SIGTERM') } catch {}
          const stopped = await waitForExit(this.child, 2000)
          if (!stopped) {
            try { this.child.kill('SIGKILL') } catch {}
            await waitForExit(this.child, 1000)
          }
        }
      }
    } finally {
      this.dead = true
      this.page = null
      this.context = null
      this.cdp = null
    }
  }

  async close() {
    await this.stop()
    return this.ok(`Closed Oasis browser session "${this.id}".`)
  }

  async status() {
    if (!this.page) {
      return this.ok(`Oasis browser session "${this.id}" is not active.`, { active: false, sessionId: this.id })
    }
    let url = ''
    let title = ''
    try {
      url = this.page.url()
      title = await this.page.title()
    } catch {}
    return this.ok(
      `Oasis session "${this.id}"${this.dead ? ' (bridge exited)' : ''}\nurl: ${url}\ntitle: ${title}\nrevision: ${this.lastRevision ?? '(observe first)'}\nviewport: ${this.viewport.width}x${this.viewport.height}\nheadless: ${this.launchOptions.headless !== false}\npid: ${this.child?.pid ?? 'n/a'}`,
      {
        active: true,
        sessionId: this.id,
        url,
        title,
        revision: this.lastRevision,
        viewport: this.viewport,
        headless: this.launchOptions.headless !== false,
        pid: this.child?.pid,
        startedAt: this.startedAt,
        downloadsDir: this.launchOptions.downloadsDir,
      },
    )
  }

  async open({ url, html, baseUrl }) {
    this._ensureAlive()
    if (url !== undefined && html !== undefined) throw new Error('open accepts either url or html, not both')
    if (url === undefined && html === undefined) throw new Error('open requires url or html')
    if (url !== undefined) {
      const target = normalizeNavigableUrl(requireString(url, 'url'))
      await this.page.goto(target, { waitUntil: 'load', timeout: this.config.actionTimeoutMs })
    } else {
      const markup = addBaseUrl(String(html), baseUrl)
      await this.page.goto('about:blank', { timeout: this.config.actionTimeoutMs })
      await this.page.evaluate(documentHtml => {
        document.open()
        document.write(documentHtml)
        document.close()
      }, markup)
      await this.page.waitForTimeout(25)
    }
    this.lastRevision = null
    this.lastSnapshot = null
    const obs = await this.observe({ mode: 'viewport', includeOffscreenSummary: true, includeSnapshot: true })
    const sketch = redactSensitiveSketch(obs.sketch ?? '', obs.snapshot?.nodes ?? [])
    let text = `Opened ${this.page.url()} — ${await this.page.title()}\nrevision: ${obs.revision ?? '(unavailable)'}`
    if (sketch) text += `\n${sketch}`
    if (obs.available === false) text += `\nObservation unavailable: ${obs.reason}`
    return this.ok(text, {
      url: this.page.url(),
      title: await this.page.title(),
      revision: obs.revision,
      sketch,
      available: obs.available,
      viewport: obs.viewport,
      scroll: obs.scroll,
      documentExtent: obs.documentExtent,
    })
  }

  _ensureAlive() {
    if (this.dead || !this.page || this.child?.exitCode !== null) {
      throw new Error(`Oasis browser session "${this.id}" is not available${this.exitInfo ? ` (bridge exit ${this.exitInfo.code}/${this.exitInfo.signal})` : ''}. Launch a new session.`)
    }
  }

  _restrictPlaywrightSurface() {
    const deny = label => () => {
      throw new Error(`Oasis plugin: ${label} is disabled because a new page or context would bypass the request policy. Use the current policy-controlled page.`)
    }
    const patch = (object, name, label) => {
      try {
        Object.defineProperty(object, name, { value: deny(label), configurable: true, writable: true })
      } catch {}
    }
    patch(this.browser, 'newPage', 'browser.newPage()')
    patch(this.browser, 'newContext', 'browser.newContext()')
    patch(this.browser, 'newBrowserCDPSession', 'browser.newBrowserCDPSession()')
    patch(this.browser, 'browserType', 'browser.browserType()')
    patch(this.context, 'newPage', 'context.newPage()')
    patch(this.context, 'newCDPSession', 'context.newCDPSession()')
  }

  async _prepareCdpParams(method, params) {
    if (method !== 'Oasis.setInputFiles') return params
    if (!isPlainObject(params) || !Array.isArray(params.files)) {
      throw new Error('Oasis.setInputFiles requires params.files to be an array')
    }
    const files = []
    for (let index = 0; index < params.files.length; index += 1) {
      files.push(await resolveWorkspacePath(params.files[index], this.cwd, {
        allowOutside: this.config.allowOutsideWorkspace,
        mustExist: true,
        label: `params.files[${index}]`,
      }))
    }
    return { ...params, files }
  }

  _safeCdp() {
    const self = this
    const target = this.cdp
    return new Proxy(target, {
      get(object, property) {
        if (property === 'send') {
          return async (method, params) => {
            if (BLOCKED_CDP_METHODS.has(method)) {
              throw new Error(`Oasis plugin: CDP ${method} is disabled because it could create a policy-uncontrolled page or redirect downloads outside the workspace.`)
            }
            return object.send(method, await self._prepareCdpParams(method, params))
          }
        }
        const value = Reflect.get(object, property, object)
        return typeof value === 'function' ? value.bind(object) : value
      },
    })
  }

  _safeSession() {
    const self = this
    return {
      id: self.id,
      get url() { return self.page?.url() ?? '' },
      get title() { return self.page?.title() ?? Promise.resolve('') },
      observe: options => self.observe(options),
      find: options => self.find(options),
      diff: options => self.diff(options),
      resolve: (handle, revision) => self.resolve(handle, revision),
      refresh: (revision, options) => self.refresh(revision, options),
    }
  }

  async _blockIfScriptRunning(action) {
    if (!this.scriptInFlight || action === 'close' || action === 'status') return null
    const settled = await Promise.race([
      this.scriptInFlight.then(() => true, () => true),
      new Promise(resolve => setTimeout(() => resolve(false), 0)),
    ])
    if (settled) {
      this.scriptInFlight = null
      return null
    }
    return this.fail('script-in-flight', 'A previous Playwright/eval script is still running after its timeout. Wait or close the session before another action.')
  }

  async observe(options = {}) {
    this._ensureAlive()
    const params = buildCdpSceneParams(options)
    const observation = await this.cdp.send('Oasis.observeSpatialScene', params)
    if (observation?.revision) {
      if (observation.revision !== this.lastRevision) this.lastSnapshot = null
      this.lastRevision = observation.revision
    }
    if (observation?.snapshot) {
      this.lastSnapshot = observation.snapshot
      const mode = options.mode ?? 'viewport'
      this.snapshotHistory.set(`${observation.revision}\u0000${mode}`, observation.snapshot)
      while (this.snapshotHistory.size > 96) {
        const oldest = this.snapshotHistory.keys().next().value
        this.snapshotHistory.delete(oldest)
      }
    }
    return observation
  }

  async find({ query = '', kind, maxResults = 25, settle = true, revision, within, rect, visibleOnly = false, minWidth, minHeight } = {}) {
    this._ensureAlive()
    let withinRect = rect
    if (within !== undefined) {
      if (rect !== undefined) return this.fail('invalid-options', 'find accepts options.within or options.rect, not both.')
      const checked = await this.preflight(within, revision, { requireVisible: false })
      if (!checked.ok) return this.fail(checked.reason, checked.message, { target: checked.target })
      withinRect = checked.target.cssRect
    }
    if (withinRect !== undefined) {
      if (!isPlainObject(withinRect)) return this.fail('invalid-options', 'options.rect must be an object with x, y, w, and h.')
      const x = optionalNumber(withinRect.x, 'options.rect.x')
      const y = optionalNumber(withinRect.y, 'options.rect.y')
      const w = optionalNumber(withinRect.w, 'options.rect.w')
      const h = optionalNumber(withinRect.h, 'options.rect.h')
      if (x === undefined || y === undefined || w === undefined || h === undefined || w <= 0 || h <= 0) {
        return this.fail('invalid-options', 'options.rect requires finite x, y, positive w, and positive h.')
      }
      withinRect = { x, y, w, h }
    }
    const minW = optionalNumber(minWidth, 'options.minWidth', { min: 0 })
    const minH = optionalNumber(minHeight, 'options.minHeight', { min: 0 })
    const observation = await this.observe({
      mode: 'document',
      includeSnapshot: true,
      includeOffscreenSummary: true,
      includeUnpainted: false,
      settle,
      maxBytes: 1_500_000,
    })
    if (observation.available === false) {
      return this.fail('observation-unavailable', `Oasis could not observe the document: ${observation.reason}`, { revision: observation.revision })
    }
    const searchableSnapshot = redactSensitiveSnapshot(observation.snapshot)
    const result = searchSceneNodes(searchableSnapshot?.nodes ?? [], {
      query,
      kind,
      maxResults,
      rect: withinRect,
      visibleOnly: visibleOnly === true,
      minWidth: minW,
      minHeight: minH,
    })
    const observedRevision = observation.revision
    const scrollX = Number(observation.scroll?.x ?? 0)
    const scrollY = Number(observation.scroll?.y ?? 0)
    const matches = result.matches.map(match => ({
      ...match,
      viewportRect: {
        x: match.cssRect.x - scrollX,
        y: match.cssRect.y - scrollY,
        w: match.cssRect.w,
        h: match.cssRect.h,
      },
    }))
    const lines = matches.map(match => `- ${match.handle} ${match.kind} "${match.name || match.text || ''}" cssRect=${JSON.stringify(match.cssRect)} viewportRect=${JSON.stringify(match.viewportRect)} visible=${match.visibleInViewport}${match.href ? ` href=${match.href}` : ''}`)
    const header = `Found ${result.totalMatches} match${result.totalMatches === 1 ? '' : 'es'} for ${JSON.stringify(query)}${kind ? ` (kind ${String(kind).toUpperCase()})` : ''}; revision: ${observedRevision}`
    return this.ok(
      [header, ...lines, result.totalMatches > matches.length ? `(showing ${matches.length}; raise maxResults up to 100 for more)` : '']
        .filter(Boolean)
        .join('\n'),
      { available: true, revision: observedRevision, url: observation.url ?? this.page.url(), totalMatches: result.totalMatches, matches },
    )
  }

  async diff(options = {}) {
    this._ensureAlive()
    const params = buildCdpSceneParams(options)
    if (options.sinceRevision !== undefined) params.sinceRevision = options.sinceRevision
    const result = await this.cdp.send('Oasis.diffSpatialScene', params)
    const revision = result.toRevision ?? result.revision
    if (revision) {
      if (revision !== this.lastRevision) this.lastSnapshot = null
      this.lastRevision = revision
    }
    if (result.snapshot) this.lastSnapshot = result.snapshot
    return result
  }

  async resolve(handle, revision) {
    this._ensureAlive()
    requireString(handle, 'handle')
    requireString(revision, 'revision')
    return this.cdp.send('Oasis.resolveSceneHandle', { handle, revision })
  }

  async preflight(handle, revision, { requireVisible = true, allowedKinds } = {}) {
    if (typeof revision !== 'string' || revision.length === 0) {
      return { ok: false, reason: 'revision-required', message: 'Pass the revision returned by observe, find, or the previous action.' }
    }
    const policy = this.config.revisionPolicy ?? 'strict'
    if (policy === 'strict' && this.lastRevision !== revision) {
      return {
        ok: false,
        reason: 'stale-revision',
        message: 'This revision is not the latest observation in this session. Use the revision from the most recent observe/find/action, or observe again.',
        currentRevisionToken: this.lastRevision,
      }
    }
    let resolution
    try {
      resolution = await this.resolve(handle, revision)
    } catch (error) {
      return { ok: false, reason: 'resolve-failed', message: String(error) }
    }
    if (!resolution.ok) {
      return {
        ok: false,
        reason: resolution.reason ?? 'unknown-handle',
        message: resolution.message ?? `Oasis refused handle ${handle}.`,
        currentRevisionToken: resolution.currentRevisionToken,
        target: resolution,
      }
    }
    if (resolution.provenance?.revisionToken && resolution.provenance.revisionToken !== revision) {
      if (policy === 'strict') {
        return {
          ok: false,
          reason: 'stale-revision',
          message: 'Oasis resolved the handle against a newer scene revision. Re-observe and retry.',
          currentRevisionToken: resolution.provenance.revisionToken,
          target: resolution,
        }
      }
    }
    if (!this.lastSnapshot) {
      try {
        await this.observe({ mode: 'viewport', includeSnapshot: true, includeOffscreenSummary: true })
      } catch {}
      if (policy === 'strict' && this.lastRevision !== revision) {
        return {
          ok: false,
          reason: 'stale-revision',
          message: 'The page changed while refreshing the latest observation. Re-observe and retry.',
          currentRevisionToken: this.lastRevision,
          target: resolution,
        }
      }
    }
    let expected = this.lastSnapshot?.nodes?.find(node => node.handle === handle)
    if (!expected && policy === 'recent' && resolution.sourceId) {
      expected = this.lastSnapshot?.nodes?.find(node => node.sourceId === resolution.sourceId)
    }
    if (!expected) {
      return {
        ok: false,
        reason: 'unknown-handle',
        message: `${handle} is not present in the latest observation. Call observe or find again and use the new handle.`,
        currentRevisionToken: this.lastRevision,
        target: resolution,
      }
    }
    if (expected.sourceId && resolution.sourceId && expected.sourceId !== resolution.sourceId) {
      return {
        ok: false,
        reason: 'stale-revision',
        message: `${handle} now resolves to a different source element than the latest observation. Re-observe and retry.`,
        currentRevisionToken: this.lastRevision,
        target: resolution,
      }
    }
    if (policy === 'recent') {
      let original = null
      for (const [key, snapshot] of this.snapshotHistory) {
        if (!key.startsWith(`${revision}\u0000`)) continue
        const candidate = snapshot?.nodes?.find(node => (resolution.sourceId && node.sourceId === resolution.sourceId) || node.handle === handle)
        if (candidate) {
          original = candidate
          break
        }
      }
      if (original) {
        if (
          (original.sourceId !== undefined && resolution.sourceId !== undefined && original.sourceId !== resolution.sourceId)
          || original.kind !== resolution.kind
          || original.name !== resolution.name
          || (original.text !== undefined && resolution.text !== undefined && original.text !== resolution.text)
          || rectMovedBeyond(original.cssRect, resolution.cssRect)
        ) {
          return {
            ok: false,
            reason: 'stale-revision',
            message: 'The target changed after this revision. Re-observe and retry.',
            currentRevisionToken: this.lastRevision,
            target: resolution,
          }
        }
      }
      const latestGeneration = this.lastRevision?.split(':')[0]
      const resolutionGeneration = resolution.provenance?.pageGeneration
        ?? resolution.provenance?.revisionToken?.split(':')[0]
      if (latestGeneration && resolutionGeneration && latestGeneration !== resolutionGeneration) {
        return {
          ok: false,
          reason: 'stale-revision',
          message: 'The page generation changed after this revision. Re-observe and retry.',
          currentRevisionToken: this.lastRevision,
          target: resolution,
        }
      }
      if (rectMovedBeyond(expected.cssRect, resolution.cssRect)) {
        return {
          ok: false,
          reason: 'stale-revision',
          message: 'The target moved or resized beyond the recent-revision tolerance. Re-observe and retry.',
          currentRevisionToken: this.lastRevision,
          target: resolution,
        }
      }
      if (
        expected.kind !== resolution.kind
        || expected.name !== resolution.name
        || (expected.text !== undefined && resolution.text !== undefined && expected.text !== resolution.text)
      ) {
        return {
          ok: false,
          reason: 'stale-revision',
          message: 'The target kind, name, or text changed after this revision. Re-observe and retry.',
          currentRevisionToken: this.lastRevision,
          target: resolution,
        }
      }
    }
    if (requireVisible && !resolution.visible) {
      return {
        ok: false,
        reason: 'not-visible',
        message: `${handle} (${resolution.kind} "${resolution.name}") is outside the current viewport. Scroll it into view, re-observe, and retry with the new revision.`,
        target: resolution,
      }
    }
    if (requireVisible && resolution.occluded) {
      return {
        ok: false,
        reason: 'occluded',
        message: `${handle} (${resolution.kind} "${resolution.name}") is occluded by a front layer. Dismiss the overlay, re-observe, and retry.`,
        target: resolution,
      }
    }
    if (allowedKinds && !allowedKinds.has(resolution.kind)) {
      return {
        ok: false,
        reason: 'wrong-kind',
        message: `${handle} is ${resolution.kind}; expected ${[...allowedKinds].join(' or ')}.`,
        target: resolution,
      }
    }
    return { ok: true, target: resolution }
  }

  async markTarget(handle, revision, { requireVisible = true, allowedKinds } = {}) {
    const checked = await this.preflight(handle, revision, { requireVisible, allowedKinds })
    if (!checked.ok) return checked
    const target = checked.target
    const tag = `oasis-target-${++this._tagCounter}-${randomBytes(4).toString('hex')}`
    const marked = await this.page.evaluate(({ x, y, tag: marker, kind }) => {
      const element = document.elementFromPoint(x, y)
      if (!element) return { ok: false, reason: 'element-not-found' }
      const selector = kind === 'BUTTON'
        ? 'button,[role="button"]'
        : kind === 'LINK'
          ? 'a,[role="link"]'
          : ['INPUT', 'TEXTAREA', 'SELECT'].includes(kind)
            ? 'input,textarea,select'
            : ['CHECKBOX', 'RADIO', 'SWITCH'].includes(kind)
              ? 'label,input,[role="checkbox"],[role="radio"],[role="switch"]'
              : kind === 'TAB'
                ? '[role="tab"],button,a'
                : kind === 'MENUITEM'
                  ? '[role="menuitem"],button,a'
                  : 'button,a,input,textarea,select,label,[role="button"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[contenteditable="true"]'
      let targetElement = ['CANVAS', 'SVG', 'IMG', 'MEDIA'].includes(kind)
        ? element
        : (element.closest(selector) || element)
      if (targetElement.tagName === 'LABEL') {
        const nested = targetElement.querySelector('input,textarea,select,button')
        if (nested) targetElement = nested
      }
      targetElement.setAttribute('data-oasis-target', marker)
      return { ok: true, tagName: targetElement.tagName, type: targetElement.getAttribute('type') || null }
    }, { x: target.viewportPoint.x, y: target.viewportPoint.y, tag, kind: target.kind })
    if (!marked.ok) {
      return { ok: false, reason: marked.reason, message: `Could not bind a DOM target at ${handle}'s resolved point. Re-observe and try again.`, target }
    }
    const locator = this.page.locator(`[data-oasis-target="${tag}"]`)
    const cleanup = async () => {
      try {
        await this.page.evaluate(marker => {
          for (const element of document.querySelectorAll(`[data-oasis-target="${marker}"]`)) element.removeAttribute('data-oasis-target')
        }, tag)
      } catch {}
    }
    return { ok: true, target, tag, locator, cleanup, tagName: marked.tagName, inputType: marked.type }
  }

  async refresh(sinceRevision, { includeDiff = true } = {}) {
    try {
      let diffText = null
      let deltaToRevision = null
      let baselineMissing = false
      if (sinceRevision && includeDiff) {
        try {
          const delta = await this.diff({ sinceRevision, mode: 'viewport' })
          if (delta.available && delta.baselineMissing) baselineMissing = true
          else if (delta.available) {
            diffText = delta.text ?? delta.diff?.text ?? ''
            deltaToRevision = delta.toRevision ?? delta.revision
          }
        } catch {}
      }
      const observation = await this.observe({ mode: 'viewport', includeOffscreenSummary: true, includeSnapshot: true })
      if (observation.available) {
        const revision = observation.revision
        const nodes = this.lastSnapshot?.nodes ?? observation.snapshot?.nodes ?? []
        const sketch = redactSensitiveSketch(observation.sketch ?? '', nodes)
        if (diffText !== null && deltaToRevision === revision) {
          return { revision, diff: redactSensitiveSketch(diffText, nodes), baselineMissing: false }
        }
        return { revision, sketch, baselineMissing }
      }
      return { revision: observation.revision, unavailable: observation.reason }
    } catch (error) {
      return { error: String(error) }
    }
  }

  _appendRefresh(text, refreshed) {
    if (!refreshed) return text
    if (refreshed.diff) return `${text}\n${refreshed.diff}`
    if (refreshed.sketch) return `${text}\n${refreshed.sketch}`
    if (refreshed.unavailable) return `${text}\nObservation unavailable: ${refreshed.unavailable}`
    if (refreshed.error) return `${text}\nCould not refresh observation: ${refreshed.error}`
    return text
  }

  _refreshFields(refreshed) {
    const fields = {}
    if (refreshed?.revision) fields.revision = refreshed.revision
    if (refreshed?.diff) fields.diff = refreshed.diff
    if (refreshed?.sketch) fields.sketch = refreshed.sketch
    if (refreshed?.baselineMissing !== undefined) fields.baselineMissing = refreshed.baselineMissing
    return fields
  }

  async click({ handle, revision, options = {} }) {
    const before = revision
    const target = await this.markTarget(handle, revision)
    if (!target.ok) return this.fail(target.reason, target.message, { target: target.target })
    try {
      const button = ['left', 'right', 'middle'].includes(options.button) ? options.button : 'left'
      const clickCount = Number.isInteger(options.clickCount) ? Math.min(3, Math.max(1, options.clickCount)) : 1
      const modifiers = Array.isArray(options.modifiers) ? options.modifiers.filter(item => typeof item === 'string') : []
      const clickOptions = { button, clickCount, modifiers, timeout: this.config.actionTimeoutMs }
      const ratioX = optionalNumber(options.ratioX, 'options.ratioX', { min: 0, max: 1 })
      const ratioY = optionalNumber(options.ratioY, 'options.ratioY', { min: 0, max: 1 })
      const offsetX = optionalNumber(options.offsetX, 'options.offsetX')
      const offsetY = optionalNumber(options.offsetY, 'options.offsetY')
      const box = await target.locator.boundingBox()
      if (!box) return this.fail('action-failed', `Click on ${handle} failed: the marked target has no bounding box.`, { handle })
      let point = target.target.viewportPoint
      if (ratioX !== undefined || ratioY !== undefined || offsetX !== undefined || offsetY !== undefined) {
        const rect = target.target.cssRect
        point = {
          x: target.target.viewportPoint.x - rect.w / 2 + (offsetX ?? (ratioX ?? 0.5) * rect.w),
          y: target.target.viewportPoint.y - rect.h / 2 + (offsetY ?? (ratioY ?? 0.5) * rect.h),
        }
      }
      const position = { x: point.x - box.x, y: point.y - box.y }
      if (position.x < 0 || position.y < 0 || position.x > box.width || position.y > box.height) {
        return this.fail('action-failed', `Click on ${handle} failed: the resolved point is outside the marked target's box. Re-observe and retry.`, { handle })
      }
      clickOptions.position = position
      await target.locator.click(clickOptions)
      await target.cleanup?.()
      const refreshed = await this.refresh(before)
      const text = `Clicked ${handle} (${target.target.kind} "${target.target.name}") at ${JSON.stringify(target.target.viewportPoint)}.\nurl: ${this.page.url()}\nrevision: ${refreshed.revision ?? '(unknown)'}`
      return this.ok(this._appendRefresh(text, refreshed), {
        handle,
        clickedPoint: target.target.viewportPoint,
        url: this.page.url(),
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `Click on ${handle} failed: ${String(error)}`, { handle })
    } finally {
      await target.cleanup?.()
    }
  }

  async type({ handle, revision, text, options = {} }) {
    const input = typeof text === 'string' ? text : ''
    const target = await this.markTarget(handle, revision, { allowedKinds: EDITABLE_KINDS })
    if (!target.ok) return this.fail(target.reason, target.message, { target: target.target })
    try {
      const clear = options.clear === true
      const keystrokes = options.keystrokes === true
      await target.locator.click({ timeout: this.config.actionTimeoutMs })
      if (clear) await target.locator.fill('')
      if (keystrokes) {
        await target.locator.pressSequentially(input)
      } else if (clear) {
        await target.locator.fill(input)
      } else {
        await target.locator.press('End')
        await this.page.keyboard.insertText(input)
      }
      if (options.submit === true) await this.page.keyboard.press('Enter')
      await target.cleanup?.()
      const refreshed = await this.refresh(revision)
      const textOut = `Typed into ${handle} (${target.target.kind} "${target.target.name}")${options.submit === true ? ' and submitted' : ''}.\nrevision: ${refreshed.revision ?? '(unknown)'}`
      return this.ok(this._appendRefresh(textOut, refreshed), {
        handle,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `Typing into ${handle} failed: ${String(error)}`, { handle })
    } finally {
      await target.cleanup?.()
    }
  }

  async fill({ revision, options = {} }) {
    const fields = Array.isArray(options.fields) ? options.fields : []
    if (fields.length === 0) return this.fail('invalid-options', 'fill requires options.fields with at least one {handle,text} entry.')
    const prepared = []
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]
      if (!isPlainObject(field) || typeof field.handle !== 'string') {
        return this.fail('invalid-options', `options.fields[${index}].handle must be a string.`)
      }
      const checked = await this.preflight(field.handle, revision, { allowedKinds: EDITABLE_KINDS })
      if (!checked.ok) {
        return this.fail(checked.reason, `Field ${index} (${field.handle}) was not filled: ${checked.message}`, { failedIndex: index, handle: field.handle, target: checked.target })
      }
      prepared.push({ field, sourceId: checked.target.sourceId })
    }
    let filled = 0
    let refreshed = null
    for (let index = 0; index < prepared.length; index++) {
      const { field, sourceId } = prepared[index]
      let handle = field.handle
      if (index > 0) {
        const node = this.lastSnapshot?.nodes?.find(item => item.sourceId === sourceId && (item.visibility === 'visible' || item.visibility === 'partially-clipped'))
          ?? this.lastSnapshot?.nodes?.find(item => item.sourceId === sourceId)
        if (!node) {
          return this.fail('stale-revision', `Field ${index} (${field.handle}) is no longer present after earlier edits. Re-observe and retry.`, { failedIndex: index, handle: field.handle })
        }
        handle = node.handle
      }
      const target = await this.markTarget(handle, this.lastRevision, { allowedKinds: EDITABLE_KINDS })
      if (!target.ok) {
        return this.fail(target.reason, `Field ${index} (${field.handle}) could not be targeted after earlier fields were edited: ${target.message}`, { failedIndex: index, handle: field.handle, target: target.target })
      }
      try {
        await target.locator.click({ timeout: this.config.actionTimeoutMs })
        if (field.clear === true) await target.locator.fill('')
        if (field.keystrokes === true) await target.locator.pressSequentially(String(field.text ?? ''))
        else if (field.clear === true) await target.locator.fill(String(field.text ?? ''))
        else {
          await target.locator.press('End')
          await this.page.keyboard.insertText(String(field.text ?? ''))
        }
        filled++
        await target.cleanup?.()
        refreshed = await this.refresh(this.lastRevision)
      } catch (error) {
        return this.fail('action-failed', `Field ${index} (${field.handle}) failed: ${String(error)}`, { failedIndex: index, handle: field.handle })
      } finally {
        await target.cleanup?.()
      }
    }
    if (options.submit === true) {
      await this.page.keyboard.press('Enter')
      refreshed = await this.refresh(this.lastRevision)
    }
    if (refreshed === null) refreshed = await this.refresh(revision)
    const text = `Filled ${filled} field${filled === 1 ? '' : 's'}${options.submit === true ? ' and submitted' : ''}.\nrevision: ${refreshed.revision ?? '(unknown)'}`
    return this.ok(this._appendRefresh(text, refreshed), { filledCount: filled, ...this._refreshFields(refreshed) })
  }

  async press({ key, handle, revision, options = {} }) {
    requireString(key, 'key')
    let target
    if (handle !== undefined) {
      target = await this.markTarget(handle, revision)
      if (!target.ok) return this.fail(target.reason, target.message, { target: target.target })
    }
    try {
      const modifiers = Array.isArray(options.modifiers) ? options.modifiers.filter(item => typeof item === 'string') : []
      const chord = modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key
      if (target) await target.locator.focus({ timeout: this.config.actionTimeoutMs })
      const repeat = Number.isInteger(options.repeat) ? Math.min(50, Math.max(1, options.repeat)) : 1
      for (let index = 0; index < repeat; index++) await this.page.keyboard.press(chord)
      await target?.cleanup?.()
      const refreshed = await this.refresh(revision)
      const text = `Pressed ${chord}${target ? ` on ${handle}` : ''}${repeat > 1 ? ` ${repeat} times` : ''}.\nrevision: ${refreshed.revision ?? '(unknown)'}`
      return this.ok(this._appendRefresh(text, refreshed), {
        key: chord,
        repeat,
        ...(handle === undefined ? {} : { handle }),
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `Key press failed: ${String(error)}`, { key })
    } finally {
      await target?.cleanup?.()
    }
  }

  async scroll({ options = {} } = {}) {
    const x = optionalNumber(options.x, 'options.x')
    const y = optionalNumber(options.y, 'options.y')
    const deltaX = optionalNumber(options.deltaX, 'options.deltaX')
    const deltaY = optionalNumber(options.deltaY, 'options.deltaY')
    if (x === undefined && y === undefined && deltaX === undefined && deltaY === undefined) {
      return this.fail('invalid-options', 'scroll requires options.x/y (absolute) or options.deltaX/deltaY (relative).')
    }
    const before = this.lastRevision
    try {
      if (x !== undefined || y !== undefined) {
        await this.page.evaluate(({ x: targetX, y: targetY }) => {
          window.scrollTo(targetX ?? window.scrollX, targetY ?? window.scrollY)
        }, { x, y })
      } else {
        await this.page.evaluate(({ dx, dy }) => window.scrollBy(dx, dy), { dx: deltaX ?? 0, dy: deltaY ?? 0 })
      }
      await this.page.waitForTimeout(25)
      const refreshed = await this.refresh(before)
      const position = await this.page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
      return this.ok(this._appendRefresh(`Scrolled to ${JSON.stringify(position)}.\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
        scroll: position,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `Scroll failed: ${String(error)}`)
    }
  }

  async scrollTo({ handle, revision, options = {} }) {
    const checked = await this.preflight(handle, revision, { requireVisible: false })
    if (!checked.ok) return this.fail(checked.reason, checked.message, { target: checked.target })
    const target = checked.target
    const align = options.align === 'start' ? 'start' : 'center'
    try {
      await this.page.evaluate(({ x, y, align: requestedAlign }) => {
        window.scrollTo(0, Math.max(0, y - (requestedAlign === 'start' ? 8 : window.innerHeight / 2)))
        const element = document.elementFromPoint(x, y - window.scrollY)
        element?.scrollIntoView({ block: requestedAlign === 'start' ? 'start' : 'center', inline: 'center' })
      }, { x: target.documentPoint.x, y: target.documentPoint.y, align })
      await this.page.waitForTimeout(25)
      const refreshed = await this.refresh(revision)
      return this.ok(this._appendRefresh(`Scrolled ${handle} (${target.kind} "${target.name}") into view (${align}).\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
        handle,
        align,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `scroll_to ${handle} failed: ${String(error)}`, { handle })
    }
  }

  async hover({ handle, revision }) {
    const target = await this.markTarget(handle, revision)
    if (!target.ok) return this.fail(target.reason, target.message, { target: target.target })
    try {
      await this.page.mouse.move(target.target.viewportPoint.x, target.target.viewportPoint.y)
      await this.page.waitForTimeout(20)
      const cursor = await target.locator.evaluate(element => getComputedStyle(element).cursor).catch(() => '')
      await target.cleanup?.()
      const refreshed = await this.refresh(revision)
      return this.ok(this._appendRefresh(`Hovered ${handle} (${target.target.kind} "${target.target.name}")${cursor ? `; cursor=${cursor}` : ''}.\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
        handle,
        cursor,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `Hover on ${handle} failed: ${String(error)}`, { handle })
    } finally {
      await target.cleanup?.()
    }
  }

  async select({ handle, revision, options = {} }) {
    const selector = {}
    if (options.value !== undefined) selector.value = String(options.value)
    if (options.label !== undefined) selector.label = String(options.label)
    if (options.index !== undefined) selector.index = Number(options.index)
    if (Object.keys(selector).length === 0) return this.fail('invalid-options', 'select requires options.value, options.label, or options.index.')
    const target = await this.markTarget(handle, revision)
    if (!target.ok) return this.fail(target.reason, target.message, { target: target.target })
    try {
      await target.locator.selectOption(selector, { timeout: this.config.actionTimeoutMs })
      const value = await target.locator.inputValue().catch(() => undefined)
      await target.cleanup?.()
      const refreshed = await this.refresh(revision)
      return this.ok(this._appendRefresh(`Selected ${JSON.stringify(selector)} on ${handle} (${target.target.kind} "${target.target.name}")${value === undefined ? '' : `; value=${JSON.stringify(value)}`}.\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
        handle,
        value,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      return this.fail('action-failed', `select on ${handle} failed: ${String(error)}`, { handle })
    } finally {
      await target.cleanup?.()
    }
  }

  async drag({ revision, options = {} }) {
    const steps = Number.isInteger(options.steps) ? Math.max(1, Math.min(200, options.steps)) : 8
    let fromPoint
    let toPoint
    let fromTarget
    let toTarget
    if (options.fromHandle !== undefined) {
      fromTarget = await this.preflight(options.fromHandle, revision)
      if (!fromTarget.ok) return this.fail(fromTarget.reason, fromTarget.message, { target: fromTarget.target })
      fromPoint = fromTarget.target.viewportPoint
    } else if (isPlainObject(options.from)) {
      fromPoint = { x: optionalNumber(options.from.x, 'options.from.x'), y: optionalNumber(options.from.y, 'options.from.y') }
    }
    if (options.toHandle !== undefined) {
      toTarget = await this.preflight(options.toHandle, revision)
      if (!toTarget.ok) return this.fail(toTarget.reason, toTarget.message, { target: toTarget.target })
      toPoint = toTarget.target.viewportPoint
    } else if (isPlainObject(options.to)) {
      toPoint = { x: optionalNumber(options.to.x, 'options.to.x'), y: optionalNumber(options.to.y, 'options.to.y') }
    }
    if (fromPoint && (fromPoint.x === undefined || fromPoint.y === undefined)) return this.fail('invalid-options', 'options.from requires numeric x and y.')
    if (toPoint && (toPoint.x === undefined || toPoint.y === undefined)) return this.fail('invalid-options', 'options.to requires numeric x and y.')
    if (!fromPoint) return this.fail('invalid-options', 'drag requires options.fromHandle or options.from {x,y}.')
    if (!toPoint && options.deltaX === undefined && options.deltaY === undefined) return this.fail('invalid-options', 'drag requires options.toHandle, options.to, or deltaX/deltaY.')
    if (!toPoint) toPoint = { x: fromPoint.x + (options.deltaX ?? 0), y: fromPoint.y + (options.deltaY ?? 0) }
    try {
      await this.page.mouse.move(fromPoint.x, fromPoint.y)
      await this.page.mouse.down()
      const waypoints = Array.isArray(options.path) ? options.path : [toPoint]
      for (const waypoint of waypoints) {
        const wx = optionalNumber(waypoint.x, 'options.path[].x')
        const wy = optionalNumber(waypoint.y, 'options.path[].y')
        if (wx === undefined || wy === undefined) throw new Error('options.path entries require numeric x and y')
        await this.page.mouse.move(wx, wy, { steps })
      }
      await this.page.mouse.up()
      const refreshed = await this.refresh(revision)
      return this.ok(this._appendRefresh(`Dragged from ${JSON.stringify(fromPoint)} to ${JSON.stringify(toPoint)}.\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
        from: fromPoint,
        to: toPoint,
        ...this._refreshFields(refreshed),
      })
    } catch (error) {
      try { await this.page.mouse.up() } catch {}
      return this.fail('action-failed', `Drag failed: ${String(error)}`)
    }
  }

  async screenshot({ path: requestedPath, options = {} }) {
    const scale = optionalNumber(options.scale, 'options.scale', { min: 0.25, max: 2 }) ?? 1
    let clip
    let handleTarget
    if (options.handle !== undefined) {
      const checked = await this.preflight(options.handle, options.revision, { requireVisible: false })
      if (!checked.ok) return this.fail(checked.reason, checked.message, { target: checked.target })
      handleTarget = checked.target
      const padding = optionalNumber(options.padding, 'options.padding', { min: 0, max: 200 }) ?? 8
      clip = {
        x: Math.max(0, handleTarget.cssRect.x - padding),
        y: Math.max(0, handleTarget.cssRect.y - padding),
        width: handleTarget.cssRect.w + padding * 2,
        height: handleTarget.cssRect.h + padding * 2,
        scale,
      }
    } else if (isPlainObject(options.rect)) {
      const rect = options.rect
      clip = {
        x: optionalNumber(rect.x, 'options.rect.x') ?? 0,
        y: optionalNumber(rect.y, 'options.rect.y') ?? 0,
        width: optionalNumber(rect.width, 'options.rect.width'),
        height: optionalNumber(rect.height, 'options.rect.height'),
        scale,
      }
      if (!clip.width || !clip.height) return this.fail('invalid-options', 'options.rect requires width and height.')
    } else if (options.fullDocument === true) {
      const extent = await this.page.evaluate(() => ({
        width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0),
        height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
      }))
      clip = { x: 0, y: 0, width: extent.width, height: extent.height, scale }
    }
    const outputPath = requestedPath === undefined
      ? defaultExportPath(this.cwd, 'screenshot', 'png')
      : await resolveWorkspacePath(requestedPath, this.cwd, {
        allowOutside: this.config.allowOutsideWorkspace,
        ensureParent: true,
        label: 'screenshot path',
      })
    if (requestedPath === undefined) await mkdir(path.dirname(outputPath), { recursive: true })
    const params = { format: 'png' }
    if (clip) {
      params.clip = clip
      params.captureBeyondViewport = true
    }
    const shot = await this.cdp.send('Page.captureScreenshot', params)
    if (!shot?.data) throw new Error('Oasis returned no PNG data')
    const bytes = Buffer.from(shot.data, 'base64')
    await writeFile(outputPath, bytes)
    const viewport = this.page.viewportSize() ?? this.viewport
    const width = clip ? Math.round(clip.width * scale) : viewport.width
    const height = clip ? Math.round(clip.height * scale) : viewport.height
    const source = handleTarget ? `handle ${options.handle}` : options.rect ? 'rect' : options.fullDocument ? 'full document' : 'viewport'
    return this.ok(`Saved Oasis screenshot (${source}) to ${outputPath} (${width}x${height}, ${formatBytes(bytes.byteLength)}).`, {
      path: outputPath,
      bytes: bytes.byteLength,
      width,
      height,
      scale,
      source,
    })
  }

  _pdfOptions(options = {}) {
    const source = { ...options }
    if (source.paperFormat !== undefined && source.format === undefined) source.format = source.paperFormat
    delete source.paperFormat
    const allowed = new Set([
      'format', 'pageSize', 'paperWidth', 'paperHeight', 'landscape', 'scale', 'printBackground', 'mediaType',
      'layoutMode', 'layoutWidth', 'shrinkToFit', 'wrapScrollableCodeBlocks', 'pageRanges', 'compress', 'title',
      'margins', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    ])
    const result = {}
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && allowed.has(key)) result[key] = value
    }
    if (result.printBackground === undefined) result.printBackground = true
    return result
  }

  async pdf({ path: requestedPath, options = {} }) {
    const outputPath = requestedPath === undefined
      ? defaultExportPath(this.cwd, 'page', 'pdf')
      : await resolveWorkspacePath(requestedPath, this.cwd, {
        allowOutside: this.config.allowOutsideWorkspace,
        ensureParent: true,
        label: 'PDF path',
      })
    if (requestedPath === undefined) await mkdir(path.dirname(outputPath), { recursive: true })
    const printOptions = this._pdfOptions(options)
    const result = await this.cdp.send('Page.printToPDF', printOptions)
    if (!result?.data) throw new Error('Oasis returned no PDF data')
    const bytes = Buffer.from(result.data, 'base64')
    await writeFile(outputPath, bytes)
    return this.ok(`Saved VMPrint vector PDF to ${outputPath} (${formatBytes(bytes.byteLength)}).`, {
      path: outputPath,
      bytes: bytes.byteLength,
      options: printOptions,
      revision: this.lastRevision,
    })
  }

  async evaluate({ expression, timeoutMs }) {
    requireString(expression, 'options.expression')
    const limit = optionalNumber(timeoutMs, 'options.timeoutMs', { min: 1 }) ?? this.config.scriptTimeoutMs
    const evaluation = this.page.evaluate(expression)
    evaluation.catch(() => {})
    let value
    try {
      value = await withTimeout(evaluation, limit, 'Page evaluation')
    } catch (error) {
      if (String(error?.message ?? error).includes('timed out')) {
        this.scriptInFlight = evaluation
        return this.fail('eval-timeout', `Page evaluation timed out after ${limit}ms and may still be running. Wait or close the session before another action.`)
      }
      throw error
    }
    const safe = safeJsonValue(redactOasisResult(value), this.config.maxOutputChars)
    const rendered = typeof safe === 'string' ? safe : JSON.stringify(safe, null, 2)
    const refreshed = await this.refresh(this.lastRevision)
    return this.ok(this._appendRefresh(`Evaluation result:\n${rendered}\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
      value: safe,
      ...this._refreshFields(refreshed),
    })
  }

  async html() {
    const html = await this.page.content()
    return this.ok(html, { html, bytes: Buffer.byteLength(html), revision: this.lastRevision })
  }

  async wait({ options = {} }) {
    const timeoutMs = optionalNumber(options.timeoutMs, 'options.timeoutMs', { min: 1 }) ?? this.config.actionTimeoutMs
    const ms = optionalNumber(options.ms, 'options.ms', { min: 0 })
    const selector = optionalString(options.selector, 'options.selector')
    const script = optionalString(options.script, 'options.script')
    if (ms === undefined && selector === undefined && script === undefined) return this.fail('invalid-options', 'wait requires options.ms, options.selector, or options.script.')
    if (selector !== undefined) await this.page.waitForSelector(selector, { timeout: timeoutMs })
    if (script !== undefined) await this.page.waitForFunction(script, undefined, { timeout: timeoutMs })
    if (ms !== undefined) await this.page.waitForTimeout(ms)
    const refreshed = await this.refresh(this.lastRevision)
    return this.ok(this._appendRefresh(`Wait completed${selector ? ` for ${selector}` : ''}${script ? ` for script` : ''}${ms !== undefined ? ` (${ms}ms)` : ''}.\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed), {
      ...this._refreshFields(refreshed),
    })
  }

  async navigate(kind) {
    const before = this.lastRevision
    const response = kind === 'reload'
      ? await this.page.reload({ timeout: this.config.actionTimeoutMs })
      : kind === 'back'
        ? await this.cdp.send('Oasis.back')
        : await this.cdp.send('Oasis.forward')
    this.lastRevision = null
    this.lastSnapshot = null
    const obs = await this.observe({ mode: 'viewport', includeOffscreenSummary: true, includeSnapshot: true })
    const sketch = redactSensitiveSketch(obs.sketch ?? '', obs.snapshot?.nodes ?? [])
    const url = obs.url ?? response?.url ?? this.page.url()
    const title = obs.title ?? await this.page.title()
    const text = `${kind === 'back' ? 'Navigated back' : kind === 'forward' ? 'Navigated forward' : 'Reloaded'} to ${url} — ${title}\nrevision: ${obs.revision ?? '(unavailable)'}${response?.status ? `\nstatus: ${response.status()}` : ''}`
    return this.ok(text, {
      url,
      title,
      status: response?.status?.(),
      revision: obs.revision,
      sketch,
      ...(before ? { previousRevision: before } : {}),
    })
  }

  async playwright({ options = {} }) {
    let code
    if (options.file !== undefined) {
      if (options.code !== undefined) return this.fail('invalid-options', 'playwright accepts code or file, not both.')
      const filePath = await resolveWorkspacePath(options.file, this.cwd, {
        allowOutside: this.config.allowOutsideWorkspace,
        mustExist: true,
        label: 'playwright file',
      })
      code = await readFile(filePath, 'utf8')
    } else {
      code = requireString(options.code, 'options.code')
    }
    const timeoutMs = optionalNumber(options.timeoutMs, 'options.timeoutMs', { min: 1 }) ?? this.config.scriptTimeoutMs
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    const before = this.lastRevision
    const safeSession = this._safeSession()
    const helpers = {
      observe: safeSession.observe,
      find: safeSession.find,
      diff: safeSession.diff,
      resolve: safeSession.resolve,
      refresh: safeSession.refresh,
    }
    const fn = new AsyncFunction('page', 'context', 'browser', 'cdp', 'session', 'helpers', 'assert', code)
    const script = fn(this.page, this.context, this.browser, this._safeCdp(), safeSession, helpers, assert)
    script.catch(() => {})
    try {
      const value = await withTimeout(script, timeoutMs, 'Playwright script')
      const safe = safeJsonValue(redactOasisResult(value), this.config.maxOutputChars)
      const rendered = typeof safe === 'string' ? safe : JSON.stringify(safe, null, 2)
      const refreshed = this.page && !this.page.isClosed() ? await this.refresh(before) : null
      const text = `Playwright script completed. Result:\n${rendered ?? 'null'}${refreshed ? `\nrevision: ${refreshed.revision ?? '(unknown)'}` : ''}`
      return this.ok(this._appendRefresh(text, refreshed), {
        value: safe,
        ...(refreshed ? this._refreshFields(refreshed) : {}),
      })
    } catch (error) {
      if (String(error?.message ?? error).includes('timed out')) {
        this.scriptInFlight = script
        return this.fail('playwright-timeout', `Playwright script timed out after ${timeoutMs}ms and may still be running. Wait or close the session before another action.`)
      }
      return this.fail('playwright-error', `Playwright script failed: ${error?.stack ?? String(error)}`)
    }
  }

  _summarizeCdpResult(method, result) {
    if (result && typeof result === 'object' && typeof result.data === 'string' && result.data.length > 100000) {
      return { ...result, data: `[base64 omitted: ${result.data.length} chars]` }
    }
    if (method === 'Page.captureScreenshot' || method === 'Page.printToPDF') return { note: 'Use screenshot/pdf actions to save this result.', ...safeJsonValue(result, 1000) }
    return safeJsonValue(result, this.config.maxOutputChars)
  }

  async cdpAction({ options = {} }) {
    const method = requireString(options.method, 'options.method')
    const params = options.params === undefined ? {} : options.params
    if (!isPlainObject(params)) return this.fail('invalid-options', 'options.params must be a JSON object.')
    if (BLOCKED_CDP_METHODS.has(method)) {
      return this.fail('blocked-cdp-method', `CDP ${method} is disabled because it could create a policy-uncontrolled page or redirect downloads outside the workspace.`)
    }
    try {
      const prepared = await this._prepareCdpParams(method, params)
      const result = await this.cdp.send(method, prepared)
      if (result?.revision) {
        if (result.revision !== this.lastRevision) this.lastSnapshot = null
        this.lastRevision = result.revision
      }
      if (result?.toRevision) {
        if (result.toRevision !== this.lastRevision) this.lastSnapshot = null
        this.lastRevision = result.toRevision
      }
      if (result?.snapshot) this.lastSnapshot = result.snapshot
      let publicResult = result
      if (result && typeof result === 'object' && (typeof result.sketch === 'string' || result.snapshot)) {
        const nodes = result.snapshot?.nodes ?? this.lastSnapshot?.nodes ?? []
        publicResult = {
          ...result,
          ...(typeof result.sketch === 'string' ? { sketch: redactSensitiveSketch(result.sketch, nodes) } : {}),
          ...(result.snapshot ? { snapshot: redactSensitiveSnapshot(result.snapshot) } : {}),
        }
      }
      if (method.startsWith('Oasis.') && publicResult && typeof publicResult === 'object') {
        publicResult = redactOasisResult(publicResult)
        const redactNode = node => {
          if (!isSensitiveSceneNode(node)) return node
          const copy = { ...node }
          for (const key of ['text', 'value', 'href', 'placeholder', 'options']) {
            if (key in copy) copy[key] = '[redacted]'
          }
          return copy
        }
        if (Array.isArray(publicResult.matches)) {
          publicResult = { ...publicResult, matches: publicResult.matches.map(redactNode) }
        }
        if (method === 'Oasis.resolveSceneHandle') publicResult = redactNode(publicResult)
        const snapshots = [...this.snapshotHistory.values()]
        if (this.lastSnapshot) snapshots.push(this.lastSnapshot)
        if (method === 'Oasis.diffSpatialScene') {
          publicResult = sanitizeDiff(publicResult, snapshots)
        } else if (publicResult.diff !== undefined) {
          const diff = publicResult.diff
          if (typeof diff === 'string') {
            publicResult = { ...publicResult, diff: sanitizeDiff({ text: diff }, snapshots).text }
          } else {
            publicResult = { ...publicResult, diff: sanitizeDiff(diff, snapshots) }
          }
        }
        if (method === 'Oasis.captureViewportImage' && typeof publicResult.data === 'string') {
          publicResult = {
            ...publicResult,
            data: `[base64 omitted: ${publicResult.data.length} chars]`,
            note: 'Use the screenshot action to save an image.',
          }
        }
      }
      const summary = this._summarizeCdpResult(method, publicResult)
      const rendered = JSON.stringify(summary, null, 2)
      let text = `CDP ${method} returned:\n${rendered}`
      if (options.refresh === true) {
        const refreshed = await this.refresh(this.lastRevision)
        text = this._appendRefresh(`${text}\nrevision: ${refreshed.revision ?? '(unknown)'}`, refreshed)
      }
      return this.ok(text, { method, result: summary, revision: this.lastRevision })
    } catch (error) {
      return this.fail('cdp-error', `CDP ${method} failed: ${String(error)}`, { method })
    }
  }

  async downloads() {
    const downloadsDir = this.launchOptions.downloadsDir
    if (!downloadsDir) return this.fail('downloads-unavailable', 'No downloadsDir was configured for this session.')
    try {
      const result = await this.cdp.send('Oasis.listDownloads', { waitForPending: true })
      const files = []
      for (const download of result?.downloads ?? []) {
        const savedPath = download?.savedPath
        if (!savedPath) continue
        const filename = path.basename(String(download.suggestedFilename ?? path.basename(savedPath)))
        if (!filename || filename === '.' || filename === '..') continue
        const target = await resolveWorkspacePath(filename, downloadsDir, {
          allowOutside: this.config.allowOutsideWorkspace,
          ensureParent: true,
          label: 'download path',
        })
        await copyFile(savedPath, target)
        const info = await stat(target)
        files.push({
          id: download.id,
          filename,
          path: target,
          bytes: info.size,
          mimeType: download.mimeType,
          state: download.state,
          url: download.url,
        })
      }
      const text = files.length === 0
        ? 'No completed downloads were found.'
        : `Copied ${files.length} download(s) to ${downloadsDir}:\n${files.map(file => `- ${file.filename} (${formatBytes(file.bytes)}) → ${file.path}`).join('\n')}`
      return this.ok(text, { downloads: files, downloadPath: downloadsDir })
    } catch (error) {
      return this.fail('downloads-failed', `Could not collect downloads: ${String(error)}`)
    }
  }

  async execute(action, params = {}) {
    const blocked = await this._blockIfScriptRunning(action)
    if (blocked) return blocked
    if (PLAYWRIGHT_EXTENSIONS.has(action)) return executePlaywrightExtension(this, action, params)
    switch (action) {
      case 'status': return this.status()
      case 'open': return this.open({ url: params.url, html: params.html, baseUrl: params.baseUrl })
      case 'observe': return this.observeAction(params.options ?? {})
      case 'find': return this.find({
        query: params.query ?? '',
        kind: params.kind,
        maxResults: params.options?.maxResults,
        settle: params.options?.settle,
        revision: params.revision,
        within: params.options?.within,
        rect: params.options?.rect,
        visibleOnly: params.options?.visibleOnly,
        minWidth: params.options?.minWidth,
        minHeight: params.options?.minHeight,
      })
      case 'diff': return this.diffAction(params.options ?? {})
      case 'resolve': return this.resolveAction(params.handle, params.revision)
      case 'click': return this.click({ handle: params.handle, revision: params.revision, options: params.options ?? {} })
      case 'type': return this.type({ handle: params.handle, revision: params.revision, text: params.text ?? '', options: params.options ?? {} })
      case 'fill': return this.fill({ revision: params.revision, options: params.options ?? {} })
      case 'press': return this.press({ key: params.key, handle: params.handle, revision: params.revision, options: params.options ?? {} })
      case 'scroll': return this.scroll({ options: params.options ?? {} })
      case 'scroll_to': return this.scrollTo({ handle: params.handle, revision: params.revision, options: params.options ?? {} })
      case 'hover': return this.hover({ handle: params.handle, revision: params.revision })
      case 'select': return this.select({ handle: params.handle, revision: params.revision, options: params.options ?? {} })
      case 'drag': return this.drag({ revision: params.revision, options: params.options ?? {} })
      case 'screenshot': return this.screenshot({ path: params.path, options: { ...(params.options ?? {}), handle: params.handle ?? params.options?.handle, revision: params.revision ?? params.options?.revision } })
      case 'pdf': return this.pdf({ path: params.path, options: params.options ?? {} })
      case 'eval': return this.evaluate({ expression: params.options?.expression, timeoutMs: params.options?.timeoutMs })
      case 'html': return this.html()
      case 'wait': return this.wait({ options: params.options ?? {} })
      case 'back': return this.navigate('back')
      case 'forward': return this.navigate('forward')
      case 'reload': return this.navigate('reload')
      case 'playwright': return this.playwright({ options: params.options ?? {} })
      case 'cdp': return this.cdpAction({ options: params.options ?? {} })
      case 'downloads': return this.downloads()
      case 'close': return this.close()
      default: return this.fail('unknown-action', `Unknown oasis_browser action: ${action}`)
    }
  }

  async observeAction(options = {}) {
    const observation = await this.observe({
      ...options,
      includeSnapshot: true,
      includeOffscreenSummary: options.includeOffscreenSummary ?? true,
    })
    if (observation.available === false) {
      return this.fail('observation-unavailable', `Oasis could not observe the page: ${observation.reason}`, { revision: observation.revision })
    }
    const compact = options.compact === true
    const compactMaxNodes = optionalNumber(options.compactMaxNodes, 'options.compactMaxNodes', { min: 1, max: 1000 }) ?? 200
    const sketch = redactSensitiveSketch(observation.sketch ?? '', observation.snapshot?.nodes ?? [])
    const publicSnapshot = options.includeSnapshot === true && !compact ? redactSensitiveSnapshot(observation.snapshot) : undefined
    let text = `Oasis ${observation.title ?? 'page'} — ${observation.url ?? this.page.url()}\nrevision: ${observation.revision}`
    let compactNodes
    if (compact) {
      const allNodes = redactSensitiveSnapshot(observation.snapshot)?.nodes ?? []
      compactNodes = allNodes.slice(0, compactMaxNodes).map(node => compactSceneNode(node, observation.scroll))
      text += `\nCompact nodes (${compactNodes.length}/${allNodes.length}):\n${compactNodes.map(node => JSON.stringify(node)).join('\n')}`
    } else {
      text += `\n${sketch}`
    }
    if (publicSnapshot !== undefined) text += `\nSnapshot JSON:\n${JSON.stringify(publicSnapshot, null, 2)}`
    return this.ok(text, {
      available: true,
      revision: observation.revision,
      url: observation.url,
      title: observation.title,
      viewport: observation.viewport,
      scroll: observation.scroll,
      documentExtent: observation.documentExtent,
      nodeCount: observation.nodeCount,
      truncatedNodeCount: observation.truncatedNodeCount,
      ...(compact ? { compactNodes, compactTotalNodeCount: observation.snapshot?.nodes?.length ?? 0 } : { sketch }),
      ...(publicSnapshot === undefined ? {} : { snapshot: publicSnapshot }),
    })
  }

  async diffAction(options = {}) {
    if (typeof options.sinceRevision !== 'string' || options.sinceRevision.length === 0) {
      return this.fail('invalid-options', 'diff requires options.sinceRevision from an earlier observation or action.')
    }
    let mode = options.mode
    let beforeSnapshot = null
    if (mode !== undefined) {
      beforeSnapshot = this.snapshotHistory.get(`${options.sinceRevision}\u0000${mode}`) ?? null
    } else {
      for (const [key, snapshot] of this.snapshotHistory) {
        if (!key.startsWith(`${options.sinceRevision}\u0000`)) continue
        mode = key.slice(options.sinceRevision.length + 1)
        beforeSnapshot = snapshot
        break
      }
      if (mode === undefined) mode = 'viewport'
    }
    const delta = await this.diff({ ...options, mode })
    if (delta.available === false) {
      return this.fail('observation-unavailable', `Oasis could not diff the scene: ${delta.reason}`, { revision: delta.revision })
    }
    let observation = null
    try {
      observation = await this.observe({
        ...buildCdpSceneParams({ ...options, mode }),
        includeSnapshot: true,
        includeOffscreenSummary: true,
      })
    } catch {}
    const revision = observation?.revision ?? delta.toRevision ?? delta.revision
    const nodes = observation?.snapshot?.nodes ?? this.lastSnapshot?.nodes ?? []
    const observationMatches = observation?.available === true && observation.revision === delta.toRevision
    const publicDiff = observationMatches ? redactSensitiveSketch(delta.text ?? '', nodes) : ''
    const publicSketch = redactSensitiveSketch(observation?.sketch ?? delta.sketch ?? '', nodes)
    const changes = observationMatches && beforeSnapshot && observation?.snapshot
      ? diffSnapshots(beforeSnapshot, observation.snapshot)
      : null
    let text
    if (delta.baselineMissing) text = `Baseline missing; fresh observation follows.\nrevision: ${revision}\n${publicSketch}`
    else if (observation?.available === true && !observationMatches) {
      text = `Observation advanced while diffing; fresh observation follows.\nrevision: ${revision}\n${publicSketch}`
    } else text = `Scene diff ${delta.fromRevision} -> ${delta.toRevision}\n${publicDiff}`
    if (changes) text += `\nStructured changes: +${changes.added.length} ~${changes.changed.length} -${changes.removed.length}`
    return this.ok(text, {
      available: true,
      revision,
      fromRevision: delta.fromRevision,
      toRevision: delta.toRevision,
      baselineMissing: delta.baselineMissing === true,
      ...(publicDiff ? { diff: publicDiff } : {}),
      sketch: publicSketch,
      addedCount: delta.addedCount,
      removedCount: delta.removedCount,
      changedCount: delta.changedCount,
      unchanged: delta.unchanged,
      mode,
      ...(changes ? { changes } : {}),
      ...(delta.focusChanged === undefined ? {} : { focusChanged: delta.focusChanged }),
      ...(delta.scrollChanged === undefined ? {} : { scrollChanged: delta.scrollChanged }),
    })
  }

  async resolveAction(handle, revision) {
    const checked = await this.preflight(handle, revision, { requireVisible: false })
    if (!checked.ok) return this.fail(checked.reason, checked.message, { target: checked.target })
    const result = checked.target
    return this.ok(
      `Resolved ${handle} (${result.kind} "${result.name}")\nvisible: ${result.visible}\noccluded: ${result.occluded}\ncssRect: ${JSON.stringify(result.cssRect)}\ndocumentPoint: ${JSON.stringify(result.documentPoint)}\nviewportPoint: ${JSON.stringify(result.viewportPoint)}`,
      { target: result },
    )
  }
}
