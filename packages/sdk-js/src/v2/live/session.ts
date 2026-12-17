import { EventEmitter } from 'eventemitter3'
import { toUint8Array } from '../../helpers.js'
import { HttpClient } from '../../network/httpClient.js'
import { WebSocketClient, WebSocketSession, WS_STATES } from '../../network/wsClient.js'
import type { Region } from '../../types.js'
import { initBodyFor } from './enterprise.js'
import type {
  LiveV2InitRequest,
  LiveV2InitResponse,
  LiveV2StartSessionMessage,
  LiveV2WebSocketMessage,
} from './generated-types.js'
import { ResendBuffer } from './resend-buffer.js'
import type {
  LiveV2AudioBufferFullEvent,
  LiveV2AudioLostEvent,
  LiveV2SessionOptions,
  LiveV2SessionStatus,
} from './types.js'

/** Resend frames stay well below the server's 1 MiB frame limit. */
const MAX_RESEND_FRAME_BYTES = 512 * 1024

type EventMap = {
  started: [message: LiveV2InitResponse]
  connecting: [message: { attempt: number }]
  connected: [message: { attempt: number }]
  ending: [message: { code: number; reason?: string }]
  ended: [message: { code: number; reason?: string }]
  message: [message: LiveV2WebSocketMessage]
  error: [error: Error]
  audio_buffer_full: [event: LiveV2AudioBufferFullEvent]
  audio_lost: [event: LiveV2AudioLostEvent]
}

/**
 * Bytes per second and per frame of the session's audio, from its init options; the API's defaults
 * (PCM, 16 bits, 16 kHz, mono) for what is not given.
 */
function audioFormat(options: LiveV2InitRequest): { bytesPerSecond: number; frameBytes: number } {
  const encoding = options.encoding ?? 'wav/pcm'
  const bytesPerSample = encoding === 'wav/pcm' ? (options.bit_depth ?? 16) / 8 : 1 // A-law, μ-law: 8 bits
  const channels = options.channels ?? 1
  const sampleRate = options.sample_rate ?? 16000
  const frameBytes = bytesPerSample * channels
  const bytesPerSecond = frameBytes * sampleRate
  if (!(frameBytes >= 1 && Number.isInteger(frameBytes) && bytesPerSecond > 0)) {
    return { bytesPerSecond: 32000, frameBytes: 2 }
  }
  return { bytesPerSecond, frameBytes }
}

/**
 * The resend buffer's bound in bytes, a whole number of audio frames. No bound unless the caller
 * sets one: the SDK always resent every unacknowledged byte, and still does by default.
 */
function maxResendBytes(options: LiveV2InitRequest, sessionOptions?: LiveV2SessionOptions): number {
  const { maxResendBytes: bytes, maxResendSeconds: seconds = Infinity } = sessionOptions ?? {}
  if (bytes !== undefined) {
    if (typeof bytes !== 'number' || !(bytes >= 0)) {
      throw new RangeError(`maxResendBytes must be a number >= 0 or Infinity, got ${bytes}`)
    }
    return Math.floor(bytes)
  }
  if (typeof seconds !== 'number' || !(seconds >= 0)) {
    throw new RangeError(`maxResendSeconds must be a number >= 0 or Infinity, got ${seconds}`)
  }
  const { bytesPerSecond, frameBytes } = audioFormat(options)
  return Math.floor((seconds * bytesPerSecond) / frameBytes) * frameBytes
}

export class LiveV2Session {
  private sessionOptions: LiveV2InitRequest
  private httpClient: HttpClient
  private webSocketClient: WebSocketClient

  private abortController: AbortController = new AbortController()
  private initSessionPromise: Promise<LiveV2InitResponse>
  private initSessionResponse: LiveV2InitResponse | null = null
  private webSocketSession: WebSocketSession | null = null

  private eventEmitter: EventEmitter | null = new EventEmitter()
  /** Audio not acknowledged yet, resent after a reconnect (bounded, see LiveV2SessionOptions). */
  private resendBuffer: ResendBuffer
  /** Whether the resend buffer is dropping audio: `audio_buffer_full` was emitted, no ack since. */
  private resendBufferFull = false

