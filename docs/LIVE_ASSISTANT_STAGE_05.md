# Stage 05 Live Assistant settings

Live Assistant is the fifth Settings tab, after Meeting Recall and before Integrations. The other six tabs retain their order. The Settings page uses its existing header, horizontal tab scroll, selected icon, saved tab key, cards and SaveBar. Each tab has an accessible relationship to its panel. The existing Settings layout and the order in the Stage 05 prompt supplied the reference for this change. No reference screenshot was attached to this turn.

The saved preference now includes opt-in, English as the available language, and one of the six voices accepted by the Orpheus adapter. Profiles with the Stage 04 opt-in alone receive English and Hannah defaults. These preferences share global Save, Discard and the unsaved navigation guard. Main validates the namespace before mixed writes. The existing Recall shortcut conflict path still handles Recall independently. Saving the preferences does not start a Live Assistant session or test.

Windows x64 shows setup controls. Other platforms show a static availability message in the same discoverable tab. Main reports whether a saved Groq key is configured and applies the Stage 04 budget and verified account grant to the explicit network test. The UI directs users to the existing Notes provider settings. Main sends a fixed sentence and the selected voice through the existing Orpheus adapter, then returns only the network outcome. The current checkout still has no verified Groq grant. The test remains blocked in production until that grant exists.

The Google Meet setup explains the CABLE Output microphone and physical headphones routing. An explicit Find action lists CABLE Input outputs with concrete device IDs. The tone test requires an explicit selection and consent. It uses the Stage 03 sink verification and known WAV. Local playback completion and the participant's reported result appear separately from network synthesis. The participant response stays local to the current panel and does not certify a production route. Leaving Live Assistant, discarding, or turning off the draft setting cancels owned tests and ignores late results. Production meeting speech remains gated by the incomplete Stage 03 proof.

## Verification

The starting tree contained the uncommitted Stage 03 and Stage 04 work at `16adf3e780a47c20aa43f7f2fd9485c36a7f2ae2`. The full suite baseline from Stage 04 was 984 passing tests and one failure in the provider default-model invariant. Stage 05 has 1,004 passing tests with the same single failure at `tests/providers.test.js:34`.

| Check | Result |
| --- | --- |
| `pnpm.cmd test tests/recall-settings.test.jsx tests/recall-config.test.js tests/live-assistant-ipc.test.js tests/recall-shortcut.test.js` | 137 passed. Covers the seven-tab order, restored tab, form, cancellation, flag-off behavior, config migration and validation, test outcome separation, and main ownership and budget. |
| `pnpm.cmd test` | 1,004 passed. The existing provider default-model failure remains. |
| `pnpm.cmd run lint` and `pnpm.cmd run build:renderer` | Environment blocked both pnpm launchers at the engine-store lock. |
| `node node_modules/eslint/bin/eslint.js .` | No errors and the same seven unrelated updater warnings. |
| `node node_modules/vite/bin/vite.js build` | Passed with the installed Vite CLI. |
| `node scripts/live-assistant-proof-smoke.js --isolated` | Passed using the rebuilt shared audio code. Vite split the helper into a shared bundle, so the Stage 03 package builder's explicit file list now includes it. |
| `node scripts/live-assistant-settings-smoke.js --isolated` | Passed with the full product renderer, real preload, temporary profile and mock providers. Verified mouse clicks, ArrowRight, visible focus, restored selection, Save, Discard, no dispatch on Save, and abort on tab exit. Checked light and dark in 800- and 1100-pixel windows and system theme resolving dark. Windows rounded the offscreen viewports to 801 and 1101 CSS px. The narrow tab strip scrolled to the final label. |
| `git diff --check` | Passed. |

The native harness writes its evidence under ignored `dist/live-assistant-settings-evidence/`. It blocks network and audio permissions and uses a mocked Orpheus request. Live Orpheus synthesis, actual VB-CABLE playback, Google Meet audibility and installed-app execution are **NOT TESTED** in Stage 05. Stage 06 is next.

Changed files for this stage are `electron/live-assistant/{controller.js,ipc.js,preferences.json}`, `electron/{main.js,preload.js,utils/config.js}`, `renderer/components/{Settings.jsx,settings/LiveAssistantSection.jsx,ui/index.jsx}`, `renderer/lib/liveAssistantSettings.js`, `scripts/{build-live-assistant-proof.js,live-assistant-settings-smoke.js}`, `tests/{live-assistant-ipc.test.js,recall-config.test.js,recall-settings.test.jsx}`, and this report.
