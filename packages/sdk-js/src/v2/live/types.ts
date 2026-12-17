import type { LiveV2MessagesConfig } from './generated-types.js'

export type LiveV2SessionStatus =
  | 'starting'
  | 'started'
  | 'connecting'
  | 'connected'
  | 'ending'
  | 'ended'

export interface LiveV2ConnectSessionOptions {
  id: string
  url: string
  created_at?: string
  messages_config?: LiveV2MessagesConfig
}

/**
 * Options of a live session that stay in the SDK (never sent to the API): the second argument of
 * `startSession` and `connectSession`.
 */
export interface LiveV2SessionOptions {
  /**
   * The most unacknowledged audio the session keeps to send again after a reconnect, in seconds
   * of audio at the session's `encoding`, `bit_depth`, `sample_rate` and `channels` (the API's
   * defaults, 16-bit PCM at 16 kHz mono, for what is not given: always the case with
   * `connectSession`). Past it the oldest audio is dropped (`audio_buffer_full`), and lost if the
   * connection drops before the server acknowledges it (`audio_lost`).
   * Default: no bound (`Infinity`), every unacknowledged byte is kept, as in earlier versions. Set
   * one (60 s is a good start) when acknowledgments may stop or stay late for long, so memory stays
   * bounded (16 kHz 16-bit mono is 32 kB per second).
   */
  maxResendSeconds?: number
  /**
   * The same bound in bytes; wins over `maxResendSeconds`. Keep it a multiple of the audio frame
   * (bytes per sample × channels). Default: no bound.
   */
  maxResendBytes?: number
}

/**
 * `audio_buffer_full`: the resend buffer reached its bound and drops its oldest unacknowledged
 * audio. Nothing is lost while the connection holds (the server got that audio); a drop before the
 * server acknowledges it would lose it. Emitted when the dropping starts, then again only after an
 * acknowledgment brought the buffer back under its bound. A buffer that stays full means
 * acknowledgments stopped arriving.
 */
export interface LiveV2AudioBufferFullEvent {
  /** The bound, in bytes. */
  maxBytes: number
  /** Unacknowledged bytes dropped since the session started, this one included. */
  droppedBytes: number
}

/**
 * `audio_lost`: a connection opened (a reconnect, or the first connection after audio sent while
 * starting overflowed the buffer) and some unacknowledged audio had been dropped from the resend
 * buffer: the server never gets it. The session's audio is shorter by `bytes`, cut at `offset`.
 */
export interface LiveV2AudioLostEvent {
  /** Bytes lost in this reconnect. */
  bytes: number
  /** Stream offset (bytes, as the server counts them) where the audio is missing. */
  offset: number
  /** Bytes lost since the session started, these included. */
  totalBytes: number
}

/**
 * Gladia Enterprise only: which event closes a final transcript.
 * - `end_of_turn`: the end of the speaker's turn; a pause inside a turn does not cut (voice agents).
 * - `sentence_or_end_of_turn`: the first of the end of a sentence or the end of the turn.
 * - `sentence`: a pause read as the end of a sentence; a number or an address being dictated is
 *   still held (meeting recorders, subtitles).
 * - `endpointing`: the `endpointing` silence or `maximum_duration_without_endpointing`, nothing
 *   else (the behaviour of Gladia's cloud API).
 */
export type LiveV2EnterpriseFinals =
  | 'end_of_turn'
  | 'sentence_or_end_of_turn'
  | 'sentence'
  | 'endpointing'

/**
 * Init options only the Gladia Enterprise API knows (`apiUrl` of your deployment). Gladia's cloud
 * API refuses them.
 */
export interface LiveV2EnterpriseInitOptions {
  /** Which event closes a final transcript. Omitted: the engine's default. */
  finals?: LiveV2EnterpriseFinals
}