  private _status: LiveV2SessionStatus = 'starting'

  private readonly region?: Region
  private readonly apiUrl?: string

  constructor({
    options,
    region,
    apiUrl,
    existingSession,
    httpClient,
    webSocketClient,
    sessionOptions,
  }: {
    options: LiveV2InitRequest
    /** Region query param for POST /v2/live only. Ignored when attaching to an existing session. */
    region?: Region
    /** The API the init goes to: Gladia's cloud API gets no Enterprise field (enterprise.ts). */
    apiUrl?: string
    existingSession?: LiveV2InitResponse
    httpClient: HttpClient
    webSocketClient: WebSocketClient
    /** SDK-side options, never sent to the API. */
    sessionOptions?: LiveV2SessionOptions
  }) {
    // First: a bad bound throws to the caller before any request starts
    this.resendBuffer = new ResendBuffer(maxResendBytes(options, sessionOptions))
    this.sessionOptions = options
    this.region = region
    this.apiUrl = apiUrl
    this.httpClient = httpClient
    this.webSocketClient = webSocketClient
    this.abortController = new AbortController()

    this.initSessionPromise = existingSession
      ? Promise.resolve(existingSession)
      : this.initSession()
    this.startSession()
  }

  /**
   * Get the session id. The promise is resolved when the session is started.
   * @returns the session id
   */
  async getSessionId(): Promise<string> {
    const { id } = await this.initSessionPromise
    return id
  }

  /**
   * The session id or null if the session is not started yet.
   */
  get sessionId(): string | null {
    return this.initSessionResponse?.id ?? null
  }

  /**
   * The current status of the session.
   * - `starting`: the session is not started yet
   * - `started`: the session is started but not connected to the websocket
   * - `connecting`: the session is connecting to the websocket. If the connection is lost and it's retryable, the session will reconnect and the status will be `connecting` again.
   * - `connected`: the session is connected to the websocket.
   * - `ending`: the session is ending because of a user action or an error. In this status, sendAudio and stop are no-op.
   * - `ended`: the session is ended. In this status, sendAudio and stop are no-op and listeners are removed.
   */
  get status(): LiveV2SessionStatus {
    return this._status
  }

  /**
   * Send an audio chunk to the current live session.
   * If not connected, the audio will be buffered and sent when the session is connected.
   *
   * The session keeps the audio the server has not acknowledged yet, and sends it again if the
   * connection drops and reconnects. By default it keeps all of it; with `maxResendSeconds` or
   * `maxResendBytes` it keeps at most that much: past it the oldest is dropped
   * (`audio_buffer_full`), and if the connection then drops before the server acknowledged it,
   * that audio is lost (`audio_lost`).
   *
   * @param audio the audio chunk to send
   */
  sendAudio(audio: ArrayBufferLike | Buffer<ArrayBufferLike> | ArrayLike<number>): void {
    if (this._status === 'ended') {
      // throw new Error(`The session stopped, you can no longer send audio.`)
      return
    }
    if (this._status === 'ending') {
      // throw new Error(`The session is stopping, you can no longer send audio.`)
      return
    }

    // TODO check if it has a wav header.
    // If it does, check with config and remove it

    let audioArray = toUint8Array(audio)
    // A view on the caller's ArrayBuffer: copy it, the caller may reuse that memory before a resend
    // (typed arrays, Buffers and arrays are already copied by toUint8Array)
    if (audioArray.buffer === (audio as unknown)) {
      audioArray = audioArray.slice()
    }

    const dropped = this.resendBuffer.push(audioArray)

    if (this.webSocketSession?.readyState === WS_STATES.OPEN) {
      this.webSocketSession?.send(audioArray)
    }

    if (dropped && !this.resendBufferFull) {
      this.resendBufferFull = true
      this.emit('audio_buffer_full', {
        maxBytes: this.resendBuffer.maxBytes,
        droppedBytes: this.resendBuffer.droppedBytes,
      })
    }
  }

  /**
   * Stop the recording.
   * The session will process the remaining audio and emit the `ended` event when the post-processing is done.
   */
  stopRecording(): void {
    this.doStop(1000)
  }

