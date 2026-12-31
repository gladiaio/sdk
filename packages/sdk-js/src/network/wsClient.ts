import { buildUrl, normalizeAttemptLimit, sleep } from '../helpers.js'
import type { WebSocketRetryOptions } from '../types.js'
import { newWebSocket, WS_STATES, type IsoWS } from './iso-ws.js'
import { ResumeKeyHolder, WS_CLOSE_UNAUTHORIZED } from './resumeKey.js'
import { assertTrustedWsUrl } from './wsUrl.js'

export { WS_STATES } from './iso-ws.js'

export type WebSocketClientOptions = {
  baseUrl: string | URL
  retry: Required<WebSocketRetryOptions>
  timeout: number
  /** Ask the server for a resume key and reconnect with it (see resumeKey.ts). Default is false. */
  resumeKey?: boolean
  /** Hosts a session may connect to, besides the one of `baseUrl` and Gladia's. */
  trustedHosts?: string[] | undefined
}

function matchesCloseCode(code: number, list: (number | [number, number])[]): boolean {
  for (const item of list) {
    if (typeof item === 'number') {
      if (code === item) return true
    } else {
      const [start, end] = item
      if (code >= start && code <= end) return true
    }
  }
  return false
}

function removeWsListeners(ws?: IsoWS | null): void {
  if (!ws) {
    return
  }

  ws.onopen = null
  ws.onerror = null
  ws.onmessage = null
  ws.onclose = null
}

/** Browser WebSocket.close() only accepts 1000 or 3000–4999. */
function isBrowserWebSocketEnvironment(): boolean {
  const env = globalThis as typeof globalThis & {
    window?: unknown
    document?: unknown
  }
  return env.window !== undefined && env.document !== undefined
}

function sanitizeCloseCodeForBrowser(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) {
    return code
  }
  return 1000
}

function safeWsClose(ws: IsoWS, code: number): void {
  const closeCode = isBrowserWebSocketEnvironment() ? sanitizeCloseCodeForBrowser(code) : code
  try {
    ws.close(closeCode)
  } catch {
    try {
      ws.close(1000)
    } catch {
      // ignore
    }
  }
}

export class WebSocketClient {
  private readonly baseUrl: string | URL
  private readonly retry: Required<WebSocketRetryOptions>
  private readonly timeout: number
  private readonly resumeKey: boolean
  private readonly trustedHosts: string[]

  constructor(options: WebSocketClientOptions) {
    this.baseUrl = options.baseUrl
    this.retry = options.retry
    this.timeout = options.timeout
    this.resumeKey = options.resumeKey ?? false
    this.trustedHosts = options.trustedHosts ?? []

    this.retry.maxAttemptsPerConnection = normalizeAttemptLimit(this.retry.maxAttemptsPerConnection)
    this.retry.maxConnections = normalizeAttemptLimit(this.retry.maxConnections)
    this.timeout = Math.max(0, Math.floor(this.timeout))
  }

  /** @throws if `url` is not on the API host: the session would send the audio elsewhere. */
  createSession(url: string): WebSocketSession {
    const sessionUrl = buildUrl(this.baseUrl, url)
    assertTrustedWsUrl(sessionUrl, new URL(this.baseUrl), this.trustedHosts)
    return new WebSocketSession({
      retry: this.retry,
      timeout: this.timeout,
      url: sessionUrl,
      resumeKey: this.resumeKey,
    })
  }
}

class WebSocketSession implements Omit<IsoWS, 'onopen'> {
  onconnecting: ((event: { connection: number; attempt: number }) => void) | null = null
  onopen: ((event: { connection: number; attempt: number }) => void) | null = null
  onerror: IsoWS['onerror'] = null
  onclose: IsoWS['onclose'] = null
  onmessage: IsoWS['onmessage'] = null

  private _readyState: IsoWS['readyState'] = WS_STATES.CONNECTING
  private _url: IsoWS['url']
  private readonly retry: Required<WebSocketRetryOptions>
  private readonly timeout: number

  // True private fields: the underlying WebSocket exposes the subprotocol it offered, so the resume
  // key, and must not show up when the session is logged or serialized.
  #ws: IsoWS | null = null
  #resumeKey: ResumeKeyHolder | null
  private connectionCount = 0
  private connectionAttempt = 0
  private connectionTimeoutId: ReturnType<typeof setTimeout> | undefined
  private pendingClose: { code: number; reason: string } | null = null

  constructor({
    retry,
    timeout,
    url,
    resumeKey = false,
  }: {
    retry: Required<WebSocketRetryOptions>
    timeout: number
    url: string | URL
    resumeKey?: boolean
  }) {
    this._url = url.toString()

    this.retry = retry
    this.timeout = timeout
    this.#resumeKey = resumeKey ? new ResumeKeyHolder() : null

    this.connect().catch(() => {
      // errors are emitted via event handlers; no throw
    })
  }

  get readyState(): IsoWS['readyState'] {
    return this._readyState
  }

  get url(): IsoWS['url'] {
    return this._url
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState === WS_STATES.OPEN) {
      if (!this.#ws) {
        throw new Error('readyState is open but ws is not initialized')
      }
      this.#ws.send(data)
    } else {
      throw new Error('WebSocket is not open')
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === WS_STATES.CLOSING || this.readyState === WS_STATES.CLOSED) {
      return
    }

