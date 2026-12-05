# Stage 06 Live Assistant transcription

Stage 06 connects a feature-owned AudioWorklet to the existing routed-session IPC and a new single-utterance Groq adapter. The product renderer bundles the capture factory and emitted worklet for the later Listen control. Creating the factory does not start capture. The routed Start request requires explicit acknowledgement of all-system loopback, a route approved in main, and a current account grant that can cover an initial request. The default product still has no verified route or account grant. Consequently, live capture and transcription remain gated.

Call capture requests an independent display-media stream through the existing Windows loopback handler. It stops the unused video track immediately. A silent AudioContext sink runs the graph without monitoring the input. Missing or ended audio, permission denial, and device changes close the owned graph and stop the session. Pause closes the graph and discards pending input. An explicit Resume requests a fresh stream. The completed-file Groq adapter, existing display-media handler, recording graph and Notes processing are unchanged.

The worklet downmixes channels and resamples to 16 kHz mono using a streaming box average. It evaluates 20 ms frames with RMS thresholds, starts after 60 ms of consecutive activity, keeps a 200 ms pre-roll ring, requires at least 120 ms of voiced frames, and closes after 240 ms of quiet. It caps each PCM16 WAV at eight seconds and requires a quiet boundary after a capped utterance. The worklet holds one outgoing message until acknowledged. The renderer keeps at most one waiting utterance and replaces it with newer work. Both renderer and main discard expired work at five seconds. Main rejects silent or malformed WAV, repeated utterance IDs, and identical recent PCM. Neither clips nor transcripts are persisted. The renderer receives outcome metadata only.

Main signals capture suppression at the start of an assistant speech turn. The renderer drops waiting audio and resets the worklet across playback and a 900 ms tail. Main independently rejects clips that overlap the blocked interval. This guard covers assistant playback and does not establish isolation from other system sound. Pause, Stop, route loss and late results use the existing owner checks and cancellation.

The adapter sends one bounded multipart WAV to Groq's `/openai/v1/audio/transcriptions` with `whisper-large-v3-turbo`. It preserves the returned text in its original language and adds `language=en` only for explicit English sessions. It bounds the request to 12 seconds and the JSON response to 16,000 bytes, honors `Retry-After`, and pauses on rate limits, denied access, or a missing model. It makes no automatic retries or model fallback. The account must allow this model for production use. [Groq speech-to-text guide](https://console.groq.com/docs/speech-to-text) · [Groq transcription API](https://console.groq.com/docs/api-reference#audio-transcription)

The budget tracks request count, uploaded audio seconds, and billed audio seconds separately. Each admitted dispatch reserves actual WAV duration and at least ten billed seconds, including when an admitted request is later cancelled. This implements Groq's documented minimum. [Groq audio file limits](https://console.groq.com/docs/speech-to-text#working-with-audio-files)

## Verification

Started with a clean tree at `d4f470f824bdd5f6c5ebc89f5a0677fa6b9b4c59`. Baseline `pnpm.cmd test` reported 1,010 passes and the existing `tests/providers.test.js:34` failure for the LLM provider default-model invariant.

| Check | Result |
| --- | --- |
| `pnpm.cmd test tests/live-assistant-capture.test.js tests/live-assistant-ipc.test.js tests/groq-live-stt.test.js tests/live-assistant-proof-audio.test.js tests/recall-settings.test.jsx` | 157 passed. Covers resampling, zero input, ended and missing tracks, bounds, duplicate and expired drops, echo suppression, pause, cancellation, and 429. Mocked English, Hindi and Hinglish responses preserve names, numbers and code-switching verbatim. |
| `pnpm.cmd test` | 1,048 passed and the same baseline provider failure. |
| `node node_modules/eslint/bin/eslint.js .` | Passed with seven existing updater warnings. |
| `node node_modules/vite/bin/vite.js build` | Passed and emitted the standalone worklet asset. |
| `node scripts/live-assistant-stt-smoke.js --isolated` | Passed on Electron 44.7.0 with the emitted worklet, native synthetic MediaStream, real preload and main IPC, and mocked Groq HTTP. Confirmed silence produced zero requests, video stopped promptly, two clips reached the adapter, billed seconds were tracked separately, and Pause cancelled the pending request and ended the owned audio track. The first native fixture used the default output clock, which did not advance during the test tone. The final fixture schedules against the silent audio clock. |
| `git diff --check` | Passed. |

**Live speech quality remains untested.** There was no verified free Groq account grant or packaged real-call route acceptance. No English, Hindi or Hinglish recording was collected, uploaded, or retained, and there are no live quality observations to report. The native fixture uses synthetic PCM. Stage 07 is next.

Changed files for this stage are `electron/live-assistant/{budget.js,controller.js,ipc.js,utterance.js}`, `electron/providers/stt/groq-live.js`, `electron/{main.js,preload.js}`, `renderer/app.jsx`, `renderer/lib/{liveAssistantCaptureProcessor.js,liveAssistantInput.js}`, `scripts/live-assistant-stt-smoke.js`, `tests/{groq-live-stt.test.js,live-assistant-capture.test.js,live-assistant-ipc.test.js}`, and this report.
