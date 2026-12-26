import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as Oasis from '@oasiswww/browser'
import { EventBuffer, sanitize, sanitizeDiff } from './events.mjs'
import { NetworkController } from './network-rules.mjs'
import { serializeElement } from './watchers.mjs'
import { buildPdfOptions, timelineOptions } from './pdf-options.mjs'
import { redactOasisResult, redactSensitiveSketch, redactSensitiveSnapshot } from './redact.mjs'
import { defaultExportPath, resolveWorkspacePath } from './util.mjs'

export function createSdkController({ emit = () => {} } = {}) {

let session = null
let init = null
let network = null
let closing = false
let paused = false
let readOnly = false
let permissionOverride
let dialogRule = { accept: false }
let dialogOnce = false
let navigations = 0
let watcherQueue = Promise.resolve()
const watchers = new Map()
const events = new EventBuffer()

function post(message) {
  emit(message)
}

events.listeners.add(event => post({ type: 'event', event }))

function record(type, data) {
  events.push(type, data)
}

function encode(value) {
  if (value instanceof Uint8Array) return { __oasisBytes: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function') continue
      out[key] = encode(item)
    }
    return out
  }
  return value
}

function observation(o, includeSnapshot = false) {
  if (!o) return o
  const snapshot = o.snapshot
  const base = {
    available: o.available,
    revision: o.revision ?? o.provenance?.revisionToken ?? session?.revision,
    provenance: o.provenance,
    url: snapshot?.url ?? session?.url,
    title: snapshot?.title ?? session?.title,
  }
  if (!o.available) return { ...base, reason: o.reason }
  return {
    ...base,
    sketch: redactSensitiveSketch(o.sketch ?? '', snapshot?.nodes ?? []),
    viewport: snapshot?.viewport,
    scroll: snapshot?.scroll,
    documentExtent: snapshot?.documentExtent,
    nodeCount: snapshot?.nodes?.length,
    truncatedNodeCount: snapshot?.truncatedNodeCount,
    ...(includeSnapshot && snapshot ? { snapshot: redactSensitiveSnapshot(snapshot) } : {}),
  }
}

function diffResult(d, includeSnapshot = false) {
  if (!d) return d
  if (!d.available) return d
  if (d.baselineMissing) {
    return {
      available: true,
      baselineMissing: true,
      revision: d.revision,
      sketch: redactSensitiveSketch(d.sketch ?? '', d.snapshot?.nodes ?? []),
      ...(includeSnapshot ? { snapshot: redactSensitiveSnapshot(d.snapshot) } : {}),
    }
  }
  const diff = sanitizeDiff(d.diff, [d.snapshot])
  return {
    available: true,
    baselineMissing: false,
    revision: d.revision,
    ...diff,
    addedCount: diff.added?.length ?? 0,
    removedCount: diff.removed?.length ?? 0,
    changedCount: diff.changed?.length ?? 0,
    ...(includeSnapshot ? { snapshot: redactSensitiveSnapshot(d.snapshot) } : {}),
  }
}

function convertModifiers(params) {
  const out = { ...params }
  if (Array.isArray(out.modifiers)) {
    for (const modifier of out.modifiers) {
      const m = String(modifier).toLowerCase()
      if (m === 'alt' || m === 'option') out.altKey = true
      else if (m === 'control' || m === 'ctrl') out.ctrlKey = true
      else if (m === 'meta' || m === 'cmd' || m === 'command') out.metaKey = true
      else if (m === 'shift') out.shiftKey = true
      else throw new Error(`unknown keyboard modifier: ${modifier}`)
    }
  }
  delete out.modifiers
  return out
}

const MUTATIONS = {
  'Oasis.clickHandle': p => session.clickHandle(p),
  'Oasis.typeIntoHandle': p => session.typeIntoHandle(p),
  'Oasis.fillForm': p => session.fillForm(p),
  'Oasis.selectOption': p => session.selectOption(p),
  'Oasis.hoverHandle': p => session.hover(p),
  'Oasis.drag': p => session.drag(p),
  'Oasis.pressKey': p => session.pressKey(p),
  'Oasis.setInputFiles': p => session.setInputFiles(p),
  'Oasis.scroll': p => session.scroll(p),
  'Oasis.back': () => session.back(),
  'Oasis.forward': () => session.forward(),
}

