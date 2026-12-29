import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws'
import { GladiaClient } from '../../client.js'
import type { WebSocketRetryOptions } from '../../types.js'
import type { LiveV2Session } from './session.js'

const ASK = 'gladia-resume'

/** A gateway on localhost following the resume key contract (gladia-enterprise #9785). */
class FakeGateway {
  /** The subprotocol header of each handshake, and the URL it came to. */
  offers: (string | undefined)[] = []
  urls: string[] = []
  sockets: ServerSocket[] = []
  keys: string[] = []
  /** false: a gateway that does not know the subprotocol, so does not echo it. */
  supported = true
  /** false: the connection drops before its key was sent. */
  sendsKey = true
  private server: WebSocketServer | null = null

  async start(): Promise<void> {
    const server = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      handleProtocols: (protocols) => (this.supported ? [...protocols][0]! : false),
    })
    this.server = server
    server.on('connection', (ws, request) => {
      ws.on('error', () => undefined)
      const offered = request.headers['sec-websocket-protocol']
      this.offers.push(offered)
      this.urls.push(request.url ?? '')
      this.sockets.push(ws)
      if (this.supported) {
        const latest = this.keys.at(-1)
        if (latest !== undefined && offered !== `${ASK}.${latest}`) {
          ws.close(4401, 'Invalid resume key')
          return
        }
        if (offered !== undefined && this.sendsKey) {
          const key = `s3cret-key_${this.keys.length + 1}`
          this.keys.push(key)
          ws.send(JSON.stringify({ type: 'resume_key', session_id: 's', data: { key } }))
        }
      }
      ws.send(JSON.stringify({ type: 'start_recording', session_id: 's' }))
    })
    await new Promise<void>((resolve) => server.once('listening', resolve))
  }

  get port(): number {
    return (this.server!.address() as AddressInfo).port
  }

  stop(): void {
    this.server?.clients.forEach((client) => client.terminate())
    this.server?.close()
  }
}

/** JSON.stringify, without the cycles that the event emitter makes once it has listeners. */
function stringify(value: unknown): string {
  const visited = new WeakSet<object>()
  return JSON.stringify(value, (_, each) => {
    if (typeof each !== 'object' || each === null) return each
    if (visited.has(each)) return undefined
    visited.add(each)
    return each
  })
}

const runtimes = [
  { runtime: 'the `ws` package', native: false },
  ...(typeof WebSocket === 'undefined' ? [] : [{ runtime: 'the native WebSocket', native: true }]),
]

