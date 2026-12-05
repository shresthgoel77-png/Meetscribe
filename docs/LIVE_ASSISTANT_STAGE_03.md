# Stage 03: Windows call audio proof

Status: proof harness implemented; **live acceptance PENDING; production speech remains disabled**. This stage adds no assistant session service, Settings tab, STT, automatic speech or production activation token. Human checklist entries never enable speech.

## Scope and inspected paths

Baseline: branch `main`, HEAD `16adf3e780a47c20aa43f7f2fd9485c36a7f2ae2`; initial working tree was clean. The existing Orpheus adapter is `electron/providers/speech/orpheus.js` (English, `canopylabs/orpheus-v1-english`, default `hannah`, bounded validated WAV). It is unchanged.

`electron/main.js`'s `installDisplayMediaHandler()` installs screen-loopback on the product window's session. On Windows its callback supplies `audio: 'loopback'` and the first screen as required video. There is no verified per-Meet/tab/process audio source in this path. **The available route is all-system playback**, and other apps can be captured. Selecting a screen/window is not evidence of isolated meeting audio. The proof makes this disclosure and requires an explicit Start and two-participant permission checkbox.

`renderer/app.jsx` separately opens system display audio and the physical mic, then mixes them through a Web Audio destination into WebM/Opus MediaRecorder. Its tracks, meters, chunks, stop sentinel and Windows FFmpeg fallback stay unchanged. The proof never clones, taps, stops or borrows those resources. The only change to product main is an early, explicit `--live-assistant-audio-proof` entry before profile/config/DB/single-instance initialization. With the flag absent, the proof modules are not loaded.

The harness creates its own marked TEMP profile and nonpersistent Electron partition. Its display handler belongs only to that partition; it never replaces `defaultSession` or the product session handler. Network from the proof renderer is blocked. Narrow preload calls validate the exact owner, top frame and local file. No generic IPC/config/filesystem bridge is exposed. Driver installation, browser control, joining calls and OS/meeting-default changes are not automated.

## Owned audio and gates

- Independent `getDisplayMedia({audio:true,video:true})`; unused video tracks stop immediately, even for a late result after Stop. Absent, ended or muted input fails. There is no `getUserMedia` request, microphone permission unlock or mic fallback in the proof. Input loss/expiry stops proof playback and aborts synthesis. Capture expires after two minutes.
- Input goes only to the proof analyser. An explicit sample action records at most five seconds / 2 MiB of WebM in memory, using a separate MediaRecorder. Audition requires an independently selected, verified output and explicit physical-headphones attestation. Input is never monitored into CABLE Input. A new sample or Stop releases the previous Blob; no clip is included in evidence.
- Cable playback accepts only a non-default, non-communications audiooutput named `CABLE Input (VB-Audio Virtual Cable)` (optional Windows numeric prefix). It requires successful `setSinkId`, matching `sinkId` readback and matching device ID/label/group identity before playback. Blank labels and unavailable APIs fail closed. No `setSinkId('')`, default route, local-speaker retry or alternate TTS is used.
- Any devicechange immediately mutes/pauses and disarms. Identity/readback is also checked before playback and every 100 ms while playing. A separate 30-second timer bounds playback even if enumeration stalls. Device disappearance, replacement, permission failure, playback error, Stop, hidden/closed window and input loss disarm the proof; explicit Start/verification is required again. Runtime behavior during a physical remap still requires the live check; code checks do not prove the OS never redirects transiently.
- Known WAV: deterministic PCM16 mono, 24 kHz, three seconds, 440/660/880 Hz half-second tones in successive one-second blocks. Evidence includes its SHA-256. Orpheus uses one fixed harmless sentence: `MeetScribe audio route test. The blue lantern is ready.` Its model, voice, MIME, decoded metadata and WAV hash are recorded separately from playback completion and human confirmation.
- The packaged harness permits at most one Orpheus dispatch per run, after explicit consent, verified-route assertion and a free-capacity/existing-credit attestation. Main reads only the saved Groq key from the legacy config JSON at that point, without loading electron-store or migrating/writing that profile. No credential reaches the renderer, logs or evidence. No live request was made in the checks below. Development/offline-smoke runs reject live speech.

## Reproduce offline checks

Run from the repository root. The local Node is v24.20.0; installed Electron is 44.7.0 / Chromium 152.0.7977.130. The project pins pnpm 12.3.4; the available launcher reported 12.14.0 and could not acquire its engine-store lock in the restricted environment. Direct installed-tool equivalents were used where required; no manifest or lockfile was edited.

```powershell
node node_modules/vitest/vitest.mjs run tests/live-assistant-proof-audio.test.js tests/live-assistant-proof-harness.test.js tests/orpheus.test.js
node node_modules/vitest/vitest.mjs run
node node_modules/eslint/bin/eslint.js .
node node_modules/vite/bin/vite.js build
node scripts/live-assistant-proof-smoke.js --isolated
git diff --check
```

