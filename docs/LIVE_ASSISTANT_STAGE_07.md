# Stage 07 Live Assistant document retrieval

On Windows x64, the opt-in Live Assistant exposes document operations through `meetscribe.liveAssistant.documents`. Main opens the file picker for TXT, Markdown and text-layer PDFs. The trusted top frame receives opaque document, version and passage IDs. Import and replacement use paths returned by the picker, and file paths stay in main and its extraction worker. Owner loss, navigation, disabling the feature and quit cancel pending imports. A result from a picker that closes after cancellation is discarded.

The indexed snapshots live in `userData/live-assistant/corpus-v1.json`, separate from `novameet.db`, Notes and Meeting Recall. A SHA-256 hash of the imported bytes shares one index among identical files. Different display titles retain their own document and version IDs. Reimporting the same title, format and bytes returns the existing document. Editing the original on disk has no effect on its snapshot. Replacement of a changed snapshot preserves its document ID and issues a new version ID. Removing the last document with a hash removes that content from the index.

TXT and Markdown support UTF-8 and BOM-marked UTF-16. Markdown excerpts retain heading locators. PDF excerpts retain one-based page numbers. The included offsets are UTF-16 offsets into the decoded document or extracted PDF page, and the passage ID stays stable for that version and range. PDF processing uses the text layer in a Node worker with `unpdf` pinned at 3.0.0. Image-only and blank PDFs return `PDF_NO_TEXT`. Unreadable, malformed, password-protected and oversized PDFs have separate error codes. [unpdf text extraction](https://github.com/unjs/unpdf#readme)

| Limit | Value |
| --- | --- |
| Picked files per import and stored documents | 12 |
| Input bytes per file and combined accepted bytes | 5 MiB per file and 20 MiB per corpus, including aliases |
| PDF pages | 60 per file |
| Worker extraction and whole import | 8 seconds per file and 24 seconds per batch after the picker closes |
| Extracted text and index | 256 KiB of decoded text per file, 1,200 indexed passages and 4 MiB of serialized index |
| Query and evidence | 2,000 UTF-8 bytes and 24 distinct query terms, with up to five excerpts of 760 UTF-8 bytes each |

Each new session starts with an empty selection. Retrieval ranks passages from selected versions only. It favors exact lexical matches, preserves the original query terms, equates ASCII and Devanagari digits, and uses a fixed English, Hindi and Hinglish vocabulary for common meeting terms. It returns three to five passages when enough relevant matches exist and fewer when evidence is sparse. Changing the selection cancels the active turn, clears queued speech and stops active playback. Replacing or deleting a selected document revokes its old citations immediately. A replacement needs explicit selection. An unchanged selection or a write to an unselected document leaves the active turn in place.

## Verification

Started with a clean tree at `3a9344c48b8b42fac4c3a64f43efc1887a2931f6` on Windows x64 with Node 24.20.0 and the repo's pinned pnpm 12.3.4. The pre-change `pnpm.cmd test` run passed 1,048 tests and reproduced the failure at `tests/providers.test.js:34` for the LLM provider default-model invariant.

| Command | Result |
| --- | --- |
| `pnpm.cmd install --frozen-lockfile --ignore-scripts` | Passed. The manifest and lockfile add one parser with no required peer packages. The local Electron 44.7.0 runtime was restored with `node node_modules/electron/install.js`. |
| `pnpm.cmd test tests/live-assistant-corpus.test.js tests/live-assistant-ipc.test.js tests/live-assistant-capture.test.js tests/pdf-export.test.js` | 98 passed. Covered formats, parse failures, caps, duplicate bytes, exact locators, mixed-language matches, owner and session isolation, cancellation and source revocation. |
| `pnpm.cmd test` | 1,074 passed and the same baseline LLM provider default-model failure. |
| `node scripts/live-assistant-corpus-smoke.js --isolated` | Passed on Windows x64 with Electron 44.7.0. The temporary ASAR used the real export service, preload, main IPC and extraction worker. It imported a two-page PDF created with `printToPDF` and resolved an exact excerpt on page 2. The fixture supplied the picker result and removed its temporary profile. |
| `node node_modules/eslint/bin/eslint.js .` | Passed with seven existing updater warnings. |
| `node node_modules/vite/bin/vite.js build` | Passed. |
| `git diff --check` | Passed. |

An initial overlapping run timed out several multi-file tests at the runner's five-second default. The corpus suites now allow time for the bounded import window, and the focused and full test commands above ran separately. The application deadlines are unchanged.

The actual picker interaction and a full installer were **NOT TESTED**. Stage 07 uses local documents, and automated tests use synthetic files and mocked answer and speech providers. Live-call routing, provider-capacity and speech gates remain active. User-facing corpus controls belong to Stage 08.

Changed files are `electron/live-assistant/{controller.js,ipc.js,corpus.js,corpus-extraction.js,corpus-file.js,corpus-index.js,corpus-limits.js,corpus-worker.js}`, `electron/{main.js,preload.js}`, `renderer/lib/liveAssistantInput.js`, `package.json`, `pnpm-lock.yaml`, `scripts/live-assistant-corpus-smoke.js`, `tests/{live-assistant-capture.test.js,live-assistant-corpus.test.js,live-assistant-ipc.test.js}`, and this report.
