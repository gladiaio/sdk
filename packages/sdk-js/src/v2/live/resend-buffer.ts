/**
 * The audio a live session has not had acknowledged yet, kept to be sent again after a reconnect.
 *
 * Offsets count bytes in the session's audio stream as the server numbers them: the server
 * acknowledges `audio_chunk` messages with a `byte_range` in that numbering, and on a reconnect
 * it takes the resent audio as starting at the last offset it acknowledged.
 *
 * The audio is a list of the chunks as they were sent: appending is O(1), an acknowledgment drops
 * whole chunks and cuts at most one (a view, no copy). The buffer holds at most `maxBytes`: past
 * that the oldest audio is dropped, and it is lost if the connection drops before the server
 * acknowledges it.
 */
export class ResendBuffer {
  private chunks: Uint8Array[] = []
  /** Index of the oldest chunk still held: dropping from the front costs no array shift. */
  private head = 0
  private _byteLength = 0
  /** Stream offset of the oldest byte held. */
  private _startOffset = 0
  /** Highest offset the server acknowledged. Below `_startOffset` once unacknowledged audio was dropped. */
  private _ackedOffset = 0
  private _droppedBytes = 0
  private _lostBytes = 0

  /**
   * @param maxBytes the most audio held, in bytes; `Infinity` for no bound. Keep it a multiple of
   *   the audio frame (bytes per sample × channels) so what remains starts on a sample.
   */
  constructor(readonly maxBytes: number) {
    if (!(maxBytes >= 0)) {
      throw new RangeError(`maxBytes must be a number >= 0, got ${maxBytes}`)
    }
  }

  /** Bytes held, waiting for an acknowledgment. */
  get byteLength(): number {
    return this._byteLength
  }

  /** Stream offset of the oldest byte held. */
  get startOffset(): number {
    return this._startOffset
  }

  /** Highest stream offset the server acknowledged. */
  get ackedOffset(): number {
    return this._ackedOffset
  }

  /** Unacknowledged bytes dropped because the buffer was full, since it was created. */
  get droppedBytes(): number {
    return this._droppedBytes
  }

  /** Bytes the server will never get: dropped, then not acknowledged before a reconnect. */
  get lostBytes(): number {
    return this._lostBytes
  }

  /**
   * Append a chunk. The buffer keeps a reference to it: the caller must not change it afterwards.
   *
   * @returns how many unacknowledged bytes were dropped to stay within `maxBytes` (0 most often)
   */
  push(chunk: Uint8Array): number {
    if (!chunk.byteLength) return 0
    this.chunks.push(chunk)
    this._byteLength += chunk.byteLength
    if (this._byteLength <= this.maxBytes) return 0
    const dropped = this._byteLength - this.maxBytes
    this.dropFront(dropped)
    this._droppedBytes += dropped
    return dropped
  }

  /**
   * The server acknowledged the stream up to `byteEnd` (exclusive): forget that audio.
   * A stale acknowledgment (at or below one already seen) changes nothing.
   *
   * @returns how many bytes were released
   */
  acknowledge(byteEnd: number): number {
    if (byteEnd <= this._ackedOffset) return 0
    this._ackedOffset = byteEnd
    if (byteEnd <= this._startOffset) return 0 // that audio was already dropped (and was not lost)
    const released = Math.min(byteEnd - this._startOffset, this._byteLength)
    this.dropFront(released)
    // An acknowledgment past what is held moves the stream forward, as it always did
    this._startOffset = byteEnd
    return released
  }

  /**
   * Called when a connection opens, before resending: the server takes the resent audio as
   * starting at the last offset it acknowledged, so audio dropped since then never reaches it.
   * The buffer is renumbered from that offset, so the next acknowledgments match it.
   *
   * @returns how many bytes are lost (0 most often)
   */
  realignForResend(): number {
    const lost = this._startOffset - this._ackedOffset
    if (lost <= 0) return 0
    this._startOffset = this._ackedOffset
    this._lostBytes += lost
    return lost
  }

  /**
   * The audio held, oldest first, in frames of at most `maxFrameBytes`: small chunks are joined
   * (one copy per frame), a chunk larger than a frame is cut into views.
   */
  *frames(maxFrameBytes: number): Generator<Uint8Array> {
    let pending: Uint8Array[] = []
    let pendingBytes = 0
    const flush = (): Uint8Array => {
      const frame = pending.length === 1 ? pending[0] : new Uint8Array(pendingBytes)
      if (pending.length > 1) {
        let offset = 0
        for (const part of pending) {
          frame.set(part, offset)
          offset += part.byteLength
        }
      }
      pending = []
      pendingBytes = 0
      return frame
    }
    for (let i = this.head; i < this.chunks.length; i++) {
      let chunk = this.chunks[i]
      while (chunk.byteLength) {
        const take = Math.min(chunk.byteLength, maxFrameBytes - pendingBytes)
        pending.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take))
        pendingBytes += take
        chunk = chunk.subarray(take)
        if (pendingBytes === maxFrameBytes) yield flush()
      }
    }
    if (pendingBytes) yield flush()
  }

  /** Forget everything held (the session ended). */
  clear(): void {
    this._startOffset += this._byteLength
    this.chunks = []
    this.head = 0
    this._byteLength = 0
  }

  /** Drop `bytes` from the front: whole chunks, then a view on the rest of at most one. */
  private dropFront(bytes: number): void {
    let left = bytes
    while (left > 0 && this.head < this.chunks.length) {
      const chunk = this.chunks[this.head]
      if (chunk.byteLength <= left) {
        left -= chunk.byteLength
        this.chunks[this.head] = EMPTY // release the memory now
        this.head++
      } else {
        this.chunks[this.head] = chunk.subarray(left)
        left = 0
      }
    }
    const removed = bytes - left
    this._byteLength -= removed
    this._startOffset += removed
    // Compact once the dropped slots are the larger part, so the array stays proportional to what is held
    if (this.head > 32 && this.head * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.head)
      this.head = 0
    }
  }
}

const EMPTY = new Uint8Array(0)
