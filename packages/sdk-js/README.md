# Gladia JavaScript SDK

A TypeScript/JavaScript SDK for the [Gladia](https://www.gladia.io/) API.

## Requirements

For non-browser environment, you need either **Node.js 20+** or **Bun** .

## Installation

```bash
npm install @gladiaio/sdk
```

If you are using Node.js < 22, you also need to install the `ws` package:

```bash
npm install ws
```

## Usage

Import **`GladiaClient`** and create an instance.

Provide an API key with **`apiKey`** or the **`GLADIA_API_KEY`** environment variable. [Get your API key here](https://docs.gladia.io/chapters/introduction/getting-started) in under a minute.

You can also set **`GLADIA_API_URL`**. For live sessions, **`GLADIA_REGION`** (`eu-west` / `us-west`) is passed only on session creation (`POST /v2/live`).

### Node.js / Browser (ESM)

```typescript
import { GladiaClient } from '@gladiaio/sdk'

const gladiaClient = new GladiaClient({
  apiKey: 'your-api-key',
})
```

### Node.js (CommonJS)

```javascript
const { GladiaClient } = require('@gladiaio/sdk')

const gladiaClient = new GladiaClient({
  apiKey: 'your-api-key',
})
```

### Browser (script tag)

```html
<script src="https://unpkg.com/@gladiaio/sdk"></script>

<script>
  const gladiaClient = new Gladia.GladiaClient({
    apiKey: 'your-api-key',
  })
</script>
```

## Pre-recorded transcription

**`transcribe()`** accepts a file path (Node), **`http(s)` URL**, **`File`**, or **`Blob`**. It uploads when needed, then polls until the job completes.

```typescript
import { GladiaClient } from '@gladiaio/sdk'
import 'dotenv/config'

const gladiaClient = new GladiaClient()
const audioPath = '../data/online-meeting-example.mp4'

const result = await gladiaClient.preRecorded().transcribe(audioPath, {
  language_config: { languages: ['en'] },
})

console.log(result.result?.transcription?.full_transcript ?? '')
```

See all [supported languages here](https://docs.gladia.io/chapters/language/supported-languages) !

Pass the **options** argument to enable features from **[Audio intelligence](https://docs.gladia.io/chapters/pre-recorded-stt/audio-intelligence)** such as diarization, translation, PII redaction, and much more.

### Async pre-recorded

If your runtime has no top-level `await`, wrap calls in an **`async`** function:

```typescript
async function main() {
  const gladiaClient = new GladiaClient()
  const result = await gladiaClient.preRecorded().transcribe('./audio.mp3')
  console.log(result.result?.transcription?.full_transcript ?? '')
}

main().catch(console.error)
```

## Live transcription

```javascript
const liveSession = gladiaClient.liveV2().startSession({
  model: 'solaria-1',
  encoding: 'wav/pcm',
  sample_rate: 16000,
  bit_depth: 16,
  channels: 1,
  language_config: {
    languages: ['en'],
  },
  messages_config: {
    receive_partial_transcripts: true,
  },
})

liveSession.on('message', (message) => {
  if (message.type === 'transcript') {
    console.log(`${message.data.is_final ? 'F' : 'P'} | ${message.data.utterance.text.trim()}`)
  }
})

liveSession.once('started', () => {
  console.log(`Session ${liveSession.sessionId} started`)
})

liveSession.on('error', (err) => {
  console.error('An error occurred during live session:', err)
})

liveSession.once('ended', () => {
  console.log(`Session ${liveSession.sessionId} ended`)
})
```

Options the SDK does not type yet are sent as they are: pass them with a cast.

### Reconnects and the resend buffer

When the connection drops, the session reconnects and sends again the audio the server had not acknowledged yet,
so a short drop loses nothing. By default it keeps all of that audio. If acknowledgments can stop or stay late for
long, bound it with the second argument of `startSession` or `connectSession`, in seconds of audio (at the
session's encoding, bit depth, sample rate and channels) or in bytes. Past the bound the oldest audio is dropped,
and lost if the connection drops before the server acknowledges it: both are reported.

```javascript
const liveSession = gladiaClient.liveV2().startSession(
  { encoding: 'wav/pcm', sample_rate: 16000 },
  { maxResendSeconds: 60 } // or maxResendBytes; default: no bound
)

liveSession.on('audio_buffer_full', ({ maxBytes, droppedBytes }) => {
  // acknowledgments are late or stopped: a drop now would lose audio
})

liveSession.on('audio_lost', ({ bytes, offset, totalBytes }) => {
  // a reconnect could not resend `bytes` bytes: the server's audio is cut at `offset`
})
```

### Gladia Enterprise options

Options only the Gladia Enterprise API knows (the `apiUrl` of your deployment) are typed on
`LiveV2EnterpriseInitOptions`, accepted by `startSession` next to the usual ones. The same code runs against
Gladia's cloud API: towards `api.gladia.io` the SDK drops these fields before `POST /v2/live` (the cloud API
would refuse them) and warns once per field.

```javascript
const liveSession = gladiaClient.liveV2().startSession({
  encoding: 'wav/pcm',
  sample_rate: 16000,
  finals: 'sentence', // which event closes a final: a sentence, not the whole turn
})
```

| field    | values                                                                      |                                                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `finals` | `'end_of_turn'`, `'sentence_or_end_of_turn'`, `'sentence'`, `'endpointing'` | which event closes a final transcript: the speaker's turn (voice agents), a sentence (meeting recorders, subtitles), or the `endpointing` silence alone (the cloud API's behaviour) |

liveSession.sendAudio(/_ <audio_chunk> _/)
liveSession.stopRecording()

````

See all the [supported languages here](https://docs.gladia.io/chapters/language/supported-languages) !

Pass the **options** argument to enable features from **[Audio intelligence](https://docs.gladia.io/chapters/live-stt/audio-intelligence)** such as diarization, translation, PII redaction, and much more.

### Waiting for the session to finish

To **`await`** shutdown after **`stopRecording()`**, wait on the **`ended`** event:

```typescript
import { GladiaClient } from '@gladiaio/sdk'

async function runLive() {
  const gladiaClient = new GladiaClient({ apiKey: 'your-api-key' })
  const liveSession = gladiaClient.liveV2().startSession({
    language_config: { languages: ['en'] },
  })

  const ended = new Promise<void>((resolve) => {
    liveSession.once('ended', () => resolve())
  })

  liveSession.stopRecording()
  await ended
}

runLive().catch(console.error)
````

When you need the session id as soon as the backend has created the session:

```typescript
const sessionId = await liveSession.getSessionId()
```

## Documentation

- [Pre-recorded quickstart](https://docs.gladia.io/chapters/pre-recorded-stt/quickstart)
- [Live quickstart](https://docs.gladia.io/chapters/live-stt/quickstart)
- [Full documentation](https://docs.gladia.io)
- [Pricing](https://www.gladia.io/pricing)

## License

MIT
