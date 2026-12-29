import { describe, expect, it } from 'vitest'
import { GladiaClient } from '../client.js'
import { assertValidJobId, buildJobUrl } from './job-id.js'

const VALID_ID = '45463597-20b7-4af7-b3b3-f5fb778203ab'

const INVALID_IDS: unknown[] = [
  '',
  'job-id',
  '..',
  '../upload',
  '../../v1/history',
  `${VALID_ID}/../../v2/upload`,
  `${VALID_ID}/file`,
  `${VALID_ID}?x=1`,
  `${VALID_ID}#x`,
  `${VALID_ID}%2F..`,
  ` ${VALID_ID}`,
  `${VALID_ID}\n`,
  '/etc/passwd',
  'https://attacker.example/x',
  '//attacker.example/x',
  undefined,
  null,
  123,
]

describe('assertValidJobId', () => {
  it.each([VALID_ID, VALID_ID.toUpperCase()])('accepts UUID %s', (id) => {
    expect(assertValidJobId(id)).toBe(id)
  })

  it.each(INVALID_IDS)('rejects %j', (id) => {
    expect(() => assertValidJobId(id)).toThrow(/Invalid job id/)
  })
})

describe('buildJobUrl', () => {
  it('builds job and file paths for a valid id', () => {
    expect(buildJobUrl('/v2/live', VALID_ID)).toBe(`/v2/live/${VALID_ID}`)
    expect(buildJobUrl('/v2/pre-recorded', VALID_ID, 'file')).toBe(
      `/v2/pre-recorded/${VALID_ID}/file`
    )
  })

  it.each(INVALID_IDS)('rejects %j', (id) => {
    expect(() => buildJobUrl('/v2/live', id as string)).toThrow(/Invalid job id/)
  })
})

describe('clients reject invalid job ids before sending a request', () => {
  const gladia = new GladiaClient({ apiKey: 'test', apiUrl: 'http://127.0.0.1:1' })

  it.each(['get', 'delete', 'getFile'] as const)('prerecorded.%s', async (method) => {
    await expect(gladia.preRecorded()[method]('../upload')).rejects.toThrow(/Invalid job id/)
  })

  it.each(['get', 'delete', 'getFile'] as const)('live.%s', async (method) => {
    await expect(gladia.liveV2()[method]('../upload')).rejects.toThrow(/Invalid job id/)
  })
})
