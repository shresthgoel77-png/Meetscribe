import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { registerLiveAssistantIpc } = require('../electron/live-assistant/ipc');
const { LIMITS } = require('../electron/live-assistant/controller');
const { createLiveAssistantCorpus } = require('../electron/live-assistant/corpus');
const { MODEL, prepareSuggest } = require('../electron/live-assistant/suggest');
const groq = require('../electron/providers/llm/groq');
const URL = 'file:///C:/Program%20Files/MeetScribe/resources/app.asar/dist/renderer/index.html';
const STALE = 'd4ba45c8-d148-4283-894f-16f538f3c462';
const limits = { sttRequests: 12, sttAudioMs: 120000, sttBilledMs: 180000, llmRequests: 20, llmTokens: 12000, ttsRequests: 12, ttsCharacters: 1800 };
const makeFrame = url => ({ url, parent: null, detached: false, send: vi.fn() });
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const registrations = [];
const tempRoots = [];

function windowFixture(url = URL) {
  const contents = Object.assign(new EventEmitter(), { mainFrame: makeFrame(url), session: {}, isDestroyed: () => false });
  return Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
}

function fixture({ url = URL, enabled = true, available = true, routeVerified = false, grantLimits = limits, groqKeyConfigured = false,
  llmModel, corpus, pickDocuments } = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn), removeHandler: channel => handlers.delete(channel) };
  const windows = { active: windowFixture(url) };
  const routeSignal = new AbortController();
  const route = { signal: routeSignal.signal, play: vi.fn(async () => {}), stopPlayback: vi.fn() };
  const policy = { enabled, available, visible: true, routeVerified,
    grant: grantLimits ? { expiresAt: Date.now() + 3600000, llmModel, limits: grantLimits } : null };
  const providers = {
    transcribe: vi.fn(async () => 'Remote speech sample'),
    prepareAnswer: vi.fn(text => ({ systemPrompt: 'Answer with the supplied evidence.', userPrompt: text, accept: () => ({ speechText: 'Verified draft.' }) })),
    generate: vi.fn(async () => 'provider secret response fixture'),
    synthesize: vi.fn(async () => ({ audio: Uint8Array.of(1, 2, 3), privateProviderField: 'fixture' })),
  };
  const options = { ipcMain, getMainWindow: () => windows.active, getEnabled: () => policy.enabled, isAvailable: () => policy.available,
    getGroqKeyConfigured: () => groqKeyConfigured, controlsVisible: () => policy.visible, corpus, pickDocuments,
    getVerifiedRoute: vi.fn(() => policy.routeVerified ? route : null), getMeetingKey: () => 'matched-call', getAccountGrant: () => policy.grant, providers };
  const registration = registerLiveAssistantIpc(options);
  registrations.push(registration);
  function attach(win = windows.active) { registration.attachMainWindow(win, url); win.webContents.emit('did-finish-load'); }
  attach();
  const event = () => ({ sender: windows.active.webContents, senderFrame: windows.active.webContents.mainFrame });
  const call = (name, body, sender = event()) => handlers.get(`live-assistant:${name}`)(sender, body);
  const start = (mode = 'text-only', language = 'auto') => {
    const reply = call('start', { mode, language, acknowledgeAllSystem: mode === 'routed' });
    expect(reply.ok).toBe(true);
    return reply.value.sessionId;
  };
  return { call, start, event, registration, providers, policy, route, routeSignal, windows, attach, options, handlers,
    events: () => event().senderFrame.send.mock.calls.map(([, payload]) => payload) };
}
afterEach(async () => {
  for (const registration of registrations.splice(0)) registration.dispose();
  vi.useRealTimers();
  await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })));
});

const docRef = ({ documentId, versionId }) => ({ documentId, versionId });
async function corpusFixture({ extract, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'meetscribe-corpus-ipc-'));
  tempRoots.push(root);
  const paths = [join(root, 'Agenda.md'), join(root, 'Unselected.txt')];
  await Promise.all([writeFile(paths[0], '# Delivery\nNeha approved 42 units.'), writeFile(paths[1], 'Neha approved 99 private units.')]);
  const corpus = createLiveAssistantCorpus({ directory: join(root, 'live-assistant'), extract });
  const pickDocuments = vi.fn(async () => paths);
  const env = fixture({ ...options, corpus, pickDocuments });
  const add = async () => {
    const result = await env.call('documents:import');
    expect(result).toMatchObject({ ok: true, value: { rejected: [] } });
    return result.value.imported;
  };
  return { ...env, corpus, pickDocuments, paths, add };
}

function wav(ms = 100, rate = 16000, amplitude = 2000) {
  const dataBytes = ms * rate / 1000 * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(dataBytes, 40);
  for (let offset = 44; offset < buffer.length; offset += 2) buffer.writeInt16LE(amplitude, offset);
  return buffer;
}
const clip = (sessionId, audio = wav(), extra = {}) => ({ sessionId, audio, mimeType: 'audio/wav', utteranceId: randomUUID(), capturedAt: Date.now(), ...extra });

