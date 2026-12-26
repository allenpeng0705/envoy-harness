import { randomUUID } from 'node:crypto'
import { AuthStore, cookieMetadata, validateCookies, validateStorageState } from './auth-store.mjs'
import { EventBuffer, sanitize } from './events.mjs'
import { NetworkController, prepareNetworkRules } from './network-rules.mjs'
import { normalizeNavigableUrl, resolveWorkspacePath } from './util.mjs'

export const PLAYWRIGHT_EXTENSIONS = new Set([
  'accessibility', 'locator', 'network', 'dialogs', 'events', 'auth', 'emulate', 'pages', 'server',
])

const states = new WeakMap()

function stateOf(session) {
  let state = states.get(session)
  if (!state) {
    state = {
      events: new EventBuffer(),
      network: new NetworkController({
        allowPrivateNetwork: session.launchOptions.allowPrivateNetwork === true,
        blockedHostnames: session.config.blockedHostnames ?? [],
        onEvent: (type, data) => state.events.push(type, data),
      }),
      pages: new Map(),
      contexts: new Map(),
      nextPage: 1,
      nextContext: 1,
      dialog: { accept: false },
      routing: new Set(),
      original: null,
    }
    states.set(session, state)
  }
  return state
}

function listen(session, page) {
  const state = stateOf(session)
  const id = [...state.pages.entries()].find(([, entry]) => entry.page === page)?.[0]
  const push = (type, data) => state.events.push(type, { page: id, ...data })
  page.on('console', msg => push('console', { type: msg.type(), text: msg.text() }))
  page.on('pageerror', error => push('pageerror', { message: error.message }))
  page.on('request', req => push('request', { url: req.url(), method: req.method(), resourceType: req.resourceType() }))
  page.on('response', res => push('response', { url: res.url(), status: res.status(), resourceType: res.request().resourceType() }))
  page.on('requestfailed', req => push('requestfailed', { url: req.url(), error: req.failure()?.errorText }))
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) push('navigate', { url: frame.url() })
  })
  page.on('download', download => push('download', { url: download.url(), suggestedFilename: download.suggestedFilename() }))
  page.on('dialog', async dialog => {
    const rule = state.dialog
    const accept = rule.accept === true && (rule.type === undefined || rule.type === dialog.type())
    if (rule.once && (rule.type === undefined || rule.type === dialog.type())) state.dialog = { accept: false }
    try {
      if (accept) await dialog.accept(rule.promptText)
      else await dialog.dismiss()
      push('dialog', { type: dialog.type(), message: dialog.message(), decision: accept ? 'accept' : 'dismiss' })
    } catch (error) {
      push('error', { message: error.message })
    }
  })
}

export function attachPlaywrightExtensions(session) {
  const state = stateOf(session)
  state.original = {
    newContext: session.browser.newContext.bind(session.browser),
    newPage: session.context.newPage.bind(session.context),
    newCDPSession: session.context.newCDPSession.bind(session.context),
  }
  state.contexts.set('context-1', session.context)
  state.pages.set('page-1', { page: session.page, contextId: 'context-1', cdp: session.cdp })
  listen(session, session.page)
}

async function routeHandler(session, route) {
  const state = stateOf(session)
  try {
    const request = route.request()
    const decision = state.network.decide({
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      frameUrl: (() => { try { return request.frame().url() } catch { return null } })(),
      resolvedAddresses: [],
    })
    if (decision === 'allow') return await route.continue()
    if (decision.action === 'allow') {
      const headers = { ...request.headers() }
      for (const [name, value] of Object.entries(decision.headers ?? {})) {
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing]
        }
        headers[name] = value
      }
      return await route.continue({ headers })
    }
    if (decision.action === 'fulfill') {
      return await route.fulfill({
        status: decision.status,
        headers: decision.headers,
        body: Buffer.from(decision.body ?? ''),
      })
    }
    return await route.abort('blockedbyclient')
  } catch (error) {
    state.events.push('error', { message: `Playwright routing failed: ${error.message}` })
    try { await route.abort('failed') } catch {}
  }
}

async function enableRouting(session, page) {
  const state = stateOf(session)
  if (state.routing.has(page)) return
  await page.route('**/*', route => routeHandler(session, route))
  state.routing.add(page)
}

