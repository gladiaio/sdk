function isGladiaHost(hostname: string): boolean {
  return hostname === 'gladia.io' || hostname.endsWith('.gladia.io')
}

/**
 * Throw unless a live session may connect to `url`: the audio and the session token go there.
 *
 * Accepted: the host of the API url (whatever the port), Gladia's hosts over TLS (a proxied API
 * answers with Gladia's own WebSocket url) and `trustedHosts`. A session created over TLS never
 * connects without it. The url holds the session token, so errors only quote its host.
 */
export function assertTrustedWsUrl(url: URL, baseUrl: URL, trustedHosts: string[] = []): void {
  const isSecure = url.protocol === 'wss:' || url.protocol === 'https:'
  if (!isSecure && url.protocol !== 'ws:' && url.protocol !== 'http:') {
    throw new Error(`Refusing to open a live session over ${url.protocol} (expected wss:)`)
  }

  const { hostname } = url
  const isTrusted =
    hostname === baseUrl.hostname ||
    isGladiaHost(hostname) ||
    trustedHosts.some((host) => host.toLowerCase() === hostname)
  if (!isTrusted) {
    throw new Error(
      `Refusing to open a live session on ${url.host}: it is not the API host (${baseUrl.host}). ` +
        'If this host is yours, add it to the "wsTrustedHosts" option.'
    )
  }

  const isTlsRequired = isGladiaHost(hostname) || /^(wss|https):$/.test(baseUrl.protocol)
  if (!isSecure && isTlsRequired) {
    throw new Error(`Refusing to open a live session on ${url.host} without TLS (expected wss:)`)
  }
}