async function withDiff(fn, params) {
  const { includeDiff, includeSketch, ...rest } = params
  const before = includeDiff || includeSketch
    ? await session.observeSpatialScene({ mode: 'viewport' }).catch(() => null)
    : null
  const raw = await fn(convertModifiers(rest))
  const result = raw && typeof raw === 'object' ? { ...raw } : { ok: true, value: raw ?? null }
  if (before?.available) {
    if (includeDiff) {
      const d = await session.diffSpatialScene({ mode: 'viewport', sinceRevision: before.provenance.revisionToken }).catch(() => null)
      if (d) result.diff = diffResult(d)
    }
    if (includeSketch) {
      const o = await session.observeSpatialScene({ mode: 'viewport' }).catch(() => null)
      if (o) result.sketch = observation(o).sketch
    }
  }
  return result
}

async function send(method, params = {}) {
  switch (method) {
    case 'Page.navigate':
      await session.open(params.url)
      return { url: session.url, title: session.title, revision: session.revision }
    case 'Page.reload':
      await session.reload()
      return { url: session.url, title: session.title, revision: session.revision }
    case 'Oasis.observeSpatialScene': {
      const { includeSnapshot, ...rest } = params
      return observation(await session.observeSpatialScene(rest), includeSnapshot === true)
    }
    case 'Oasis.diffSpatialScene': {
      const { includeSnapshot, ...rest } = params
      return diffResult(await session.diffSpatialScene(rest), includeSnapshot === true)
    }
    case 'Oasis.findInScene':
      return redactOasisResult(await session.findInScene(params))
    case 'Oasis.resolveSceneHandle':
      return await session.resolveSceneHandle(params.handle, params.revision)
    case 'Oasis.listDownloads':
      return { downloads: await session.listDownloads(params), downloadPath: init.launch.downloadsDir }
    case 'Oasis.scrollToHandle': {
      const resolved = await session.resolveSceneHandle(params.handle, params.revision)
      if (!resolved.ok) return resolved
      const viewport = await currentViewport()
      const height = resolved.cssRect?.h ?? 0
      let y = resolved.documentPoint.y - height / 2
      if (params.align === 'center') y = resolved.documentPoint.y - viewport.height / 2
      const result = await session.scroll({ y: Math.max(0, Math.round(y)) })
      const o = observation(await session.observeSpatialScene({ mode: 'viewport' }))
      return { ok: true, ...result, sketch: o.sketch, revision: o.revision }
    }
    case 'Oasis.captureViewportImage': {
      if (params.grid !== undefined) {
        throw new Error('Grid captures require the serve backend. Open a session with options.backend="serve".')
      }
      const bytes = await session.renderPng(params)
      return { data: Buffer.from(bytes).toString('base64'), byteLength: bytes.byteLength, revision: session.revision }
    }
    case 'Page.printToPDF': {
      const timeline = timelineOptions(params)
      const pdf = buildPdfOptions(params)
      const bytes = timeline ? await session.renderPdfTimeline({ ...pdf, ...timeline }) : await session.renderPdf(pdf)
      return { data: Buffer.from(bytes).toString('base64') }
    }
    default:
      if (Object.hasOwn(MUTATIONS, method)) return withDiff(MUTATIONS[method], params)
      if (['Oasis.clickPoint', 'Oasis.stroke', 'Oasis.strokeBatch', 'Oasis.setDownloadBehavior'].includes(method)) {
        throw new Error(`${method} requires the serve backend. Open a session with options.backend="serve".`)
      }
      throw new Error(`Unsupported SDK method: ${method}`)
  }
}

let viewport = { width: 1280, height: 800 }
async function currentViewport() {
  try {
    const o = await session.observeSpatialScene({ mode: 'viewport', settle: false })
    if (o.available && o.snapshot?.viewport) return o.snapshot.viewport
  } catch {}
  return viewport
}

function scopeFor(frame) {
  return frame === undefined ? session : session.frame(frame)
}

function removeWatcher(id) {
  const entry = watchers.get(id)
  if (!entry) return false
  watchers.delete(id)
  try { entry.dispose?.() } catch {}
  return true
}

