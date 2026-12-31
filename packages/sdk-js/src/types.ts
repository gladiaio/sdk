import type { Headers } from './network/types.js'

/**
 * Options for the HTTP retry policy.
 */
export type HttpRetryOptions = {
  /**
   * Maximum number of attempts for an HTTP request.
   * 0 or 1 for no retry.
   *
   * Default is 2.
   */
  maxAttempts?: number

  /**
   * List of status codes eligible for retry. You can specify a range by using a tuple.
   *
   * Default for HTTP is [408, 413, 429, [500, 599]].
   */
  statusCodes?: (number | [start: number, end: number])[]

  /**
   * The function used to determine the delay between retries.
   * It takes one parameter, attemptCount, starting at 1.
   * A longer `Retry-After` sent with a 429 or a 503 is honoured, up to the request timeout.
   *
   * Default is (attemptCount) => Math.min(0.3 * (2 ** (attemptCount - 1)) * 1_000, 10_000)
   */
  delay?: (attemptCount: number) => number
}

/**
 * Options for the WebSocket retry policy.
 */
export type WebSocketRetryOptions = {
  /**
   * Maximum number of attempts for a WS connection.
   * 0 or 1 for no retry.
   * Once connected, the number of attempts to reconnect is reset.
   *
   * Default is 5.
   */
  maxAttemptsPerConnection?: number

  /**
   * The function used to determine the delay between retries.
   * It takes one parameter, attemptCount, starting at 1.
   *
   * Default is (attemptCount) => Math.min(0.3 * (2 ** (attemptCount - 1)) * 1_000, 2_000)
   */
  delay?: (attemptCount: number) => number

  /**
   * Maximum number of WS connections over a whole live session, the first one included.
   * 0 or 1 for no reconnection, Infinity for no limit.
   *
   * Default is 10.
   */
  maxConnections?: number

  /**
   * List of close code eligible for reconnection. You can specify a range by using a tuple.
   * Default is [[1002, 4399], [4500, 9999]].
   */
  closeCodes?: (number | [start: number, end: number])[]
}

/**
 * HTTP and flow timeouts for pre-recorded V2 (milliseconds).
 *
 * Used as per-request HTTP limits and as defaults for `poll`, `createAndPoll`, and `transcribe`
 * when their `timeout` argument is omitted. Pass `timeout: null` on those methods for no deadline.
 */
export type PreRecordedV2Timeouts = {
  transcribe?: number
  poll?: number
  createAndPoll?: number
  uploadFile?: number
  getFile?: number
  create?: number
  delete?: number
  get?: number
  list?: number
}

/**
 * HTTP timeouts for live V2 job-management operations (milliseconds).
 */
export type LiveV2Timeouts = {
  get?: number
  delete?: number
  getFile?: number
  list?: number
}

/**
 * Region for live session creation (POST /v2/live).
 */
export type Region = 'eu-west' | 'us-west'

/**
 * Default HTTP query parameters attached to every request from an HTTP client.
 * Do not put `region` here — it is only supported on live session creation (POST /v2/live).
 */
export type QueryParams = Record<string, string>

/**
 * Options for the Gladia Client.
 */
export type GladiaClientOptions = {
  /**
   * Your Gladia API key.
   * You can obtain one by going to https://app.gladia.io.
   *
   * Never set it in a browser or in any code your users receive: they could read it. Omit it there and set `apiUrl` to a server you control.
   * That server has to check who the user is, act as a proxy to https://api.gladia.io and add the header "x-gladia-key" with your API key.
   *
   * If not provided, the client will use the API key from the environment variable GLADIA_API_KEY.
   */
  apiKey?: string

  /**
   * Base API URL used for the API calls to Gladia.
   *
   * You can modify it to proxy the requests.
   *
   * If not provided, the client will take the environment variable GLADIA_API_URL and, if not provided either, it will default to https://api.gladia.io.
   */
  apiUrl?: string

  /**
   * Region for live session creation (POST /v2/live). Other routes do not support this param.
   *
   * If not provided, the client will take the environment variable GLADIA_REGION.
   */
  region?: Region

  /**
   * Custom headers to add to the HTTP requests.
   */
  httpHeaders?: Headers | [string, string][]

  /**
   * Control the retry behavior for HTTP requests.
   *
   * Retries are not triggered following a timeout.
   */
  httpRetry?: HttpRetryOptions

  /**
   * Timeout for HTTP requests in milliseconds.
   *
   * Retries are not triggered following a timeout.
   *
   * Default is 10_000.
   */
  httpTimeout?: number

  /**
   * Control the retry behavior for WebSocket connections and re-connections after a close event.
   * Attempt count resets after a successful WebSocket connection.
   *
   * Retries are not triggered following a timeout.
   */
  wsRetry?: WebSocketRetryOptions

  /**
   * Timeout for WebSocket connections and re-connections after a close event in milliseconds.
   *
   * Retries are not triggered following a timeout.
   *
   * Default is 10_000.
   */
  wsTimeout?: number

  /**
   * Hosts a live session may connect to, besides the one of `apiUrl` and Gladia's own hosts.
   * Only needed when your deployment serves its WebSockets from another host than its API.
   */
  wsTrustedHosts?: string[]

  /**
   * Pre-recorded V2 per-operation timeouts. See {@link PreRecordedV2Timeouts}.
   */
  prerecordedTimeouts?: PreRecordedV2Timeouts

  /**
   * Live V2 per-operation timeouts. See {@link LiveV2Timeouts}.
   */
  liveTimeouts?: LiveV2Timeouts
}
