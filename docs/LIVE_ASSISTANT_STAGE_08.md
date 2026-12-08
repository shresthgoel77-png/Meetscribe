# Stage 08 Live Assistant Suggest mode

Settings → Live Assistant now includes session controls and a document list. The user chooses Listen or Start text-only. Listen requires a verified route, verified transcription capacity and explicit consent for system audio. New sessions start in Suggest with speech muted and an empty document selection. Opening Settings, saving the opt-in preference and unmuting never start capture or playback. Pause closes the owned audio stream. Resume opens a new stream for a routed session. Leaving the tab, hiding or minimizing the window, and losing the verified route stop the session. Ordinary focus changes allow the session to continue.

Listen sends bounded speech clips to Groq Whisper. GPT-OSS 20B receives a recognized or typed question, bounded excerpts from explicitly selected document versions, and up to two recent verified turns. History stays in session memory and clears when the selection changes or the session ends. A separate GPT-OSS 20B request checks draft claims against the submitted excerpts. An explicit Speak sends only the short verified English answer to Groq Orpheus. The Settings disclosure explains these transfers before the user starts a session.

Main requires the account grant to identify `openai/gpt-oss-20b` explicitly and reserves capacity before each generation and verification request. The reservation covers the full prompt and the completion cap, including history when present. The existing Groq adapter returns strings. Suggest requests use JSON Object Mode, low reasoning effort, disabled tools, 6,000 prompt bytes, 768 completion tokens, and a 16,000-byte response cap. The adapter preserves Retry-After through its friendly error wrapper. The controller honors the cooldown across sessions and makes no automatic retries or model fallback. [Groq API reference](https://console.groq.com/docs/api-reference) · [Groq reasoning options](https://console.groq.com/docs/reasoning) · [Groq rate limits](https://console.groq.com/docs/rate-limits)

Direct greetings, requests to make commitments or approvals, and questions with no matching evidence skip the LLM. A model proposal can include two atomic claims. Main checks the exact quoted sentence or line against its allowed evidence ID, compares literal names and quantities, checks polarity and conditional terms, and checks for conflicting values in the selected corpus. The remote support check also assesses relevance, roles, quantities and units, conditions, language and conflicts in the submitted excerpts. Main withholds rejected claims and builds the displayed citations from the local corpus. The local conflict checks cover recognizable patterns, and the support check sees only the bounded evidence sent for the turn.

The answer follows the question’s English, Hindi or Hinglish unless the user chooses an English session. Speak requires a complete verified English draft within Orpheus’s 200-character bound, current citations, an unmuted session, and a verified output route. Main checks citations again before synthesis and before playback. A source change clears the draft and cancels pending work.

## Verification

The starting HEAD was `3a9344c48b8b42fac4c3a64f43efc1887a2931f6` with the Stage 07 changes already staged. Stage 07 was committed separately as `6e9f3564fa96d5e47b4f85b353b981ea63192378` during this run. Its committed files match the starting staged changes. The pre-change test suite passed 1,074 tests and reproduced the existing provider default-model failure at `tests/providers.test.js:34`.

The Electron acceptance test uses the built renderer, actual preload and main IPC on Windows x64. It uses a synthetic document, a silent synthetic audio track, a scripted file picker result, mocked Groq HTTP, and mocked synthesis and playback. It exercises keyboard submission, exact quote display, text-only controls, explicit Listen and Speak, route-loss cleanup, and cancellation on tab exit.

| Command | Result |
| --- | --- |
| `pnpm.cmd test tests/live-assistant-suggest.test.js tests/live-assistant-ipc.test.js tests/live-assistant-capture.test.js tests/recall-settings.test.jsx` | 151 passed. Covered conflicting and missing evidence, injected text, multilingual claims, blocked model access, cooldown, source revocation, hide and minimize, and no implicit playback. |
| `pnpm.cmd test` | 1,107 passed and the same baseline provider default-model failure. |
| `node node_modules/eslint/bin/eslint.js .` | Passed with seven existing updater warnings. |
| `node node_modules/vite/bin/vite.js build` | Passed. |
| `node scripts/live-assistant-settings-smoke.js --isolated --suggest` | Passed on Electron 44.7.0. Six mocked LLM requests, one explicit mocked synthesis and playback, and an aborted support check on tab exit. The silent audio track ended on route loss. |
| `node scripts/live-assistant-settings-smoke.js --isolated` | Passed Settings navigation, save and discard, network test cancellation, and light, dark and system theme layout at the checked 800 and 1,100 window widths. |
| `git diff --check` | Passed. |

Live Groq generation and semantic verification, remote audibility and the real Google Meet route are **NOT TESTED**. The product build has no confirmed account grant or verified call audio route. Provider and speech gates continue to enforce those prerequisites.

Changed files are `electron/live-assistant/{controller.js,corpus.js,ipc.js,suggest.js}`, `electron/main.js`, `electron/providers/{llm/groq.js,shared/http.js}`, `renderer/components/settings/{LiveAssistantSection.jsx,LiveAssistantSession.jsx}`, `renderer/lib/liveAssistantInput.js`, `scripts/live-assistant-settings-smoke.js`, `tests/{live-assistant-capture.test.js,live-assistant-ipc.test.js,live-assistant-suggest.test.js}`, and this report.