async function runWatcher(entry, element, frame, changes) {
  const w = entry.spec
  if (watchers.get(w.id) !== entry || closing) return
  if (entry.runs >= w.maxRuns) {
    removeWatcher(w.id)
    return
  }
  const action = w.do
  const mutating = !['record', 'extract', 'finish'].includes(action.action)
  if (mutating && (paused || readOnly)) {
    record('watch', { id: w.id, on: w.on, skipped: true, reason: paused ? 'viewer handoff' : 'read-only mode' })
    return
  }
  entry.runs++
  try {
    let target = element
    if (action.within !== undefined) {
      target = element && typeof element.element === 'function'
        ? element.element(action.within)
        : (frame ?? session).element(action.within)
      if (!target) throw new Error(`watcher target not found: ${JSON.stringify(action.within)}`)
    }
    const data = { id: w.id, on: w.on, action: action.action, run: entry.runs }
    if (w.frame !== undefined) data.frame = w.frame
    if (element) data.element = element.handle !== undefined && element.kind !== undefined && 'visible' in element
      ? serializeElement(element)
      : { sourceId: element.sourceId, kind: element.kind, name: element.name }
    if (changes) data.changes = changes
    switch (action.action) {
      case 'record': break
      case 'extract':
        data.element = serializeElement(target)
        break
      case 'capture': {
        const bytes = target && typeof target.screenshot === 'function'
          ? await target.screenshot()
          : await session.renderPng()
        const output = action.path
          ? await resolveWorkspacePath(action.path, init.cwd, { allowOutside: init.allowOutside, ensureParent: true, label: 'watcher capture path' })
          : defaultExportPath(init.cwd, 'watcher', 'png')
        await mkdir(path.dirname(output), { recursive: true })
        await writeFile(output, bytes)
        data.outputPath = output
        break
      }
      case 'click': await target.click(); break
      case 'type': await target.type(action.text); break
      case 'select': await target.select(action.value); break
      case 'hover': await target.hover(); break
      case 'press': await target.press(action.key); break
      case 'upload': {
        const files = []
        for (const file of action.files) {
          files.push(await resolveWorkspacePath(file, init.cwd, { allowOutside: init.allowOutside, mustExist: true, label: 'watcher upload' }))
        }
        await target.setFiles(files)
        break
      }
      case 'finish':
        finished = { done: true, value: data }
        break
    }
    record('watch', data)
  } catch (error) {
    record('watch', { id: w.id, on: w.on, error: error instanceof Error ? error.message : String(error) })
  } finally {
    if (entry.runs >= w.maxRuns && watchers.get(w.id) === entry) removeWatcher(w.id)
  }
}

let finished = null

function enqueue(entry, element, frame, changes) {
  watcherQueue = watcherQueue.then(() => runWatcher(entry, element, frame, changes))
  return watcherQueue
}

function installWatcher(w) {
  if (watchers.has(w.id)) throw new Error(`duplicate watcher id: ${w.id}`)
  if (watchers.size >= 20) throw new Error('at most 20 active watchers are allowed')
  const entry = { spec: w, runs: 0, dispose: null, installedAt: navigations }
  watchers.set(w.id, entry)
  try {
    const disposers = []
    entry.dispose = () => { for (const d of disposers.splice(0)) d?.() }
    const handlerKey = { appear: 'onAppear', change: 'onChange', disappear: 'onDisappear' }[w.on]
    if (w.frame === undefined) {
      if (w.on === 'changed') {
        disposers.push(session.on('changed', event => { void enqueue(entry, null, null, sanitizeDiff(event.diff)) }))
      } else if (w.on === 'ready') {
        disposers.push(session.on('ready', () => { void enqueue(entry, null, null) }))
      } else {
        const handlers = {
          [handlerKey]: (element, ...rest) => {
            const changes = w.on === 'change' ? rest[0] : undefined
            void enqueue(entry, element, null, changes)
          },
        }
        disposers.push(session.watch(w.target, handlers, { immediate: w.immediate }))
      }
    } else {
      const frameKey = String(w.frame)
      const frameHandlers = {}
      if (w.on === 'ready') {
        frameHandlers.onReady = frame => { void enqueue(entry, null, frame) }
      } else if (w.on === 'changed') {
        frameHandlers.onChanged = (frame, event) => { void enqueue(entry, null, frame, sanitizeDiff(event.diff)) }
      } else if (typeof w.target === 'string') {
        frameHandlers.elements = {
          [w.target]: {
            [handlerKey]: (element, ...rest) => {
              const changes = w.on === 'change' ? rest[0] : undefined
              const frame = w.on === 'change' ? rest[1] : rest[0]
              void enqueue(entry, element, frame, changes)
            },
          },
        }
      } else {
        const attach = frame => {
          disposers.push(frame.watch(w.target, {
            [handlerKey]: (element, ...rest) => {
              void enqueue(entry, element, frame, w.on === 'change' ? rest[0] : undefined)
            },
          }, { immediate: w.immediate }))
        }
        frameHandlers.onReady = frame => attach(frame)
      }
      disposers.push(session.bind({ frames: { [frameKey]: frameHandlers } }))
    }
  } catch (error) {
    removeWatcher(w.id)
    throw error
  }
  return w.id
}