describe('Live Assistant IPC ownership and gating', () => {
  it.each(['disabled', 'unavailable'])('rejects %s work before route lookup or provider calls', gate => {
    const env = fixture({ enabled: gate !== 'disabled', available: gate !== 'unavailable', routeVerified: true });
    expect(env.call('status').value.session).toBeNull();
    expect(env.call('start', { mode: 'routed' })).toEqual({ ok: false, code: gate.toUpperCase() });
    expect(env.call('submit-text', { sessionId: STALE, text: 'hello' }).code).toBe(gate.toUpperCase());
    expect(env.options.getVerifiedRoute).not.toHaveBeenCalled();
    expect(Object.values(env.providers).every(mock => !mock.mock.calls.length)).toBe(true);
    expect(env.events()).toEqual([]);
  });
  it.each([URL, 'http://localhost:5173/'])('accepts only the current top frame and exact location %s', url => {
    const env = fixture({ url });
    const event = env.event();
    for (const bad of [{ ...event, sender: windowFixture(url).webContents }, { ...event, senderFrame: makeFrame(url) }]) {
      expect(env.call('status', undefined, bad).code).toBe('FORBIDDEN');
    }
    for (const bad of [`${url}?fake=1`, `${url}#fragment`, url.replace('index.html', 'recall.html').replace('localhost', '127.0.0.1')]) {
      event.senderFrame.url = bad;
      expect(env.call('start', { mode: 'text-only' }).code).toBe('FORBIDDEN');
    }
    event.senderFrame.url = url;
    event.senderFrame.detached = true;
    expect(env.call('status').code).toBe('FORBIDDEN');
    event.senderFrame.detached = false;
    event.senderFrame.parent = {};
    expect(env.call('status').code).toBe('FORBIDDEN');
    event.senderFrame.parent = null;
    const partition = event.sender.session;
    event.sender.session = {};
    expect(env.call('status').code).toBe('FORBIDDEN');
    event.sender.session = partition;
    expect(env.call('status').ok).toBe(true);
  });
  it('requires a main-owned route or explicit text-only mode and binds opaque IDs to the session', () => {
    const env = fixture();
    expect(env.call('start', { mode: 'routed', routeVerified: true }).code).toBe('INVALID_REQUEST');
    expect(env.call('start', { mode: 'routed' }).code).toBe('ROUTE_UNVERIFIED');
    expect(env.call('start', {}).code).toBe('INVALID_REQUEST');
    const id = env.start();
    expect(env.call('start', { mode: 'text-only' }).code).toBe('BUSY');
    expect(env.call('pause', { sessionId: STALE }).code).toBe('STALE_SESSION');
    expect(env.call('mute', { sessionId: id, muted: 'false' }).code).toBe('INVALID_REQUEST');
    expect(env.call('submit-text', { sessionId: id, text: 'é'.repeat(1001) }).code).toBe('INVALID_REQUEST');
    expect(env.call('submit-audio', clip(id)).code).toBe('ROUTE_UNVERIFIED');
    expect(env.call('speak', { sessionId: id, turnId: STALE }).code).toBe('SPEECH_UNAVAILABLE');
    expect(env.call('stop', { sessionId: id }).ok).toBe(true);
    expect(env.call('pause', { sessionId: id }).code).toBe('STALE_SESSION');
    expect(env.start()).not.toBe(id);
  });
  it('isolates navigation, reload and replaced windows from old owners', () => {
    const env = fixture();
    const id = env.start();
    const old = env.event();
    old.sender.emit('did-start-navigation', { isMainFrame: false });
    old.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(env.call('status').value.session.sessionId).toBe(id);
    old.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(env.call('start', { mode: 'text-only' }, old).code).toBe('FORBIDDEN');
    old.sender.mainFrame = makeFrame(URL);
    old.sender.emit('did-finish-load');
    expect(env.call('status', undefined, old).code).toBe('FORBIDDEN');
    expect(env.call('status').value.session).toBeNull();
    env.start();
    env.windows.active = windowFixture(); env.attach();
    expect(old.sender.listenerCount('did-start-navigation')).toBe(0);
    expect(env.call('status').value.session).toBeNull();
    expect(env.call('status', undefined, old).code).toBe('FORBIDDEN');
  });
  it('posts only bounded owner events and removes handlers and listeners on dispose', async () => {
    const env = fixture();
    expect(registerLiveAssistantIpc(env.options)).toBe(env.registration);
    const id = env.start();
    env.call('submit-text', { sessionId: id, text: 'private question fixture' });
    await settle();
    expect(env.events()).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn-ended', reason: 'COMPLETED', sessionId: id })]));
    expect(JSON.stringify(env.events())).not.toMatch(/private question|secret response|matched-call|audio/);
    env.registration.dispose(); env.registration.dispose();
    expect(env.handlers.size).toBe(0);
    expect(env.event().sender.listenerCount('did-finish-load')).toBe(0);
  });
});