function locatorFor(page, spec, fallback) {
  const value = spec ?? (fallback === undefined ? undefined : { selector: fallback })
  if (!value || typeof value !== 'object') throw new Error('locator requires options.locator')
  let scope = page
  if (value.frame !== undefined) scope = page.frameLocator(String(value.frame))
  let locator
  if (value.role !== undefined) {
    locator = scope.getByRole(String(value.role), {
      ...(value.name === undefined ? {} : { name: String(value.name) }),
      ...(value.exact === undefined ? {} : { exact: value.exact === true }),
    })
  } else if (value.label !== undefined) locator = scope.getByLabel(String(value.label), { exact: value.exact === true })
  else if (value.text !== undefined) locator = scope.getByText(String(value.text), { exact: value.exact === true })
  else if (value.placeholder !== undefined) locator = scope.getByPlaceholder(String(value.placeholder), { exact: value.exact === true })
  else if (value.testId !== undefined) locator = scope.getByTestId(String(value.testId))
  else if (value.selector !== undefined) locator = scope.locator(String(value.selector))
  else throw new Error('locator requires role, label, text, placeholder, testId, or selector')
  if (value.nth !== undefined) {
    if (!Number.isInteger(value.nth)) throw new Error('locator.nth must be an integer')
    locator = locator.nth(value.nth)
  }
  return locator
}

function output(session, value) {
  const result = sanitize(value)
  return session.ok(JSON.stringify(result, null, 2), { result })
}

function resetScene(session) {
  session.lastRevision = null
  session.lastSnapshot = null
  session.snapshotHistory?.clear()
}

function playwrightCookies(cookies) {
  return cookies.map(cookie => {
    const result = { ...cookie }
    if (result.sameSite !== undefined && !['Strict', 'Lax', 'None'].includes(result.sameSite)) {
      delete result.sameSite
    }
    // Playwright stores session cookies when expires is omitted.
    if (result.expires === -1) delete result.expires
    return result
  })
}

async function addPlaywrightCookies(context, cookies) {
  if (!cookies.length) return
  await context.addCookies(playwrightCookies(cookies))
  const stored = await context.cookies()
  const missing = cookies.filter(cookie => !stored.some(c => c.name === cookie.name))
  if (missing.length) {
    throw new Error(`Playwright did not store cookies: ${missing.map(c => c.name).join(', ')}`)
  }
}

async function restore(context, state) {
  validateStorageState(state)
  await addPlaywrightCookies(context, state.cookies)
  for (const origin of state.origins) {
    const url = normalizeNavigableUrl(origin.origin)
    const entries = origin.localStorage.map(({ name, value }) => ({ name, value }))
    // Apply localStorage to the current document when it already belongs to this origin.
    const current = context.pages().find(page => {
      try { return new URL(page.url()).origin === new URL(url).origin } catch { return false }
    })
    if (current) {
      await current.evaluate(items => {
        for (const item of items) localStorage.setItem(item.name, item.value)
      }, entries)
    } else {
      await context.addInitScript(({ origin: expected, items, id }) => {
        if (location.origin !== expected) return
        const marker = `__envoy_oasis_restored_${expected}_${id}`
        if (sessionStorage.getItem(marker)) return
        sessionStorage.setItem(marker, '1')
        for (const item of items) localStorage.setItem(item.name, item.value)
      }, { origin: new URL(url).origin, items: entries, id: randomUUID() })
    }
  }
}