function listWatchers() {
  return [...watchers.values()].map(({ spec, runs }) => ({
    id: spec.id,
    on: spec.on,
    target: spec.target,
    frame: spec.frame,
    action: spec.do.action,
    runs,
    maxRuns: spec.maxRuns,
    lifetime: spec.lifetime,
  }))
}

async function applyDialog(rule) {
  if (rule.type !== undefined) {
    throw new Error('The SDK backend applies dialog rules to every dialog type. Omit type, or use oasis_browser for type-specific dialog rules.')
  }
  dialogRule = { accept: rule.accept === true, ...(rule.promptText === undefined ? {} : { promptText: rule.promptText }) }
  dialogOnce = rule.once === true
  await session.setDialogHandler(dialogRule)
}

function installPolicy() {
  session.setRequestPolicy(request => network.decide(request))
}

async function start(message, existingSession = null, onSession = () => {}) {
  init = message
  if (permissionOverride === undefined) readOnly = message.readOnly === true
  const launch = { ...message.launch }
  viewport = launch.viewport ?? viewport
  network = new NetworkController({
    allowPrivateNetwork: launch.allowPrivateNetwork === true,
    blockedHostnames: message.blockedHostnames ?? [],
    rules: message.networkRules ?? [],
    onEvent: record,
  })
  const { url, html, baseUrl, ...options } = launch
  if (existingSession) {
    session = existingSession
  } else {
    session = await Oasis.launch({
      ...options,
      allowPrivateNetwork: launch.allowPrivateNetwork === true,
      executionMode: 'isolated',
      requestPolicy: request => network.decide(request),
      onError: error => record('error', { message: error instanceof Error ? error.message : String(error) }),
    })
  
  }

  onSession(session)
  if (existingSession) installPolicy()

  for (const type of ['navigate', 'load', 'ready', 'changed', 'console', 'pageerror', 'request', 'response', 'requestfailed', 'download', 'dialog']) {
    session.on(type, payload => {
      if (type === 'dialog') {
        const decision = dialogRule.accept ? 'accept' : 'dismiss'
        record('dialog', {
          type: payload.type,
          message: payload.message,
          url: payload.url,
          decision,
        })
        if (dialogOnce) {
          dialogOnce = false
          dialogRule = { accept: false }
          void session.setDialogHandler({ accept: false }).catch(() => {})
        }
        return
      }
      if (type === 'navigate') {
        navigations++
        for (const [id, entry] of watchers) {
          if (entry.spec.lifetime !== 'page') continue
          if (entry.installedAt === 0) entry.installedAt = navigations
          else if (navigations > entry.installedAt) removeWatcher(id)
        }
      }
      if (type === 'changed') {
        record('changed', {
          url: payload.url,
          title: payload.title,
          revision: payload.revision,
          diff: sanitizeDiff(payload.diff),
        })
        return
      }
      record(type, payload)
    })
  }

  if (message.storageState) await session.setStorageState(message.storageState)
  if (message.dialog) await applyDialog(message.dialog)
  for (const w of message.watchers ?? []) installWatcher(w)
  if (url !== undefined) await session.open(url)
  else if (html !== undefined) await session.loadHtml(html, baseUrl === undefined ? {} : { baseUrl })
  await settleWatchers()
  return { url: session.url, title: session.title, revision: session.revision }
}

async function settleWatchers() {
  await Promise.race([
    watcherQueue,
    new Promise(resolve => setTimeout(resolve, 2000).unref()),
  ])
}

function timeout(value, fallback = 30000) {
  const n = value ?? fallback
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 120000) throw new Error('timeout must be between 0 and 120000 ms')
  return n
}

