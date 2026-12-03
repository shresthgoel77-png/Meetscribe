<h1>
  <img src="assets/icons/Newicon.png" alt="MeetScribe logo" width="96" align="absmiddle" />
  MeetScribe
</h1>

**AI-powered meeting recording, transcription, and structured notes for the desktop.**

MeetScribe is an open-source Electron and React app for recording system audio and microphones, transcribing meetings, and generating summaries, decisions, and action items. It includes a local library, Notion publishing, Google Calendar, and Markdown/PDF exports.

## Contents

- [Capabilities](#capabilities)
- [Meeting Recall](#meeting-recall)
- [Platform support](#platform-support)
- [Architecture](#architecture)
- [System audio and microphone capture](#system-audio-and-microphone-capture)
- [AI providers and model configuration](#ai-providers-and-model-configuration)
- [Developer setup](#developer-setup)
- [Integrations](#integrations)
- [Development commands and validation](#development-commands-and-validation)
- [Build and packaging](#build-and-packaging)
- [Local data and credentials](#local-data-and-credentials)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [Further documentation](#further-documentation)
- [License](#license)

## Capabilities

| Area | What MeetScribe provides |
| --- | --- |
| Recording | System audio and microphone capture, live input meters, and local audio playback with a waveform. |
| Transcription | Google Cloud Speech-to-Text, Sarvam AI, AssemblyAI, and Groq Whisper, with timestamped segments and speaker labels where supported. |
| Meeting notes | Google Gemini, Groq, or Anthropic Claude; structured JSON or Markdown output; editable system prompts; an optional fallback provider and model. |
| Meeting library | Local session history, search, filters, transcript review, and editable notes. |
| Meeting Recall | Ask text or voice questions about saved meetings, with cited source passages, follow-up questions, and optional spoken answers. |
| Existing material | Import audio or video for processing, or paste a transcript to generate notes without recording. |
| Desktop assistance | Windows meeting detection, a floating recording overlay, and tray controls. |
| Integrations | Optional Notion publishing, upcoming Google Calendar meetings, and a Chromium browser extension for Google Meet and Zoom. |
| Sharing | Copy notes as Markdown or export a PDF, optionally including the transcript. |

Transcription and notes run after recording/import; meters show capture feedback. Cloud processing requires provider credentials.

## Meeting Recall

Ask questions such as “What did we decide about the launch?” or “Which actions came from the latest meetings?” Recall searches completed saved meetings, including imported media and pasted transcripts, and answers from selected notes and transcript passages. Source cards show meeting titles, dates, and supporting excerpts; open a source to review the saved meeting. Partial answers and conflicting evidence are identified; unsupported claims are withheld.

1. Open **Settings > Meeting Recall** and select an answering provider/model. Recall defaults to Groq `openai/gpt-oss-120b` and uses credentials from the existing provider settings. Its model selection is separate from meeting note generation. Test the connection and save.
2. Open Recall with **Command+Shift+Space** on macOS or **Ctrl+Shift+Space** on Windows, or use the recording overlay's **Open Meeting Recall** button. Customize or disable the shortcut in Settings.
3. In **Text** mode, type a question and press Enter. Ask follow-ups as needed; each turn retrieves fresh evidence. Conversation history stays in memory and clears when the Recall window is destroyed.
4. For **Voice**, add a Gnani API key in Recall settings. Prisma v3.0 recognizes questions with Hindi/Indian English hints; Timbre provides spoken answers. Test speech, choose a compatible voice/language, and save. Press **Start** explicitly, then stop to submit; capture ends automatically after 25 seconds. Mute skips spoken replies.

Recall reads saved meetings without modifying them. Questions and selected evidence go to the answering LLM; voice audio and synthesized text go to Gnani. System loopback can capture spoken replies even through headphones: mute or stop Recall playback while recording. Meeting recording continues independently.

## Platform support

| Platform | Support and requirements |
| --- | --- |
| Windows x64 | NSIS installer and unpacked build targets. Primary system audio capture uses WASAPI loopback through Electron; direct FFmpeg capture is available as a fallback. Native meeting detection is Windows-only. |
| macOS Apple Silicon and Intel | Beta support on macOS 14.2 or later. System audio capture uses Electron's Core Audio tap integration. Microphone and Screen & System Audio Recording permissions are required for full capture. DMG and ZIP targets are configured for both architectures. |
| Linux | No packaged build target or documented system audio capture path is configured. |

macOS builds use ad-hoc signing without notarization. Opening the app or recording after updates may require renewed approval. Updates require downloading a new release.

## Architecture

Electron’s main process handles OS access, storage, processing, and cloud providers. The renderer handles the interface and primary capture.

```mermaid
flowchart TD
    System[System audio loopback] --> Capture[Renderer capture and Web Audio mixing]
    Mic[Microphone] --> Capture
    Capture --> WebM[WebM chunks over preload IPC]
    WebM --> Main[Electron main process]
    Main --> WAV[FFmpeg conversion to WAV]
    WAV --> STT[Selected speech-to-text provider]
    STT --> Transcript[Timestamped transcript]
    Transcript --> LLM[Selected note-generation provider]
    LLM --> Notes[Structured notes or Markdown]
    Transcript --> DB[Local SQLite session library]
    Notes --> DB
    Notes --> Output[Markdown, PDF, or optional Notion publishing]
    Extension[Optional browser extension] <--> Bridge[Local HTTP and WebSocket bridge]
    Bridge <--> Main
```

### Process and service responsibilities

| Component | Responsibility |
| --- | --- |
| Electron main process | `electron/main.js`: windows, tray, recording, IPC, processing, integrations. |
| Preload bridge | `electron/preload.js`: isolated `window.meetscribe` API; renderer Node.js integration is disabled. |
| React renderer | `renderer/app.jsx` and `renderer/components/`: meeting views, settings, capture controls; Vite builds main/overlay entries. |
| Audio services | `electron/audio/`: FFmpeg lookup/conversion, Windows fallback, waveforms, macOS strategies. |
| Provider registry | `electron/providers/`: transcription and language-model descriptors, credentials, models, capabilities, connection tests. |
| Processing services | `electron/services/transcription.js`: audio validation/dispatch. `electron/services/notes.js`: prompts, generation, parsing, fallback. |
| Persistence | `electron/db/sessions.js`: SQLite through `sql.js`. `electron/utils/config.js`: settings/credentials through `electron-store`. |
| Detection and overlays | `electron/detection/`: Windows microphone/window detection, independent of extension. `electron/overlay/`: floating window. |
| Optional integrations | `electron/services/`: Notion, Calendar, PDF, updates. `electron/websocket-server.js`: extension bridge. |

### Processing lifecycle

1. Start a recording, import a media file, or paste a transcript.
2. For recorded or imported media, create a 16 kHz, mono, 16-bit PCM WAV file using FFmpeg.
3. Check the recording for silence, then send it to the selected speech-to-text provider. Each adapter handles its own upload, chunking, polling, and transcript normalization.
4. Pass the resulting transcript to the selected language model with the configured output mode and system prompt. Pasted transcripts enter the pipeline at this stage.
5. Save the transcript and notes in the local session library. Notes can then be reviewed, edited, exported, or published to Notion when configured.

Speech-to-text adapters return `{ speaker, text, startTime, endTime }` segments; language-model responses are parsed into structured notes or Markdown.

### Repository layout

```text
electron/
  main.js                 Application lifecycle and IPC orchestration
  preload.js              Renderer-facing desktop API
  audio/                  Capture, mixing, conversion, and FFmpeg lookup
  db/                     Local session persistence
  detection/              Windows meeting detection
  overlay/                Native floating window
  providers/              Speech-to-text and language-model adapters
  services/               Processing, integrations, exports, and updates
  utils/                  Configuration and logging
renderer/
  components/             Meeting views, settings, and shared interface elements
  lib/                    State, search, formatting, and audio helpers
  styles/                 Application and overlay styles
extension/                Chromium extension source
assets/                   Icons, packaging resources, and local FFmpeg binaries
scripts/                  Asset generation, binary downloads, and packaging helpers
tests/                    Vitest tests
docs/                     Detailed architecture and integration guides
```

## System audio and microphone capture

Loopback records computer playback, including remote participants; the microphone captures local speech. MeetScribe mixes both inputs.

Loopback includes unrelated application sounds. Use headphones to reduce echo and test before important meetings.

### Primary capture pipeline

The renderer requests loopback with `navigator.mediaDevices.getDisplayMedia()` and microphone input with `getUserMedia()`. Electron supplies loopback audio; the video track is stopped immediately.

An `AudioContext` mixes inputs into a `MediaStreamDestination`. `MediaRecorder` sends WebM/Opus chunks through preload IPC to a local file about once per second. FFmpeg converts the completed recording to WAV.

Separate meters monitor each input. Missing sources may leave system-only or microphone-only recordings, with a macOS warning for missing system audio. The timer alone does not confirm sound.

### Windows: WASAPI loopback

Windows uses Chromium’s **WASAPI** loopback through Electron to capture the default output, including headphones, without Stereo Mix or virtual cables.

If renderer capture cannot start, MeetScribe attempts direct FFmpeg recording:

1. Use the configured system audio and microphone devices, preferring WASAPI loopback for system audio.
2. If FFmpeg reports an unsupported loopback option, attempt a detected DirectShow loopback source such as Stereo Mix or a virtual cable output.
3. If no compatible DirectShow loopback source is available but a microphone is configured, record the microphone alone.

Fallback depends on FFmpeg capabilities and available devices. Stereo Mix may capture only one sound card; Electron loopback does not require it.

Confirm default meeting output and Windows desktop microphone access. Retest meters and playback after changing devices.

### macOS: Core Audio taps and permissions

On macOS 14.2+, Electron uses **Core Audio taps** for playback capture. Packaging includes microphone and audio-capture usage descriptions.

Open **System Settings > Privacy & Security** and allow MeetScribe to use:

- **Microphone**, for local speech.
- **Screen & System Audio Recording**, for system playback capture. The permission name can vary with macOS version.

Under **Settings > System > Test system audio**, play a video or music and test the available capture strategies:

| Strategy | Behavior |
| --- | --- |
| `screen` | Default. Supplies a screen from Electron's desktop capturer as the display-media video source, alongside loopback audio. |
| `frame` | Supplies MeetScribe's own window frame where available. This is an alternative to test on the target Mac; it is not a guarantee that screen recording permission can be avoided. |
| `picker` | Requests the macOS system picker when available; otherwise Electron uses the registered display-media handler. |

Test while system audio plays. The selected strategy is stored as `macCaptureStrategy`.

macOS has no FFmpeg system-audio fallback. Missing system capture may leave microphone-only audio; total capture failure displays permission guidance. Recheck permissions after updates.

## AI providers and model configuration

Select transcription and note providers independently. Selected providers and any enabled notes fallback require credentials.

These models are declared in the provider registry. Test connections to confirm account access.

### Speech-to-text providers

Configure these under **Settings > Transcription**.

| Provider | Default model | Other configured models | Credential setting | Notes |
| --- | --- | --- | --- | --- |
| Google Cloud STT | `chirp_3` | `latest_long` | `googleApiKey` | API version and effective model depend on the project and storage configuration described below. Speaker labeling depends on the selected API path. |
| Sarvam AI | `saaras:v3` | Custom model IDs supported | `sarvamApiKey` | Job-based processing with speaker diarization; intended to support multilingual and mixed-language meetings. |
| AssemblyAI | `universal-3-pro` | `universal-2` | `assemblyAiApiKey` | Upload-and-poll workflow with speaker diarization and optional transcription guidance through `assemblyAiPrompt`. |
| Groq Whisper | `whisper-large-v3-turbo` | `whisper-large-v3`; custom model IDs supported | `groqApiKey` | Chunked uploads and segment timestamps. No speaker diarization; segments are labeled `Speaker 1`. |

Google Cloud STT is the initial transcription provider. Notes fallback does not switch transcription providers.

#### Google Cloud transcription modes

The Google adapter chooses its path from the model and optional project settings:

| Configuration | Selected path |
| --- | --- |
| No Google Cloud project ID, or model set to `latest_long` | Speech-to-Text v1 using `latest_long`, with an API key and chunking for longer audio. |
| Project ID set, non-`latest_long` model, no storage bucket | Speech-to-Text v2 synchronous recognition, split into chunks for longer recordings. The current implementation sends the configured API key on this path. |
| Project ID and bucket set, non-`latest_long` model | Speech-to-Text v2 BatchRecognize after uploading the WAV to Google Cloud Storage. Uses a service account access token and attempts to delete the temporary object afterward. |

BatchRecognize requires `googleCloudProjectId`, `googleCloudStorageBucket` (a name, not a `gs://` URL), and an explicit JSON service account path in `googleCloudStorageKeyPath`. Ambient credentials alone do not satisfy this check.

The service account must upload/delete temporary objects; Speech-to-Text needs read access. Follow the [GCS setup guide](docs/GCS-SETUP.md) and test a short recording after changing authentication or API modes.

### Note-generation providers

Configure these under **Settings > Notes**.

| Provider | Default model | Other configured models | Credential setting |
| --- | --- | --- | --- |
| Google Gemini | `gemini-3.8-flash` | `gemini-3.7-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-pro-preview` | `geminiApiKey` |
| Groq | `llama-3.3-70b-versatile` | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant` | `groqApiKey` |
| Anthropic Claude | `claude-sonnet-5-5` | `claude-fable-5-1`, `claude-opus-5-5`, `claude-haiku-5-5` | `claudeApiKey` |

All note providers accept custom model IDs. Gemini is the default; Groq transcription and notes share `groqApiKey`.

Choose **JSON (structured)** for summary, topics, decisions, and action fields, or **Markdown** for minutes. Custom prompts override defaults; reset them when changing formats.

### Primary and fallback models

Providers retain model selections. Optional notes fallback is disabled by default. Missing credentials, generation errors, or parsing failures trigger one attempt with a distinct fallback model/provider requiring valid credentials.

For example, the following configuration selects Groq Whisper for transcription, Gemini for notes, and Groq as the notes fallback:

```json
{
  "sttService": "groq",
  "sttModels": {
    "groq": "whisper-large-v3-turbo"
  },
  "llmProvider": "gemini",
  "llmModels": {
    "gemini": "gemini-3.8-flash"
  },
  "llmFallback": {
    "provider": "groq",
    "model": "llama-3.3-70b-versatile"
  },
  "noteOutputMode": "json"
}
```

Set these choices and `groqApiKey`/`geminiApiKey` in Settings. This JSON is reference only. Empty `llmFallback` disables fallback; enabled fallback may receive transcripts.

## Developer setup

### 1. Prepare the toolchain

- **Git** to clone the repository.
- **Node.js 24** as a development baseline, with npm available.
- **pnpm 12.3.4**, matching the `packageManager` field in `package.json`.
- **Windows x64 or macOS 14.2+** for the desktop capture flows described above.
- **FFmpeg and FFprobe**, fetched in step 3. They are required for media conversion and duration probing even when Electron handles capture.
- On macOS, the **`zip` command** for extension packaging and **Xcode Command Line Tools** for desktop packaging.

Install the pinned package manager if it is not already available:

```sh
npm install --global pnpm@12.3.4
node --version
pnpm --version
```

In Windows PowerShell, use `npm.cmd` and `pnpm.cmd` if script execution policy blocks the corresponding `.ps1` launchers.

### 2. Clone and install dependencies

Replace `<repository-url>` with your repository URL:

```sh
git clone <repository-url> MeetScribe
cd MeetScribe
pnpm install --frozen-lockfile
```

Keep `pnpm-workspace.yaml` and the lockfile for build permissions and architecture handling. To download Electron explicitly:

```sh
pnpm exec install-electron
```

### 3. Fetch FFmpeg and FFprobe

```sh
pnpm run fetch-ffmpeg
```

The script verifies SHA-256 checksums for builds pinned in `electron/audio/ffmpeg-sources.js`: Windows x64 or both macOS architectures by default.

| Target | Development binary location |
| --- | --- |
| Windows x64 | `assets/ffmpeg/ffmpeg.exe` and `assets/ffmpeg/ffprobe.exe` |
| macOS Apple Silicon | `assets/ffmpeg/mac-arm64/ffmpeg` and `assets/ffmpeg/mac-arm64/ffprobe` |
| macOS Intel | `assets/ffmpeg/mac-x64/ffmpeg` and `assets/ffmpeg/mac-x64/ffprobe` |

For a single macOS architecture, use the script directly:

```sh
node scripts/fetch-ffmpeg.js --platform darwin --arch arm64
```

Runtime searches `PATH` and common macOS Homebrew locations. **Settings > System** detects/downloads binaries. Packaging requires binaries in `assets/ffmpeg/`, even with system installations.

### 4. Start the desktop application

```sh
pnpm run dev
```

`predev` generates icons, packages the extension, and starts Vite on port `5173` with Electron. Browser previews lack recording, persistence, and integration IPC.

For separate renderer and Electron terminals, run `pnpm run generate-icons` and `pnpm run build:ext` once, then start `pnpm run dev:renderer` followed by `pnpm run dev:electron` in a second terminal after Vite is ready.

### 5. Configure and verify the first session

1. Open **Settings > System** and confirm FFmpeg and FFprobe are detected. On macOS, grant recording permissions and run **Test system audio**.
2. Open **Settings > Transcription**, choose a provider and model, enter its credentials, and use its connection test.
3. Open **Settings > Notes**, choose a provider and model, enter its credentials, and select the output format. Configure a fallback only if needed.
4. Save the settings. Play a short clip and speak into the microphone during a brief recording; confirm the input meters respond.
5. Stop recording, inspect the transcript and notes, and play back the audio to confirm both system sound and microphone input were captured.

Connection tests and processing contact external APIs and may consume quota. UI development, linting, and mocked tests need no personal keys.

### Configuration files and environment variables

**Enter runtime credentials in Settings.** Electron does not load `.env` or map `.env.example` variables into configuration.

Use `.env.example` as a credential reference with these runtime mappings:

| Reference variable | Runtime setting |
| --- | --- |
| `GOOGLE_API_KEY` | `googleApiKey` |
| `GEMINI_API_KEY` | `geminiApiKey` |
| `GROQ_API_KEY` | `groqApiKey` |
| `CLAUDE_API_KEY` | `claudeApiKey` |
| `SARVAM_API_KEY` | `sarvamApiKey` |
| `NOTION_TOKEN` | `notionToken` |
| `NOTION_DATABASE_ID` | `notionDatabaseId` |

Set `assemblyAiApiKey` in Settings; it is absent from the example environment file. Never commit credentials or package service account files.

## Integrations

### Notion

Enter a Notion token and destination page/database ID or URL in **Settings > Integrations**. Grant destination access, test, and save. Publishing can include transcripts; local notes and exports work independently.

### Google Calendar

Enable Google Calendar API, create a Desktop OAuth client, and enter its ID/secret in **Settings > Integrations**. **Connect Google Calendar** authorizes access. Refresh tokens are stored locally; disconnect is available.

### Browser extension

The optional Manifest V3 extension adds context and controls to Google Meet and Zoom. Keep the desktop app running.

For local development:

1. Open `chrome://extensions` or the equivalent extension page in your Chromium browser.
2. Enable **Developer mode**, choose **Load unpacked**, and select the repository's `extension/` directory.
3. Open a supported meeting page and check the extension's desktop connection.

`pnpm run build:ext` also creates `dist/meetscribe-extension.zip`. The desktop bridge binds to `127.0.0.1`, starting at port `39842` and trying through `39852` when ports are occupied. It is a local companion connection, not a hosted backend.

## Development commands and validation

| Command | Purpose |
| --- | --- |
| `pnpm run dev` | Generate assets, package the extension, and run Vite with Electron. |
| `pnpm run dev:renderer` | Run only the Vite development server. |
| `pnpm run dev:electron` | Run only Electron in development mode; expects Vite on port `5173`. |
| `pnpm run lint` | Run ESLint across the repository. |
| `pnpm test` | Run the Vitest suite once. |
| `pnpm run test:watch` | Run Vitest in watch mode. |
| `pnpm run build:renderer` | Build the renderer into `dist/renderer/`. |
| `pnpm run preview` | Preview the built renderer without Electron desktop APIs. |
| `pnpm run generate-icons` | Generate application icon assets. |
| `pnpm run build:ext` | Package the browser extension. |
| `pnpm run fetch-ffmpeg` | Download and verify the pinned media binaries. |

Before submitting code changes, run the relevant tests and lint checks:

```sh
pnpm run lint
pnpm test
pnpm run build:renderer
```

Tests cover mocked providers, formatting, search, detection, waveforms, FFmpeg lookup, and macOS capture/permission UI. Verify affected desktop flows separately: tests do not validate hardware, permissions, IPC, or live integrations end to end.

## Build and packaging

Fetch the required FFmpeg binaries before packaging. Generated renderer output goes to `dist/renderer/`; desktop artifacts go to `dist/desktop/`.

| Command | Result |
| --- | --- |
| `pnpm run build` | Build the renderer and Windows x64 NSIS installer. Runs icon and extension preparation and disables publishing. |
| `pnpm run build:dir` | Build the renderer and an unpacked Windows application directory. |
| `pnpm run build:mac` | Build macOS DMG and ZIP artifacts for Apple Silicon and Intel. Runs icon and extension preparation and disables publishing. |
| `pnpm run build:mac:dir` | Build the renderer and an unpacked macOS application directory. |

Package Windows on Windows and macOS on macOS. Unpacked builds lack asset hooks; refresh assets with `pnpm run generate-icons` and `pnpm run build:ext` first.

`pnpm run build:electron` packages existing renderer output for Windows without rebuilding or preparing assets.

[electron-builder.yml](electron-builder.yml) defines targets, resources, permissions, signing, and artifact names. Review distribution settings before publishing.

## Local data and credentials

MeetScribe uses Electron's application data directory, resolved at runtime by `app.getPath('userData')`, to store:

| Location within application data | Contents |
| --- | --- |
| Session database | Session metadata, transcripts, generated notes, status, and integration links. |
| Configuration file | Preferences, provider credentials, integration settings, and model selections. |
| `recordings/` | Captured WebM files, normalized WAV audio, and imported session audio. |
| `logs/` | Daily application logs and processing diagnostics. |
| `ffmpeg/` | In-app media binary downloads on macOS. |

The renderer uses an isolated preload bridge. Settings have no application-level encryption; protect application data and exclude credentials from screenshots, shared logs, and commits.

Recordings and sessions stay local. Cloud transcription receives audio; note providers and enabled fallback receive transcripts. Notion receives published notes and optional transcripts. BatchRecognize stages audio in Cloud Storage and attempts cleanup.

## Troubleshooting

| Symptom | Checks and next steps |
| --- | --- |
| FFmpeg or FFprobe is missing | Run `pnpm run fetch-ffmpeg` and check **Settings > System**. For packaged builds, ensure both binaries were present in the platform asset folder before packaging. |
| Windows recording contains only local speech | Confirm remote audio is playing through the default output device. Check the system meter and playback. If logs show FFmpeg fallback, inspect whether a DirectShow loopback device was found or recording fell back to microphone only. |
| Windows microphone is silent | Check mute controls, the input device, and Windows microphone privacy access for desktop applications. A working system meter does not confirm microphone capture. |
| macOS system audio is silent | Check **Privacy & Security** permissions, restart MeetScribe after changes, and test each capture strategy under **Settings > System** while audio is playing. Revisit permissions after updates. |
| macOS shows permission granted but capture still fails | Remove MeetScribe from the affected permission list in System Settings and allow it again, then restart and repeat the capture test. |
| Transcription reports a silent recording | Play back the audio and inspect both input meters. MeetScribe checks amplitude before sending audio to the speech-to-text adapter. Resolve capture first. |
| Credentials in `.env` have no effect | Enter them in Settings and save. The current runtime does not load provider configuration from `.env`. |
| A provider or model fails | Test the selected provider, check model access and quota, and inspect Logs. For Google, verify the API mode and credentials; BatchRecognize requires an explicit service account file path. |
| Notes work with an unexpected provider | Review the configured note-generation fallback. It can be attempted when the primary fails or its response cannot be parsed. |
| Recall is unavailable or has no answer | Test the answering provider/model in **Settings > Meeting Recall** and save. Ensure relevant meetings have completed processing. Answers depend on retrieved evidence; ask a more specific question or open the saved meeting. |
| Recall shortcut does not work | Check the saved shortcut status in Recall settings. A conflict keeps the previous binding; choose another shortcut or open Recall from the recording overlay. |
| Notion cannot access the destination | Confirm the integration has access to the target page or database, then retest its token and destination in Settings. |
| The extension cannot connect | Start the desktop app, reload the extension, and check for conflicts in the default bridge port range `39842`–`39852`. |
| Electron opens without the expected development interface | Confirm Vite is ready on port `5173`. Stop conflicting Vite instances and restart the development command. A browser preview alone has no desktop bridge. |
| PowerShell blocks pnpm or npm | Invoke `pnpm.cmd` or `npm.cmd` instead of the `.ps1` launcher. |

The in-app **Logs** view provides processing and capture diagnostics. See [known issues](docs/KNOWN_ISSUES.md) for additional tracked limitations.

## Contributing

Keep changes focused. Bug reports should include OS, app version, capture path or provider/model, reproduction steps, and redacted logs. Exclude credentials and private meeting content.

Add adapters to `electron/providers/stt/` or `electron/providers/llm/`, register in `electron/providers/index.js`, and add mocked contract tests. Metadata configures Settings; see the [provider extension guide](docs/ADDING_PROVIDERS.md).

## Further documentation

- [Architecture reference](docs/ARCHITECTURE.md) — detailed process boundaries, capture flow, persistence, services, and packaging.
- [Adding providers](docs/ADDING_PROVIDERS.md) — adapter descriptors, registration, and test requirements.
- [Google Cloud Storage setup](docs/GCS-SETUP.md) — bucket and service account setup for BatchRecognize; use the explicit key-file setting described above.
- [Known issues](docs/KNOWN_ISSUES.md) — tracked limitations and workarounds.

## License

MeetScribe is distributed under the [MIT License](LICENSE). Bundled third-party components, including FFmpeg, retain their respective licenses; see the [FFmpeg asset notes](assets/ffmpeg/README.md).
