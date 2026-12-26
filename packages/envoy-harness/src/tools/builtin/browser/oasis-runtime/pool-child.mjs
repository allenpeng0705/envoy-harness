import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as Oasis from '@oasiswww/browser'
import { createSdkController } from './sdk-controller.mjs'
import { NetworkController } from './network-rules.mjs'
import { buildPdfOptions, timelineOptions } from './pdf-options.mjs'
import { redactSensitiveSketch, redactSensitiveSnapshot } from './redact.mjs'
import { sanitize } from './events.mjs'
import { resolveWorkspacePath } from './util.mjs'

let pool = null
let closing = false

function post(message) {
  if (process.connected) {
    try { process.send(message) } catch {}
  }
}

async function writeOutput(file, data, message) {
  const resolved = await resolveWorkspacePath(file, message.cwd, {
    allowOutside: message.allowOutside === true,
    ensureParent: true,
    label: 'output path',
  })
  await mkdir(path.dirname(resolved), { recursive: true })
  await writeFile(resolved, data)
}

async function render(session, request, format, outputPath, message) {
  const base = {
    ok: true,
    format,
    url: session.url,
    title: session.title,
    revision: session.revision,
  }
  if (format === 'sdl' || format === 'sdl-json') {
    const observation = await session.observeSpatialScene({
      mode: request.fullDocument === true ? 'document' : 'viewport',
      includeSnapshot: true,
      includeOffscreenSummary: true,
      includeUnpainted: false,
      ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
    })
    if (!observation.available) throw new Error(`Oasis could not observe the page: ${observation.reason}`)
    base.revision = observation.revision ?? observation.provenance?.revisionToken ?? base.revision
    if (format === 'sdl-json') {
      const json = redactSensitiveSnapshot(observation.snapshot)
      if (outputPath) await writeOutput(outputPath, JSON.stringify(json, null, 2), message)
      return { ...base, json, ...(outputPath ? { outputPath } : {}) }
    }
    const text = redactSensitiveSketch(observation.sketch, observation.snapshot?.nodes ?? [])
    if (outputPath) await writeOutput(outputPath, text, message)
    return { ...base, text, ...(outputPath ? { outputPath } : {}) }
  }
  if (format === 'html') {
    const text = await session.html()
    if (outputPath) await writeOutput(outputPath, text, message)
    return { ...base, text, ...(outputPath ? { outputPath } : {}) }
  }
  if (!outputPath) throw new Error(`${format} output requires an output path`)
  if (format === 'png') {
    const bytes = await session.renderPng({
      fullDocument: request.fullDocument === true,
      ...(request.scale === undefined ? {} : { scale: request.scale }),
    })
    await writeOutput(outputPath, bytes, message)
    return { ...base, outputPath, bytes: bytes.byteLength }
  }
  if (format === 'pdf') {
    const source = {
      ...(request.options ?? {}),
      ...(request.frames === undefined ? {} : { frames: request.frames }),
      ...(request.intervalMs === undefined ? {} : { intervalMs: request.intervalMs }),
      ...(request.startMs === undefined ? {} : { startMs: request.startMs }),
    }
    const options = buildPdfOptions(source)
    const timeline = timelineOptions(source)
    const bytes = timeline
      ? await session.renderPdfTimeline({ ...options, ...timeline })
      : await session.renderPdf(options)
    await writeOutput(outputPath, bytes, message)
    return { ...base, outputPath, bytes: bytes.byteLength, options }
  }
  throw new Error(`Unsupported print format: ${format}`)
}

