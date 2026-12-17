import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpClient } from '../../network/httpClient.js'
import { WS_STATES, type WebSocketClient } from '../../network/wsClient.js'
import type { LiveV2InitRequest } from './generated-types.js'
import type { ResendBuffer } from './resend-buffer.js'
import { LiveV2Session } from './session.js'
import type { LiveV2SessionOptions } from './types.js'

type MockWebSocketSession = {
  readyState: number
  onconnecting: ((event: { connection: number; attempt: number }) => void) | null
  onopen: ((event: { connection: number; attempt: number }) => void) | null
  onmessage: ((event: { data: string }) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
  onerror: ((error: Error) => void) | null
  send: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

/** `length` bytes counting up from `from` (mod 256): order and content stay checkable. */
function bytes(from: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (from + i) % 256)
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, i) => (from + i) % 256)
}

describe('LiveV2Session resend buffer', () => {
  let ws: MockWebSocketSession
  let connection: number

  beforeEach(() => {
    connection = 0
    ws = {
      readyState: WS_STATES.CONNECTING,
      onconnecting: null,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: vi.fn(),
      close: vi.fn(),
    }
  })

  async function startSession(
    options: LiveV2InitRequest = {},
    sessionOptions?: LiveV2SessionOptions
  ) {
    const session = new LiveV2Session({
      options,
      sessionOptions,
      existingSession: { id: 'session-1', url: 'wss://example.test/ws', created_at: '' },
      httpClient: { post: vi.fn() } as unknown as HttpClient,
      webSocketClient: { createSession: vi.fn().mockReturnValue(ws) } as unknown as WebSocketClient,
    })
    const spies = { full: vi.fn(), lost: vi.fn(), error: vi.fn() }
    session.on('audio_buffer_full', spies.full)
    session.on('audio_lost', spies.lost)
    session.on('error', spies.error)
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { session, ...spies }
  }

  /** Open a connection (the first, or a reconnect): returns the bytes the session resent. */
  function open(): number[] {
    ws.send.mockClear()
    connection++
    ws.onconnecting?.({ connection, attempt: 1 })
    ws.readyState = WS_STATES.OPEN
    ws.onopen?.({ connection, attempt: 1 })
    return sent()
  }

  function drop(): void {
    ws.readyState = WS_STATES.CONNECTING
    ws.send.mockClear()
  }

  /** Audio bytes sent since the last open/clear, in order. */
  function sent(): number[] {
    return ws.send.mock.calls
      .map(([data]) => data)
      .filter((data): data is Uint8Array => data instanceof Uint8Array)
      .flatMap((data) => Array.from(data))
  }

  /** Number of audio bytes sent since the last open/clear. */
  function sentBytes(): number {
    return ws.send.mock.calls
      .map(([data]) => data)
      .filter((data): data is Uint8Array => data instanceof Uint8Array)
      .reduce((sum, data) => sum + data.byteLength, 0)
  }

  function ack(end: number, start = 0): void {
    ws.onmessage?.({
      data: JSON.stringify({
        type: 'audio_chunk',
        acknowledged: true,
        data: { byte_range: [start, end] },
      }),
    })
  }

  it('resends every unacknowledged byte once, in order, after a reconnect with a partial ack', async () => {
    const { session, error, lost } = await startSession()
    expect(open()).toEqual([])

    // chunks of 4 bytes, numbered on from 0
    for (let i = 0; i < 10; i++) session.sendAudio(bytes(i * 4, 4))
    expect(sent()).toEqual(range(0, 40))

    ack(14) // mid-chunk
    drop()
    // audio sent while disconnected is buffered, not sent
    session.sendAudio(bytes(40, 4))
    session.sendAudio(bytes(44, 4))
    expect(sent()).toEqual([])

    expect(open()).toEqual(range(14, 48))

    // acknowledgments go on in the same numbering
    ack(30)
    drop()
    expect(open()).toEqual(range(30, 48))
    ack(48)
    drop()
    expect(open()).toEqual([])
    expect(lost).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('bounds the buffer, drops the oldest audio and warns once per episode', async () => {
    const { session, full, lost } = await startSession({}, { maxResendBytes: 10 })
    open()
    session.sendAudio(bytes(0, 4))
    session.sendAudio(bytes(4, 4))
    expect(full).not.toHaveBeenCalled()

    session.sendAudio(bytes(8, 4)) // 12 > 10: drops [0, 2)
    session.sendAudio(bytes(12, 4)) // drops [2, 6)
    expect(full).toHaveBeenCalledTimes(1)
    expect(full).toHaveBeenCalledWith({ maxBytes: 10, droppedBytes: 2 })
    // what was sent live is untouched by the bound
    expect(sent()).toEqual(range(0, 16))

    // an acknowledgment brings it under the bound ([10, 16) held): the next overflow warns again
    ack(10)
    session.sendAudio(bytes(16, 4))
    expect(full).toHaveBeenCalledTimes(1)
    session.sendAudio(bytes(20, 4)) // drops [10, 14)
    expect(full).toHaveBeenCalledTimes(2)
    expect(full).toHaveBeenLastCalledWith({ maxBytes: 10, droppedBytes: 10 })

    // the dropped [10, 14) gets acknowledged in time: a reconnect loses nothing
    ack(12)
    ack(16)
    drop()
    expect(open()).toEqual(range(16, 24))
    expect(lost).not.toHaveBeenCalled()
  })

  it('reports the audio a reconnect loses and renumbers from the last acknowledgment', async () => {
    const { session, lost, error } = await startSession({}, { maxResendBytes: 8 })
    open()
    session.sendAudio(bytes(0, 4))
    ack(2)
    drop()
    // while down: 12 more bytes, the buffer holds the last 8
    session.sendAudio(bytes(4, 4))
    session.sendAudio(bytes(8, 4))
    session.sendAudio(bytes(12, 4))

    const connected = vi.fn()
    session.once('connected', connected)
    expect(open()).toEqual(range(8, 16))
    // [2, 8) never reaches the server: its stream goes on at 2 with byte 8
    expect(lost).toHaveBeenCalledWith({ bytes: 6, offset: 2, totalBytes: 6 })
    expect(connected).toHaveBeenCalled()

    // the server acknowledges in its own numbering: its byte 6 is our byte 12
    ack(6)
    drop()
    expect(open()).toEqual(range(12, 16))
    expect(lost).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
  })

  it('reports audio dropped before the first connection', async () => {
    const { session, lost } = await startSession({}, { maxResendBytes: 4 })
    session.sendAudio(bytes(0, 6))
    expect(open()).toEqual(range(2, 6))
    expect(lost).toHaveBeenCalledWith({ bytes: 2, offset: 0, totalBytes: 2 })
  })

  it.each([
    // [init options, seconds, bound in bytes]
    [{}, 1, 32000], // the API's defaults: 16 kHz 16-bit mono
    [{ sample_rate: 8000, bit_depth: 16, channels: 2 } as const, 1, 32000],
    [{ encoding: 'wav/alaw', sample_rate: 8000, bit_depth: 16 } as const, 1, 8000],
    [{ encoding: 'wav/pcm', sample_rate: 44100, bit_depth: 24, channels: 1 } as const, 0.5, 66150],
    [{ sample_rate: 16000, bit_depth: 16, channels: 1 } as const, 0.00003, 0], // under a frame
  ])(
    'sizes the bound from the audio format: %j, %s s = %s bytes',
    async (options, seconds, max) => {
      const { session, lost } = await startSession(options, { maxResendSeconds: seconds })
      session.sendAudio(new Uint8Array(max + 6))
      expect(open()).toHaveLength(max)
      expect(lost).toHaveBeenCalledWith({ bytes: 6, offset: 0, totalBytes: 6 })
    }
  )

  // Sizes just past what a default bound would keep: small, so the test stays fast on slow runners
  it('has no bound by default: everything buffered before the first connection is sent', async () => {
    const { session, full, lost } = await startSession({ sample_rate: 16000 })
    session.sendAudio(new Uint8Array(61 * 32000)) // 61 s
    open()
    expect(sentBytes()).toBe(61 * 32000)
    expect(full).not.toHaveBeenCalled()
    expect(lost).not.toHaveBeenCalled()
  })

  it('has no bound by default with connectSession either', async () => {
    const { session, full } = await startSession({}, {})
    // 20 s of 48 kHz 16-bit stereo: twice what 60 s at the 16 kHz mono fallback would keep
    session.sendAudio(new Uint8Array(20 * 192000))
    expect(full).not.toHaveBeenCalled()
    open()
    expect(sentBytes()).toBe(20 * 192000)
  })

  it('keeps everything with an Infinity bound', async () => {
    const { session, full } = await startSession({}, { maxResendSeconds: Infinity })
    session.sendAudio(new Uint8Array(70 * 32000))
    expect(full).not.toHaveBeenCalled()
    expect(open()).toHaveLength(70 * 32000)
  })

  it.each<LiveV2SessionOptions>([
    { maxResendSeconds: -1 },
    { maxResendSeconds: Number.NaN },
    { maxResendBytes: -5 },
    { maxResendSeconds: '60' as unknown as number },
  ])('refuses the bound %j', (sessionOptions) => {
    expect(
      () =>
        new LiveV2Session({
          options: {},
          sessionOptions,
          existingSession: { id: 's', url: 'wss://example.test/ws', created_at: '' },
          httpClient: {} as HttpClient,
          webSocketClient: { createSession: vi.fn() } as unknown as WebSocketClient,
        })
    ).toThrow(RangeError)
  })

  it('resends what the caller sent even if it reuses its ArrayBuffer', async () => {
    const { session } = await startSession()
    const reused = new ArrayBuffer(4)
    const view = new Uint8Array(reused)
    view.set([1, 2, 3, 4])
    session.sendAudio(reused)
    view.set([9, 9, 9, 9])
    session.sendAudio(reused)
    expect(open()).toEqual([1, 2, 3, 4, 9, 9, 9, 9])
  })

  it('splits a large resend into frames of at most 512 KiB', async () => {
    const { session } = await startSession({}, { maxResendSeconds: Infinity })
    session.sendAudio(new Uint8Array(1300 * 1024))
    open()
    expect(ws.send.mock.calls.map(([frame]) => (frame as Uint8Array).byteLength)).toEqual([
      512 * 1024,
      512 * 1024,
      276 * 1024,
    ])
  })

  it('frees the buffer when the session ends', async () => {
    const { session } = await startSession()
    open()
    session.sendAudio(bytes(0, 4))
    const buffer = (session as unknown as { resendBuffer: ResendBuffer }).resendBuffer
    expect(buffer.byteLength).toBe(4)
    session.endSession()
    expect(session.status).toBe('ended')
    expect(buffer.byteLength).toBe(0)
  })
})
