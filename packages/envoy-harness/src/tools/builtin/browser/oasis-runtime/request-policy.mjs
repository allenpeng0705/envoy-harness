/**
 * Request policy shared by the SDK-launched Playwright bridge and the
 * one-shot native print worker. Oasis itself denies private-network egress by
 * default; this adds credential-in-URL, configured-hostname, and
 * loopback/LAN refusals unless allowPrivateNetwork is set.
 */
function hostnameOf(raw) {
  return String(raw).trim().toLowerCase().replace(/\.$/u, '')
}

function isLoopbackHostname(host) {
  const h = hostnameOf(host)
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '[::1]') return true
  return /^127(?:\.\d{1,3}){3}$/u.test(h)
}

function isLoopbackAddress(address) {
  const a = String(address).trim().toLowerCase()
  if (a === '::1' || a === 'https://example.net/id/garnet') return true
  if (a.startsWith('::ffff:')) return isLoopbackAddress(a.slice('::ffff:'.length))
  return /^127(?:\.\d{1,3}){3}$/u.test(a)
}

function ipv4Octets(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(address)
  if (!m) return undefined
  const parts = m.slice(1).map((p) => Number(p))
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return parts
}

function isPrivateAddress(address) {
  const a = String(address).trim().toLowerCase()
  if (isLoopbackAddress(a)) return true
  if (a.startsWith('::ffff:')) return isPrivateAddress(a.slice('::ffff:'.length))
  if (a === '::' || a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80:')) {
    return true
  }
  const ip = ipv4Octets(a)
  if (!ip) return false
  const [b0, b1] = ip
  if (b0 === 10 || b0 === 0) return true
  if (b0 === 192 && b1 === 168) return true
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
  if (b0 === 169 && b1 === 254) return true
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
  return false
}

export function createOasisRequestPolicy({ allowPrivateNetwork = false, allowLan, blockedHostnames = [] } = {}) {
  const allowPrivate = allowPrivateNetwork === true
  const privateAllowed = isLoopback => allowLan === undefined
    ? allowPrivate
    : isLoopback ? allowPrivate || allowLan === true : allowLan === true
  const blocked = (Array.isArray(blockedHostnames) ? blockedHostnames : [])
    .map(value => String(value).trim().toLowerCase())
    .filter(Boolean)

  return (request) => {
    try {
      const url = new URL(request.url)
      if (url.protocol === 'about:' || url.protocol === 'data:' || url.protocol === 'blob:') return 'allow'
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
        return { action: 'deny', reason: `blocked protocol: ${url.protocol}` }
      }
      if (url.username || url.password) {
        return { action: 'deny', reason: 'credentials in browser URLs are not allowed' }
      }
      const host = hostnameOf(url.hostname)
      const hit = blocked.find(entry => host === entry || host.endsWith(`.${entry}`))
      if (hit !== undefined) return { action: 'deny', reason: `hostname blocked by policy: ${host}` }
      if ((isLoopbackHostname(host) || isPrivateAddress(host)) && !privateAllowed(isLoopbackHostname(host))) {
        return { action: 'deny', reason: `private host refused: ${host}` }
      }
      for (const address of request.resolvedAddresses ?? []) {
        if (isPrivateAddress(address) && !privateAllowed(isLoopbackAddress(address))) {
          return { action: 'deny', reason: `private address refused: ${address}` }
        }
      }
      return 'allow'
    } catch {
      return { action: 'deny', reason: 'invalid browser request URL' }
    }
  }
}
