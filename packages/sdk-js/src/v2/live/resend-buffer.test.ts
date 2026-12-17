import { describe, expect, it } from 'vitest'
import { ResendBuffer } from './resend-buffer.js'

/** A chunk of `length` bytes counting up from `from` (mod 256), to check order and content. */
function bytes(from: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (from + i) % 256)
}

function held(buffer: ResendBuffer, maxFrameBytes = 1024): number[] {
  return [...buffer.frames(maxFrameBytes)].flatMap((frame) => Array.from(frame))
}

describe('ResendBuffer', () => {
  it('appends chunks without copying them and resends them in order', () => {
    const buffer = new ResendBuffer(Infinity)
    const a = bytes(0, 3)
    const b = bytes(3, 4)
    expect(buffer.push(a)).toBe(0)
    expect(buffer.push(b)).toBe(0)
    expect(buffer.push(new Uint8Array(0))).toBe(0)

    expect(buffer.byteLength).toBe(7)
    expect(buffer.startOffset).toBe(0)
    expect(held(buffer)).toEqual([0, 1, 2, 3, 4, 5, 6])
    // one frame per chunk would be as correct; a frame that fits one chunk is that chunk itself
    expect([...buffer.frames(3)][0]).toBe(a)
  })

  it('trims whole chunks and slices at most one on an acknowledgment', () => {
    const buffer = new ResendBuffer(Infinity)
    const chunks = [bytes(0, 4), bytes(4, 4), bytes(8, 4)]
    for (const chunk of chunks) buffer.push(chunk)

    expect(buffer.acknowledge(6)).toBe(6)
    expect(buffer.startOffset).toBe(6)
    expect(buffer.ackedOffset).toBe(6)
    expect(buffer.byteLength).toBe(6)
    const frames = [...buffer.frames(4)]
    expect(frames.map((frame) => Array.from(frame))).toEqual([
      [6, 7, 8, 9],
      [10, 11],
    ])
    // the cut chunk is a view on the original memory, not a copy
    const cut = [...buffer.frames(2)][0]
    expect(cut.buffer).toBe(chunks[1].buffer)
  })

  it('ignores stale acknowledgments and moves past an acknowledgment beyond what it holds', () => {
    const buffer = new ResendBuffer(Infinity)
    buffer.push(bytes(0, 6))

    buffer.acknowledge(4)
    expect(buffer.acknowledge(2)).toBe(0)
    expect(buffer.acknowledge(4)).toBe(0)
    expect(held(buffer)).toEqual([4, 5])

    expect(buffer.acknowledge(100)).toBe(2)
    expect(buffer.byteLength).toBe(0)
    expect(buffer.startOffset).toBe(100)
    buffer.push(bytes(6, 2))
    buffer.acknowledge(101)
    expect(held(buffer)).toEqual([7])
  })

  it('joins small chunks into frames and cuts large chunks, never above the frame size', () => {
    const buffer = new ResendBuffer(Infinity)
    buffer.push(bytes(0, 3))
    buffer.push(bytes(3, 3))
    buffer.push(bytes(6, 10))
    buffer.push(bytes(16, 1))

    const frames = [...buffer.frames(4)]
    expect(frames.map((frame) => frame.byteLength)).toEqual([4, 4, 4, 4, 1])
    expect(frames.flatMap((frame) => Array.from(frame))).toEqual(
      Array.from({ length: 17 }, (_, i) => i)
    )
  })

  it('drops the oldest audio past its bound and counts it', () => {
    const buffer = new ResendBuffer(10)
    expect(buffer.push(bytes(0, 4))).toBe(0)
    expect(buffer.push(bytes(4, 4))).toBe(0)
    expect(buffer.push(bytes(8, 4))).toBe(2)

    expect(buffer.byteLength).toBe(10)
    expect(buffer.startOffset).toBe(2)
    expect(buffer.ackedOffset).toBe(0)
    expect(buffer.droppedBytes).toBe(2)
    expect(held(buffer)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

    // a chunk larger than the bound keeps only its end
    expect(buffer.push(bytes(12, 15))).toBe(15)
    expect(held(buffer)).toEqual([17, 18, 19, 20, 21, 22, 23, 24, 25, 26])
    expect(buffer.droppedBytes).toBe(17)
    expect(buffer.lostBytes).toBe(0)
  })

  it('keeps nothing with a bound of 0', () => {
    const buffer = new ResendBuffer(0)
    expect(buffer.push(bytes(0, 5))).toBe(5)
    expect(buffer.byteLength).toBe(0)
    expect(buffer.startOffset).toBe(5)
  })

  it('stays bounded and cheap over a long stream without acknowledgments', () => {
    const chunk = 3200 // 100 ms at 16 kHz 16-bit mono
    const max = 60 * 32000
    const buffer = new ResendBuffer(max)
    for (let i = 0; i < 36000; i++) buffer.push(new Uint8Array(chunk)) // one hour
    expect(buffer.byteLength).toBe(max)
    expect(buffer.droppedBytes).toBe(36000 * chunk - max)
    expect(buffer.startOffset).toBe(36000 * chunk - max)
  })

  it('an acknowledgment of dropped audio clears the loss it would have caused', () => {
    const buffer = new ResendBuffer(8)
    buffer.push(bytes(0, 4))
    buffer.push(bytes(4, 4))
    buffer.push(bytes(8, 4)) // drops [0, 4)
    expect(buffer.acknowledge(3)).toBe(0) // within the dropped audio: nothing to release
    expect(buffer.ackedOffset).toBe(3)
    expect(buffer.acknowledge(6)).toBe(2)
    expect(buffer.realignForResend()).toBe(0)
    expect(held(buffer)).toEqual([6, 7, 8, 9, 10, 11])
  })

  it('on a resend after a loss, renumbers from the last acknowledgment', () => {
    const buffer = new ResendBuffer(8)
    buffer.push(bytes(0, 4))
    buffer.acknowledge(2)
    buffer.push(bytes(4, 4))
    buffer.push(bytes(8, 4)) // drops [2, 4): never acknowledged
    expect(buffer.startOffset).toBe(4)

    expect(buffer.realignForResend()).toBe(2)
    expect(buffer.lostBytes).toBe(2)
    // the server numbers the resent audio from its last acknowledgment, 2
    expect(buffer.startOffset).toBe(2)
    expect(held(buffer)).toEqual([4, 5, 6, 7, 8, 9, 10, 11])
    // so its next acknowledgment, in its numbering, releases the right bytes
    buffer.acknowledge(5)
    expect(held(buffer)).toEqual([7, 8, 9, 10, 11])
    expect(buffer.realignForResend()).toBe(0)
  })

  it('forgets everything on clear', () => {
    const buffer = new ResendBuffer(Infinity)
    buffer.push(bytes(0, 4))
    buffer.clear()
    expect(buffer.byteLength).toBe(0)
    expect(held(buffer)).toEqual([])
  })

  it.each([-1, Number.NaN])('refuses a bound of %s', (max) => {
    expect(() => new ResendBuffer(max)).toThrow(RangeError)
  })
})
