const SENSITIVE_VALUE_RE = /\b(password|passwd|passcode|pin|otp|2fa|mfa|one[-\s]?time|verification\s*code|secret|token)\b|密码|验证码|校验码/iu

export function isSensitiveSceneNode(node) {
  if (!node || typeof node !== 'object') return false
  const inputType = String(node.state?.inputType ?? '').toLowerCase()
  return inputType === 'password'
    || SENSITIVE_VALUE_RE.test(String(node.name ?? ''))
    || SENSITIVE_VALUE_RE.test(String(node.state?.placeholder ?? ''))
}

/** Replace val="…" on sensitive SDL lines without changing handles or layout. */
export function redactSensitiveSketch(sketch, nodes) {
  if (typeof sketch !== 'string' || !Array.isArray(nodes)) return sketch
  const sensitive = new Set(nodes.filter(isSensitiveSceneNode).map(node => node.handle))
  if (sensitive.size === 0) return sketch
  return sketch
    .split('\n')
    .map(line => {
      const handle = /(?:^|\s)(@e\d+)(?=\s|$)/u.exec(line)?.[1]
      if (handle === undefined || !sensitive.has(handle)) return line
      return line
        .replace(/\b(val|href|placeholder)=("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gu, '$1="[redacted]"')
        .replace(/\boptions=\[[^\]]*\]/gu, 'options=["[redacted]"]')
    })
    .join('\n')
}

export function redactSensitiveSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.nodes)) return snapshot
  return {
    ...snapshot,
    nodes: snapshot.nodes.map(node => {
      if (!isSensitiveSceneNode(node)) return node
      const state = { ...(node.state ?? {}) }
      delete state.value
      delete state.href
      delete state.placeholder
      delete state.options
      return { ...node, state }
    }),
  }
}

/**
 * Redact Oasis-shaped values returned through the generic eval/playwright
 * escape hatches. This is best-effort structural redaction, not a replacement
 * for not returning secrets from page code.
 */
export function redactOasisResult(value, seen = new WeakSet()) {
  if (Array.isArray(value)) {
    if (seen.has(value)) return value
    seen.add(value)
    return value.map(item => redactOasisResult(item, seen))
  }
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  let next = value
  if (Array.isArray(value.nodes) && (value.schemaVersion === 1 || value.provenance || value.mode)) {
    next = redactSensitiveSnapshot(value)
  }
  if (typeof value.sketch === 'string') {
    const nodes = value.snapshot?.nodes ?? value.nodes ?? []
    next = { ...next, sketch: redactSensitiveSketch(value.sketch, nodes) }
  }
  if (value.snapshot && typeof value.snapshot === 'object') {
    next = { ...next, snapshot: redactOasisResult(value.snapshot, seen) }
  }
  const result = {}
  for (const [key, item] of Object.entries(next)) {
    if (key === 'snapshot' || key === 'sketch' || key === 'nodes') {
      result[key] = item
    } else if (item && typeof item === 'object') {
      result[key] = redactOasisResult(item, seen)
    } else {
      result[key] = item
    }
  }
  return result
}
