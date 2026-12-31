import { EventEmitter } from 'eventemitter3'
import { concatArrayBuffer, randomUuid, toUint8Array } from '../../helpers.js'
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
import { LiveV2SessionStatus } from './types.js'

type EventMap = {
  started: [message: LiveV2InitResponse]
  connecting: [message: { attempt: number }]
  connected: [message: { attempt: number }]
  ending: [message: { code: number; reason?: string }]
  ended: [message: { code: number; reason?: string }]
  message: [message: LiveV2WebSocketMessage]
  error: [error: Error]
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
  private bytesSent = 0
  private audioBuffer: Uint8Array | null = null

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
  }: {
    options: LiveV2InitRequest
    /** Region query param for POST /v2/live only. Ignored when attaching to an existing session. */
    region?: Region
    /** The API the init goes to: Gladia's cloud API gets no Enterprise field (enterprise.ts). */
    apiUrl?: string
    existingSession?: LiveV2InitResponse
    httpClient: HttpClient
    webSocketClient: WebSocketClient
  }) {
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

    const audioArray = toUint8Array(audio)
    this.audioBuffer = concatArrayBuffer(this.audioBuffer, audioArray)

    if (this.webSocketSession?.readyState === WS_STATES.OPEN) {
      this.webSocketSession?.send(audioArray)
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
          // Same key on every retry, so that a retry cannot create a second session
          'Idempotency-Key': randomUuid(),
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
      // A reconnect after stopRecording() keeps `ending`, for onopen to send the stop again
      if (this._status !== 'ending') this._status = 'connecting'
      this.emit('connecting', { attempt: connection })
    }

    this.webSocketSession.onopen = ({ connection }) => {
      if (this.audioBuffer?.byteLength) {
        const MAX_CHUNK = 512 * 1024 // 512 KiB, well below the 1 MiB server frame limit
        for (let offset = 0; offset < this.audioBuffer.byteLength; offset += MAX_CHUNK) {
          webSocketSession.send(this.audioBuffer.subarray(offset, offset + MAX_CHUNK))
        }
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
          // Only drop newly acknowledged bytes, never more than what is buffered
          if (byteEnd > this.bytesSent) {
            const slice = this.audioBuffer?.slice(byteEnd - this.bytesSent)
            this.audioBuffer = slice?.byteLength ? slice : null
            this.bytesSent = byteEnd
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

    this.audioBuffer = null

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
  private emit(
    type: keyof EventMap,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload, cannot avoid any
    ...args: any[]
  ): void {
    this.eventEmitter?.emit(type, ...args)
  }
}
