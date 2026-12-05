const { createLiveAssistantController, LIMITS } = require('./controller');
const { inspectUtterance, MAX_AUDIO_BYTES } = require('./utterance');
const { VOICES } = require('../providers/speech/orpheus');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_EVENT = 'live-assistant:event';
const PUBLIC_ERRORS = new Set(['INVALID_REQUEST', 'INVALID_AUDIO', 'FORBIDDEN', 'UNAVAILABLE', 'DISABLED', 'BUSY', 'STALE_SESSION',
  'ROUTE_UNVERIFIED', 'PAUSED', 'RATE_LIMITED', 'CAPACITY_UNVERIFIED', 'BUDGET_EXHAUSTED', 'PROVIDER_UNAVAILABLE', 'SPEECH_UNAVAILABLE', 'STALE_TURN',
  'GROQ_KEY_REQUIRED', 'GROQ_ACCESS_DENIED', 'PROVIDER_FAILED', 'CANCELLED', 'TIMEOUT', 'CAPTURE_CONSENT_REQUIRED',
  'NO_SPEECH', 'UTTERANCE_EXPIRED', 'DUPLICATE_UTTERANCE', 'PLAYBACK_SUPPRESSED']);
const LOSS_REASONS = new Set(['PERMISSION_LOST', 'DEVICE_LOST', 'INPUT_ENDED']);
const registrations = new WeakMap();
const fail = code => { throw Object.assign(new Error(code), { code }); };
function exact(value, keys, optional) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      keys.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !keys.includes(key) && !optional.includes(key))) fail('INVALID_REQUEST');
}
function id(value) { if (typeof value !== 'string' || !UUID.test(value)) fail('INVALID_REQUEST'); }

function audioInput(audio, mimeType) {
  if (mimeType !== 'audio/wav' || !(audio instanceof ArrayBuffer || audio instanceof Uint8Array) ||
      (audio instanceof Uint8Array && !(audio.buffer instanceof ArrayBuffer)) || audio.byteLength > MAX_AUDIO_BYTES) fail('INVALID_AUDIO');
  // Copy the exact view before validating. The provider never receives the sender's backing buffer.
  const owned = Buffer.from(audio instanceof ArrayBuffer ? new Uint8Array(audio) : audio);
  return { audio: owned, ...inspectUtterance(owned) };
}

function registerLiveAssistantIpc({ ipcMain, getMainWindow, ...options }) {
  if (registrations.has(ipcMain)) return registrations.get(ipcMain);
  let watch = null;
  let disposed = false;
  const handlers = [];

  function ownerAlive(owner) {
    try {
      return !disposed && watch?.ready && watch.epoch === owner.epoch && watch.window === getMainWindow() &&
        !watch.window.isDestroyed() && watch.contents === watch.window.webContents && owner.contents === watch.contents &&
        !owner.contents.isDestroyed() && owner.electronSession === owner.contents.session && owner.frame === owner.contents.mainFrame &&
        owner.frame.parent === null && !owner.frame.detached && owner.frame.url === watch.url;
    } catch { return false; }
  }
  const controller = createLiveAssistantController({ ...options, ownerAlive,
    send(owner, payload) { try { owner.frame.send(STATUS_EVENT, payload); } catch { invalidate(); } },
  });
  function invalidate() {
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
  handle('submit-text', ['sessionId', 'text'], (owner, { sessionId, text }) => controller.submit(owner, sessionId, () => {
    if (typeof text !== 'string' || text.length > LIMITS.textBytes || Buffer.byteLength(text) > LIMITS.textBytes || !text.trim()) fail('INVALID_REQUEST');
    return { text };
  }));
  handle('submit-audio', ['sessionId', 'audio', 'mimeType', 'utteranceId', 'capturedAt'], (owner, { sessionId, audio, mimeType, utteranceId, capturedAt }) => controller.submit(owner, sessionId, mode => {
    if (mode !== 'routed') fail('ROUTE_UNVERIFIED');
    id(utteranceId);
    if (!Number.isSafeInteger(capturedAt) || capturedAt < 0) fail('INVALID_REQUEST');
    return { ...audioInput(audio, mimeType), utteranceId, capturedAt };
  }));
  handle('speak', ['sessionId', 'turnId'], (owner, { sessionId, turnId }) => controller.speak(owner, sessionId, turnId));
  const registration = { attachMainWindow, refresh: controller.refresh, meetingEnded: controller.meetingEnded,
    dispose() {
      if (disposed) return;
      controller.dispose();
      disposed = true;
      detach();
      for (const channel of handlers) ipcMain.removeHandler(channel);
      registrations.delete(ipcMain);
    },
  };
  registrations.set(ipcMain, registration);
  return registration;
}

module.exports = { registerLiveAssistantIpc };
