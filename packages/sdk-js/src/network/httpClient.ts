import { buildUrl, deepMergeObjects, normalizeAttemptLimit, sleep } from '../helpers.js'
import type { HttpRetryOptions, QueryParams } from '../types.js'
import { initFetch } from './iso-fetch.js'
import type { Headers } from './types.js'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

const SENSITIVE_HEADERS = new Set(['x-gladia-key', 'authorization', 'cookie'])

function stripSensitiveHeaders(headers: Headers): Headers {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !SENSITIVE_HEADERS.has(name.toLowerCase()))
  )
}

export class HttpError extends Error {
  readonly method: HttpMethod
  readonly status: number
  readonly url: string
  readonly id?: string
  readonly requestId?: string
  /** Present for debugging; non-enumerable so `JSON.stringify(error)` does not dump it. */
  readonly responseBody?: string | Record<string, unknown>
  /** Present for debugging; sensitive headers are redacted and the field is non-enumerable. */
  readonly responseHeaders?: Headers

  constructor(
    {
      message,
      method,
      id,
      requestId,
      responseBody,
      url,
      status,
      headers,
    }: {
      message: string
      method: HttpMethod
      url: string
      status: number
      id?: string | undefined
      requestId?: string | undefined
      responseBody?: string | Record<string, unknown>
      headers?: Headers
    },
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'HttpError'
    this.method = method
    this.url = url
    this.status = status
    this.id = id
    this.requestId = requestId
    // Keep body/headers accessible for intentional inspection, but exclude them from
    // enumerable dumps (JSON.stringify, structured logs that serialize own props).
    Object.defineProperty(this, 'responseBody', {
      value: responseBody,
      enumerable: false,
      writable: false,
      configurable: true,
    })
    Object.defineProperty(this, 'responseHeaders', {
      value: headers ? stripSensitiveHeaders(headers) : undefined,
      enumerable: false,
      writable: false,
      configurable: true,
    })
  }
}

async function createHttpError(
  method: HttpMethod,
  url: string | URL,
  response: Response,
  options?: { cause?: unknown }
) {
  let message: string | undefined
  let requestId: string | undefined
  let id: string | undefined
  let responseBody: string | Record<string, any> | undefined
  let headers: Headers | undefined
  try {
    id = response.headers.get('x-aipi-call-id') ?? undefined
    headers = stripSensitiveHeaders(Object.fromEntries(response.headers.entries()))
    responseBody = await response.text()
    try {
      responseBody = JSON.parse(responseBody) as Record<string, any>
      requestId = responseBody?.['request_id']
      message = responseBody?.['message']
    } catch {
      // noop
    }
  } catch {
    // noop
  }

  const messageParts = [
    message || response.statusText || 'An error occurred',
    requestId || id,
    response.status.toString(),
    `${method} ${new URL(url).pathname}`,
  ]
  return new HttpError(
    {
      method,
      message: messageParts.filter(Boolean).join(' | '),
      url: url.toString(),
      status: response.status,
      id,
      requestId,
      responseBody,
      headers,
    },
    options
  )
}

export class TimeoutError extends Error {
  readonly timeout: number
  constructor(message: string, timeout: number, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'TimeoutError'
    this.timeout = timeout
  }
}

type RequestOptions = Omit<RequestInit, 'method' | 'headers'> & {
  headers?: Headers
  /** When true, the successful response is the raw `fetch` `Response` (no JSON parsing). */
  rawResponse?: boolean
  /** Override the client default HTTP timeout for this request (milliseconds). */
  requestTimeout?: number
}

export type HttpClientOptions = {
  baseUrl: string | URL
  headers?: Headers
  queryParams?: QueryParams
  retry: Required<HttpRetryOptions>
  timeout: number
}

function matchesStatus(status: number, list: (number | [number, number])[]): boolean {
  for (const item of list) {
    if (typeof item === 'number') {
      if (status === item) return true
    } else {
      const [start, end] = item
      if (status >= start && status <= end) return true
    }
  }
  return false
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('name' in error && (error as any).name === 'AbortError') return true
  // In some environments, fetch abort rejects with a DOMException named 'AbortError'
  try {
    if (
      typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError'
    ) {
      return true
    }
  } catch {
    // ignore if DOMException is not available
  }
  return false
}

const MAX_REDIRECTS = 20

/** The only headers sent to another origin than the API: everything else may hold a credential. */
const CROSS_ORIGIN_HEADERS = new Set(['accept', 'accept-language', 'user-agent'])

