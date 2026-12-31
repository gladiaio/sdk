import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { HttpClient, TimeoutError, type HttpClientOptions } from './httpClient.js'

type Handler = (
  req: http.IncomingMessage & { body: string },
  res: http.ServerResponse,
  count: number
) => void

describe('HttpClient against a real server', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  async function serve(handler: Handler) {
    const requests: { method: string; headers: http.IncomingHttpHeaders; body: string }[] = []
    const server = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push({ method: req.method ?? '', headers: req.headers, body })
      handler(Object.assign(req, { body }), res, requests.length)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
  }

  const newClient = (baseUrl: string, options: Partial<HttpClientOptions> = {}) =>
    new HttpClient({
      baseUrl,
      headers: { 'x-gladia-key': 'secret', 'x-proxy-token': 'secret-too' },
      retry: { maxAttempts: 3, statusCodes: [429, [500, 599]], delay: () => 0 },
      timeout: 2_000,
      ...options,
    })

  describe('redirects', () => {
    it.each([307, 308])('never sends a body to another origin on a %i', async (status) => {
      const sink = await serve((_req, res) => res.end('{}'))
      const api = await serve((_req, res) => res.writeHead(status, { location: sink.url }).end())

      await expect(newClient(api.url).post('/v2/upload', { body: 'audio' })).rejects.toThrow(
        /Refusing to send the body/
      )
      expect(sink.requests).toHaveLength(0)
      expect(api.requests).toHaveLength(1) // not retried
    })

    it('still follows a 307 on the same origin with its body', async () => {
      const api = await serve((req, res) =>
        req.url === '/moved' ? res.end('done') : res.writeHead(307, { location: '/moved' }).end()
      )
      await newClient(api.url).post('/v2/upload', { body: 'audio' })
      expect(api.requests.map(({ body }) => body)).toEqual(['audio', 'audio'])
      expect(api.requests[1]?.headers['x-gladia-key']).toBe('secret')
    })

    it('drops every custom header on another origin', async () => {
      const sink = await serve((_req, res) => res.end('file'))
      const api = await serve((_req, res) => res.writeHead(302, { location: sink.url }).end())

      await newClient(api.url).get('/file')
      expect(sink.requests).toHaveLength(1)
      expect(JSON.stringify(sink.requests[0]?.headers)).not.toContain('secret')
    })
  })

  describe('timeout while reading the body', () => {
    const stalled: Handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"id":')
    }
    it.each([false, true])(
      'times out and does not retry (rawResponse: %s)',
      async (rawResponse) => {
        const api = await serve(stalled)
        await expect(
          newClient(api.url, { timeout: 100 }).post('/v2/live', { rawResponse })
        ).rejects.toBeInstanceOf(TimeoutError)
        expect(api.requests).toHaveLength(1)
      }
    )

    it('also applies to error bodies', async () => {
      const api = await serve((_req, res) => {
        res.writeHead(500)
        res.write('partial')
      })
      await expect(newClient(api.url, { timeout: 100 }).get('/')).rejects.toBeInstanceOf(
        TimeoutError
      )
      expect(api.requests).toHaveLength(1)
    })

    it('can be aborted by the user', async () => {
      const api = await serve(stalled)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 50)
      await expect(newClient(api.url).get('/', { signal: controller.signal })).rejects.toThrow(
        /aborted by the provided AbortSignal/
      )
    })
  })

  describe('a success is never sent again', () => {
    it('with malformed JSON', async () => {
      const api = await serve((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":')
      })
      await expect(newClient(api.url).post('/v2/pre-recorded')).rejects.toThrow(
        /Invalid response body/
      )
      expect(api.requests).toHaveLength(1)
    })

    it('with a truncated body', async () => {
      const api = await serve((_req, res) => {
        res.writeHead(201, { 'content-type': 'application/json', 'content-length': '100' })
        res.write('{"id":', () => res.destroy())
      })
      await expect(newClient(api.url).post('/v2/pre-recorded')).rejects.toThrow(
        /Invalid response body/
      )
      expect(api.requests).toHaveLength(1)
    })
  })

  describe('Retry-After', () => {
    const limitedOnce =
      (retryAfter: () => string): Handler =>
      (_req, res, count) => {
        if (count === 1) res.writeHead(429, { 'retry-after': retryAfter() }).end()
        else res.end('ok')
      }
    const elapsed = async (run: () => Promise<unknown>) => {
      const start = performance.now()
      await run()
      return performance.now() - start
    }

    it('is honoured in seconds', async () => {
      const api = await serve(limitedOnce(() => '1'))
      expect(await elapsed(() => newClient(api.url).get('/'))).toBeGreaterThanOrEqual(950)
      expect(api.requests).toHaveLength(2)
    })

    it('is honoured as a date', async () => {
      const api = await serve(limitedOnce(() => new Date(Date.now() + 2_000).toUTCString()))
      // HTTP dates have no milliseconds: 1 to 2 seconds
      expect(await elapsed(() => newClient(api.url).get('/'))).toBeGreaterThanOrEqual(900)
    })

    it('is capped by the timeout', async () => {
      const api = await serve(limitedOnce(() => '3600'))
      const client = newClient(api.url, { timeout: 200 })
      const duration = await elapsed(() => client.get('/'))
      expect(duration).toBeGreaterThanOrEqual(190)
      expect(duration).toBeLessThan(2_000)
    })

    it('does not delay an abort', async () => {
      const api = await serve(limitedOnce(() => '2'))
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 50)
      const duration = await elapsed(() =>
        expect(newClient(api.url).get('/', { signal: controller.signal })).rejects.toThrow(
          /aborted/
        )
      )
      expect(duration).toBeLessThan(1_000)
      expect(api.requests).toHaveLength(1)
    })
  })
})