function cssSelector(target) {
  if (typeof target === 'string' && target.startsWith('css:')) {
    return { selector: target.slice(4), filters: {} }
  }
  if (target && typeof target === 'object' && typeof target.selector === 'string') {
    const { selector, ...filters } = target
    return { selector, filters }
  }
  return null
}

// Some Oasis releases support CSS targets in watchers but return no matches
// from elements(). Resolve those targets through the public DOM evaluation API.
function matchesSnapshotNode(node, target) {
  if (target === undefined) return node.kind !== 'PAGE'
  const lower = value => String(value ?? '').toLowerCase()
  const contains = (value, query) => lower(value).includes(lower(query))
  if (typeof target === 'string') {
    const separator = target.indexOf(':')
    if (separator > 0 && /^[A-Z][A-Z_]*$/u.test(target.slice(0, separator))) {
      return node.kind === target.slice(0, separator) &&
        (contains(node.name, target.slice(separator + 1)) || contains(node.text, target.slice(separator + 1)))
    }
    if (/^[A-Z][A-Z_]*$/u.test(target)) return node.kind === target
    return contains(node.name, target) || contains(node.text, target)
  }
  if (target.kind !== undefined) {
    const kinds = Array.isArray(target.kind) ? target.kind : [target.kind]
    if (!kinds.includes(node.kind)) return false
  }
  for (const key of ['name', 'text']) {
    if (target[key] !== undefined && !contains(node[key], target[key])) return false
  }
  if (target.role !== undefined && node.role !== target.role) return false
  for (const key of ['visible', 'disabled', 'checked']) {
    if (target[key] !== undefined && Boolean(node[key]) !== target[key]) return false
  }
  return true
}

async function frameSnapshotScope(frameId) {
  const frame = session.frame(frameId)
  const o = await session.observeFrameScene(frameId, { mode: 'document', includeSnapshot: true })
  if (!o?.available || !o.snapshot) return frame
  const revision = o.provenance?.revisionToken ?? o.revision
  const nodes = (o.snapshot.nodes ?? []).map(node => {
    const state = node.state ?? {}
    const element = {
      handle: node.handle,
      sourceId: node.sourceId,
      kind: node.kind,
      tag: node.tag,
      role: node.role,
      name: node.name ?? '',
      text: node.text ?? '',
      visible: node.visibility === 'visible',
      visibility: node.visibility,
      disabled: state.disabled === true,
      checked: state.checked,
      inputType: state.inputType,
      placeholder: state.placeholder,
      value: state.value,
      href: state.href ?? node.href,
      rect: node.cssRect,
      revision,
      async click(options = {}) {
        return checkedFrameAction(await session.clickInFrame(frameId, { handle: node.handle, revision, ...options }))
      },
      async type(text, options = {}) {
        return checkedFrameAction(await session.typeInFrame(frameId, { handle: node.handle, revision, text, ...options }))
      },
    }
    for (const operation of ['select', 'hover', 'press', 'setFiles', 'screenshot']) {
      element[operation] = async () => {
        throw new Error(`Iframe ${operation} is unavailable for this frame. Use click or type with the iframe's observed handles.`)
      }
    }
    return element
  })
  return {
    revision,
    elements(target) {
      if (cssSelector(target)) return []
      return nodes.filter(node => matchesSnapshotNode(node, target))
    },
    element(target) { return this.elements(target)[0] ?? null },
    evaluate: (...args) => frame.evaluate(...args),
    watch: (...args) => frame.watch(...args),
    until: (...args) => frame.until(...args),
  }
}

function checkedFrameAction(result) {
  if (result?.ok === false) throw new Error(result.message ?? result.reason ?? 'Iframe action failed')
  return result
}

async function resolvedScope(frameId) {
  const frame = scopeFor(frameId)
  if (frameId === undefined) return frame
  if (frame.elements().length > 0) return frame
  return frameSnapshotScope(frameId)
}

