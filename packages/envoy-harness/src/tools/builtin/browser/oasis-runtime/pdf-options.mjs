const PDF_KEYS = new Set([
  'format', 'pageSize', 'paperWidth', 'paperHeight', 'landscape', 'scale', 'printBackground',
  'mediaType', 'layoutMode', 'layoutWidth', 'shrinkToFit', 'wrapScrollableCodeBlocks', 'pageRanges',
  'compress', 'title', 'margins', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
])

export const PDF_PRESETS = {
  report: { mediaType: 'print', layoutMode: 'paged', layoutWidth: 'paper', shrinkToFit: true },
  app: { mediaType: 'screen', layoutMode: 'paged', layoutWidth: 'viewport' },
  scroll: { mediaType: 'screen', layoutMode: 'continuous', layoutWidth: 'viewport' },
  deck: { mediaType: 'screen', layoutMode: 'paged', layoutWidth: 'viewport' },
}

export function buildPdfOptions(options = {}) {
  const source = { ...options }
  if (source.paperFormat !== undefined && source.format === undefined) source.format = source.paperFormat
  let preset = {}
  if (source.preset !== undefined) {
    if (!Object.hasOwn(PDF_PRESETS, source.preset)) throw new Error('preset must be report, app, scroll, or deck')
    preset = PDF_PRESETS[source.preset]
  }
  const result = { ...preset }
  for (const [key, value] of Object.entries(source)) {
    if (PDF_KEYS.has(key) && value !== undefined) result[key] = value
  }
  if (typeof result.format === 'string') result.format = result.format.toUpperCase()
  return result
}

export function timelineOptions(options = {}) {
  const frames = options.frames ?? (options.preset === 'deck' ? 8 : undefined)
  if (frames === undefined) return undefined
  if (!Number.isInteger(frames) || frames < 1 || frames > 120) throw new Error('frames must be an integer from 1 to 120')
  return {
    frames,
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    ...(options.startMs === undefined ? {} : { startMs: options.startMs }),
  }
}
