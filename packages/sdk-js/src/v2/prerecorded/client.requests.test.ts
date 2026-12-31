import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GladiaClient } from '../../client.js'

const JOB_ID = '00000000-0000-4000-8000-000000000000'

describe('PreRecordedV2Client requests', () => {
  let server: http.Server
  let dir: string
  let failures: number
  let requests: { url: string; key: unknown; body: string }[]
  let client: ReturnType<GladiaClient['preRecorded']>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gladia-sdk-'))
    failures = 0
    requests = []
    server = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push({ url: req.url ?? '', key: req.headers['idempotency-key'], body })
      if (failures-- > 0) {
        res.writeHead(503).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: JOB_ID, status: 'done', audio_url: 'https://a.gladia.io/f' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    client = new GladiaClient({
      apiKey: 'key',
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      // A custom list replaces the default one
      httpRetry: { maxAttempts: 3, statusCodes: [503], delay: () => 0 },
    }).preRecorded()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true })
    await new Promise((resolve) => server.close(resolve))
  })

  it('sends one idempotency key per job, the same on every retry', async () => {
    failures = 2
    await client.create({ audio_url: 'https://example.com/a.wav' })
    await client.createUntyped({ audio_url: 'https://example.com/a.wav' })

    const keys = requests.map(({ key }) => key)
    expect(keys).toHaveLength(4)
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(new Set(keys.slice(0, 3)).size).toBe(1)
    expect(keys[3]).not.toBe(keys[0])
  })

  it('uploads a file from its path, again in full on a retry', async () => {
    const path = join(dir, 'audio.wav')
    writeFileSync(path, 'audio-bytes')
    failures = 1

    await client.uploadFile(path)
    expect(requests).toHaveLength(2)
    for (const { body } of requests) {
      expect(body).toContain('filename="audio.wav"')
      expect(body).toContain('audio-bytes')
    }
  })

  it('refuses to upload anything else than a regular file', async () => {
    await expect(client.uploadFile(dir)).rejects.toThrow(/not a regular file/)
    await expect(client.uploadFile(join(dir, 'missing'))).rejects.toThrow(/ENOENT/)
    expect(requests).toHaveLength(0)
  })

  it('warns once that a path given to transcribe is deprecated, not for a url', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await client.transcribe('https://example.com/a.wav')
    expect(warn).not.toHaveBeenCalled()

    const path = join(dir, 'audio.wav')
    writeFileSync(path, 'audio-bytes')
    await client.transcribe(path)
    await client.transcribeUntyped(path)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('deprecated'))
  })
})
