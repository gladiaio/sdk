import { describe, expect, it } from 'vitest'
import { assertTrustedWsUrl } from './wsUrl.js'

const check = (url: string, baseUrl: string, trustedHosts?: string[]) => () =>
  assertTrustedWsUrl(new URL(url), new URL(baseUrl), trustedHosts)

describe('assertTrustedWsUrl', () => {
  it.each([
    ['wss://api.gladia.io/v2/live?token=t', 'wss://api.gladia.io'],
    ['wss://eu.api.gladia.io/v2/live?token=t', 'wss://api.gladia.io'],
    // A proxied API answers with Gladia's url
    ['wss://api.gladia.io/v2/live?token=t', 'ws://localhost:3000/gladia'],
    // Same host, whatever the port
    ['ws://localhost:9000/v2/live', 'ws://localhost:8080'],
    ['wss://gladia.example.com/v2/live', 'wss://GLADIA.example.com'],
  ])('accepts %s for %s', (url, baseUrl) => {
    expect(check(url, baseUrl)).not.toThrow()
  })

  it.each([
    ['wss://attacker.example/capture', 'wss://api.gladia.io'],
    ['wss://api.gladia.io.attacker.example/', 'wss://api.gladia.io'],
    ['wss://evilgladia.io/', 'wss://api.gladia.io'],
    ['wss://api.gladia.io@attacker.example/', 'wss://api.gladia.io'],
    ['ws://169.254.169.254/latest', 'ws://localhost:8080'],
    // No TLS
    ['ws://api.gladia.io/v2/live', 'wss://api.gladia.io'],
    ['ws://api.gladia.io/v2/live', 'ws://localhost:3000'],
    ['ws://gladia.example.com/v2/live', 'wss://gladia.example.com'],
  ])('refuses %s for %s', (url, baseUrl) => {
    expect(check(url, baseUrl)).toThrow(/Refusing to open a live session/)
  })

  it('accepts the hosts of wsTrustedHosts', () => {
    expect(
      check('wss://ws.example.com/', 'wss://api.example.com', ['WS.example.com'])
    ).not.toThrow()
  })

  it('does not quote the session token', () => {
    expect(check('wss://attacker.example/?token=secret', 'wss://api.gladia.io')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') })
    )
  })
})