async function execute(message) {
  const request = message.request
  const events = []
  const controller = createSdkController({
    emit: event => {
      if (event.type === 'event') {
        events.push(event.event)
        if (events.length > 500) events.shift()
      }
    },
  })
  const policy = new NetworkController({
    allowPrivateNetwork: request.allowPrivateNetwork === true,
    blockedHostnames: request.blockedHostnames ?? [],
    rules: request.networkRules ?? [],
  })
  const launch = {
    headless: true,
    allowPrivateNetwork: request.allowPrivateNetwork === true,
    strict: request.strict === true,
  }
  for (const key of ['viewport', 'colorScheme', 'profileDir', 'downloadsDir', 'cookiesFile', 'userAgent', 'proxy', 'useEnvProxy', 'url', 'html', 'baseUrl']) {
    if (request[key] !== undefined) launch[key] = request[key]
  }

  let session = null
  try {
    if (message.dedicated) {
      return await runOn(null)
    }
    const acquire = {
      allowPrivateNetwork: request.allowPrivateNetwork === true,
      requestPolicy: req => policy.decide(req),
      strict: request.strict === true,
    }
    for (const key of ['viewport', 'colorScheme', 'userAgent', 'proxy', 'useEnvProxy']) {
      if (request[key] !== undefined) acquire[key] = request[key]
    }
    acquire.callTimeoutMs = Math.min(message.timeoutMs ?? 30000, 120000)
    return await pool.withPage(page => runOn(page), acquire)
  } finally {
    controller.dispose()
    if (session) await session.close().catch(() => {})
  }

  async function runOn(page) {
    await controller.start({
      cwd: message.cwd,
      launch,
      blockedHostnames: request.blockedHostnames ?? [],
      allowOutside: message.allowOutside === true,
      networkRules: request.networkRules ?? [],
      watchers: request.watchers ?? [],
      dialog: request.dialog,
      storageState: request.storageState,
      readOnly: request.readOnly === true,
    }, page, created => { if (!page) session = created })
    const current = page ?? session
    const timeoutMs = request.timeoutMs ?? 30000

    let finished = (await controller.invoke('job_status')).finished
    if (request.waitForFinish === true && !finished) {
      const deadline = Date.now() + timeoutMs
      while (!finished && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
        finished = (await controller.invoke('job_status')).finished
      }
      if (!finished) throw new Error(`Timed out waiting for a finish watcher after ${timeoutMs}ms`)
    }
    if (request.waitSelector !== undefined) await current.waitForSelector(request.waitSelector, { timeoutMs })
    if (request.waitScript !== undefined) await current.waitForScript(request.waitScript, { timeoutMs })
    if (request.waitMs !== undefined && request.waitMs > 0) await current.wait(request.waitMs)
    for (const condition of request.waits ?? []) await controller.invoke('wait', condition)
    await controller.settleWatchers()
    finished = (await controller.invoke('job_status')).finished

    const extracted = []
    for (const item of request.extract ?? []) {
      extracted.push({
        ...(item.name === undefined ? {} : { name: item.name }),
        ...await controller.invoke('act', {
          operation: 'extract',
          target: item.target,
          ...(item.frame === undefined ? {} : { frame: item.frame }),
          ...(item.limit === undefined ? {} : { limit: item.limit }),
        }),
      })
    }

    let result
    if (Array.isArray(request.outputs)) {
      const outputs = []
      for (const output of request.outputs) {
        outputs.push(await render(current, request, output.format, output.outputPath, message))
      }
      result = {
        ok: true,
        url: current.url,
        title: current.title,
        revision: current.revision,
        outputs,
      }
    } else {
      result = await render(current, request, request.format ?? 'pdf', request.outputPath, message)
    }
    if (request.extract) result.extracted = sanitize(extracted)
    if (finished) result.finished = finished
    if (request.diagnostics === true) {
      result.diagnostics = sanitize(events.filter(e =>
        ['pageerror', 'requestfailed', 'blocked', 'error', 'dialog', 'download'].includes(e.type) ||
        (e.type === 'console' && ['error', 'warn'].includes(e.data?.type)) ||
        (e.type === 'response' && Number(e.data?.status) >= 400) ||
        e.type === 'watch',
      ).slice(-100))
    }
    if (request.includeResponse === true) {
      const documents = events.filter(e => e.type === 'response' && e.data?.resourceType === 'document')
      const last = documents.at(-1)
      if (last) result.status = last.data.status
    }
    return result
  }
}

process.on('message', async message => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'close') {
    if (closing) return
    closing = true
    try { await pool?.close() } catch {}
    process.exit(0)
  }
  try {
    if (message.type === 'init') {
      if (!message.dedicated) {
        pool = await Oasis.createPool({
          maxConcurrency: message.concurrency ?? 2,
          executionMode: 'isolated',
          allowPrivateNetwork: message.allowPrivateNetwork === true,
          requestPolicy: req => new NetworkController({
            allowPrivateNetwork: message.allowPrivateNetwork === true,
            blockedHostnames: message.blockedHostnames ?? [],
          }).decide(req),
          callTimeoutMs: message.callTimeoutMs ?? 30000,
        })
      }
      post({ type: 'result', id: message.id, result: { ok: true } })
      return
    }
    if (message.type === 'job') {
      const result = await execute(message)
      post({ type: 'result', id: message.id, result })
    }
  } catch (error) {
    post({
      type: 'result',
      id: message.id,
      error: { message: error instanceof Error ? error.message : String(error), code: error?.code },
    })
  }
})

process.on('disconnect', () => {
  void (async () => {
    try { await pool?.close() } catch {}
    process.exit(0)
  })()
})
process.on('SIGTERM', () => process.exit(0))
