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

### Node.js (ESM)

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

### Browser

> [!WARNING]
> Never put your API key in a web page or in any code your users receive. Anyone can read it there, then use your
> account and download your transcriptions. Keep it on your server.

**Live transcription**: create the session on your server, and send only its `id` and `url` to the browser. The URL gives
access to that one session, so return it only to the user it was created for.

```javascript
// On your server, in a route that checks who the user is
const response = await fetch('https://api.gladia.io/v2/live', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-gladia-key': process.env.GLADIA_API_KEY },
  body: JSON.stringify({ encoding: 'wav/pcm', sample_rate: 16000 }),
})
const { id, url } = await response.json()
```

```javascript
// In the browser. `/api/live-session` is the route above
import { GladiaClient } from '@gladiaio/sdk'

const { id, url } = await (await fetch('/api/live-session', { method: 'POST' })).json()

const gladiaClient = new GladiaClient({ apiUrl: window.location.origin })
const liveSession = gladiaClient.liveV2().connectSession({ id, url })
```

**Everything else**: set **`apiUrl`** to a proxy you control, and leave **`apiKey`** out. The proxy checks who the user is,
forwards only the routes you need to `https://api.gladia.io`, and adds the `x-gladia-key` header.

```html
<script src="https://unpkg.com/@gladiaio/sdk"></script>

<script>
  const gladiaClient = new Gladia.GladiaClient({
    apiUrl: 'https://gladia-proxy.example.com',
  })
</script>
```

## Pre-recorded transcription

**`transcribe()`** accepts an **`http(s)` URL**, **`File`**, or **`Blob`**. It uploads when needed, then polls until the job completes. To transcribe a local file (Node), upload it first with **`uploadFile()`**.

```typescript
import { GladiaClient } from '@gladiaio/sdk'
import 'dotenv/config'

const gladiaClient = new GladiaClient()
const preRecorded = gladiaClient.preRecorded()

const { audio_url } = await preRecorded.uploadFile('../data/online-meeting-example.mp4')
const result = await preRecorded.transcribe(audio_url, {
  language_config: { languages: ['en'] },
})

console.log(result.result?.transcription?.full_transcript ?? '')
```

> [!WARNING]
> `uploadFile()` reads the path it is given: never pass it a value that comes from your users. Passing a path to
> `transcribe()` still works but is deprecated, since a URL received from a user could then be a path on your server. It
> will be removed in the next major version.

See all [supported languages here](https://docs.gladia.io/chapters/language/supported-languages) !

Pass the **options** argument to enable features from **[Audio intelligence](https://docs.gladia.io/chapters/pre-recorded-stt/audio-intelligence)** such as diarization, translation, PII redaction, and much more.

### Async pre-recorded

If your runtime has no top-level `await`, wrap calls in an **`async`** function:

```typescript
async function main() {
  const gladiaClient = new GladiaClient()
  const result = await gladiaClient.preRecorded().transcribe('https://example.com/audio.mp3')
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

liveSession.sendAudio(/* <audio_chunk> */)
liveSession.stopRecording()
```

Options the SDK does not type yet are sent as they are: pass them with a cast.

### Reconnects and the resume key

The WebSocket URL of a live session is enough to reconnect to it. So that someone else holding this URL cannot take
the session over, the SDK asks the server for a secret resume key and presents it when it reconnects, with nothing to
do on your side. The key stays in memory: it is never in a URL, a log, an error or a `message` event.
A server that does not support resume keys works as before, without this protection. Close code `4401` (a missing or
wrong key, among others) always ends the session, whatever the WebSocket retry options.

A session opens at most 10 connections, the first one included. Change it with **`wsRetry.maxConnections`** (`Infinity`
for no limit); `0` or `1` turns reconnections off.

### Trusted WebSocket hosts

The SDK only connects to the host of your `apiUrl` and to `gladia.io` and its subdomains, over TLS. If your deployment
serves its WebSockets from another host, list it in **`wsTrustedHosts`**:

```javascript
const gladiaClient = new GladiaClient({
  apiUrl: 'https://gladia.example.com',
  wsTrustedHosts: ['gladia-ws.example.com'],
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
```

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
