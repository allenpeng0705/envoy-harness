import { readFile, writeFile } from 'node:fs/promises'
import { PNG } from 'pngjs'
import pixelmatch from 'pixelmatch'

function boundsOf(diff, width, height) {
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (diff.data[(y * width + x) * 4 + 3] === 0) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < minX) return null
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
}

/**
 * Compare two PNG files and optionally write a transparent-background diff PNG.
 * Returns structured metrics; callers decide whether to persist or report them.
 */
export async function comparePngFiles({ baselinePath, currentPath, diffPath, threshold = 0.1, includeAA = false }) {
  let baseline
  let current
  try {
    baseline = PNG.sync.read(await readFile(baselinePath))
    current = PNG.sync.read(await readFile(currentPath))
  } catch (error) {
    return { ok: false, reason: 'invalid-png', message: `Could not decode PNG input: ${String(error)}` }
  }
  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      ok: false,
      reason: 'dimensions-mismatch',
      message: `Image dimensions differ: baseline ${baseline.width}x${baseline.height}, current ${current.width}x${current.height}.`,
      baseline: { width: baseline.width, height: baseline.height },
      current: { width: current.width, height: current.height },
    }
  }
  const width = baseline.width
  const height = baseline.height
  const diff = new PNG({ width, height })
  const changedPixels = pixelmatch(baseline.data, current.data, diff.data, width, height, {
    threshold,
    includeAA,
    diffMask: true,
  })
  const bounds = changedPixels > 0 ? boundsOf(diff, width, height) : null
  if (diffPath) await writeFile(diffPath, PNG.sync.write(diff))
  return {
    ok: true,
    width,
    height,
    changedPixels,
    totalPixels: width * height,
    percent: Math.round((changedPixels / (width * height)) * 10000) / 100,
    identical: changedPixels === 0,
    bounds,
    threshold,
    includeAA,
    ...(diffPath ? { diffPath } : {}),
  }
}