async function findElements(scope, target) {
  const direct = [...scope.elements(target)]
  const css = cssSelector(target)
  if (direct.length || !css) return direct
  const expression = `(() => {
    try {
      return Array.from(document.querySelectorAll(${JSON.stringify(css.selector)})).slice(0, 1000).map(e => {
        const r = e.getBoundingClientRect();
        return {
          tag: e.tagName.toLowerCase(),
          x: r.left + window.scrollX,
          y: r.top + window.scrollY,
          w: r.width,
          h: r.height,
          text: (e.textContent || '').trim().slice(0, 2000)
        };
      });
    } catch (error) {
      return { error: String(error && error.message || error) };
    }
  })()`
  const dom = await scope.evaluate(expression)
  if (dom && !Array.isArray(dom) && dom.error) throw new Error(`Invalid CSS selector ${css.selector}: ${dom.error}`)
  if (!Array.isArray(dom) || dom.length === 0) return []
  const candidates = scope.elements(Object.keys(css.filters).length ? css.filters : undefined)
  const used = new Set()
  const found = []
  const close = (a, b) => Math.abs(Number(a) - Number(b)) <= 2
  for (const item of dom) {
    const matches = candidates.filter(e =>
      !used.has(e.handle) &&
      String(e.tag ?? '').toLowerCase() === item.tag &&
      e.rect &&
      close(e.rect.x, item.x) && close(e.rect.y, item.y) &&
      close(e.rect.w, item.w) && close(e.rect.h, item.h),
    )
    const match = matches.find(e => String(e.text ?? '').trim() === item.text) ?? matches[0]
    if (match) {
      used.add(match.handle)
      found.push(match)
    }
  }
  return found
}