describe('Live Assistant turns, cancellation and budgets', () => {
  it('requires approved loopback and a verified STT budget before starting a routed session', () => {
    const approved = fixture({ routeVerified: true });
    expect(approved.call('start', { mode: 'routed' }).code).toBe('CAPTURE_CONSENT_REQUIRED');
    const noGrant = fixture({ routeVerified: true, grantLimits: null });
    expect(noGrant.call('start', { mode: 'routed', acknowledgeAllSystem: true }).code).toBe('CAPACITY_UNVERIFIED');
    expect(noGrant.providers.transcribe).not.toHaveBeenCalled();
  });

  it('drops silence, stale timestamps, duplicate IDs and repeated WAVs before metering', async () => {
    const env = fixture({ routeVerified: true });
    const id = env.start('routed', 'en');
    expect(env.call('submit-audio', clip(id, wav(100, 16000, 0))).code).toBe('NO_SPEECH');
    expect(env.call('submit-audio', clip(id, wav(), { capturedAt: Date.now() - 5001 })).code).toBe('UTTERANCE_EXPIRED');
    expect(env.call('submit-audio', clip(id, wav(), { capturedAt: Date.now() + 1000 })).code).toBe('UTTERANCE_EXPIRED');
    const recorded = clip(id);
    expect(env.call('submit-audio', recorded).ok).toBe(true);
    await settle();
    expect(env.call('submit-audio', { ...recorded, audio: wav(100, 16000, 2456) }).code).toBe('DUPLICATE_UTTERANCE');
    expect(env.call('submit-audio', clip(id)).code).toBe('DUPLICATE_UTTERANCE');
    expect(env.providers.transcribe).toHaveBeenCalledExactlyOnceWith({ audio: recorded.audio, language: 'en', signal: expect.any(AbortSignal) });
    expect(env.call('status').value.sttUsage.requests).toBe(1);
  });

  it('retains a 429 cooldown, pauses the routed session and drops work during pause', async () => {
    vi.useFakeTimers();
    const env = fixture({ routeVerified: true });
    const id = env.start('routed');
    env.providers.transcribe.mockRejectedValueOnce(Object.assign(new Error('private'), { status: 429, retryAfterMs: 23000 }));
    expect(env.call('submit-audio', clip(id)).ok).toBe(true);
    await settle();
    expect(env.call('status').value.retryAt).toBe(Date.now() + 23000);
    expect(env.call('submit-audio', clip(id)).code).toBe('PAUSED');
    expect(env.call('resume', { sessionId: id }).code).toBe('RATE_LIMITED');
    expect(env.providers.transcribe).toHaveBeenCalledOnce();
    expect(env.providers.prepareAnswer).not.toHaveBeenCalled();
  });

  it('discards empty provider text and supports STT without a later-stage answer provider', async () => {
    const env = fixture({ routeVerified: true });
    const id = env.start('routed');
    env.options.providers.prepareAnswer = null;
    env.options.providers.generate = null;
    env.providers.transcribe.mockResolvedValueOnce('  ');
    env.call('submit-audio', clip(id)); await settle();
    expect(env.events().at(-1)).toMatchObject({ type: 'turn-ended', reason: 'NO_SPEECH' });
    env.call('submit-audio', clip(id, wav(100, 16000, 3100))); await settle();
    expect(env.events().at(-1)).toMatchObject({ type: 'turn-ended', reason: 'COMPLETED' });
    expect(JSON.stringify(env.events())).not.toContain('Remote speech sample');
  });

  it('rejects an utterance that overlapped speech playback or its 900 ms tail even if submitted later', async () => {
    vi.useFakeTimers();
    const env = fixture({ routeVerified: true });
    const id = env.start('routed');
    env.call('mute', { sessionId: id, muted: false });
    const answer = env.call('submit-text', { sessionId: id, text: 'question' }); await settle();
    env.call('speak', { sessionId: id, turnId: answer.value.turnId }); await settle();
    await vi.advanceTimersByTimeAsync(950);
    expect(env.call('submit-audio', clip(id)).code).toBe('PLAYBACK_SUPPRESSED');
    expect(env.providers.transcribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(env.call('submit-audio', clip(id)).ok).toBe(true);
    await settle();
  });

  it('validates and copies bounded PCM before STT, charging billed and actual duration', async () => {
    const env = fixture({ routeVerified: true, grantLimits: { ...limits, sttBilledMs: 10000 } });
    const sessionId = env.start('routed');
    const submit = (audio, mimeType = 'audio/wav') => env.call('submit-audio', clip(sessionId, audio, { mimeType }));
    for (const bad of [wav().subarray(0, -1), wav(100, 8000), new Uint8Array(256045), new DataView(new ArrayBuffer(44)), new Uint8Array(new SharedArrayBuffer(44))]) {
      expect(submit(bad).code).toBe('INVALID_AUDIO');
    }
    expect(submit(wav(), 'audio/webm').code).toBe('INVALID_AUDIO');
    const audio = wav();
    const surrounding = Buffer.concat([Buffer.alloc(8), audio, Buffer.alloc(8)]);
    expect(submit(surrounding.subarray(8, -8)).ok).toBe(true);
    surrounding.fill(0);
    expect(env.providers.transcribe.mock.calls[0][0].audio).toEqual(audio);
    await settle();
    expect(env.call('status').value.sttUsage).toEqual({ requests: 1, audioSeconds: 0.1, billedSeconds: 10 });
    const second = wav(100, 16000, 2410);
    expect(submit(second.buffer.slice(second.byteOffset, second.byteOffset + second.byteLength)).ok).toBe(true);
    await settle();
    expect(env.providers.transcribe).toHaveBeenCalledOnce();
    expect(env.call('status').value.session.state).toBe('paused');
    expect(env.call('resume', { sessionId }).code).toBe('BUDGET_EXHAUSTED');
  });
  it.each(['missing', 'expired', 'tokens', 'requests'])('pauses before any remote dispatch on %s account budget', mode => {
    const env = fixture({ grantLimits: mode === 'missing' ? null : {
      ...limits, ...(mode === 'tokens' ? { llmTokens: 256 } : {}), ...(mode === 'requests' ? { llmRequests: 0 } : {}),
    } });
    if (mode === 'expired') env.policy.grant.expiresAt = Date.now() - 1;
    const sessionId = env.start();
    env.call('submit-text', { sessionId, text: 'question' });
    expect(env.providers.generate).not.toHaveBeenCalled();
    expect(env.events().at(-1)).toMatchObject({ type: 'paused', reason: ['missing', 'expired'].includes(mode) ? 'CAPACITY_UNVERIFIED' : 'BUDGET_EXHAUSTED' });
  });
  it('retains reserved request budgets after stopping and starting another session', async () => {
    const env = fixture({ grantLimits: { ...limits, llmRequests: 1 } });
    const first = env.start(); env.call('submit-text', { sessionId: first, text: 'one' });
    await settle(); env.call('stop', { sessionId: first });
    const second = env.start(); env.call('submit-text', { sessionId: second, text: 'two' });
    expect(env.providers.generate).toHaveBeenCalledOnce();
    expect(env.events().at(-1)).toMatchObject({ reason: 'BUDGET_EXHAUSTED' });
  });
  it.each(['pause', 'stop', 'permission', 'device', 'input', 'route', 'navigation', 'in-page navigation', 'crash', 'destroy', 'close', 'quit', 'call', 'disable', 'turn-timeout', 'session-timeout'])('aborts on %s and discards a late provider result', async cause => {
    vi.useFakeTimers();
    const env = fixture({ routeVerified: true });
    let finish;
    env.providers.transcribe.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const sessionId = env.start('routed');
    const turn = env.call('submit-audio', clip(sessionId));
    const signal = env.providers.transcribe.mock.calls[0][0].signal;
    expect(env.call('submit-text', { sessionId, text: 'concurrent' }).code).toBe('BUSY');
    const { sender } = env.event();
    if (cause === 'pause' || cause === 'stop') env.call(cause, { sessionId });
    if (['permission', 'device', 'input'].includes(cause)) env.call('input-lost', { sessionId, reason: { permission: 'PERMISSION_LOST', device: 'DEVICE_LOST', input: 'INPUT_ENDED' }[cause] });
    if (cause === 'route') env.routeSignal.abort();
    if (cause === 'navigation') sender.emit('did-start-navigation', { isMainFrame: true });
    if (cause === 'in-page navigation') sender.emit('did-navigate-in-page', { isMainFrame: true, url: `${URL}#other` });
    if (cause === 'crash') sender.emit('render-process-gone');
    if (cause === 'destroy') sender.emit('destroyed');
    if (cause === 'close') env.windows.active.emit('closed');
    if (cause === 'quit') env.registration.dispose();
    if (cause === 'call') {
      env.registration.meetingEnded('other-call'); expect(signal.aborted).toBe(false);
      env.registration.meetingEnded('matched-call');
    }
    if (cause === 'disable') { env.policy.enabled = false; env.registration.refresh(); }
    if (cause === 'turn-timeout') await vi.advanceTimersByTimeAsync(LIMITS.turnMs);
    if (cause === 'session-timeout') {
      vi.setSystemTime(turn.value.expiresAt + LIMITS.sessionMs);
      env.registration.refresh();
    }
    expect(signal.aborted).toBe(true);
    if (cause === 'pause') expect(env.call('resume', { sessionId }).code).toBe('BUSY');
    const count = env.events().length;
    finish('late transcription'); await settle();
    expect(env.providers.generate).not.toHaveBeenCalled();
    expect(env.events()).toHaveLength(count);
  });
  it('honors provider Retry-After across stopped sessions even if 429 arrives after abort', async () => {
    vi.useFakeTimers();
    const env = fixture(); let reject;
    env.providers.generate.mockImplementation(() => new Promise((_, no) => { reject = no; }));
    const sessionId = env.start();
    env.call('submit-text', { sessionId, text: 'question' }); env.call('stop', { sessionId });
    reject(Object.assign(new Error('provider credential fixture'), { status: 429, retryAfterMs: 90000 }));
    await settle();
    expect(env.call('status').value.retryAt).toBe(Date.now() + 90000);
    expect(env.call('start', { mode: 'text-only' }).code).toBe('RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(89999);
    expect(env.call('start', { mode: 'text-only' }).code).toBe('RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(1);
    env.start(); expect(env.providers.generate).toHaveBeenCalledOnce();
    expect(JSON.stringify(env.events())).not.toContain('credential');
  });
  it('charges TTS text before synthesis and preserves the last safe state when the reservation fails', async () => {
    const env = fixture({ routeVerified: true, grantLimits: { ...limits, ttsCharacters: 2 } });
    const sessionId = env.start('routed'); env.call('mute', { sessionId, muted: false });
    const answer = env.call('submit-text', { sessionId, text: 'question' }); await settle();
    expect(env.call('speak', { sessionId, turnId: answer.value.turnId }).ok).toBe(true);
    expect(env.providers.synthesize).not.toHaveBeenCalled();
    expect(env.events().at(-1)).toMatchObject({ type: 'paused', reason: 'BUDGET_EXHAUSTED' });
  });
  it.each(['queued', 'synthesizing', 'playing'])('mutes %s speech immediately and accepts no stale Speak after unmute', async phase => {
    const env = fixture({ routeVerified: true });
    const sessionId = env.start('routed'); env.call('mute', { sessionId, muted: false });
    let complete;
    if (phase === 'synthesizing') env.providers.synthesize.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    if (phase === 'playing') env.route.play.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const answer = env.call('submit-text', { sessionId, text: 'question' }); await settle();
    const request = { sessionId, turnId: answer.value.turnId };
    expect(env.providers.synthesize).not.toHaveBeenCalled();
    if (phase !== 'queued') { env.call('speak', request); await settle(); }
    env.call('mute', { sessionId, muted: true });
    expect(env.call('status').value.session).toMatchObject({ muted: true, speakableTurnId: null, activeTurnId: null });
    if (phase === 'synthesizing') expect(env.providers.synthesize.mock.calls[0][0].signal.aborted).toBe(true);
    if (phase === 'playing') {
      expect(env.route.play.mock.calls[0][1].signal.aborted).toBe(true);
      expect(env.route.stopPlayback).toHaveBeenCalledOnce();
    }
    complete?.({ audio: Uint8Array.of(5) }); await settle();
    expect(env.route.play).toHaveBeenCalledTimes(phase === 'playing' ? 1 : 0);
    env.call('mute', { sessionId, muted: false });
    expect(env.call('speak', request).code).toBe('STALE_TURN');
  });
});

describe('Live Assistant Orpheus settings test', () => {
  it.each(['disabled', 'key', 'capacity', 'unavailable'])('blocks %s network tests in main', async gate => {
    const env = fixture({ enabled: gate !== 'disabled', available: gate !== 'unavailable', groqKeyConfigured: gate !== 'key',
      grantLimits: gate === 'capacity' ? null : limits });
    const code = { disabled: 'DISABLED', key: 'GROQ_KEY_REQUIRED', capacity: 'CAPACITY_UNVERIFIED', unavailable: 'UNAVAILABLE' }[gate];
    expect(env.call('status').value.networkTestBlock).toBe(code);
    expect(await env.call('test-orpheus', { testId: STALE, voice: 'hannah' })).toEqual({ ok: false, code });
    expect(env.providers.synthesize).not.toHaveBeenCalled();
  });
  it('requires the trusted owner and a supported voice and returns only network metadata', async () => {
    const env = fixture({ groqKeyConfigured: true, grantLimits: { ...limits, ttsRequests: 1 } });
    const request = { testId: STALE, voice: 'troy' };
    expect(env.call('test-orpheus', request, { ...env.event(), senderFrame: makeFrame(URL) }).code).toBe('FORBIDDEN');
    expect(env.call('test-orpheus', { ...request, voice: 'unknown' }).code).toBe('INVALID_REQUEST');
    expect(env.call('test-orpheus', { ...request, key: 'forbidden' }).code).toBe('INVALID_REQUEST');
    expect(await env.call('test-orpheus', request)).toEqual({ ok: true, value: { network: 'passed' } });
    expect(env.providers.synthesize).toHaveBeenCalledWith({ text: 'This is a MeetScribe speech test.', voice: 'troy', signal: expect.any(AbortSignal) });
    expect(await env.call('test-orpheus', request)).toEqual({ ok: false, code: 'BUDGET_EXHAUSTED' });
    expect(env.route.play).not.toHaveBeenCalled();
  });
  it.each(['cancel', 'navigate', 'disable'])('aborts on %s and holds the dispatch slot through a late response', async cause => {
    const env = fixture({ groqKeyConfigured: true });
    let settleRequest;
    env.providers.synthesize.mockReturnValueOnce(new Promise(resolve => { settleRequest = resolve; }));
    const request = { testId: STALE, voice: 'hannah' };
    const result = env.call('test-orpheus', request);
    expect(env.call('start', { mode: 'text-only' }).code).toBe('BUSY');
    if (cause === 'cancel') env.call('cancel-test', { testId: STALE });
    if (cause === 'navigate') env.event().sender.emit('did-start-navigation', { isMainFrame: true });
    if (cause === 'disable') { env.policy.enabled = false; env.registration.refresh(); }
    expect(await result).toEqual({ ok: false, code: 'CANCELLED' });
    expect(env.providers.synthesize.mock.calls[0][0].signal.aborted).toBe(true);
    settleRequest({ audio: Uint8Array.of(1) }); await settle();
    expect(env.route.play).not.toHaveBeenCalled();
  });
});

describe('Live Assistant corpus IPC', { timeout: 30_000 }, () => {
  it.each(['disabled', 'unavailable'])('keeps %s document calls idle', async gate => {
    const extract = vi.fn();
    const env = await corpusFixture({ extract, enabled: gate !== 'disabled', available: gate !== 'unavailable' });
    const list = vi.spyOn(env.corpus, 'list');
    const ref = { documentId: STALE, versionId: STALE };
    for (const [channel, request] of [['list'], ['import'], ['replace', ref], ['remove', ref],
      ['select', { sessionId: STALE, sources: [] }], ['retrieve', { sessionId: STALE, question: 'Neha' }]]) {
      expect(await env.call(`documents:${channel}`, request)).toEqual({ ok: false, code: gate.toUpperCase() });
    }
    expect(env.pickDocuments).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    expect(env.call('status').value.session).toBeNull();
  });

  it('handles picker cancellation or failure without opening a selected path', async () => {
    const extract = vi.fn();
    const env = await corpusFixture({ extract });
    env.pickDocuments.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error(env.paths[0]));
    expect(await env.call('documents:import')).toEqual({ ok: true, value: { imported: [], rejected: [] } });
    expect(await env.call('documents:import')).toEqual({ ok: false, code: 'PICK_FAILED' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('rejects forged frame, path, reference and query inputs before picker or retrieval', async () => {
    const env = await corpusFixture();
    for (const [channel, payload] of [['list'], ['import'], ['remove', { documentId: STALE, versionId: STALE }]]) {
      expect(env.call(`documents:${channel}`, payload, { ...env.event(), senderFrame: makeFrame(URL) }).code).toBe('FORBIDDEN');
    }
    expect(env.call('documents:import', { paths: env.paths }).code).toBe('INVALID_REQUEST');
    expect(await env.call('documents:replace', { documentId: STALE, versionId: STALE })).toEqual({ ok: false, code: 'DOCUMENT_CHANGED' });
    expect(env.pickDocuments).not.toHaveBeenCalled();
    const sessionId = env.start();
    for (const sources of [[{ documentId: env.paths[0], versionId: STALE }], Array(1), Array(13).fill({}), [{ documentId: STALE, versionId: STALE, path: env.paths[0] }]]) {
      expect(env.call('documents:select', { sessionId, sources }).code).toBe('INVALID_REQUEST');
    }
    expect(env.call('documents:retrieve', { sessionId, question: 'ब'.repeat(1000) }).code).toBe('INVALID_REQUEST');
    expect(env.call('documents:resolve', { sessionId, documentId: STALE, versionId: STALE, passageId: env.paths[0] }).code).toBe('INVALID_REQUEST');
  });

  it('returns only the explicit session selection with stable IDs and no excerpts in owner events', async () => {
    const env = await corpusFixture();
    const [first, second] = await env.add();
    expect(env.pickDocuments).toHaveBeenCalledExactlyOnceWith(env.windows.active, true);
    expect(JSON.stringify(await env.call('documents:list'))).not.toMatch(/hash|path|approved/);
    const sessionId = env.start();
    const question = 'Neha approved';
    const retrieve = id => env.call('documents:retrieve', { sessionId: id, question });
    expect(retrieve(sessionId).value).toEqual({ sourceRevision: 0, passages: [] });
    env.call('submit-text', { sessionId, text: question });
    await settle();
    expect(env.providers.generate).not.toHaveBeenCalled();
    expect(env.events().at(-1)).toMatchObject({ reason: 'NO_EVIDENCE' });
    const refs = [docRef(first)];
    expect((await env.call('documents:select', { sessionId, sources: refs })).value).toEqual({ sourceRevision: 1, sources: refs });
    expect(await env.call('documents:select', { sessionId, sources: [...refs, ...refs] })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(retrieve(STALE).code).toBe('STALE_SESSION');
    const reply = retrieve(sessionId);
    expect(reply.value.passages).toMatchObject([{ title: 'Agenda.md', excerpt: '# Delivery\nNeha approved 42 units.' }]);
    const [passage] = reply.value.passages;
    const citation = { sessionId, ...docRef(first), passageId: passage.passageId };
    expect(env.call('documents:resolve', citation).value.passage).toMatchObject({ excerpt: passage.excerpt, locator: passage.locator });
    expect(env.call('documents:resolve', { ...citation, ...docRef(second) }).code).toBe('DOCUMENT_CHANGED');
    env.call('submit-text', { sessionId, text: question });
    expect(env.providers.prepareAnswer).toHaveBeenCalledExactlyOnceWith(question, expect.any(AbortSignal), reply.value,
      { sessionLanguage: 'auto', history: [], somePassage: expect.any(Function) });
    await settle();
    expect(JSON.stringify(env.events())).not.toMatch(/approved|99 private|Agenda\.md/);
    env.call('stop', { sessionId });
    const next = env.start();
    expect(retrieve(next).value).toEqual({ sourceRevision: 0, passages: [] });
  });

  it.each(['navigation', 'disable', 'quit'])('discards a pending picker result on %s before reading a file', async cause => {
    const extract = vi.fn();
    const env = await corpusFixture({ extract });
    const dialog = Promise.withResolvers();
    env.pickDocuments.mockReturnValueOnce(dialog.promise);
    const pending = env.call('documents:import');
    if (cause === 'navigation') env.event().sender.emit('did-start-navigation', { isMainFrame: true });
    if (cause === 'disable') { env.policy.enabled = false; env.registration.refresh(); }
    if (cause === 'quit') env.registration.dispose();
    dialog.resolve(env.paths);
    expect(await pending).toEqual({ ok: false, code: 'CANCELLED' });
    expect(extract).not.toHaveBeenCalled();
    expect(await env.corpus.list()).toEqual([]);
  });

  it('holds a single mutation slot, aborts extraction on owner loss, and publishes no partial write', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const extract = vi.fn(options => { entered.resolve(options); return release.promise; });
    const env = await corpusFixture({ extract });
    const pending = env.call('documents:import');
    const { signal } = await entered.promise;
    expect(await env.call('documents:import')).toEqual({ ok: false, code: 'CORPUS_BUSY' });
    expect(env.pickDocuments).toHaveBeenCalledOnce();
    env.event().sender.emit('render-process-gone');
    expect(signal.aborted).toBe(true);
    release.resolve({});
    expect(await pending).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await env.corpus.list()).toEqual([]);
  });

  async function revoke(env, action, sessionId, source) {
    if (action === 'deselect') return env.call('documents:select', { sessionId, sources: [] });
    if (action === 'delete') return env.call('documents:remove', docRef(source));
    env.pickDocuments.mockResolvedValueOnce([env.paths[1]]);
    return env.call('documents:replace', docRef(source));
  }

  it.each(['deselect', 'delete', 'replace'])('revokes an in-flight answer and its citations on %s', async action => {
    const env = await corpusFixture();
    const [source, unselected] = await env.add();
    const sessionId = env.start();
    const sources = [docRef(source)];
    await env.call('documents:select', { sessionId, sources });
    const pending = Promise.withResolvers();
    env.providers.generate.mockReturnValueOnce(pending.promise);
    const question = 'approved units';
    const [passage] = env.call('documents:retrieve', { sessionId, question }).value.passages;
    const { turnId } = env.call('submit-text', { sessionId, text: question }).value;
    const signal = env.providers.generate.mock.calls[0][0].signal;
    await env.call('documents:select', { sessionId, sources });
    await env.call('documents:remove', docRef(unselected));
    expect(signal.aborted).toBe(false);
    expect((await revoke(env, action, sessionId, source)).ok).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(env.events().at(-1)).toMatchObject({ turnId, reason: 'SOURCES_CHANGED', speakable: false });
    expect(env.call('status').value.session).toMatchObject({ sources: [], sourceRevision: 2, activeTurnId: null });
    expect(env.call('documents:resolve', { sessionId, ...docRef(source), passageId: passage.passageId }).code).toBe('DOCUMENT_CHANGED');
    expect(env.call('documents:retrieve', { sessionId, question }).value.passages).toEqual([]);
    const count = env.events().length;
    pending.resolve('late answer'); await settle();
    expect(env.events()).toHaveLength(count);
    expect(env.providers.synthesize).not.toHaveBeenCalled();
  });

  it.each([['deselect', 'queued'], ['delete', 'synthesizing'], ['replace', 'playing']])('stops %s from leaving %s speech tied to old sources', async (action, phase) => {
    const env = await corpusFixture({ routeVerified: true });
    const [source] = await env.add();
    const sessionId = env.start('routed');
    await env.call('documents:select', { sessionId, sources: [docRef(source)] });
    env.call('mute', { sessionId, muted: false });
    const { turnId } = env.call('submit-text', { sessionId, text: 'delivery' }).value;
    await settle();
    const request = { sessionId, turnId };
    expect(env.call('status').value.session.speakableTurnId).toBe(turnId);
    const pending = Promise.withResolvers();
    if (phase === 'synthesizing') env.providers.synthesize.mockReturnValueOnce(pending.promise);
    if (phase === 'playing') env.route.play.mockReturnValueOnce(pending.promise);
    if (phase !== 'queued') env.call('speak', request);
    await settle();
    expect((await revoke(env, action, sessionId, source)).ok).toBe(true);
    expect(env.call('status').value.session).toMatchObject({ activeTurnId: null, speakableTurnId: null });
    if (phase === 'synthesizing') expect(env.providers.synthesize.mock.calls[0][0].signal.aborted).toBe(true);
    if (phase === 'playing') {
      expect(env.route.play.mock.calls[0][1].signal.aborted).toBe(true);
      expect(env.route.stopPlayback).toHaveBeenCalledOnce();
    }
    pending.resolve({ audio: Uint8Array.of(3) }); await settle();
    expect(env.call('speak', request).code).toBe('STALE_TURN');
    expect(env.route.play).toHaveBeenCalledTimes(phase === 'playing' ? 1 : 0);
  });
});

describe('Live Assistant Suggest session', { timeout: 30_000 }, () => {
  const answer = 'Neha approved 42 units.';
  const proposed = JSON.stringify({ status: 'answer', claims: [{ text: answer, evidenceId: 'E1', quote: answer }] });
  const verified = JSON.stringify({ claims: [{ index: 0, supported: true }] });
  async function suggestFixture(options) {
    const env = await corpusFixture({ groqKeyConfigured: true, llmModel: MODEL, ...options });
    env.providers.prepareAnswer.mockImplementation(prepareSuggest);
    env.providers.generate.mockImplementation(async ({ userPrompt }) => JSON.parse(userPrompt).claims ? verified : proposed);
    const [source] = await env.add();
    const sessionId = env.start(options?.routeVerified ? 'routed' : 'text-only');
    const select = (sources = [docRef(source)]) => env.call('documents:select', { sessionId, sources });
    const ask = () => env.call('submit-text', { sessionId, text: 'Who approved 42 units?' });
    const drafts = () => env.events().filter(event => event.type === 'draft');
    return { ...env, source, sessionId, select, ask, drafts };
  }

  it('starts idle, checks sources before release, preserves the selected scope and never plays a suggestion', async () => {
    const env = await suggestFixture({ routeVerified: true });
    expect(env.providers.transcribe).not.toHaveBeenCalled();
    expect(env.providers.generate).not.toHaveBeenCalled();
    expect(env.ask().ok).toBe(true);
    await settle();
    expect(env.drafts().at(-1)).toMatchObject({ outcome: 'no-evidence', language: 'en' });
    expect(env.providers.generate).not.toHaveBeenCalled();
    await env.select();
    const { turnId } = env.ask().value;
    await settle();
    expect(env.providers.generate).toHaveBeenCalledTimes(2);
    expect(env.providers.generate.mock.calls.every(([request]) => request.model === MODEL)).toBe(true);
    expect(JSON.stringify(env.providers.generate.mock.calls)).not.toContain('99 private units');
    expect(env.drafts().at(-1)).toMatchObject({ turnId, sourceRevision: 1, claims: [{ text: answer, citation: { quote: answer, title: 'Agenda.md' } }] });
    const speak = { sessionId: env.sessionId, turnId };
    expect(env.call('speak', speak).code).toBe('SPEECH_UNAVAILABLE');
    env.call('mute', { sessionId: env.sessionId, muted: false });
    expect(env.call('status').value.session.speakableTurnId).toBe(turnId);
    expect(env.providers.synthesize).not.toHaveBeenCalled();
    expect(env.route.play).not.toHaveBeenCalled();
    expect(env.call('speak', speak).ok).toBe(true);
    await settle();
    expect(env.providers.synthesize).toHaveBeenCalledExactlyOnceWith({ text: answer, signal: expect.any(AbortSignal) });
    expect(env.route.play).toHaveBeenCalledOnce();
    expect(env.call('speak', speak).code).toBe('STALE_TURN');
  });

  it.each(['deselect', 'route loss', 'minimize', 'hide'])('discards an audit result after %s', async cause => {
    const env = await suggestFixture({ routeVerified: true });
    await env.select();
    const finish = Promise.withResolvers();
    env.providers.generate.mockResolvedValueOnce(proposed).mockReturnValueOnce(finish.promise);
    expect(env.ask().ok).toBe(true);
    await settle();
    const signal = env.providers.generate.mock.calls[1][0].signal;
    if (cause === 'deselect') await env.select([]);
    else if (cause === 'route loss') env.routeSignal.abort();
    else { env.policy.visible = false; env.windows.active.emit(cause); }
    expect(signal.aborted).toBe(true);
    finish.resolve(verified); await settle();
    expect(env.drafts()).toEqual([]);
    expect(env.providers.synthesize).not.toHaveBeenCalled();
    expect(env.route.play).not.toHaveBeenCalled();
    if (cause === 'minimize' || cause === 'hide') {
      expect(env.call('status').value.session).toBeNull();
      expect(env.call('start', { mode: 'text-only' }).code).toBe('CONTROLS_HIDDEN');
    }
  });

  it('keeps an active session on blur and stops an explicitly started playback when the route is superseded', async () => {
    const env = await suggestFixture({ routeVerified: true });
    env.windows.active.emit('blur');
    expect(env.call('status').value.session.sessionId).toBe(env.sessionId);
    await env.select();
    const { turnId } = env.ask().value;
    await settle();
    env.call('mute', { sessionId: env.sessionId, muted: false });
    const play = Promise.withResolvers();
    env.route.play.mockReturnValueOnce(play.promise);
    expect(env.call('speak', { sessionId: env.sessionId, turnId }).ok).toBe(true);
    await settle();
    env.policy.routeVerified = false;
    env.registration.refresh();
    expect(env.route.play.mock.calls[0][1].signal.aborted).toBe(true);
    expect(env.route.stopPlayback).toHaveBeenCalledOnce();
    play.resolve(); await settle();
    expect(env.call('status').value.session).toBeNull();
  });

  it('checks the exact verified model and reserves capacity again before the support check', async () => {
    const unverified = await suggestFixture({ llmModel: 'an-unverified-model' });
    await unverified.select();
    unverified.ask(); await settle();
    expect(unverified.providers.generate).not.toHaveBeenCalled();
    expect(unverified.events().at(-1)).toMatchObject({ type: 'paused', reason: 'MODEL_UNVERIFIED' });
    const limited = await suggestFixture({ grantLimits: { ...limits, llmRequests: 1 } });
    await limited.select();
    limited.ask(); await settle();
    expect(limited.providers.generate).toHaveBeenCalledOnce();
    expect(limited.drafts()).toEqual([]);
    expect(limited.events().at(-1)).toMatchObject({ type: 'paused', reason: 'BUDGET_EXHAUSTED' });
  });

  it('honors Retry-After from the Groq adapter during verification, with no fallback or draft', async () => {
    const env = await suggestFixture();
    await env.select();
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { content: proposed } }] }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '120' } }));
    env.providers.generate.mockImplementation(request => groq.generate({ ...request, json: true, liveAssistant: true, config: { groqApiKey: 'fixture-only' } }, { fetchImpl }));
    env.ask();
    await vi.waitFor(() => expect(env.call('status').value.retryAt).toBeGreaterThan(Date.now() + 110000));
    expect(env.drafts()).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    env.call('stop', { sessionId: env.sessionId });
    expect(env.call('start', { mode: 'text-only' }).code).toBe('RATE_LIMITED');
  });

  it('keeps context in the same selected session and clears it when sources change', async () => {
    const env = await suggestFixture();
    await env.select();
    env.ask(); await settle();
    env.ask(); await settle();
    expect(JSON.parse(env.providers.generate.mock.calls[2][0].userPrompt).history).toEqual([{ question: 'Who approved 42 units?', answer }]);
    await env.select([]); await env.select();
    env.ask(); await settle();
    expect(JSON.parse(env.providers.generate.mock.calls[4][0].userPrompt).history).toEqual([]);
    expect(env.call('speak', { sessionId: env.sessionId, turnId: env.drafts().at(-1).turnId }).code).toBe('SPEECH_UNAVAILABLE');
  });
});

