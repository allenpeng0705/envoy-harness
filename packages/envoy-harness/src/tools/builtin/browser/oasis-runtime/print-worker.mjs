import { writeFile } from 'node:fs/promises'
import * as Oasis from '@oasiswww/browser'
import { createOasisRequestPolicy } from './request-policy.mjs'
import { buildPdfOptions, timelineOptions } from './pdf-options.mjs'
import { redactSensitiveSketch, redactSensitiveSnapshot } from './redact.mjs'

function pick(value, allowed) {
  const result = {}
  if (value === undefined || value === null) return result
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined && allowed.has(key)) result[key] = item
  }
  return result
}

function pdfOptions(options = {}) {
  if (options.preset !== undefined) return buildPdfOptions(options)
  const source = { ...options }
  if (source.paperFormat !== undefined && source.format === undefined) source.format = source.paperFormat
  delete source.paperFormat
  return pick(source, new Set([
    'format', 'pageSize', 'paperWidth', 'paperHeight', 'landscape', 'scale', 'printBackground',
    'mediaType', 'layoutMode', 'layoutWidth', 'shrinkToFit', 'wrapScrollableCodeBlocks', 'pageRanges',
    'compress', 'title', 'margins', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  ]))
}

function buildLaunchOptions(request) {
  const options = {
    headless: true,
    executionMode: 'isolated',
    allowPrivateNetwork: request.allowPrivateNetwork === true,
    strict: request.strict === true,
    requestPolicy: createOasisRequestPolicy({
      allowPrivateNetwork: request.allowPrivateNetwork === true,
      blockedHostnames: request.blockedHostnames,
    }),
  }
  if (request.viewport !== undefined) options.viewport = request.viewport
  if (request.colorScheme !== undefined) options.colorScheme = request.colorScheme
  if (request.profileDir !== undefined) options.profileDir = request.profileDir
  if (request.downloadsDir !== undefined) options.downloadsDir = request.downloadsDir
  if (request.cookiesFile !== undefined) options.cookiesFile = request.cookiesFile
  if (request.userAgent !== undefined) options.userAgent = request.userAgent
  if (request.proxy !== undefined) options.proxy = request.proxy
  if (request.html !== undefined) {
    options.html = request.html
    if (request.baseUrl !== undefined) options.baseUrl = request.baseUrl
  } else {
    options.url = request.url
  }
  return options
}

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const session = await Oasis.launch(buildLaunchOptions(request))
  try {
    const timeoutMs = request.timeoutMs ?? 30000
    if (request.waitSelector !== undefined) await session.waitForSelector(request.waitSelector, { timeoutMs })
    if (request.waitScript !== undefined) await session.waitForScript(request.waitScript, { timeoutMs })
    if (request.waitMs !== undefined && request.waitMs > 0) await session.wait(request.waitMs)

    const format = request.format ?? 'pdf'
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
      base.revision = observation.revision ?? base.revision
      if (format === 'sdl-json') {
        const json = redactSensitiveSnapshot(observation.snapshot)
        if (request.outputPath) await writeFile(request.outputPath, JSON.stringify(json, null, 2))
        process.stdout.write(JSON.stringify({ ...base, json, ...(request.outputPath ? { outputPath: request.outputPath } : {}) }))
      } else {
        const text = redactSensitiveSketch(observation.sketch, observation.snapshot?.nodes ?? [])
        if (request.outputPath) await writeFile(request.outputPath, text)
        process.stdout.write(JSON.stringify({ ...base, text, ...(request.outputPath ? { outputPath: request.outputPath } : {}) }))
      }
      return
    }

    if (format === 'html') {
      const text = await session.html()
      if (request.outputPath) await writeFile(request.outputPath, text)
      process.stdout.write(JSON.stringify({ ...base, text, ...(request.outputPath ? { outputPath: request.outputPath } : {}) }))
      return
    }

    if (!request.outputPath) throw new Error(`${format} output requires an output path`)

    if (format === 'png') {
      const bytes = await session.renderPng({
        fullDocument: request.fullDocument === true,
        ...(request.scale === undefined ? {} : { scale: request.scale }),
      })
      await writeFile(request.outputPath, bytes)
      process.stdout.write(JSON.stringify({ ...base, outputPath: request.outputPath, bytes: bytes.byteLength }))
      return
    }

    if (format === 'pdf') {
      const options = pdfOptions(request.options)
      const timeline = timelineOptions({
        ...(request.options ?? {}),
        ...(request.frames === undefined ? {} : { frames: request.frames }),
        ...(request.intervalMs === undefined ? {} : { intervalMs: request.intervalMs }),
        ...(request.startMs === undefined ? {} : { startMs: request.startMs }),
      })
      const bytes = timeline !== undefined
        ? await session.renderPdfTimeline({ ...options, ...timeline })
        : await session.renderPdf(options)
      await writeFile(request.outputPath, bytes)
      process.stdout.write(JSON.stringify({ ...base, outputPath: request.outputPath, bytes: bytes.byteLength, options }))
      return
    }

    throw new Error(`Unsupported print format: ${format}`)
  } finally {
    await session.close()
  }
}

try {
  await main()
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error?.message ?? String(error), stack: error?.stack }))
}