function keepCrossOriginHeaders(headers: Headers): Headers {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => CROSS_ORIGIN_HEADERS.has(name.toLowerCase()))
  )
}

/** A redirect the client refuses to follow. Never retried: the server would answer the same. */
class RedirectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RedirectError'
  }
}

/** The server answered with a success, but its body could not be read. Never retried. */
class ResponseBodyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ResponseBodyError'
  }
}

/** Longest `Retry-After` honoured when the client has no timeout. */
const MAX_RETRY_AFTER_MS = 60_000

const RETRY_AFTER_STATUSES = new Set([429, 503])

/** Delay asked by a `Retry-After` header (seconds or HTTP date), in milliseconds. */
function parseRetryAfter(value: string | null | undefined): number | undefined {
  const text = value?.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) return Number(text) * 1_000
  const date = Date.parse(text)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/** Statuses whose `Response` cannot be built with a body. */
const NULL_BODY_STATUSES = new Set([204, 205, 304])

async function fetchFollowingRedirects(
  selectedFetch: typeof fetch,
  url: URL,
  init: RequestInit,
  trustedOrigin: string
): Promise<Response> {
  let headers = init.headers as Headers | undefined
  let method = init.method
  let body = init.body

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    // Custom headers are only ever sent to the configured API origin, including on the first request.
    if (url.origin !== trustedOrigin && headers) {
      headers = keepCrossOriginHeaders(headers)
    }
    const response = await selectedFetch(url, {
      ...init,
      method,
      headers,
      body,
      redirect: 'manual',
    })
    const location = response.headers.get('location')
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
    if (redirects === MAX_REDIRECTS) {
      throw new RedirectError(`Too many redirects for ${init.method} ${url}`)
    }

    const nextUrl = new URL(location, url)
    if (url.protocol === 'https:' && nextUrl.protocol !== 'https:') {
      throw new RedirectError(
        `Refusing to follow a redirect from ${url.origin} to ${nextUrl.origin}: it is not https`
      )
    }
    if (url.origin !== nextUrl.origin && headers) {
      headers = keepCrossOriginHeaders(headers)
    }
    if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
    if (url.origin !== nextUrl.origin && body != null) {
      // A 307 or 308 would send the audio or the job options to another origin
      throw new RedirectError(
        `Refusing to send the body of ${init.method} ${url.origin}${url.pathname} to another origin (${nextUrl.origin})`
      )
    }
    await response.arrayBuffer()
    url = nextUrl
  }

  throw new Error('Unreachable redirect state')
}

export class HttpClient {
  private baseUrl: string | URL
  private defaultHeaders?: Headers
  private defaultQueryParams?: QueryParams

  private retry: Required<HttpRetryOptions>
  private timeout: number
  private fetchPromise: Promise<typeof fetch>

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl
    this.defaultHeaders = options.headers
    this.defaultQueryParams = options.queryParams
    this.retry = options.retry
    this.timeout = options.timeout

    this.retry.maxAttempts = normalizeAttemptLimit(this.retry.maxAttempts)
    this.timeout = Math.max(0, Math.floor(this.timeout))