it('exposes only named preload operations and strips the Electron event', () => {
  let bridge;
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = vi.fn(async () => false);
  const window = { addEventListener() {} };
  runInNewContext(readFileSync('electron/preload.js', 'utf8'), {
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } } }),
    process: { argv: [] }, window, document: { documentElement: null, addEventListener() {} },
  });
  const observer = vi.fn();
  const unsubscribe = bridge.liveAssistant.onEvent(observer);
  const data = { type: 'started', sessionId: STALE };
  ipcRenderer.emit('live-assistant:event', { sender: 'private Electron event' }, data);
  expect(observer).toHaveBeenCalledWith(data);
  unsubscribe(); expect(ipcRenderer.listenerCount('live-assistant:event')).toBe(0);
  bridge.liveAssistant.start('text-only');
  expect(ipcRenderer.invoke).toHaveBeenCalledWith('live-assistant:start', { mode: 'text-only' });
  expect(Object.keys(bridge.liveAssistant).sort()).toEqual(['cancelTest', 'documents', 'inputLost', 'mute', 'onEvent', 'pause', 'resume', 'speak', 'start', 'status', 'stop', 'submitAudio', 'submitText', 'testOrpheus']);
  expect(Object.keys(bridge.liveAssistant.documents).sort()).toEqual(['import', 'list', 'remove', 'replace', 'resolve', 'retrieve', 'select']);
  bridge.liveAssistant.documents.import('C:\\forged-path.pdf');
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('live-assistant:documents:import');
});