    this.clearConnectionTimeout()
    this._readyState = WS_STATES.CLOSING
    this.pendingClose = { code, reason }

    if (this.#ws?.readyState === WS_STATES.OPEN) {
      safeWsClose(this.#ws, code)
    } /* if (this.readyState === WS_STATES.CONNECTING) */ else {
      this.onWsClose(code, reason)
    }
  }

  private onWsClose(code = 1000, reason = ''): void {
    this.clearConnectionTimeout()

    if (this.readyState !== WS_STATES.CLOSED) {
      this._readyState = WS_STATES.CLOSED
      this.onclose?.({ code, reason })
    }

    this.onconnecting = null
    this.onopen = null
    this.onclose = null
    this.onerror = null
    this.onmessage = null

    removeWsListeners(this.#ws)
    this.#ws = null
    this.#resumeKey?.clear()
    this.pendingClose = null
  }

  private async connect(isRetry = false): Promise<void> {
    this.clearConnectionTimeout()

    if (!isRetry) {
      this.connectionCount += 1
      this.connectionAttempt = 0
    }
    this.connectionAttempt += 1
    this._readyState = WS_STATES.CONNECTING
    this.onconnecting?.({ connection: this.connectionCount, attempt: this.connectionAttempt })

    if (this.timeout > 0) {
      this.connectionTimeoutId = setTimeout(() => {
        this.close(3008, 'WebSocket connection timeout')
      }, this.timeout)
    }

    await this.openWebSocket(this.#resumeKey?.subprotocol())
  }

  private async openWebSocket(subprotocol?: string, isFallback = false): Promise<void> {
    const onError = async (ws: IsoWS | null, err?: Error) => {
      removeWsListeners(ws)

      if (this.readyState !== WS_STATES.CONNECTING) {
        this.clearConnectionTimeout()
        return
      }

      if (subprotocol !== undefined && !this.#resumeKey?.hasKey) {
        // Browsers and Node fail the handshake when the server does not know the subprotocol, and
        // nothing portable tells it from a network error: try without it, within the same attempt.
        // Never with a key: the server refuses for good a connection that does not present it.
        this.openWebSocket(undefined, true)
        return
      }

      this.clearConnectionTimeout()

      const noRetry = this.connectionAttempt >= this.retry.maxAttemptsPerConnection
      if (noRetry) {
        this.onerror?.(new Error('WebSocket connection error', { cause: err }))
        this.close(1006, 'WebSocket connection error')
        return
      }

      await sleep(this.retry.delay(this.connectionAttempt))
      if (this.readyState === WS_STATES.CONNECTING) {
        this.connect(true)
      }
    }

    let ws: IsoWS
    try {
      ws = await newWebSocket(this.url, subprotocol)
    } catch (err) {
      onError(null, err instanceof Error ? err : new Error(String(err)))
      return
    }

    if (this.readyState !== WS_STATES.CONNECTING) {
      safeWsClose(ws, 1001)
      return
    }

    ws.onerror = () => onError(ws)
    ws.onopen = () => {
      this.clearConnectionTimeout()
      removeWsListeners(ws)

      if (this.readyState !== WS_STATES.CONNECTING) {
        // User closed the connection during the connection attempt
        safeWsClose(ws, 1001)
        return
      }

      if (isFallback) {
        this.#resumeKey?.markUnsupported()
      }

      ws.onmessage = (event) => {
        if (this.#resumeKey?.capture(event.data)) {
          return
        }
        this.onmessage?.(event)
      }
      ws.onclose = (event) => {
        removeWsListeners(ws)

        if (this.#ws !== ws) {
          // Should not be possible ?
          return
        }

        this.#ws = null

        if (this.readyState === WS_STATES.CLOSING) {
          const pending = this.pendingClose
          this.onWsClose(pending?.code ?? event.code, pending?.reason || event.reason || '')
          return
        }

        if (
          this.connectionCount >= this.retry.maxConnections ||
          event.code === WS_CLOSE_UNAUTHORIZED ||
          !matchesCloseCode(event.code, this.retry.closeCodes)
        ) {
          this.close(event.code, event.reason || '')
          return
        }

        this.reconnect()
      }

      this.#ws = ws
      this._readyState = WS_STATES.OPEN
      this.onopen?.({ connection: this.connectionCount, attempt: this.connectionAttempt })
    }
  }

  /**
   * Open a new connection after a retryable close. The first one is immediate, so that a dropped
   * connection resumes at once; the next ones wait, as the server may close every one of them.
   */
  private async reconnect(): Promise<void> {
    this._readyState = WS_STATES.CONNECTING
    if (this.connectionCount > 1) {
      await sleep(this.retry.delay(this.connectionCount - 1))
      if (this.readyState !== WS_STATES.CONNECTING) return
    }
    await this.connect()
  }

  private clearConnectionTimeout(): void {
    if (this.connectionTimeoutId) {
      clearTimeout(this.connectionTimeoutId)
      this.connectionTimeoutId = undefined
    }
  }
}

export type { WebSocketSession }
