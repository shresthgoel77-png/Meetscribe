const { createLiveAssistantController, LIMITS } = require('./controller');
const { inspectUtterance, MAX_AUDIO_BYTES } = require('./utterance');
const { VOICES } = require('../providers/speech/orpheus');
const { CORPUS_ERRORS } = require('./corpus-limits');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_EVENT = 'live-assistant:event';
const PUBLIC_ERRORS = new Set(['INVALID_REQUEST', 'INVALID_AUDIO', 'FORBIDDEN', 'UNAVAILABLE', 'DISABLED', 'BUSY', 'STALE_SESSION',
  'ROUTE_UNVERIFIED', 'PAUSED', 'RATE_LIMITED', 'CAPACITY_UNVERIFIED', 'BUDGET_EXHAUSTED', 'PROVIDER_UNAVAILABLE', 'SPEECH_UNAVAILABLE', 'STALE_TURN',
  'GROQ_KEY_REQUIRED', 'GROQ_ACCESS_DENIED', 'PROVIDER_FAILED', 'CANCELLED', 'TIMEOUT', 'CAPTURE_CONSENT_REQUIRED',
  'NO_SPEECH', 'UTTERANCE_EXPIRED', 'DUPLICATE_UTTERANCE', 'PLAYBACK_SUPPRESSED', 'CONTROLS_HIDDEN', ...CORPUS_ERRORS]);
const LOSS_REASONS = new Set(['PERMISSION_LOST', 'DEVICE_LOST', 'INPUT_ENDED']);
const registrations = new WeakMap();
const fail = code => { throw Object.assign(new Error(code), { code }); };
function exact(value, keys, optional) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      keys.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !keys.includes(key) && !optional.includes(key))) fail('INVALID_REQUEST');
}
function id(value) { if (typeof value !== 'string' || !UUID.test(value)) fail('INVALID_REQUEST'); }
function documentRef({ documentId, versionId }) {
  id(documentId);
  id(versionId);
  return { documentId, versionId };
}
function questionInput(value) {
  if (typeof value !== 'string' || value.length > LIMITS.textBytes || Buffer.byteLength(value) > LIMITS.textBytes || !value.trim()) fail('INVALID_REQUEST');
  return value;
}

function audioInput(audio, mimeType) {
  if (mimeType !== 'audio/wav' || !(audio instanceof ArrayBuffer || audio instanceof Uint8Array) ||
      (audio instanceof Uint8Array && !(audio.buffer instanceof ArrayBuffer)) || audio.byteLength > MAX_AUDIO_BYTES) fail('INVALID_AUDIO');
  // Copy the exact view before validating. The provider never receives the sender's backing buffer.
  const owned = Buffer.from(audio instanceof ArrayBuffer ? new Uint8Array(audio) : audio);
  return { audio: owned, ...inspectUtterance(owned) };
}

