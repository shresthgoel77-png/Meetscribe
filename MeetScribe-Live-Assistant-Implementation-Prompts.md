# MeetScribe Live Assistant — Codex implementation prompts

Open the existing **desktop** checkout in Codex. Attach `master-blueprint.txt` and, for the UI stage, the Settings screenshot. Paste **one numbered block at a time**, starting with 01. Keep the stage reports in the same conversation. In a fresh conversation, also paste the shared instructions from 01 and the previous report. Stage 05 introduces the Settings tab, and stages 08–11 complete its live controls and provider settings.

**Settings order** · General → Transcription → Notes → Meeting Recall → **Live Assistant** → Integrations → System

**Verified starting point** · On the reviewed commit using Linux x64, Node 24.22.3 and pnpm 12.3.4, 849 tests passed and the existing Groq LLM default-model assertion failed. Lint passed with seven updater warnings and the renderer build passed. The Windows call and provider tests below are implementation acceptance checks. [Baseline assertion](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/tests/providers.test.js#L34)

## Repository anchors

| Area | What matters for implementation |
| --- | --- |
| Baseline | GitHub `main` matches the blueprint’s reference at `9050973925806d40159618b85febbcdf6a18d201`. Recheck the actual working branch. [Reviewed commit](https://github.com/shresthgoel77-png/Meetscribe/commit/9050973925806d40159618b85febbcdf6a18d201) |
| Settings | `Settings.jsx` owns the tab order, saved selection, dirty form and SaveBar. `SettingsParts.jsx` supplies the cards and rows. A test asserts all six existing tabs in order. [Settings](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/renderer/components/Settings.jsx#L14) · [Settings primitives](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/renderer/components/settings/SettingsParts.jsx#L10) · [Tab-order test](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/tests/recall-settings.test.jsx#L119) |
| Capture | The recorder opens loopback and mic separately, then mixes them before MediaRecorder. The Windows display-media handler belongs to the Electron session. Use assistant-owned audio resources without replacing the recorder or handler. [Renderer](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/renderer/app.jsx#L250) · [Main](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/electron/main.js#L325) |
| Providers and Recall | Groq STT batches completed files and retries. Groq LLM already accepts cancellation and response bounds. Recall offers useful IPC and grounding patterns for a different corpus. [STT](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/electron/providers/stt/groq.js) · [LLM](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/electron/providers/llm/groq.js) · [Recall IPC](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/electron/services/recall-ipc.js#L77) |
| Packaging | Windows x64 NSIS and both Mac architectures have builder targets. The tracked Mac workflow fetches only ARM64 FFmpeg and attaches DMGs to `v0.1.0`. [Builder](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/electron-builder.yml) · [Workflow](https://github.com/shresthgoel77-png/Meetscribe/blob/9050973925806d40159618b85febbcdf6a18d201/.github/workflows/mac-build.yml) |

## 01. Establish the baseline

```text
Stage 01 | Inspect only. Read master-blueprint.txt and applicable repository instructions. Record branch, HEAD, git status, existing diff, OS, Node and pinned pnpm. Compare with main at 9050973925806d40159618b85febbcdf6a18d201. Trace Settings tab/form/save, loopback and mic → WebM → WAV → post-meeting processing, the independent Windows FFmpeg fallback, main/preload/IPC, Recall, providers, SQLite, detection, extension and builder/updater. Run pnpm test, pnpm run lint and pnpm run build:renderer before edits. Use a frozen lockfile if installing. Reproduce and report existing failures by test name, including the Groq default-model invariant in tests/providers.test.js. Record any blocked command. Change zero tracked files.

Shared instructions for stages 02–14. Implement the named stage only, preserving existing edits. The user joins a call on this computer and explicitly starts the assistant in MeetScribe. Exclude auto-join, meeting accounts, schedulers, browser automation and server hosting. Preserve recording/processing, overlay, Recall text/voice, notes, search/edit/import/export, provider defaults, Calendar, Notion, extension, tray and updater. Preserve com.novameet.app, NovaMeet userData, novameet-config, novameet.db and protocol IDs. Use additive modules, main-owned provider calls and user-owned credentials with verified free capacity or existing credits. Mock cloud calls in automated tests. End each stage with changed files, exact commands/results, baseline differences, live evidence and pending gates. Run focused checks, applicable baseline commands and git diff --check. Keep publication separate from implementation. If live evidence is unavailable, keep that capability gated and finish independent offline checks. Stop after this stage.
```

## 02. Implement Groq Orpheus first

```text
Stage 02 | Requires 01. Add the assistant’s main-process English TTS adapter and focused tests. Follow the bounded binary/cancellation patterns in electron/providers/speech/gnani.js. POST to https://api.groq.com/openai/v1/audio/speech with canopylabs/orpheus-v1-english, documented voice ID, WAV and at most 200 characters. Use the existing Groq credential in main. Return validated bounded WAV bytes, MIME, sample rate and duration. Validate complete RIFF chunks and actual sample data. Cap streamed and declared size, reject redirects, apply deadline and AbortSignal through body read, and preserve sanitized auth/429 and Retry-After status. Keep existing registry, defaults and speech callers intact.

Test boundary text, malformed/truncated/oversized WAV, abort before/after headers, timeout and 429. With verified free capacity and authorized credentials, synthesize one harmless sentence and decode it. Record model, voice and WAV metadata. Mark a missing live smoke pending.
```

## 03. Prove Windows call audio

```text
Stage 03 | Requires the Orpheus adapter. Build an opt-in Windows x64 proof using feature-owned capture/playback and a disposable harness. Inspect installDisplayMediaHandler() and renderer/app.jsx. Prove the narrowest available meeting input, or disclose all-system audio and request explicit start. Use an independent stream or independently owned pre-mix tap. Stop unused video promptly. Fail on absent/ended input, with zero physical-mic substitution. Preserve the session-level display-media handler, recorder streams, WebM and FFmpeg fallback.

On packaged Windows, select VB-CABLE CABLE Input with setSinkId or a tested equivalent, CABLE Output as the Google Meet mic and physical headphones as meeting output. Use a permitted two-person call to verify inbound remote-only speech, physical-mic-only rejection, and remote audibility of a known WAV and Orpheus WAV. Restore the physical mic. Check simultaneous normal recording, missing/remapped sinks, permission rejection, disconnect and Stop during playback. Require a verified selected sink, with no default-device fallback. Record OS, client/build, route, participant confirmation and recording continuity. Keep speech gated on any missing proof.
```

## 04. Add the session service, IPC and budgets

```text
Stage 04 | Requires 01–03 code. Add a disabled-by-default controller and narrow live-assistant IPC with minimal main/preload wiring. Follow recall-ipc.js ownership and invalidation patterns. Check expected main window, trusted exact dev/packaged location, top frame and session ownership. Bound/validate schemas, IDs and audio payloads; return only safe metadata/events to the owner. Keep credentials and provider requests in main. Prefer a single namespaced preference object or equivalent allowlist. Enforce availability and enable state in main; flag-off calls create no session or provider work.

Implement explicit start/pause/stop/mute, verified route or explicit text-only mode, one active turn, session/turn IDs and deadlines. Cancel and ignore late results on pause, stop, permission/device loss, navigation, renderer failure, quit, expiry or matched call end. Mute cancels queued/current speech immediately. Reserve STT requests/audio seconds, LLM requests/tokens and TTS requests/text before dispatch. Use conservative account-verified limits and retain cooldown across sessions. Honor Retry-After, pause on exhaustion and avoid automatic retries and paid fallback. Test sender isolation, races and cleanup.
```

## 05. Add the native-looking Settings tab

```text
Stage 05 | Requires 04. In renderer/components/Settings.jsx put Live Assistant immediately after Meeting Recall and before Integrations in TABS and the matching tabpanel. Reuse SegmentedControl with revealIcon and its horizontal overflow wrapper, PageHeader, SaveBar, useApp and novameet.settingsTab. Add renderer/components/settings/LiveAssistantSection.jsx. Match current General and MeetingRecallSection through SettingsGroup, SettingRow, RowList, Switch, shared fields/buttons and the light/dark/system theme tokens. Use the screenshot for order and hierarchy. Keep the existing app header, card density, typography and spacing. Scope styling locally if required. Add no top-level route, design system or parallel Settings page.

Wire opt-in, supported-platform status, Groq readiness, available language/English voice settings and route setup backed by prior stages. Reuse the existing Groq key in main and show readiness and where to configure it. Use global Save/Discard and the navigation guard for nonsecret preferences. Validate assistant fields before mixed writes and preserve Recall shortcut conflict behavior. Save never starts capture or speech. Leave the tab discoverable while off, with a static unavailable state on unverified platforms. Explicit tests show distinct network, playback and remote confirmation results. Leaving the tab or discarding cancels tests. Add later provider controls with their implementations.

Update the intended six-tab expectation in tests/recall-settings.test.jsx. Cover new order, restored tab, untouched old tab order, save/discard, flag-off inactivity and actual click/keyboard behavior. Check light/dark and 800px through normal desktop width. Keep all labels usable by scrolling, focus visible and the active panel clear.
```

## 06. Add live Groq Whisper transcription

```text
Stage 06 | Requires 03–05. Connect the proved input to a feature-owned AudioWorklet or equivalent bounded capture path. Produce mono 16 kHz PCM16 WAV via local VAD, short pre-roll and bounded utterances/queue. Drop silence, duplicates and expired work. Prevent playback and trailing echo from creating turns while route isolation is unproven. Keep audio transient. Add an abortable single-utterance adapter following electron/providers/stt/groq.js. POST multipart WAV to /openai/v1/audio/transcriptions using whisper-large-v3-turbo if available. Preserve spoken language; send language=en only in explicit English sessions. Keep completed-file transcription, retries and Notes processing intact. Meter request count, actual seconds and the documented 10-second minimum billed duration separately.

Test resampling, zero input, missing/ended tracks, no duplicates, bounds, cancellation, 429 and paused/stale results. Use authorized English, Hindi and Hinglish samples with names, numbers and code-switching on confirmed free capacity. Record quality observations without retaining clips or transcripts.
```

## 07. Add selected-document retrieval

```text
Stage 07 | Requires 04. Add an assistant-owned local corpus and retrieval. Import TXT, Markdown and text-layer PDF through a main-owned picker. Use opaque IDs across IPC. Cap file count, per-file and total bytes, PDF pages, extraction time and index size. Handle scanned/empty, unreadable, oversized and malformed PDFs explicitly. pdf-export.js generates PDFs. If needed, add one compatible parser and the matching lockfile changes; keep extraction off the main event loop.

Index once per content hash while preserving display title and page/section per document. Create stable document/version and passage IDs, plus exact excerpts. Retrieve 3–5 passages from the explicitly selected session corpus, with original terms and bounded mixed-language matching. Deselect/delete/replace must invalidate in-flight answers and queued speech tied to the old selection. Keep the index and user data isolated from novameet.db and Recall. Test supported formats, limits, duplicate content, isolation, stable locators and changed/revoked sources.
```

## 08. Deliver grounded Suggest mode

```text
Stage 08 | Requires 04–07. Add a session area within Settings > Live Assistant using the same cards/rows and accessible status messages. Wire explicit Listen, Pause, Stop and Mute, document selection, a cited draft and Speak only when current evidence and output route are verified. Start in Suggest. Text-only is deliberate. Stop/disarm when leaving the tab or hiding/minimizing its only controls; ordinary focus changes to Meet must work. Opening Settings never activates listening. Disclose which captured audio, recognized questions, excerpts and answer text go to each provider.

Use electron/providers/llm/groq.js generate with explicit account-verified openai/gpt-oss-20b first, JSON mode, signal and hard token/byte limits. Keep its string contract and existing callers. Preserve 429 cooldown metadata through friendlyError. Budget the entire request, brief memory-only history and verification. Treat speech/documents as data; disable model tools. Require atomic claims with allowed evidence IDs and supporting quotes. Verify exact excerpts and semantic support for names, numbers, negation and conflicts; withhold uncertain claims. Build citations locally and answer in the question/session language. Skip LLM for direct greetings/no evidence, clarify or abstain, and decline commitments/approvals. Speak only a short verified utterance within Orpheus bounds.

Test conflicting/missing evidence, injected source text, changed selection, multilingual answers, explicit Speak, route loss and zero implicit playback.
```

## 09. Add opt-in Auto Speak

```text
Stage 09 | Requires working Suggest and Stage 03 remote audio proof. Add Auto Speak inside the same session area. Require explicit per-session arming, participant acknowledgement of the AI assistant, and current verified route. Keep Listen/Pause/Stop/Mute and mode visible. Reset arming on restart, stop, route/capture loss, expiry or matching call end. With uncertain call identity, require manual re-arm on meeting switch. Never infer participant identity from Whisper. Respond only to clear direct address through the configured invocation; use a brief canned direct greeting. Skip ambiguous address, side conversation, overlap and low confidence.

Deduplicate turns, allow one active turn, and block playback/echo from triggering another. Revalidate turn, deadline, route, mute and evidence before synth/playback. Stop/mute interrupts and clears queued audio immediately. Test false triggers, cross-talk, self-echo, duplicates, late work, disconnect, call switches and quota errors. Measure question-end to first remote-audible reply in a permitted two-person test. Record sample count, median and p95; claim automatic interruption only after a real interruption test.
```

## 10. Add Gnani and Sarvam for non-English speech

```text
Stage 10 | Requires working Groq flow through Suggest and the verified route. Add user-selected Gnani Timbre or Sarvam Bulbul for Hindi, Hinglish and explicitly supported multilingual replies. Reuse gnani.js synthesize if compatible. Add Sarvam speech separately from providers/stt/sarvam.js. Verify current REST model/voice/locale and account credits. Pin the tested contract; bound any JSON/base64 before decode, validate WAV and use existing assistant output/cancellation/budget. Use the same Settings components for provider-specific controls. Reuse authorized credentials in main or collect a dedicated key through validated write-only IPC and return readiness only. Keep new secrets out of config:get, logs and responses.

English stays on Orpheus in this stage. Groq handles all transcription and grounded answer text. Unsupported locale, unavailable provider or exhausted credit keeps cited text. Test both voice routes, unsupported locales, malformed output, cancel/429, no implicit fallback and unchanged Recall credentials/behavior. Run one short authorized sample per provider when credits permit.
```

## 11. Add optional native Windows English voices

```text
Stage 11 | Requires verified end-to-end Orpheus on Windows. Enumerate installed English voices actually accessible to the chosen Windows engine. Add a selectable Windows voice beside Orpheus in the same Settings section. Use a fixed, packaged, cancellable helper receiving validated voice ID and bounded text as data, with a deadline and bounded WAV output. Clean up helper processes and any feature-owned temp files on every outcome. Reuse the same WAV validation and verified playback route. Keep Orpheus selectable.

Test missing or removed voices, literal shell metacharacters, helper failure/timeout/cancel and non-Windows gating. On the installed Windows x64 app, verify enumeration and remote playback with a second participant. Check that voice selection leaves Recall and OS/client defaults alone.
```

## 12. Verify the installed Windows release candidate

```text
Stage 12 | Requires the intended Windows feature stages. Check pinned ffmpeg.exe and ffprobe.exe, run pnpm run build on Windows x64 and verify installer version, ASAR/worklet/helpers, packaged resources, SHA-256 and actual signing status. Install in a disposable user profile. Upgrade an earlier install with representative data; verify app IDs, paths, schemes and updater behavior.

In two-person Google Meet, prove installed capture, cited Suggest, remote Speak and armed Auto Speak, silence on side conversation, Stop/Mute/disconnect and reversible mic switching. Verify continuous ordinary recording and post-meeting processing across assistant start/speak/stop. Test Settings tab/order, theme, keyboard and reload, plus Recall text/voice, overlay, transcript/search/edit, notes, import/export, integrations, extension and tray as applicable. Run the 01 baseline again. Verify Zoom independently before listing it. General availability requires a tested reversible mic switch or mic-plus-TTS mix. Record exact build/client/evidence and list any pending coverage.
```

## 13. Validate macOS independently

```text
Stage 13 | Requires Windows validation. Keep assistant activation disabled on Mac until its own gates pass. Verify pinned ARM64 and x64 FFmpeg/FFprobe resources with the existing fetch/path helpers. Build pnpm run build:mac and install Apple Silicon and Intel artifacts on their respective hardware. Verify entitlements, permissions, resources, signing/notarization, existing recording/Recall and manual update behavior.

Evaluate separately installed BlackHole. Prove source isolation or disclose system-wide capture, verify the selected sink and remote Orpheus audibility in a two-person call, reversible mic switching, disconnect/Stop and concurrent normal recording on each architecture. Keep changes feature-scoped. Report supported combinations from live results and leave unverified combinations gated.
```

## 14. Prepare the release packet

```text
Stage 14 | Use the exact tested commit/version and verified platforms. Prepare local release notes and a manifest of installer assets, updater metadata as applicable, SHA-256 checksums, signing/notarization status and the intended tag. Include the compatible virtual audio setup, mic restoration, supported clients/architectures, provider usage and pending limits. The reviewed .github/workflows/mac-build.yml fetches only ARM64 FFmpeg and its dispatch attaches DMGs to v0.1.0. Verify both binary sets, the selected tag and release destination before using any release workflow. Preserve existing updater paths and product identity. Keep this packet local until separately authorized to push, tag, upload or publish.
```

## Provider and routing references

- Groq documents WAV and the 200-character Orpheus limit, multilingual Whisper transcription with a 10-second billing floor, and account-specific rate limits. Recheck before live use. [Orpheus](https://console.groq.com/docs/text-to-speech/orpheus) · [Whisper](https://console.groq.com/docs/speech-to-text) · [Rate limits](https://console.groq.com/docs/rate-limits) · [GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b)
- Device routing depends on the packaged app’s permissions and driver/client behavior. [Electron capture](https://www.electronjs.org/docs/latest/api/desktop-capturer/) · [Output device API](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setSinkId) · [VB-CABLE](https://vb-audio.com/Cable/) · [BlackHole](https://github.com/ExistentialAudio/BlackHole)
- Verify the voice and locale against the chosen model’s documented contract. [Gnani Timbre](https://docs.gnani.ai/api/TTS/tts-inference) · [Sarvam Bulbul](https://docs.sarvam.ai/api-reference/text-to-speech/convert) · [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)