async function untilElement(scope, target, timeoutMs) {
  if (!cssSelector(target)) return scope.until(target, { timeoutMs })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await findElements(scope, target)
    if (found.length) return found[0]
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for element ${JSON.stringify(target)} after ${timeoutMs}ms`)
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))))
  }
}

async function waitFor(p) {
  const timeoutMs = timeout(p.timeoutMs)
  const scope = scopeFor(p.frame)
  if (p.frame !== undefined && (p.target !== undefined || p.selector !== undefined) && scope.elements().length === 0) {
    const target = p.target ?? `css:${p.selector}`
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const current = await resolvedScope(p.frame)
      const found = await findElements(current, target)
      if (p.state === 'hidden') {
        if (!found.some(e => e.visible !== false)) return { hidden: true }
      } else if (found.length) {
        return { element: serializeElement(found[0]) }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for iframe element ${JSON.stringify(target)} after ${timeoutMs}ms`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  if (p.ms !== undefined) {
    await session.wait(timeout(p.ms))
    return { waitedMs: p.ms }
  }
  if (p.event !== undefined) {
    const event = await events.wait(e => {
      if (e.type !== p.event) return false
      if (p.contains !== undefined && !JSON.stringify(e.data).toLowerCase().includes(String(p.contains).toLowerCase())) return false
      return true
    }, { timeoutMs, cursor: p.cursor ?? events.sequence })
    return { event }
  }
  if (p.selector !== undefined && p.frame === undefined && p.state !== 'hidden') {
    await session.waitForSelector(p.selector, { timeoutMs })
    return { found: true }
  }
  if (p.script !== undefined) {
    await session.waitForScript(p.script, { timeoutMs })
    return { satisfied: true }
  }
  const target = p.target ?? (p.selector !== undefined ? `css:${p.selector}` : undefined)
  if (target === undefined) throw new Error('wait requires target, selector, script, event, or ms')
  if (p.state === 'hidden' && cssSelector(target)) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = await findElements(scope, target)
      if (!found.some(e => e.visible !== false)) return { hidden: true }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for element to disappear after ${timeoutMs}ms`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  if (p.state === 'hidden') {
    const existing = scope.element(target)
    if (!existing || existing.visible === false) return { hidden: true }
    return await new Promise((resolve, reject) => {
      let dispose = () => {}
      const timer = setTimeout(() => {
        dispose()
        reject(new Error(`Timed out waiting for element to disappear after ${timeoutMs}ms`))
      }, timeoutMs)
      const done = () => { clearTimeout(timer); dispose(); resolve({ hidden: true }) }
      dispose = scope.watch(target, {
        onDisappear: done,
        onChange: element => { if (element.visible === false) done() },
      }, { immediate: false })
    })
  }
  return { element: serializeElement(await untilElement(scope, target, timeoutMs)) }
}

async function act(p) {
  let scope = await resolvedScope(p.frame)
  const operation = p.operation ?? 'extract'
  if (operation === 'extract') {
    const limit = Math.min(Math.max(Number(p.limit ?? 50), 1), 200)
    const elements = await findElements(scope, p.target)
    return { total: elements.length, elements: elements.slice(0, limit).map(serializeElement), revision: scope.revision }
  }
  let element
  if (p.handle !== undefined) {
    if (p.frame === undefined) throw new Error('handle actions on the main page use action "call"')
    if (typeof p.revision !== 'string') throw new Error('iframe handle actions require revision')
    if (operation === 'click') return checkedFrameAction(await session.clickInFrame(p.frame, convertModifiers({ handle: p.handle, revision: p.revision, ...(p.modifiers ? { modifiers: p.modifiers } : {}) })))
    if (operation === 'type') {
      if (typeof p.text !== 'string') throw new Error('type requires text')
      return checkedFrameAction(await session.typeInFrame(p.frame, { handle: p.handle, revision: p.revision, text: p.text, ...(p.clear === undefined ? {} : { clear: p.clear }) }))
    }
    element = scope.elements().find(e => e.handle === p.handle)
    if (!element) throw new Error(`unknown iframe handle: ${p.handle}`)
    if (element.revision !== p.revision) throw new Error('stale-revision: observe the iframe again')
  } else {
    if (p.target === undefined) throw new Error('act requires target or handle')
    const matches = await findElements(scope, p.target)
    if (p.index !== undefined) element = matches[p.index]
    else {
      if (matches.length > 1) throw new Error(`target matches ${matches.length} elements; specify index or a more precise target`)
      element = matches[0]
    }
    if (!element && p.wait === true) {
      if (p.frame !== undefined) {
        await waitFor({ frame: p.frame, target: p.target, timeoutMs: timeout(p.timeoutMs) })
        scope = await resolvedScope(p.frame)
        element = (await findElements(scope, p.target))[p.index ?? 0]
      } else {
        element = await untilElement(scope, p.target, timeout(p.timeoutMs))
      }
    }
    if (!element) throw new Error(`target not found: ${JSON.stringify(p.target)}`)
  }
  const before = await session.observeSpatialScene({ mode: 'viewport' }).catch(() => null)
  switch (operation) {
    case 'click': await element.click(convertModifiers(p.modifiers ? { modifiers: p.modifiers } : {})); break
    case 'type':
      if (typeof p.text !== 'string') throw new Error('type requires text')
      await element.type(p.text, { ...(p.clear === undefined ? {} : { clear: p.clear }), ...(p.keystrokes === undefined ? {} : { keystrokes: p.keystrokes }) })
      break
    case 'select': await element.select(p.value); break
    case 'hover': await element.hover(); break
    case 'press':
      if (typeof p.key !== 'string') throw new Error('press requires key')
      await element.press(p.key)
      break
    case 'upload': await element.setFiles(p.files); break
    case 'capture': {
      const bytes = await element.screenshot(p.padding === undefined ? {} : { padding: p.padding })
      return { data: Buffer.from(bytes).toString('base64') }
    }
    default: throw new Error(`unknown act operation: ${operation}`)
  }
  await settleWatchers()
  const result = { ok: true, operation, url: session.url, revision: session.revision }
  if (p.includeDiff !== false && before?.available) {
    const d = await session.diffSpatialScene({ mode: 'viewport', sinceRevision: before.provenance.revisionToken }).catch(() => null)
    if (d) result.diff = diffResult(d)
  }
  return result
}

async function invoke(action, p = {}) {
  switch (action) {
    case 'info':
      return { url: session.url, title: session.title, revision: session.revision, paused }
    case 'load_html':
      await session.loadHtml(p.html, p.baseUrl === undefined ? {} : { baseUrl: p.baseUrl })
      await settleWatchers()
      return { url: session.url, title: session.title, revision: session.revision }
    case 'layout': {
      const value = await session.evaluate(`(() => {
        const width = window.innerWidth;
        const documentWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
        const issues = [];
        for (const e of Array.from(document.body ? document.body.querySelectorAll('*') : []).slice(0, 3000)) {
          const r = e.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const style = getComputedStyle(e);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          if (r.right > width + 1 || r.left < -1) {
            let parent = e.parentElement;
            let contained = false;
            while (parent && parent !== document.body) {
              const ps = getComputedStyle(parent);
              if (['auto', 'scroll', 'hidden', 'clip'].includes(ps.overflowX)) { contained = true; break; }
              parent = parent.parentElement;
            }
            if (!contained) issues.push({
              type: 'outside-viewport',
              kind: e.tagName.toLowerCase(),
              name: e.id ? '#' + e.id : (e.getAttribute('aria-label') || ''),
              cssRect: { x: r.left, y: r.top, w: r.width, h: r.height }
            });
          }
          if (issues.length >= 100) break;
        }
        return { documentWidth, issues };
      })()`)
      return value
    }
    case 'html':
      return { html: await session.html(), url: session.url, title: session.title }
    case 'eval': {
      const value = p.frame === undefined
        ? await session.evaluate(p.expression, p.settle === undefined ? {} : { settle: p.settle })
        : await session.evaluateInFrame(p.frame, p.expression, p.settle === undefined ? {} : { settle: p.settle })
      return { value: sanitize(value) }
    }
    case 'wait':
      return waitFor(p)
    case 'act':
      return act(p)
    case 'frames': {
      if (p.frame === undefined) return { frames: await session.frames() }
      const o = await session.observeFrameScene(p.frame, p.mode === undefined ? {} : { mode: p.mode })
      const frame = session.frame(p.frame)
      return {
        frame: { name: frame.name, url: frame.url, title: frame.title, revision: o?.provenance?.revisionToken || o?.revision || frame.revision },
        ...observation(o, p.includeSnapshot === true),
      }
    }
    case 'watch': {
      const operation = p.operation ?? 'list'
      if (operation === 'list') return { watchers: listWatchers() }
      if (operation === 'add') {
        const list = p.watchers ?? []
        if (watchers.size + list.length > 20) throw new Error('at most 20 active watchers are allowed')
        for (const w of list) if (watchers.has(w.id)) throw new Error(`duplicate watcher id: ${w.id}`)
        const installed = []
        try {
          for (const w of list) installed.push(installWatcher(w))
        } catch (error) {
          for (const id of installed) removeWatcher(id)
          throw error
        }
        await settleWatchers()
        return { watchers: listWatchers() }
      }
      if (operation === 'remove') return { removed: removeWatcher(p.id), watchers: listWatchers() }
      if (operation === 'clear') {
        for (const id of [...watchers.keys()]) removeWatcher(id)
        return { watchers: [] }
      }
      throw new Error('watch operation must be add, list, remove, or clear')
    }
    case 'configure': {
      if (p.viewport !== undefined) {
        await session.setViewport(p.viewport)
        viewport = p.viewport
      }
      if (p.colorScheme !== undefined) await session.setColorScheme(p.colorScheme)
      return { url: session.url, revision: session.revision, viewport }
    }
    case 'network_set':
      network.set(p.rules)
      installPolicy()
      return { rules: network.list() }
    case 'network_list':
      return { rules: network.list() }
    case 'network_raw':
      return { rules: network.rules }
    case 'dialogs':
      if (p.operation !== 'list') await applyDialog(p)
      return { dialog: { accept: dialogRule.accept, once: dialogOnce } }
    case 'cookies_get':
      return { cookies: await session.getCookies(p.urls) }
    case 'cookies_set':
      await session.setCookies(p.cookies)
      return { updated: p.cookies.length }
    case 'cookies_clear':
      await session.clearCookies()
      return { cleared: true }
    case 'storage_get':
      return { state: await session.storageState() }
    case 'storage_set':
      await session.setStorageState(p.state)
      return { restored: true }
    case 'viewer':
      if (p.operation === 'show') {
        paused = true
        try { await session.show() } catch (error) { paused = false; throw error }
        return { visible: true, paused: true }
      }
      if (p.operation === 'hide') {
        await session.hide()
        paused = false
        return { visible: false, paused: false, ...observation(await session.observeSpatialScene({ mode: 'viewport' })) }
      }
      throw new Error('viewer operation must be show or hide')
    case 'permissions':
      readOnly = p.readOnly === true
      return { readOnly }
    case 'job_status':
      await settleWatchers()
      return { finished }
    default:
      throw new Error(`unknown SDK action: ${action}`)
  }
}


  return {
    start,
    send,
    invoke,
    encode,
    settleWatchers,
    setReadOnly(value) {
      permissionOverride = value === true
      readOnly = permissionOverride
    },
    dispose() {
      closing = true
      for (const id of [...watchers.keys()]) removeWatcher(id)
    },
  }
}