function registerLiveAssistantIpc({ ipcMain, getMainWindow, corpus, pickDocuments, controlsVisible = () => true, ...options }) {
  if (registrations.has(ipcMain)) return registrations.get(ipcMain);
  let watch = null;
  let disposed = false;
  let corpusJob = null;
  const handlers = [];

  function ownerAlive(owner) {
    try {
      return !disposed && watch?.ready && watch.epoch === owner.epoch && watch.window === getMainWindow() &&
        !watch.window.isDestroyed() && watch.contents === watch.window.webContents && owner.contents === watch.contents &&
        !owner.contents.isDestroyed() && owner.electronSession === owner.contents.session && owner.frame === owner.contents.mainFrame &&
        owner.frame.parent === null && !owner.frame.detached && owner.frame.url === watch.url;
    } catch { return false; }
  }
  const controller = createLiveAssistantController({ ...options, ownerAlive, corpus, controlsVisible: () => Boolean(watch && controlsVisible(watch.window)),
    send(owner, payload) { try { owner.frame.send(STATUS_EVENT, payload); } catch { invalidate(); } },
  });
  function invalidate() {
    corpusJob?.abort.abort();
    if (!watch) return;
    const owner = watch.owner;
    watch.ready = false;
    watch.owner = null;
    watch.epoch++;
    if (owner) controller.invalidate(owner);
  }
  function detach() {
    if (!watch) return;
    invalidate();
    for (const [name, listener] of watch.listeners) watch.contents.removeListener(name, listener);
    for (const name of ['hide', 'minimize']) watch.window.removeListener(name, watch.hidden);
    watch.window.removeListener('closed', detach);
    watch = null;
  }
  function attachMainWindow(window, rendererUrl) {
    if (disposed || window !== getMainWindow()) return;
    detach();
    const contents = window.webContents;
    const url = new URL(rendererUrl).href;
    const current = { window, contents, url, epoch: 0, ready: false, owner: null };
    watch = current;
    const nav = (details, _url, isInPlace, isMainFrame) => {
      if ((details?.isMainFrame ?? isMainFrame) && !(details?.isSameDocument ?? isInPlace)) invalidate();
    };
    const inPage = (details, nextUrl, isMainFrame) => {
      if ((details?.isMainFrame ?? isMainFrame) && (details?.url ?? nextUrl) !== url) invalidate();
    };
    const loaded = () => {
      // Capture the exact frame and partition only after this document finishes loading.
      try {
        const frame = contents.mainFrame;
        if (frame?.url !== url || frame.parent !== null || frame.detached) return;
        current.owner = { frame, contents, electronSession: contents.session, epoch: current.epoch };
        current.ready = true;
      } catch { invalidate(); }
    };
    current.listeners = [['did-start-navigation', nav], ['did-navigate-in-page', inPage], ['did-finish-load', loaded],
      ['render-process-gone', invalidate], ['destroyed', detach]];
    current.hidden = () => { if (current.owner) controller.controlsHidden(current.owner); };
    for (const name of ['hide', 'minimize']) window.on(name, current.hidden);
    for (const [name, listener] of current.listeners) contents.on(name, listener);
    window.once('closed', detach);
  }
  function handle(name, keys, action, optional = []) {
    const channel = `live-assistant:${name}`;
    handlers.push(channel);
    const failure = error => ({ ok: false, code: PUBLIC_ERRORS.has(error?.code) ? error.code : 'UNAVAILABLE' });
    ipcMain.handle(channel, (event, data = {}) => {
      try {
        const owner = watch?.owner;
        if (!owner || event?.sender !== owner.contents || event.senderFrame !== owner.frame || !ownerAlive(owner)) fail('FORBIDDEN');
        exact(data, keys, optional);
        if (keys.includes('sessionId')) id(data.sessionId);
        if (keys.includes('turnId')) id(data.turnId);
        if (keys.includes('testId')) id(data.testId);
        const value = action(owner, data);
        if (value instanceof Promise) return value.then(result => ({ ok: true, value: result }), failure);
        return { ok: true, ...(value === undefined ? {} : { value }) };
      } catch (error) {
        return failure(error);
      }
    });
  }
  const corpusAccess = () => !options.isAvailable() || !corpus ? 'UNAVAILABLE' : !options.getEnabled() ? 'DISABLED' : null;
  function requireCorpus(owner) {
    if (!ownerAlive(owner)) fail('FORBIDDEN');
    const closed = corpusAccess();
    if (closed) fail(closed);
  }
  async function mutateCorpus(owner, action) {
    requireCorpus(owner);
    if (corpusJob) fail('CORPUS_BUSY');
    const abort = new AbortController();
    const job = { owner, abort };
    corpusJob = job;
    try {
      return await action({ signal: abort.signal, assertActive() {
        if (abort.signal.aborted || !ownerAlive(owner) || corpusAccess()) fail('CANCELLED');
      } });
    } finally { corpusJob = null; }
  }
  async function pick(multiple, scope) {
    if (!pickDocuments) fail('PICKER_UNAVAILABLE');
    let paths;
    try { paths = await pickDocuments(getMainWindow(), multiple); }
    catch { scope.assertActive(); fail('PICK_FAILED'); }
    scope.assertActive();
    if (!Array.isArray(paths) || paths.some(file => typeof file !== 'string' || !file) || (!multiple && paths.length > 1)) fail('PICK_FAILED');
    if (paths.length > corpus.limits.files) fail('FILE_COUNT_LIMIT');
    return paths;
  }
  const unsubscribeCorpus = corpus?.subscribe(controller.refresh);
  handle('status', [], owner => controller.status(owner));
  handle('test-orpheus', ['testId', 'voice'], (owner, { testId, voice }) => {
    if (!VOICES.includes(voice)) fail('INVALID_REQUEST');
    return controller.testOrpheus(owner, testId, voice);
  });
  handle('cancel-test', ['testId'], (owner, { testId }) => controller.cancelTest(owner, testId));
  handle('start', ['mode'], (owner, { mode, language = 'auto', acknowledgeAllSystem = false }) => {
    if (mode !== 'text-only' && mode !== 'routed') fail('INVALID_REQUEST');
    if (!['auto', 'en'].includes(language) || typeof acknowledgeAllSystem !== 'boolean') fail('INVALID_REQUEST');
    return controller.start(owner, mode, language, acknowledgeAllSystem);
  }, ['language', 'acknowledgeAllSystem']);
  for (const command of ['pause', 'resume', 'stop']) {
    handle(command, ['sessionId'], (owner, { sessionId }) => controller[command](owner, sessionId));
  }
  handle('mute', ['sessionId', 'muted'], (owner, { sessionId, muted }) => {
    if (typeof muted !== 'boolean') fail('INVALID_REQUEST');
    controller.mute(owner, sessionId, muted);
  });
  handle('input-lost', ['sessionId', 'reason'], (owner, { sessionId, reason }) => {
    if (!LOSS_REASONS.has(reason)) fail('INVALID_REQUEST');
    controller.loss(owner, sessionId, reason);
  });
  handle('submit-text', ['sessionId', 'text'], (owner, { sessionId, text }) => controller.submit(owner, sessionId, () => ({ text: questionInput(text) })));
  handle('submit-audio', ['sessionId', 'audio', 'mimeType', 'utteranceId', 'capturedAt'], (owner, { sessionId, audio, mimeType, utteranceId, capturedAt }) => controller.submit(owner, sessionId, mode => {
    if (mode !== 'routed') fail('ROUTE_UNVERIFIED');
    id(utteranceId);
    if (!Number.isSafeInteger(capturedAt) || capturedAt < 0) fail('INVALID_REQUEST');
    return { ...audioInput(audio, mimeType), utteranceId, capturedAt };
  }));
  handle('speak', ['sessionId', 'turnId'], (owner, { sessionId, turnId }) => controller.speak(owner, sessionId, turnId));

  handle('documents:list', [], async owner => {
    requireCorpus(owner);
    const documents = await corpus.list();
    requireCorpus(owner);
    return documents;
  });
  handle('documents:import', [], owner => mutateCorpus(owner, async scope => {
    const paths = await pick(true, scope);
    return paths.length ? corpus.importPicked(paths, scope) : { imported: [], rejected: [] };
  }));
  handle('documents:replace', ['documentId', 'versionId'], (owner, request) => mutateCorpus(owner, async scope => {
    const ref = documentRef(request);
    await corpus.list();
    scope.assertActive();
    corpus.validateSelection([ref]);
    const paths = await pick(false, scope);
    return paths.length ? corpus.replacePicked(ref, paths[0], scope) : null;
  }));
  handle('documents:remove', ['documentId', 'versionId'], (owner, request) =>
    mutateCorpus(owner, scope => corpus.remove(documentRef(request), scope)));
  handle('documents:select', ['sessionId', 'sources'], (owner, { sessionId, sources }) => {
    requireCorpus(owner);
    if (!Array.isArray(sources) || sources.length > corpus.limits.files) fail('INVALID_REQUEST');
    for (const source of sources) exact(source, ['documentId', 'versionId'], []);
    return controller.selectSources(owner, sessionId, sources.map(documentRef));
  });
  handle('documents:retrieve', ['sessionId', 'question'], (owner, { sessionId, question }) => {
    requireCorpus(owner);
    return controller.retrieveSources(owner, sessionId, questionInput(question));
  });
  handle('documents:resolve', ['sessionId', 'documentId', 'versionId', 'passageId'], (owner, request) => {
    requireCorpus(owner);
    if (typeof request.passageId !== 'string' || !/^[0-9a-f]{32}$/.test(request.passageId)) fail('INVALID_REQUEST');
    return controller.resolveSource(owner, request.sessionId, documentRef(request), request.passageId);
  });

  const registration = { attachMainWindow, meetingEnded: controller.meetingEnded,
    refresh() {
      if (corpusJob && (!ownerAlive(corpusJob.owner) || corpusAccess())) corpusJob.abort.abort();
      controller.refresh();
    },
    dispose() {
      if (disposed) return;
      controller.dispose();
      disposed = true;
      corpusJob?.abort.abort();
      unsubscribeCorpus?.();
      detach();
      for (const channel of handlers) ipcMain.removeHandler(channel);
      registrations.delete(ipcMain);
    },
  };
  registrations.set(ipcMain, registration);
  return registration;
}

module.exports = { registerLiveAssistantIpc };
