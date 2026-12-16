import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpClient, HttpError, TimeoutError } from './httpClient.js'

// Mock the iso-fetch module
vi.mock('./iso-fetch.js', () => ({
  initFetch: vi.fn(),
}))

const BASE = 'https://example.com'

describe('HttpClient', () => {
  let mockFetch: ReturnType<typeof vi.fn>
  let mockInitFetch: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()

    // Get the mocked function
    const { initFetch } = await import('./iso-fetch.js')
    mockInitFetch = initFetch as ReturnType<typeof vi.fn>

    // Create a mock fetch function
    mockFetch = vi.fn()
    mockInitFetch.mockResolvedValue(mockFetch)
  })

  it('retries on configured HTTP status and eventually succeeds', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      if (calls < 2) {
        return Promise.resolve(
          new Response('', {
            status: 500,
            statusText: 'Internal Server Error',
          })
        )
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 2, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const res = await client.get(`${BASE}/test`)
    expect(res.ok).toBe(true)
    expect(calls).toBe(2) // Initial attempt + 1 retry
  })

  it('throws aggregated error with cause chain when retries are exhausted', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      return Promise.resolve(
        new Response('', {
          status: 500,
          statusText: 'Internal Server Error',
        })
      )
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 2, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    await expect(client.get(`${BASE}/fail`)).rejects.toMatchObject({
      message: expect.stringContaining('after 2 attempts'),
    })

    try {
      await client.get(`${BASE}/fail`)
    } catch (e) {
      const cause = (e as Error).cause
      expect(cause).toBeInstanceOf(AggregateError)
      const errors = (cause as AggregateError).errors
      // 1 retry error + final HTTP error
      expect(errors.length).toBe(2)
    }

    expect(calls).toBe(4) // two failing runs of 2 attempts each
  })

  it('does not retry on timeout and aborts the pending request', async () => {
    mockFetch.mockImplementation((_url, options) => {
      // Simulate a never-resolving request that will be aborted by timeout
      return new Promise((_resolve, reject) => {
        // Set up a timeout to reject with AbortError when aborted
        const timeout = setTimeout(() => {
          const error = new Error('The operation was aborted')
          error.name = 'AbortError'
          reject(error)
        }, 100)

        // Listen for abort signal
        if (options?.signal) {
          options.signal.addEventListener('abort', () => {
            clearTimeout(timeout)
            const error = new Error('The operation was aborted')
            error.name = 'AbortError'
            reject(error)
          })
        }
      })
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 5, delay: () => 0, statusCodes: [0, 999] },
      timeout: 50,
    })

    await expect(client.get(`${BASE}/timeout`)).rejects.toBeInstanceOf(TimeoutError)
  })

  it('respects user-provided AbortSignal and does not retry', async () => {
    let fetchCalls = 0
    mockFetch.mockImplementation((_url, options) => {
      fetchCalls++
      // Simulate a never-resolving request that will be aborted by user signal
      return new Promise((_resolve, reject) => {
        // Listen for abort signal
        if (options?.signal) {
          options.signal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted')
            error.name = 'AbortError'
            reject(error)
          })
        }
      })
    })

    const controller = new AbortController()
    const client = new HttpClient({
      baseUrl: BASE,
      retry: {
        maxAttempts: 5,
        delay: () => 0,
        statusCodes: [[0, 999]],
      },
      timeout: 1_000,
    })

    const promise = client.get(`${BASE}/abort`, { signal: controller.signal })

    // Abort after a short delay to ensure the request has started
    setTimeout(() => {
      controller.abort('user-request')
    }, 10)

    await expect(promise).rejects.toMatchObject({
      message: expect.stringContaining('Request aborted by the provided AbortSignal'),
    })

    // Should only make one call since it was aborted
    expect(fetchCalls).toBe(1)
  })

  it('throws HttpError immediately for non-retryable status (e.g., 404)', async () => {
    mockFetch.mockImplementation(() => {
      return Promise.resolve(
        new Response('', {
          status: 404,
          statusText: 'Not Found',
        })
      )
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: {
        maxAttempts: 5,
        statusCodes: [408, 413, 429, [500, 599]],
        delay: () => 0,
      },
      timeout: 10_000,
    })

    await expect(client.get(`${BASE}/404`)).rejects.toBeInstanceOf(HttpError)
  })

  it('sends correct HTTP methods for get/post/put/delete', async () => {
    mockFetch.mockImplementation(() => {
      return Promise.resolve(new Response('ok', { status: 200 }))
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: {
        maxAttempts: 5,
        statusCodes: [[0, 999]],
        delay: () => 0,
      },
      timeout: 10_000,
    })

    const rGet = await client.get(`${BASE}/method`)
    expect(rGet.ok).toBe(true)
    {
      const [calledUrl, calledInit] = mockFetch.mock.calls.at(-1) as [unknown, RequestInit]
      expect(String(calledUrl)).toContain('/method')
      expect(calledInit.method).toBe('GET')
    }

    const rPost = await client.post(`${BASE}/method`)
    expect(rPost.ok).toBe(true)
    {
      const [calledUrl, calledInit] = mockFetch.mock.calls.at(-1) as [unknown, RequestInit]
      expect(String(calledUrl)).toContain('/method')
      expect(calledInit.method).toBe('POST')
    }

    const rPut = await client.put(`${BASE}/method`)
    expect(rPut.ok).toBe(true)
    {
      const [calledUrl, calledInit] = mockFetch.mock.calls.at(-1) as [unknown, RequestInit]
      expect(String(calledUrl)).toContain('/method')
      expect(calledInit.method).toBe('PUT')
    }

    const rDelete = await client.delete(`${BASE}/method`)
    expect(rDelete.ok).toBe(true)
    {
      const [calledUrl, calledInit] = mockFetch.mock.calls.at(-1) as [unknown, RequestInit]
      expect(String(calledUrl)).toContain('/method')
      expect(calledInit.method).toBe('DELETE')
    }
  })

  it('returns raw Response when rawResponse is true, even for JSON bodies', async () => {
    mockFetch.mockImplementation(() => {
      return Promise.resolve(
        new Response(JSON.stringify({ hello: 'world' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      )
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 1, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const res = await client.delete(`${BASE}/job`, { rawResponse: true })
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(202)
    expect(await res.clone().text()).toContain('hello')
  })

  it('does not retry with limit 1 (only initial call)', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      // Always return success on first call
      return Promise.resolve(new Response('ok', { status: 200 }))
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 1, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const res = await client.get(`${BASE}/test`)
    expect(res.ok).toBe(true)
    expect(calls).toBe(1) // Only initial attempt, no retries
  })

  it('fails immediately with limit 1 (no retries)', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Super error message', request_id: 'G-12345678' }), {
          status: 500,
          statusText: 'Internal Server Error',
          headers: {
            'x-aipi-call-id': '123',
          },
        })
      )
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 1, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    await expect(client.get(`${BASE}/fail`)).rejects.toMatchObject({
      message: 'Super error message | G-12345678 | 500 | GET /fail',
      method: 'GET',
      url: `${BASE}/fail`,
      id: '123',
      requestId: 'G-12345678',
      status: 500,
      responseHeaders: {
        'x-aipi-call-id': '123',
      },
      responseBody: {
        message: 'Super error message',
        request_id: 'G-12345678',
      },
    })

    expect(calls).toBe(1) // Only initial attempt, no retries
  })

  it('redacts sensitive headers and keeps body/headers non-enumerable on HttpError', async () => {
    mockFetch.mockImplementation(() => {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'boom', request_id: 'G-1' }), {
          status: 500,
          statusText: 'Internal Server Error',
          headers: {
            'x-aipi-call-id': 'call-1',
            'x-gladia-key': 'secret-key',
            authorization: 'Bearer secret',
            cookie: 'session=abc',
            'content-type': 'application/json',
          },
        })
      )
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 1, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const err = await client.get(`${BASE}/fail`).then(
      () => {
        throw new Error('expected HttpError')
      },
      (e: unknown) => e as HttpError
    )

    expect(err).toBeInstanceOf(HttpError)
    expect(err.responseHeaders).toEqual({
      'x-aipi-call-id': 'call-1',
      'content-type': 'application/json',
    })
    expect(err.responseHeaders).not.toHaveProperty('x-gladia-key')
    expect(err.responseHeaders).not.toHaveProperty('authorization')
    expect(err.responseHeaders).not.toHaveProperty('cookie')
    expect(err.responseBody).toEqual({ message: 'boom', request_id: 'G-1' })

    const serialized = JSON.stringify(err)
    expect(serialized).not.toContain('secret-key')
    expect(serialized).not.toContain('Bearer secret')
    expect(serialized).not.toContain('session=abc')
    expect(serialized).not.toContain('boom')
    expect(Object.keys(err)).not.toContain('responseBody')
    expect(Object.keys(err)).not.toContain('responseHeaders')
  })

  it('retries exactly once with limit 2', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      if (calls < 2) {
        return Promise.resolve(
          new Response('', {
            status: 500,
            statusText: 'Internal Server Error',
          })
        )
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 2, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const res = await client.get(`${BASE}/test`)
    expect(res.ok).toBe(true)
    expect(calls).toBe(2) // Initial attempt + 1 retry
  })

  it('retries unlimited times with limit 0', async () => {
    let calls = 0
    mockFetch.mockImplementation(() => {
      calls += 1
      if (calls < 5) {
        return Promise.resolve(
          new Response('', {
            status: 500,
            statusText: 'Internal Server Error',
          })
        )
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    })

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 0, statusCodes: [[500, 599]], delay: () => 0 },
      timeout: 2_000,
    })

    const res = await client.get(`${BASE}/test`)
    expect(res.ok).toBe(true)
    expect(calls).toBe(5) // Initial attempt + 4 retries
  })

  it('applies queryParams from client options to all requests', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 5, statusCodes: [[0, 999]], delay: () => 0 },
      timeout: 10_000,
      queryParams: {
        apiKey: 'test-key',
        version: '1.0',
      },
    })

    const response = await client.get(`/query-test`)
    expect(response.ok).toBe(true)

    expect(mockFetch).toHaveBeenCalledWith(
      new URL(`${BASE}/query-test?apiKey=test-key&version=1.0`),
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('preserves existing query params in URL when adding default queryParams', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 5, statusCodes: [[0, 999]], delay: () => 0 },
      timeout: 10_000,
      queryParams: {
        defaultParam: 'default-value',
      },
    })

    const response = await client.get(`/query-preserve?existingParam=existing-value`)
    expect(response.ok).toBe(true)

    expect(mockFetch).toHaveBeenCalledWith(
      new URL(`${BASE}/query-preserve?existingParam=existing-value&defaultParam=default-value`),
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('preserves URL query params when they conflict with default queryParams', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    const client = new HttpClient({
      baseUrl: BASE,
      retry: { maxAttempts: 5, statusCodes: [], delay: () => 0 },
      timeout: 10_000,
      queryParams: {
        param: 'default-value',
      },
    })

    const response = await client.get(`${BASE}/query-priority?param=url-value`)
    expect(response.ok).toBe(true)

    expect(mockFetch).toHaveBeenCalledWith(
      new URL(`${BASE}/query-priority?param=url-value`),
      expect.objectContaining({ method: 'GET' })
    )
  })

  describe('with an api url path prefix', () => {
    const requestedUrl = async (
      baseUrl: string,
      url: string,
      queryParams?: Record<string, string>
    ) => {
      mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
      const client = new HttpClient({
        baseUrl,
        retry: { maxAttempts: 1, statusCodes: [], delay: () => 0 },
        timeout: 10_000,
        queryParams,
      })
      await client.get(url)
      return (mockFetch.mock.calls[0]![0] as URL).href
    }

    it.each(['http://localhost:8001/gladia', 'http://localhost:8001/gladia/'])(
      'keeps the prefix of %s',
      async (baseUrl) => {
        for (const path of [
          '/v2/live',
          '/v2/live/abc-123',
          '/v2/pre-recorded',
          '/v2/pre-recorded/abc-123/file',
          '/v2/upload',
        ]) {
          mockFetch.mockClear()
          expect(await requestedUrl(baseUrl, path)).toBe(`http://localhost:8001/gladia${path}`)
        }
      }
    )

    it.each(['https://api.gladia.io', 'https://api.gladia.io/'])(
      'leaves %s without path unchanged',
      async (baseUrl) => {
        expect(await requestedUrl(baseUrl, '/v2/live/abc-123')).toBe(
          'https://api.gladia.io/v2/live/abc-123'
        )
      }
    )

    it('merges the base and endpoint query strings', async () => {
      const url = new URL(
        await requestedUrl(
          'http://localhost:8001/gladia?tenant=acme',
          '/v2/pre-recorded?status=done&status=error',
          { version: '1' }
        )
      )
      expect(url.pathname).toBe('/gladia/v2/pre-recorded')
      expect(url.searchParams.get('tenant')).toBe('acme')
      expect(url.searchParams.getAll('status')).toEqual(['done', 'error'])
      expect(url.searchParams.get('version')).toBe('1')
    })

    it('keeps an absolute url as is', async () => {
      expect(
        await requestedUrl('http://localhost:8001/gladia', 'http://localhost:8001/other/v2/live')
      ).toBe('http://localhost:8001/other/v2/live')
    })
  })
})
