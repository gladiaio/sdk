/**
 * The resume key of a live session: a secret the gateway gives each connection, so that the
 * session's URL alone no longer lets someone else take the session over.
 *
 * - the first connection offers the bare `gladia-resume` WebSocket subprotocol;
 * - the gateway answers with a `resume_key` message, a new key on every connection;
 * - a reconnect offers `gladia-resume.<key>`, with the latest key received.
 *
 * The key stays in memory, here only: `resume_key` messages are never passed on.
 */

const RESUME_SUBPROTOCOL = 'gladia-resume'
const RESUME_KEY_MESSAGE = 'resume_key'

/** What a subprotocol may contain (an RFC 7230 token): any other makes `new WebSocket` throw. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** How the gateway closes a connection it refuses, among others for a missing or wrong key. */
export const WS_CLOSE_UNAUTHORIZED = 4401

export class ResumeKeyHolder {
  // True private field: the key must not show up when the session is logged or serialized.
  #key: string | null = null
  #unsupported = false

  get hasKey(): boolean {
    return this.#key !== null
  }

  /** The subprotocol to offer on the next connection, if any. */
  subprotocol(): string | undefined {
    if (this.#key !== null) return `${RESUME_SUBPROTOCOL}.${this.#key}`
    return this.#unsupported ? undefined : RESUME_SUBPROTOCOL
  }

  /** The server only accepts connections without the subprotocol: stop offering it. */
  markUnsupported(): void {
    this.#unsupported = true
  }

  clear(): void {
    this.#key = null
  }

  /**
   * Keep the key of a `resume_key` message.
   * @returns whether `data` is such a message, which must then go no further
   */
  capture(data: unknown): boolean {
    const text = typeof data === 'string' ? data : String(data)
    // Cheap check first: every message goes through here
    if (!text.includes(RESUME_KEY_MESSAGE)) return false

    let message: { type?: unknown; data?: { key?: unknown } | null } | null
    try {
      message = JSON.parse(text)
    } catch {
      // Malformed: reporting it would quote its content, so the key with it
      return text.includes(`"${RESUME_KEY_MESSAGE}"`)
    }
    if (message?.type !== RESUME_KEY_MESSAGE) return false

    const key = message.data?.key
    // An unusable key is ignored: the previous one still opens the session
    if (typeof key === 'string' && TOKEN.test(key)) this.#key = key
    return true
  }
}