The native smoke uses an injected synthetic oscillator stream, actual Web Audio, actual transient WebM encoding/decoding and an independent native MediaRecorder sentinel. It uses no physical capture, audible output, credentials or cloud request. It verifies resource ownership, **not** real meeting isolation, physical speech rejection or the product recorder. It also checks native `setSinkId` existence and missing-ID rejection. It writes ignored local evidence to `dist/audio-proof-evidence/` and leaves a marked disposable TEMP Chromium profile for inspection/removal after process exit.

Build a separate standalone Windows x64 proof package, preserving earlier artifacts. This uses the installed Electron runtime and an explicit ten-file application archive; it performs no dependency discovery. It is a disposable harness, not the product installer or evidence of normal product startup. Its entry point requires the proof flag. The original product identity and installer settings are unchanged. The script refuses to overwrite an existing proof output directory.

```powershell
node scripts/build-live-assistant-proof.js
```

Packaged startup/missing-sink check (no capture, provider or audible output):

```powershell
$env:MEETSCRIBE_AUDIO_PROOF_EVIDENCE_DIR = Join-Path (Get-Location) 'dist/audio-proof-evidence'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
& '.\dist\desktop\audio-proof-stage03\win-unpacked\MeetScribe.exe' --live-assistant-audio-proof --audio-proof-offline-smoke
Remove-Item Env:MEETSCRIBE_AUDIO_PROOF_EVIDENCE_DIR
```

`--audio-proof-offline-smoke` is meaningful only together with the explicit proof entry flag. It exits after checking the actual packaged window and writes metadata/screenshot to the supplied evidence directory. It does not start the product recorder.

## Permitted live two-person procedure

1. User joins Google Meet normally. Record Windows version, exact proof package/executable/build hash (from `proof-build.json`), separate product build, browser/client version, consenting participant alias, original physical mic and physical headphone output. Start a normal product recording in the separate product app and note its session/reference. Obtain permission for both test audio and that recording.
2. Launch the package with `--live-assistant-audio-proof` only. It opens idle. Inspect its OS/build metadata. It must report Windows x64 and `packaged: true`. Do not treat a development run as packaged acceptance.
3. Separately install/verify VB-CABLE if needed, following its vendor instructions. In Meet manually choose **CABLE Output** as microphone and **physical headphones** as speakers. This temporarily replaces the user's physical mic; the proof does not mix local speech into the virtual mic. Preserve OS defaults and note how to restore the original mic.
4. In the harness refresh devices, select the explicit **CABLE Input** and physical headphones, and check the applicable consent/disclosure/headphones boxes. If testing Orpheus, verify account capacity first and check its one-request attestation. Do all these selections before Start: changing one disarms audio. Click Start capture, then Verify CABLE Input and Verify headphones. A missing or unverifiable sink blocks the probe. Never accept a default alias or silently reroute.
5. For remote-only input, local user stays silent; remote says an agreed short phrase. Capture five seconds, then audition on verified headphones and confirm the phrase is present. For physical-mic-only rejection, remote stays silent, local user speaks into the physical mic, then take/audition a new sample. Confirm local speech is absent. A meter alone does not establish either result. Other system playback, local sidetone or a driver listening to the mic can contaminate this all-system route; record a failure rather than claim isolation.
6. Send the known WAV. Remote participant must confirm three rising tones. Generate/send the single Orpheus WAV. Remote must confirm the fixed English sentence. Record network metadata, local playback completion and **separate participant confirmation**. Neither successful HTTP nor local decode/playback proves call output.
7. While normal product recording continues, test missing/remapped CABLE sinks, actual permission rejection, device disconnect, ended display input and Stop during playback. Confirm immediate silence, disarming, no default-device output and no late speech. Fresh Start and sink verification are required after each interruption. For a rejected permission, do not grant a mic as a workaround. Record actual platform behavior; mocked cases do not count as physical acceptance.
8. Stop all proof audio. In Meet restore the **original physical microphone**, have the participant confirm normal local speech, and record restoration. Stop/save/inspect the normal product recording: verify it contains the expected before/during/after sections with no loss across proof Start, both WAVs and Stop. Check successful WebM-to-WAV processing. The FFmpeg fallback is preserved in source but its independent runtime operation is not inferred from renderer tests.
9. Mark each human result PASS/FAIL/NOT TESTED and fill client, route, participant and recording-continuity observations. Prepare/copy the evidence JSON. All checklist values start NOT TESTED; they are attestations, not automated certification. Review and retain this report with package hashes. **Any missing proof keeps speech gated.** After closing the proof, its marked TEMP folder can be removed; do not delete the saved NovaMeet profile.

## Results and pending gates

Recorded on 2026-12-04 (Asia/Calcutta). The native offline host reports **Windows 11 Home Single Language x64, 10.0.26300**. Exposed outputs were Realtek Speaker and HyperX Cloud Stinger 2 Wireless speakers, plus default/communications aliases. **No CABLE Input endpoint was exposed to the harness.** This is evidence about enumeration, not proof that the driver is uninstalled.