export async function executePlaywrightExtension(session, action, params = {}) {
  session._ensureAlive()
  const state = stateOf(session)
  const o = params.options ?? {}
  const page = session.page
  const context = session.context
  const store = () => new AuthStore({ cwd: session.cwd, agentKey: session.agentKey, scope: o.scope ?? 'session' })

  switch (action) {
    case 'accessibility': {
      const locator = o.locator ? locatorFor(page, o.locator) : page.locator('body')
      return output(session, { snapshot: await locator.ariaSnapshot() })
    }
    case 'locator': {
      const locator = locatorFor(page, o.locator, params.query)
      const operation = o.operation ?? 'extract'
      switch (operation) {
        case 'extract': {
          const count = await locator.count()
          const limit = Math.min(Math.max(Number(o.limit ?? 20), 1), 100)
          const elements = []
          for (let i = 0; i < Math.min(count, limit); i++) {
            const item = locator.nth(i)
            elements.push(await item.evaluate(el => {
              const type = (el.getAttribute('type') ?? '').toLowerCase()
              const label = `${el.getAttribute('name') ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.id ?? ''}`
              const sensitive = type === 'password' || /password|passwd|secret|token|otp|one.?time/i.test(label)
              return {
                tag: el.tagName.toLowerCase(),
                text: sensitive ? '[redacted]' : (el.textContent ?? '').trim().slice(0, 2000),
                ...('value' in el ? { value: sensitive ? '[redacted]' : String(el.value) } : {}),
                ...(el.getAttribute('href') ? { href: el.getAttribute('href') } : {}),
              }
            }))
          }
          return output(session, { count, elements })
        }
        case 'click': await locator.click(); break
        case 'fill':
          if (typeof params.text !== 'string') throw new Error('locator fill requires text')
          await locator.fill(params.text)
          break
        case 'type':
          if (typeof params.text !== 'string') throw new Error('locator type requires text')
          await locator.pressSequentially(params.text)
          break
        case 'press':
          if (typeof params.key !== 'string') throw new Error('locator press requires key')
          await locator.press(params.key)
          break
        case 'hover': await locator.hover(); break
        case 'select': await locator.selectOption(o.value); break
        case 'check': await locator.check(); break
        case 'uncheck': await locator.uncheck(); break
        case 'upload': {
          if (!Array.isArray(o.files)) throw new Error('locator upload requires options.files')
          const files = []
          for (const file of o.files) {
            files.push(await resolveWorkspacePath(String(file), session.cwd, {
              allowOutside: session.config.allowOutsideWorkspace,
              mustExist: true,
              label: 'upload file',
            }))
          }
          await locator.setInputFiles(files)
          break
        }
        case 'wait':
          await locator.waitFor({ state: o.state ?? 'visible', timeout: o.timeoutMs ?? session.config.actionTimeoutMs })
          break
        default: throw new Error(`unknown locator operation: ${operation}`)
      }
      resetScene(session)
      return output(session, { operation, url: page.url() })
    }
    case 'network': {
      const operation = o.operation ?? 'list'
      if (operation === 'list') return output(session, { rules: state.network.list() })
      let rules
      if (operation === 'clear') rules = []
      else if (operation === 'remove') {
        if (!state.network.rules.some(r => r.id === o.id)) throw new Error(`Unknown network rule: ${o.id}`)
        rules = state.network.rules.filter(r => r.id !== o.id)
      } else if (operation === 'set' || operation === 'add') {
        const prepared = await prepareNetworkRules(o.rules, {
          cwd: session.cwd,
          allowOutside: session.config.allowOutsideWorkspace,
        })
        rules = operation === 'add' ? [...state.network.rules, ...prepared] : prepared
      } else throw new Error('network operation must be list, set, add, remove, or clear')
      state.network.set(rules)
      for (const entry of state.pages.values()) {
        if (!entry.page.isClosed()) await enableRouting(session, entry.page)
      }
      return output(session, { rules: state.network.list() })
    }
    case 'dialogs': {
      if (o.operation !== undefined && o.operation !== 'list' && o.operation !== 'set') {
        throw new Error('dialogs operation must be list or set')
      }
      if (o.operation === 'set' || o.accept !== undefined) {
        if (typeof o.accept !== 'boolean') throw new Error('dialogs set requires options.accept')
        if (o.type !== undefined && !['alert', 'confirm', 'prompt'].includes(o.type)) throw new Error('invalid dialog type')
        state.dialog = {
          accept: o.accept,
          ...(o.promptText === undefined ? {} : { promptText: String(o.promptText) }),
          ...(o.once === undefined ? {} : { once: o.once === true }),
          ...(o.type === undefined ? {} : { type: o.type }),
        }
      }
      return output(session, {
        dialog: { accept: state.dialog.accept, once: state.dialog.once === true },
        history: state.events.read({ types: ['dialog'], limit: 100 }),
      })
    }
    case 'events':
      return output(session, state.events.read(o))
    case 'auth': {
      const operation = o.operation ?? 'list'
      switch (operation) {
        case 'list': return output(session, { saved: await store().list() })
        case 'cookies': return output(session, { cookies: cookieMetadata(await context.cookies(o.urls)) })
        case 'set_cookies': {
          const cookies = validateCookies(o.cookies)
          await addPlaywrightCookies(context, cookies)
          return output(session, { updated: cookies.length })
        }
        case 'clear_cookies':
          await context.clearCookies()
          return output(session, { cleared: true })
        case 'save': {
          const saved = await store().save(o.name, await context.storageState(), o.ttlHours)
          return output(session, saved)
        }
        case 'restore':
          await restore(context, await store().load(o.name))
          return output(session, { restored: o.name })
        case 'restore_internal':
          await restore(context, params.storageState)
          return output(session, { restored: true })
        case 'delete':
          return output(session, await store().delete(o.name))
        default: throw new Error(`unknown auth operation: ${operation}`)
      }
    }
    case 'emulate': {
      const changed = {}
      if (o.viewport !== undefined) {
        const v = o.viewport
        if (!v || !Number.isInteger(v.width) || !Number.isInteger(v.height) || v.width < 1 || v.height < 1 || v.width > 10000 || v.height > 10000) {
          throw new Error('viewport requires positive integer width and height')
        }
        await page.setViewportSize({ width: v.width, height: v.height })
        session.launchOptions.viewport = { width: v.width, height: v.height }
        changed.viewport = v
      }
      if (o.colorScheme !== undefined || o.media !== undefined || o.reducedMotion !== undefined) {
        if (o.colorScheme !== undefined && !['light', 'dark', 'no-preference'].includes(o.colorScheme)) throw new Error('invalid colorScheme')
        if (o.media !== undefined && !['screen', 'print'].includes(o.media)) throw new Error('invalid media')
        if (o.reducedMotion !== undefined && !['reduce', 'no-preference'].includes(o.reducedMotion)) throw new Error('invalid reducedMotion')
        const media = {
          ...(o.colorScheme === undefined ? {} : { colorScheme: o.colorScheme }),
          ...(o.media === undefined ? {} : { media: o.media }),
          ...(o.reducedMotion === undefined ? {} : { reducedMotion: o.reducedMotion }),
        }
        await page.emulateMedia(media)
        Object.assign(changed, media)
      }
      if (o.timezone !== undefined) {
        new Intl.DateTimeFormat('en-US', { timeZone: String(o.timezone) })
        await session.cdp.send('Emulation.setTimezoneOverride', { timezoneId: String(o.timezone) })
        changed.timezone = o.timezone
      }
      if (o.locale !== undefined) {
        await session.cdp.send('Emulation.setLocaleOverride', { locale: String(o.locale) })
        changed.locale = o.locale
      }
      if (o.userAgent !== undefined) {
        if (typeof o.userAgent !== 'string') throw new Error('userAgent must be a string')
        await session.cdp.send('Emulation.setUserAgentOverride', { userAgent: o.userAgent })
        changed.userAgent = o.userAgent
      }
      if (!Object.keys(changed).length) throw new Error('emulate requires at least one setting')
      resetScene(session)
      return output(session, changed)
    }
    case 'pages': {
      const operation = o.operation ?? 'list'
      const list = () => ({
        pages: [...state.pages.entries()].filter(([, e]) => !e.page.isClosed()).map(([id, e]) => ({
          id,
          context: e.contextId,
          url: e.page.url(),
          selected: e.page === session.page,
        })),
        contexts: [...state.contexts.keys()],
      })
      if (operation === 'list') return output(session, list())
      if (operation === 'create' || operation === 'create_context') {
        const live = [...state.pages.values()].filter(e => !e.page.isClosed())
        if (live.length >= 4) throw new Error('at most 4 Playwright pages are allowed per Oasis session')
        let contextId = o.context ?? [...state.pages.values()].find(e => e.page === session.page)?.contextId ?? 'context-1'
        let targetContext
        if (operation === 'create_context') {
          targetContext = await state.original.newContext({ viewport: session.viewport })
          contextId = `context-${++state.nextContext}`
          state.contexts.set(contextId, targetContext)
        } else {
          targetContext = state.contexts.get(contextId)
          if (!targetContext) throw new Error(`unknown context: ${contextId}`)
        }
        let created
        try {
          // The public context methods remain disabled for arbitrary scripts.
          const originalNewPage = state.newPages?.get(targetContext)
          if (originalNewPage) created = await originalNewPage()
          else if (targetContext === state.contexts.get('context-1') && state.original.newPage) {
            created = await state.original.newPage()
          } else created = await targetContext.newPage()
          created.setDefaultTimeout(session.config.actionTimeoutMs)
          created.setDefaultNavigationTimeout(session.config.actionTimeoutMs)
          const cdp = targetContext === state.contexts.get('context-1')
            ? await state.original.newCDPSession(created)
            : await targetContext.newCDPSession(created)
          const id = `page-${++state.nextPage}`
          state.pages.set(id, { page: created, contextId, cdp })
          listen(session, created)
          await enableRouting(session, created)
          if (operation === 'create_context') {
            state.newPages ??= new Map()
            state.newPages.set(targetContext, targetContext.newPage.bind(targetContext))
            const deny = () => { throw new Error('Oasis plugin: create pages through oasis_browser action "pages".') }
            Object.defineProperty(targetContext, 'newPage', { value: deny, configurable: true })
            Object.defineProperty(targetContext, 'newCDPSession', { value: deny, configurable: true })
          }
          session.page = created
          session.context = targetContext
          session.cdp = cdp
          resetScene(session)
          if (params.url !== undefined || params.html !== undefined) {
            await session.open({ url: params.url, html: params.html, baseUrl: params.baseUrl })
          }
          return output(session, list())
        } catch (error) {
          if (created && !stateHasPage(state, created)) {
            await created.close().catch(() => {})
            if (operation === 'create_context') {
              await targetContext.close().catch(() => {})
              state.contexts.delete(contextId)
            }
          } else if (!created && operation === 'create_context') {
            await targetContext.close().catch(() => {})
            state.contexts.delete(contextId)
          }
          throw error
        }
      }
      if (operation === 'switch') {
        const entry = state.pages.get(o.page)
        if (!entry || entry.page.isClosed()) throw new Error(`unknown page: ${o.page}`)
        session.page = entry.page
        session.context = state.contexts.get(entry.contextId)
        session.cdp = entry.cdp
        resetScene(session)
        return output(session, list())
      }
      if (operation === 'close' || operation === 'close_context') {
        const id = o.page ?? [...state.pages.entries()].find(([, e]) => e.page === session.page)?.[0]
        const entry = state.pages.get(id)
        if (!entry) throw new Error(`unknown page: ${id}`)
        const closing = operation === 'close_context'
          ? [...state.pages.entries()].filter(([, e]) => e.contextId === entry.contextId)
          : [[id, entry]]
        const remaining = [...state.pages.entries()].filter(([key, e]) => !closing.some(([c]) => c === key) && !e.page.isClosed())
        if (!remaining.length) throw new Error('Cannot close the last Playwright page; close the Oasis session instead.')
        for (const [key, e] of closing) {
          await e.page.close().catch(() => {})
          state.pages.delete(key)
          state.routing.delete(e.page)
        }
        if (operation === 'close_context') {
          if (entry.contextId !== 'context-1') await state.contexts.get(entry.contextId)?.close()
          state.contexts.delete(entry.contextId)
        }
        if (!remaining.some(([, e]) => e.page === session.page)) {
          const next = remaining.at(-1)[1]
          session.page = next.page
          session.context = state.contexts.get(next.contextId)
          session.cdp = next.cdp
        }
        resetScene(session)
        return output(session, list())
      }
      throw new Error('pages operation must be list, create, create_context, switch, or close')
    }
    case 'server': {
      if (o.operation === 'hide' || o.operation === 'disable') {
        throw new Error('The Playwright endpoint remains available for the lifetime of this Oasis session. Close the Oasis session to stop it.')
      }
      if (o.operation !== 'show') throw new Error('server operation must be show or disable')
      if (session.config.allowPlaywrightServer !== true) {
        throw new Error('The external Playwright server is disabled. Enable allowPlaywrightServer in the host Oasis configuration.')
      }
      return output(session, {
        enabled: true,
        wsEndpoint: session.wsEndpoint,
        note: 'Connect Playwright with chromium.connectOverCDP(). The endpoint closes with this Oasis session.',
      })
    }
    default:
      throw new Error(`unknown Playwright action: ${action}`)
  }
}

function stateHasPage(state, page) {
  return [...state.pages.values()].some(entry => entry.page === page)
}