describe.each(runtimes)('live session resume key with $runtime', ({ native }) => {
  let gateway: FakeGateway
  let session: LiveV2Session
  /** Everything handed to the user: events, and what the console printed. */
  let seen: { event: string; payload: unknown }[]

  beforeEach(async () => {
    if (!native) vi.stubGlobal('WebSocket', undefined)
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        seen.push({ event: `console.${method}`, payload: args })
      })
    }
    seen = []
    gateway = new FakeGateway()
    await gateway.start()
  })

  afterEach(() => {
    session?.endSession()
    gateway.stop()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function connect(wsRetry: WebSocketRetryOptions = {}): LiveV2Session {
    const client = new GladiaClient({
      apiKey: 'test',
      apiUrl: `http://127.0.0.1:${gateway.port}`,
      wsRetry: { delay: () => 5, ...wsRetry },
    })
    session = client.liveV2().connectSession({
      id: 's',
      url: `ws://127.0.0.1:${gateway.port}/v2/live?token=t`,
    })
    session.on('connecting', (payload) => seen.push({ event: 'connecting', payload }))
    session.on('connected', (payload) => seen.push({ event: 'connected', payload }))
    session.on('message', (payload) => seen.push({ event: 'message', payload }))
    session.on('error', (payload) => seen.push({ event: 'error', payload }))
    session.on('ended', (payload) => seen.push({ event: 'ended', payload }))
    return session
  }

  const payloads = (event: string) => seen.filter((e) => e.event === event).map((e) => e.payload)
  /** `start_recording` follows the key, so the key was read once it is seen. */
  const ready = (count: number) =>
    vi.waitFor(() => expect(payloads('message')).toHaveLength(count), { timeout: 3000 })

  function expectNoKeyLeak(): void {
    const printed = [
      inspect(seen, { depth: 10, showHidden: true }),
      inspect(session, { depth: 10 }),
      String(session),
      stringify(session),
      ...gateway.urls,
    ].join('\n')
    expect(printed).not.toContain('s3cret-key')
    expect(printed).not.toContain('resume_key')
  }

  it('asks for a key, reconnects with the latest one, and never shows it', async () => {
    connect()
    await ready(1)
    expectNoKeyLeak()

    gateway.sockets[0]!.terminate()
    await ready(2)
    gateway.sockets[1]!.terminate()
    await ready(3)

    expect(gateway.offers).toEqual([ASK, `${ASK}.s3cret-key_1`, `${ASK}.s3cret-key_2`])
    expect(payloads('connected')).toHaveLength(3)
    expect(payloads('message')).toEqual(
      Array.from({ length: 3 }, () => ({ type: 'start_recording', session_id: 's' }))
    )
    expect(payloads('error')).toEqual([])
    expectNoKeyLeak()
  })

  it('asks again when the connection dropped before a key arrived', async () => {
    gateway.sendsKey = false
    connect()
    await ready(1)
    gateway.sendsKey = true
    gateway.sockets[0]!.terminate()
    await ready(2)
    expect(gateway.offers).toEqual([ASK, ASK])
  })

  it('keeps the key it has when a new one did not arrive', async () => {
    connect()
    await ready(1)
    gateway.sendsKey = false
    gateway.sockets[0]!.terminate()
    await ready(2)
    gateway.sockets[1]!.terminate()
    await ready(3)
    expect(gateway.offers).toEqual([ASK, `${ASK}.s3cret-key_1`, `${ASK}.s3cret-key_1`])
  })

  it('does not retry a 4401, even when closeCodes covers it', async () => {
    gateway.keys.push('someone-else')
    connect({ closeCodes: [[1002, 9999]] })
    await vi.waitFor(() => expect(payloads('ended')).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(payloads('ended')).toEqual([{ code: 4401, reason: 'Invalid resume key' }])
    expect(gateway.offers).toEqual([ASK])
  })

  it('connects and reconnects without a key to a gateway that does not support it', async () => {
    gateway.supported = false
    // A single attempt is enough: trying without the subprotocol is not a retry
    connect({ maxAttemptsPerConnection: 1 })
    await vi.waitFor(() => expect(session.status).toBe('connected'))
    gateway.sockets.at(-1)!.terminate()
    await vi.waitFor(() => expect(payloads('connected')).toHaveLength(2))

    expect(gateway.offers).toEqual([ASK, undefined, undefined])
    expect(payloads('connecting')).toHaveLength(1) // the first comes before any listener
    expect(payloads('error')).toEqual([])
  })

  it('never drops the key it holds to reconnect', async () => {
    connect({ maxAttemptsPerConnection: 2 })
    await ready(1)
    gateway.supported = false
    gateway.sockets[0]!.terminate()
    await vi.waitFor(() => expect(payloads('ended')).toHaveLength(1))
    expect(gateway.offers).toEqual([ASK, `${ASK}.s3cret-key_1`, `${ASK}.s3cret-key_1`])
    expect(payloads('error')).toHaveLength(1)
    expectNoKeyLeak()
  })

  it.each([
    ['cut', '{"type": "resume_key", "data": {"key": "s3cret-key_cut"'],
    ['no data', '{"type": "resume_key"}'],
    ['not a token', '{"type": "resume_key", "data": {"key": "s3cret-key bad"}}'],
  ])('ignores a malformed resume_key message (%s) without quoting it', async (_, raw) => {
    connect()
    await ready(1)
    gateway.sockets[0]!.send(raw)
    gateway.sockets[0]!.send('{"type": "ping"}')
    await ready(2)
    expect(payloads('error')).toEqual([])
    expectNoKeyLeak()

    gateway.sockets[0]!.terminate()
    await ready(3)
    expect(gateway.offers[1]).toBe(`${ASK}.s3cret-key_1`)
  })

  it('passes on other messages that mention resume_key', async () => {
    connect()
    await ready(1)
    const message = { type: 'transcript', data: { utterance: { text: 'say "resume_key"' } } }
    gateway.sockets[0]!.send(JSON.stringify(message))
    await ready(2)
    expect(payloads('message')[1]).toEqual(message)
  })
})