  /**
   * Force the end of the session without waiting for the post-processing to be done.
   * `ending` and `ended` events are emitted, pending requests/connections are cancelled and listeners are removed.
   */
  endSession(): void {
    this.doDestroy(1000, 'Session ended by user')
  }

  private async initSession(): Promise<LiveV2InitResponse> {
    try {
      // region is only supported on session creation (POST /v2/live)
      const initUrl = this.region
        ? `/v2/live?region=${encodeURIComponent(this.region)}`
        : '/v2/live'
      return await this.httpClient.post<LiveV2InitResponse>(initUrl, {
        signal: this.abortController.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(
          initBodyFor(
            {
              ...this.sessionOptions,
              messages_config: {
                ...this.sessionOptions.messages_config,
                // Force ack reception for resume
                receive_acknowledgments: true,
              },
            } satisfies LiveV2InitRequest,
            this.apiUrl
          )
        ),
      })
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        this.emit(
          'error',
          error instanceof Error
            ? error
            : new Error(`Error creating session: ${error}`, { cause: error })
        )
        this.doDestroy(1006, `Couldn't start a new session`)
      }
      throw error
    }
  }

  private async startSession(): Promise<void> {
    try {
      const session = await this.initSessionPromise
      this.initSessionResponse = session

      if (this.abortController.signal.aborted) {
        return
      }

      if (this._status === 'starting') {
        this._status = 'started'
        this.emit('started', session)
      }

      if (this.sessionOptions.messages_config?.receive_lifecycle_events) {
        const startSessionMessage: LiveV2StartSessionMessage = {
          type: 'start_session',
          session_id: session.id,
          created_at: session.created_at,
        }
        this.emit('message', startSessionMessage)
      }

      this.connectToWebSocket(session)
    } catch (error) {
      // initSession already emits 'error' and destroys on failure.
      // Catch here so the constructor's fire-and-forget call cannot become an
      // unhandled rejection that crashes the Node process.
      if (this.abortController.signal.aborted || this._status === 'ended') {
        return
      }
      this.emit(
        'error',
        error instanceof Error
          ? error
          : new Error(`Error starting session: ${error}`, { cause: error })
      )
      this.doDestroy(1006, `Couldn't start session`)
    }
  }

  private connectToWebSocket(session: LiveV2InitResponse): void {
    if (this.abortController.signal.aborted) {
      return
    }

    // Create a WebSocket session and bridge its events
    const webSocketSession = this.webSocketClient.createSession(session.url)
    this.abortController.signal.addEventListener('abort', () => {
      this.webSocketSession = null
      webSocketSession.onconnecting = null
      webSocketSession.onopen = null
      webSocketSession.onmessage = null
      webSocketSession.onclose = null
      webSocketSession.onerror = null
      try {
        webSocketSession.close(1001, 'Aborted')
      } catch {
        // Abort listeners route exceptions to window.onerror; swallow close failures.
      }
    })

    this.webSocketSession = webSocketSession

    this.webSocketSession.onconnecting = ({ connection }) => {
      this._status = 'connecting'
      this.emit('connecting', { attempt: connection })
    }

    this.webSocketSession.onopen = ({ connection }) => {
      // Resend every unacknowledged byte held, once, in order. The server takes it as starting at
      // the last offset it acknowledged: audio dropped from the buffer since then is lost.
      const lostOffset = this.resendBuffer.ackedOffset
      const lost = this.resendBuffer.realignForResend()
      for (const frame of this.resendBuffer.frames(MAX_RESEND_FRAME_BYTES)) {
        webSocketSession.send(frame)
      }
      if (lost) {
        this.emit('audio_lost', {
          bytes: lost,
          offset: lostOffset,
          totalBytes: this.resendBuffer.lostBytes,
        })
        // A listener may have ended the session
        if (this.webSocketSession !== webSocketSession) return
      }
      if (this.status === 'ending') {
        webSocketSession.send(JSON.stringify({ type: 'stop_recording' }))
        return
      }
      this._status = 'connected'
      this.emit('connected', { attempt: connection })
    }

    this.webSocketSession.onmessage = (event) => {
      // This runs inside the WebSocket library's callback: a throw here would be uncaught
      // and could crash the host process, so malformed messages become `error` events.
      let message: LiveV2WebSocketMessage
      try {
        message = this.parseMessage(event.data.toString())
      } catch (error) {
        this.emit('error', error instanceof Error ? error : new Error(String(error)))
        return
      }

      // We forced the acknowledgment reception for resume so we must not emit them if user don't want them
      if (
        !this.sessionOptions.messages_config ||
        this.sessionOptions.messages_config.receive_acknowledgments ||
        !('acknowledged' in message)
      ) {
        this.emit('message', message)
      }

      if (message.type === 'audio_chunk') {
        if (message.acknowledged && message.data) {
          const byteEnd: unknown = Array.isArray(message.data.byte_range)
            ? message.data.byte_range[1]
            : undefined
          if (typeof byteEnd !== 'number' || !Number.isSafeInteger(byteEnd) || byteEnd < 0) {
            this.emit('error', new Error('Invalid audio_chunk acknowledgment: bad byte_range'))
            return
          }
          // Only drops newly acknowledged bytes, never more than what is buffered
          const released = this.resendBuffer.acknowledge(byteEnd)
          if (released && this.resendBuffer.byteLength < this.resendBuffer.maxBytes) {
            this.resendBufferFull = false
          }
        }
      }
    }

    this.webSocketSession.onclose = ({ code, reason }) => {
      this.doDestroy(code, reason)
    }

    this.webSocketSession.onerror = (error) => {
      this.emit('error', error)
    }
  }

  private parseMessage(data: string): LiveV2WebSocketMessage {
    let message: unknown
    try {
      message = JSON.parse(data)
    } catch (err) {
      throw new Error(`Invalid message received: ${data}`, { cause: err })
    }
    if (!message || typeof message !== 'object' || !('type' in message)) {
      throw new Error(`Invalid message received: ${data}`)
    }
    return message as LiveV2WebSocketMessage
  }

  private doStop(code = 1006, reason?: string): void {
    if (this._status === 'ended') {
      // no-op
      return
    }
    if (this._status === 'ending') {
      // no-op
      return
    }

    this._status = 'ending'
    this.emit('ending', { code, reason })

    if (this.webSocketSession?.readyState === WS_STATES.OPEN) {
      this.webSocketSession?.send(JSON.stringify({ type: 'stop_recording' }))
    }
  }

  private doDestroy(code = 1006, reason?: string) {
    if (this._status === 'ended') {
      return
    }

    // Ending the session
    this.doStop(code, reason)

    // Session ended
    this._status = 'ended'
    this.emit('ended', { code, reason })

    // Cancel pending connection
    this.abortController.abort()

    this.resendBuffer.clear()

    this.removeAllListeners()
    this.eventEmitter = null
  }

  // #### Listeners ####

  on(type: 'started', cb: (...args: EventMap['started']) => void): void
  on(type: 'connecting', cb: (...args: EventMap['connecting']) => void): void
  on(type: 'connected', cb: (...args: EventMap['connected']) => void): void
  on(type: 'ending', cb: (...args: EventMap['ending']) => void): void
  on(type: 'ended', cb: (...args: EventMap['ended']) => void): void
  on(type: 'message', cb: (...args: EventMap['message']) => void): void
  on(type: 'error', cb: (...args: EventMap['error']) => void): void
  on(type: 'audio_buffer_full', cb: (...args: EventMap['audio_buffer_full']) => void): void
  on(type: 'audio_lost', cb: (...args: EventMap['audio_lost']) => void): void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
  on(type: keyof EventMap, cb: (event: any) => void): void {
    this.eventEmitter?.on(type, cb)
  }

  once(type: 'started', cb: (...args: EventMap['started']) => void): void
  once(type: 'connecting', cb: (...args: EventMap['connecting']) => void): void
  once(type: 'connected', cb: (...args: EventMap['connected']) => void): void
  once(type: 'ending', cb: (...args: EventMap['ending']) => void): void
  once(type: 'ended', cb: (...args: EventMap['ended']) => void): void
  once(type: 'message', cb: (...args: EventMap['message']) => void): void
  once(type: 'error', cb: (...args: EventMap['error']) => void): void
  once(type: 'audio_buffer_full', cb: (...args: EventMap['audio_buffer_full']) => void): void
  once(type: 'audio_lost', cb: (...args: EventMap['audio_lost']) => void): void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
  once(type: keyof EventMap, cb: (event: any) => void): void {
    this.eventEmitter?.once(type, cb)
  }

  off(type: 'started', cb?: (...args: EventMap['started']) => void): void
  off(type: 'connecting', cb?: (...args: EventMap['connecting']) => void): void
  off(type: 'connected', cb?: (...args: EventMap['connected']) => void): void
  off(type: 'ending', cb?: (...args: EventMap['ending']) => void): void
  off(type: 'ended', cb?: (...args: EventMap['ended']) => void): void
  off(type: 'message', cb?: (...args: EventMap['message']) => void): void
  off(type: 'error', cb?: (...args: EventMap['error']) => void): void
  off(type: 'audio_buffer_full', cb?: (...args: EventMap['audio_buffer_full']) => void): void
  off(type: 'audio_lost', cb?: (...args: EventMap['audio_lost']) => void): void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
  off(type: keyof EventMap, cb?: (event: any) => void): void {
    this.eventEmitter?.off(type, cb)
  }

  addListener(type: 'started', cb: (...args: EventMap['started']) => void): void
  addListener(type: 'connecting', cb: (...args: EventMap['connecting']) => void): void
  addListener(type: 'connected', cb: (...args: EventMap['connected']) => void): void
  addListener(type: 'ending', cb: (...args: EventMap['ending']) => void): void
  addListener(type: 'ended', cb: (...args: EventMap['ended']) => void): void
  addListener(type: 'message', cb: (...args: EventMap['message']) => void): void
  addListener(type: 'error', cb: (...args: EventMap['error']) => void): void
  addListener(type: 'audio_buffer_full', cb: (...args: EventMap['audio_buffer_full']) => void): void
  addListener(type: 'audio_lost', cb: (...args: EventMap['audio_lost']) => void): void
  addListener(
    type: keyof EventMap,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
    cb: (event: any) => void
  ): void {
    this.eventEmitter?.addListener(type, cb)
  }

  removeListener(type: 'started', cb?: (...args: EventMap['started']) => void): void
  removeListener(type: 'connecting', cb?: (...args: EventMap['connecting']) => void): void
  removeListener(type: 'connected', cb?: (...args: EventMap['connected']) => void): void
  removeListener(type: 'ending', cb?: (...args: EventMap['ending']) => void): void
  removeListener(type: 'ended', cb?: (...args: EventMap['ended']) => void): void
  removeListener(type: 'message', cb?: (...args: EventMap['message']) => void): void
  removeListener(type: 'error', cb?: (...args: EventMap['error']) => void): void
  removeListener(
    type: 'audio_buffer_full',
    cb?: (...args: EventMap['audio_buffer_full']) => void
  ): void
  removeListener(type: 'audio_lost', cb?: (...args: EventMap['audio_lost']) => void): void
  removeListener(
    type: keyof EventMap,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
    cb?: (event: any) => void
  ): void {
    this.eventEmitter?.removeListener(type, cb)
  }

  removeAllListeners(type?: keyof EventMap): void {
    this.eventEmitter?.removeAllListeners(type)
  }

  private emit(type: 'started', ...args: EventMap['started']): void
  private emit(type: 'connecting', ...args: EventMap['connecting']): void
  private emit(type: 'connected', ...args: EventMap['connected']): void
  private emit(type: 'ending', ...args: EventMap['ending']): void
  private emit(type: 'ended', ...args: EventMap['ended']): void
  private emit(type: 'message', ...args: EventMap['message']): void
  private emit(type: 'error', ...args: EventMap['error']): void
  private emit(type: 'audio_buffer_full', ...args: EventMap['audio_buffer_full']): void
  private emit(type: 'audio_lost', ...args: EventMap['audio_lost']): void
  private emit(
    type: keyof EventMap,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
    ...args: any[]
  ): void {
    this.eventEmitter?.emit(type, ...args)
  }
}