| Check | Result |
| --- | --- |
| Pre-edit `pnpm.cmd test` | 894 passed, 1 failed: `tests/providers.test.js > provider registry contract > llm > has unique ids and a valid default model for every provider` (existing baseline) |
| Pre-edit lint via installed ESLint | PASS, 0 errors, 7 existing unused-variable warnings in updater.js |
| Initial pnpm lint/build launch | BLOCKED by pnpm engine-store lock access; direct esbuild config resolution also required sandbox escalation |
| Focused proof + Orpheus | PASS, 84 tests (40 audio, 11 harness, 33 existing Orpheus) |
| Final full regression suite | 945 passed, 1 failed (946 total); same pre-existing provider default-model invariant, no new failing tests |
| Final full lint | PASS, 0 errors; same 7 existing updater.js warnings |
| Native development proof smoke | PASS: synthetic capture, actual graph/WebM/WAV decode, independent native recorder continuity, missing sink rejected; no physical or cloud proof |
| Renderer build | PASS, Vite 6.4.4; final bundle `audioProof-DZVMV947.js`, 2265 modules; frozen before the final package attempt |
| Standalone Windows x64 proof package | PASS: explicit 10-file archive, 39,870 bytes; each copied source/bundle byte-matched and unexpected archive entries rejected; startup result recorded below |
| Packaged offline startup | **PASS / exit 0**, `packaged: true`, app 0.1.0, Electron 44.7.0 / Chromium 152.0.7977.130; idle, unarmed Orpheus rejected, native missing-sink rejection; no capture, live provider or audible playback |
| Packaged route enumeration | Realtek and HyperX physical outputs and default aliases exposed; **no CABLE Input**; specific selected-CABLE success and real remote output remain **NOT TESTED** |
| Real inbound remote-only / physical-mic-only rejection | **NOT TESTED** |
| Known WAV / real Orpheus remotely audible | **NOT TESTED** |
| Actual product recording continuity and saved playback | **NOT TESTED** |
| Physical missing/remapped sink, permission rejection, disconnect, Stop and restoration | **NOT TESTED** (deterministic cases tested separately) |
| Participant confirmation, Google Meet client/build/route | **PENDING**; requested from user, no call supplied |
| Production speech | **DISABLED** |

The normal builder command attempted was `node node_modules/electron-builder/cli.js --win --x64 --dir --config electron-builder.yml --publish never --config.directories.output=dist/desktop/audio-proof-stage03`. Its first run exited 1 because a concurrent renderer rebuild removed an earlier hashed CSS file after file discovery. This was a sequencing error. The frozen rerun returned exit 0, but inspection found an unfinished executable name and an overbroad archive containing unrelated workspace files, including `.env`. That output was **not accepted, installed or published**. Its exact resolved task-created output directory was verified and removed, leaving prior build directories intact. No configuration contents were printed. The existing builder/config behavior is not repaired or certified by this stage.

The final package instead comes from `scripts/build-live-assistant-proof.js`: a clean staging tree with an exact allowlist and the local Electron 44.7.0 x64 runtime. It includes no `.env`, profile, meeting data, tests, node_modules, earlier builds or VB-CABLE driver. Only the generated proof manifest/entry, three proof main/preload modules, unchanged Orpheus adapter, compiled proof HTML/CSS/JS and preload polyfill are archived. `proof-build.json` records source hashes and the base HEAD. Application archive SHA-256: `f1efb7a4aabae95ad0b830e7eb349c00b2fe705beb9d4918bd97a7e7b63be1f5`. Executable SHA-256: `2529b494f4123f152bce346051f7bd855ef95006424a561953cf17c49a3d1ba8`. This is a local runtime package, not an installed, signed or installer-upgrade acceptance result. The first offline launch inherited the runner's `ELECTRON_RUN_AS_NODE` and rejected Electron flags (exit 9); the validation launch clears that process-local override.

Final local evidence: `dist/audio-proof-evidence/offline-smoke.json`, `harness-idle.png`, `packaged-offline-smoke.json`, `packaged-harness-idle.png`, and packaged stdout/stderr logs. Both native UI captures were inspected. These are genuine proof-window images; they are not call or product-recording evidence. The final source scope check contains exactly the 14 files listed below, `git diff --check` passes, and the protected recorder/adapter/config/packaging files have no diff.

Changed source files (14 total): `electron/main.js`, `vite.config.js`; additive `electron/live-assistant/{proof-harness.js,proof-preload.js,proof-offline-smoke.js}`, `renderer/lib/liveAssistantProofAudio.js`, `renderer/live-assistant-proof.{html,js,css}`, `scripts/{live-assistant-proof-smoke.js,build-live-assistant-proof.js}`, `tests/live-assistant-proof-{audio,harness}.test.js`, and this report. Existing recording, providers, Recall, config contracts, identity, packaging config and lockfile remain unchanged. No commit, push, publication, installer installation, driver installation or meeting/device change was performed. Stop after Stage 03; Stage 04 is not implemented.

Official references consulted: [Electron session/display-media handler](https://www.electronjs.org/docs/latest/api/session#sessetdisplaymediarequesthandlerhandler-opts), [HTMLMediaElement.setSinkId](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setSinkId), [VB-CABLE routing and installation](https://vb-audio.com/Cable/). These establish API/vendor behavior, not acceptance on this machine. VB-CABLE is distributed separately under its vendor terms; no driver is bundled.
