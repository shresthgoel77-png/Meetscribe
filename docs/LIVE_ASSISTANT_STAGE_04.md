# Stage 04 Live Assistant controller and IPC

Stage 04 adds the main-owned session controller, restricted preload bridge, and provider budget. The saved preference is `liveAssistant: { enabled: false }`. Main allows explicitly started text-only sessions on Windows x64 after opt-in. Stage 03 still lacks live route proof and there is no verified account grant, so routed sessions and production provider dispatch remain gated. The tests use injected providers and grants to exercise those paths.

## Integration

| File | Change |
| --- | --- |
| `electron/live-assistant/controller.js` | Owns one session, one turn, safe events, route revocation, deadlines, mute, and provider orchestration. |
| `electron/live-assistant/budget.js` | Reserves requests and usage against an unexpired main-owned grant and local ceilings. Retains charges and cooldown across sessions for the app process. |
| `electron/live-assistant/ipc.js` | Validates exact request shapes, UUIDs, text and WAV. Checks window, top frame, exact document URL, Electron partition, and navigation epoch. |
| `electron/main.js` | Attaches the registered product window, observes opt-in changes, matches existing call-end notifications by key, disposes on quit, and binds the existing main-process Orpheus adapter. |
| `electron/preload.js` | Exposes named methods under `window.meetscribe.liveAssistant` and an owner-only event subscription. |
| `electron/utils/config.js` | Adds the default-off preference and rejects dotted keys, extra fields, and incorrect types before mixed writes. |
| `tests/live-assistant-ipc.test.js`, `tests/recall-config.test.js` | Exercise ownership, inputs, cancellation, deadlines, budgets, and preference validation. |

The bridge exposes `status`, `start`, `pause`, `resume`, `stop`, `mute`, `inputLost`, `submitText`, `submitAudio`, `speak`, and `onEvent`. The main handler verifies the current registered window and top-level frame before reading payloads. It requires the exact localhost development URL or packaged renderer file URL. Attached partition and document ownership must match. A replacement window, renderer crash, close, cross-document navigation, or same-document change away from the exact URL invalidates the session. The new document must finish loading before it can start another session.

`start` takes `text-only` or `routed` explicitly. Routed mode requires a trusted main-supplied route lease with an abort signal. The renderer cannot attest that a route is verified. Permission loss, device loss or ended input can revoke the current session through the owner-bound `inputLost` method. Route abort also ends the session. A detected meeting key is captured in main at Start, and only a matching call-end event terminates that session. Calls without a detectable meeting key rely on manual Stop, the input and route loss signals, and the session deadline.

Session and turn IDs are generated in main. Session lifetime is 20 minutes and a turn gets at most 35 seconds within that lifetime. Turn commands acknowledge ownership and scheduling. Completion, failure and budget pauses come through events, which may arrive before the invoke response. Each session starts muted. Explicit Speak uses a current turn ID and text approved by a trusted main answer adapter. Pause, mute, expiry and route loss discard queued speech. During playback, cancellation aborts the route consumer and invokes its synchronous `stopPlayback` hook. A cancelled transport retains its dispatch slot until it settles. Late output is discarded. Only bounded identifiers, state and outcome codes cross IPC. Captured audio, prompt, transcript, reply, synthesized WAV, credentials and raw provider errors stay out of state and events.

Audio input requires routed mode. It accepts a bounded `ArrayBuffer` or `Uint8Array` view with `audio/wav`, copies the actual view and validates complete mono 16 kHz PCM16 WAV up to 25 seconds and 800,044 bytes. Text is limited to 2,000 UTF-8 bytes. Main answer preparation and acceptance are synchronous adapter hooks. They must do local work only. Each network operation must go through a separate reservation. The LLM reservation uses the full two-message prompt size in UTF-8 bytes, a 256-token framing allowance, and a 256-token completion cap. The answer request carries a 16,000-byte response limit. Stage 06 supplies live STT and Stage 08 supplies grounded answer processing.

A valid account grant requires a future expiration and integer limits for every charged resource. The applied ceiling is the smaller of the verified remaining account amount and the local cap. Local caps per app process are 12 STT requests, 120 seconds of captured audio, 180 seconds billed, 20 LLM requests, 12,000 reserved tokens, 12 TTS requests and 1,800 characters. STT records both actual length and a conservative 10-second billed minimum per request. Reservations are charged before dispatch and never refunded on cancellation or failure because a remote service can already have received the request. Exhaustion pauses the session. A 429 applies the adapter's `retryAfterMs` with a one-second floor, or 60 seconds if it is absent. Cooldown also applies to subsequent sessions and late 429s from cancelled requests. The controller never retries or selects a paid fallback. Main has no production grant source at this stage. Future account verification must supply an authoritative grant and preserve any upstream grant limits across app restarts. The in-memory ledger itself resets at process exit.

## Verification

The starting tree included the uncommitted Stage 03 work on `main` at `16adf3e780a47c20aa43f7f2fd9485c36a7f2ae2`. Baseline `pnpm.cmd test` reported 945 passed and one failure at `tests/providers.test.js:34`, the existing LLM default-model invariant. The final suite reported 984 passed and the same one failure. An intermediate startup test exposed a URL helper loaded before single-instance rejection. The import was moved after the guard, and the startup test passed in focused and full reruns.

| Command or check | Result |
| --- | --- |
| `pnpm.cmd test tests/live-assistant-ipc.test.js tests/recall-config.test.js tests/startup.test.js tests/live-assistant-proof-audio.test.js tests/live-assistant-proof-harness.test.js tests/orpheus.test.js` | 162 passed across six files. |
| `pnpm.cmd test` | 984 passed, one existing provider invariant failure. |
| `pnpm.cmd run lint` / `pnpm.cmd run build:renderer` | Both launchers hit the existing pnpm engine-store lock permission error. |
| `node node_modules/eslint/bin/eslint.js .` | Passed with zero errors and seven existing updater warnings. |
| `node node_modules/vite/bin/vite.js build` | Passed using the installed Vite CLI. |
| Native Windows x64 Electron 44.7.0 smoke | Passed in a hidden fixture window with a fresh temporary profile and the real preload. Verified same-URL foreign-window rejection, disabled default, route gating, owner pause event and navigation invalidation. No capture or provider request occurred. |
| `git diff --check` | Passed. |

Live account capacity, physical route selection, Google Meet audibility, simultaneous product recording continuity, and installed Stage 04 execution are **NOT TESTED**. Those results cannot be inferred from the native IPC smoke. Stage 05 is the next implementation stage.