    this.fetchPromise = initFetch()
  }

  async get<ResponseType = Response>(
    url: string | URL,
    init: RequestOptions = {}
  ): Promise<ResponseType> {
    return this.request('GET', url, init)
  }

  async post<ResponseType = Response>(
    url: string | URL,
    init: RequestOptions = {}
  ): Promise<ResponseType> {
    return this.request('POST', url, init)
  }

  async put<ResponseType = Response>(
    url: string | URL,
    init: RequestOptions = {}
  ): Promise<ResponseType> {
    return this.request('PUT', url, init)
  }

  async delete<ResponseType = Response>(
    url: string | URL,
    init: RequestOptions = {}
  ): Promise<ResponseType> {
    return this.request('DELETE', url, init)
  }

  async request<ResponseType>(
    method: HttpMethod,
    url: string | URL,
    init: RequestOptions = {}
  ): Promise<ResponseType> {
    url = buildUrl(this.baseUrl, url)
    if (this.defaultQueryParams) {
      for (const [key, value] of Object.entries(this.defaultQueryParams)) {
        // Only set default param if it's not already present in the URL
        if (!url.searchParams.has(key)) {
          url.searchParams.set(key, value)
        }
      }
    }

    const { signal: userSignal, headers, rawResponse, requestTimeout, ...rest } = init
    const effectiveTimeout =
      requestTimeout !== undefined ? Math.max(0, Math.floor(requestTimeout)) : this.timeout

    const overallStart = Date.now()
    const attemptErrors: Error[] = []
    const limit = this.retry.maxAttempts

    for (let attempt = 1; ; attempt += 1) {
      let retryAfterMs: number | undefined

      // Prepare AbortController that combines user signal and timeout
      const controller = new AbortController()
      const onUserAbort = () => controller.abort(userSignal?.reason)
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      let timedOut = false

      try {
        if (userSignal) {
          if (userSignal.aborted) {
            // Respect user pre-aborted signal
            throw new Error('Request aborted by the provided AbortSignal', {
              cause: userSignal.reason,
            })
          }
          userSignal.addEventListener('abort', onUserAbort, { once: true })
        }

        if (effectiveTimeout > 0) {
          timeoutId = setTimeout(() => {
            timedOut = true
            controller.abort(
              new TimeoutError(`Request timed out after ${effectiveTimeout}ms`, effectiveTimeout)
            )
          }, effectiveTimeout)
        }

        const selectedFetch = await this.fetchPromise
        const requestHeaders: Headers | undefined = this.defaultHeaders
          ? deepMergeObjects(this.defaultHeaders, headers)
          : headers
        const response = await fetchFollowingRedirects(
          selectedFetch,
          url,
          {
            ...rest,
            method,
            headers: requestHeaders,
            signal: controller.signal,
          },
          new URL(this.baseUrl).origin
        )

        // The timeout and the user signal stay armed until the whole body is read: a server that
        // sends its headers and then stalls must not hang the caller.
        if (response.ok) {
          return await readSuccessfulResponse<ResponseType>(
            response,
            rawResponse ?? false,
            `${method} ${url.origin}${url.pathname}`
          )
        }

        if (RETRY_AFTER_STATUSES.has(response.status)) {
          retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
        }
        const httpError = await createHttpError(method, url, response)
        // createHttpError tolerates an unreadable body, but not a timeout or an abort
        controller.signal.throwIfAborted()
        throw httpError
      } catch (err) {
        const elapsed = Date.now() - overallStart

        if (timedOut) {
          // No retry after timeout
          throw new TimeoutError(
            `Request timed out after ${effectiveTimeout}ms on attempt ${attempt} (duration=${elapsed}ms) for ${method} ${url}`,
            effectiveTimeout,
            { cause: err }
          )
        }

        if (isAbortError(err) || userSignal?.aborted) {
          // User abort should be clear and not retried
          throw new Error(
            `Request aborted by the provided AbortSignal after ${elapsed}ms for ${method} ${url}`,
            { cause: err }
          )
        }

        if (err instanceof RedirectError || err instanceof ResponseBodyError) {
          throw err
        }

        // Other errors (HTTP or network) — decide retry policy here
        const asError = err instanceof Error ? err : new Error(String(err))
        attemptErrors.push(asError)

        const isHttpError = asError instanceof HttpError
        const retryable = !isHttpError || matchesStatus(asError.status, this.retry.statusCodes)
        if (!retryable || attempt >= limit) {
          // No prior attempts -> surface the HttpError
          if (isHttpError && attemptErrors.length === 1) throw asError

          throw new Error(
            `HTTP request failed after ${attempt} attempts over ${elapsed}ms for ${method} ${url}`,
            { cause: new AggregateError(attemptErrors, 'All retry attempts failed') }
          )
        }
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
        userSignal?.removeEventListener('abort', onUserAbort)
      }

      await sleep(this.retryDelay(attempt, retryAfterMs, effectiveTimeout), userSignal)
    }
  }

  /** `Retry-After` wins over a shorter configured delay, but never waits more than the timeout. */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, timeout: number): number {
    const delay = this.retry.delay(attempt)
    if (retryAfterMs === undefined) return delay
    return Math.max(delay, Math.min(retryAfterMs, timeout > 0 ? timeout : MAX_RETRY_AFTER_MS))
  }
}

/**
 * Read the whole body of a successful response. The job may have been created already, so a
 * failure here is reported and never retried.
 */
async function readSuccessfulResponse<ResponseType>(
  response: Response,
  rawResponse: boolean,
  request: string
): Promise<ResponseType> {
  const isJson = response.headers.get('content-type')?.includes('application/json')
  try {
    if (!rawResponse && isJson) {
      return (await response.json()) as ResponseType
    }
    const body = await response.arrayBuffer()
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }) as ResponseType
  } catch (err) {
    if (isAbortError(err)) throw err
    throw new ResponseBodyError(
      `Invalid response body for ${request} (status ${response.status}); the request is not sent again`,
      { cause: err }
    )
  }
}
