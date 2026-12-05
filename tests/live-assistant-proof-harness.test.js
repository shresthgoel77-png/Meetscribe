import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { trusted } = require('../electron/live-assistant/proof-harness');
function harness({ packaged = true } = {}) {
  let win, captureHandler, checkHandler, permissionHandler;
  const handlers = new Map(), hooks = new Map(), reads = [], paths = [], calls = [];
  const speech = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/wav' }));
  const isolated = { webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: fn => { checkHandler = fn; }, setPermissionRequestHandler: fn => { permissionHandler = fn; },
    setDisplayMediaRequestHandler: fn => { captureHandler = fn; } };
  const app = { isPackaged: packaged, getPath: () => 'C:/test-appdata', getVersion: () => '0.1.0', setPath: (...args) => paths.push(args),
    on: (name, fn) => hooks.set(name, fn), whenReady: () => Promise.resolve(), exit: vi.fn(), quit: vi.fn() };
  class Window {
    constructor(options) {
      calls.push(options); win = this; this.events = new Map(); this.dead = false;
      this.webContents = { mainFrame: { url: '' }, session: isolated, setWindowOpenHandler: vi.fn(), on: (name, fn) => this.events.set(name, fn),
        getURL: () => this.webContents.mainFrame.url };
    }
    isDestroyed() { return this.dead; }
    on(name, fn) { this.events.set(name, fn); }
    async loadFile(file) { this.webContents.mainFrame.url = require('node:url').pathToFileURL(file).href; }
  }
  const desktopCapturer = { getSources: vi.fn(async () => [{ id: 'screen-fixture' }]) };
  const defaultSession = { setDisplayMediaRequestHandler: vi.fn() };
  const electron = { app, BrowserWindow: Window, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    desktopCapturer, session: { fromPartition: vi.fn(() => isolated), defaultSession } };
  const fakeFs = { mkdtempSync: () => 'C:/temp/meetscribe-audio-proof-fixture', writeFileSync: vi.fn(), statSync: () => ({ size: 80 }),
    readFileSync: file => { reads.push(file); return JSON.stringify({ groqApiKey: 'fixture-only', unrelatedSecret: 'never-return' }); } };
  const context = { module: { exports: {} }, __dirname: path.resolve('electron/live-assistant'), process: { argv: [], platform: 'win32', arch: 'x64', versions: {}, execPath: 'proof.exe' },
    Date, AbortController, console, require: name => name === 'electron' ? electron : name === 'fs' ? fakeFs :
      name === '../providers/speech/orpheus' ? { synthesize: speech, MODEL: 'fixture-orpheus', DEFAULT_VOICE: 'hannah' } : require(name) };
  vm.runInNewContext(fs.readFileSync('electron/live-assistant/proof-harness.js', 'utf8'), context);
  context.module.exports.run();
  const event = () => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  return { ready: async () => { await vi.waitFor(() => expect(handlers.has('audio-proof:orpheus')).toBe(true)); },
    event, handlers, speech, isolated, defaultSession, desktopCapturer, reads, paths, calls, hooks, get win() { return win; },
    capture: (...args) => captureHandler(...args), check: (...args) => checkHandler(...args), permission: (...args) => permissionHandler(...args) };
}
const request = { capacityConfirmed: true, permittedCall: true, routeVerified: true };
describe('Stage 03 disposable main boundary', () => {
  it('requires the exact window, top frame and file location', () => {
    const win = { isDestroyed: () => false, webContents: { mainFrame: { url: 'file:///proof.html' } } };
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    expect(trusted(event, win, 'file:///proof.html')).toBe(true);
    expect(trusted({ ...event, senderFrame: { url: 'file:///proof.html' } }, win, 'file:///proof.html')).toBe(false);
    expect(trusted({ ...event, sender: {} }, win, 'file:///proof.html')).toBe(false);
    expect(trusted(event, win, 'file:///other.html')).toBe(false);
  });
  it('creates a separate TEMP profile/session, does not load product stores, and leaves the session handler untouched', async () => {
    const env = harness(); await env.ready();
    expect(env.paths.every(([, value]) => value.includes('meetscribe-audio-proof-'))).toBe(true);
    expect(env.defaultSession.setDisplayMediaRequestHandler).not.toHaveBeenCalled(); expect(env.reads).toEqual([]);
    expect(env.calls[0].webPreferences).toMatchObject({ sandbox: true, nodeIntegration: false, contextIsolation: true });
    expect(env.handlers.has('recording:start')).toBe(false);
    expect(env.check(env.win.webContents, 'media')).toBe(false);
    expect(env.check(env.win.webContents, 'speaker-selection')).toBe(true);
    const result = vi.fn(); env.permission(env.win.webContents, 'media', result); expect(result).toHaveBeenCalledWith(false);
  });
  it('requires a one-shot explicit capture grant and rejects other frames', async () => {
    const env = harness(); await env.ready(); const result = vi.fn(); const frame = env.event().senderFrame;
    await env.capture({ frame }, result); expect(result).toHaveBeenLastCalledWith({}); expect(env.desktopCapturer.getSources).not.toHaveBeenCalled();
    env.handlers.get('audio-proof:arm-capture')(env.event(), { acknowledgeAllSystem: true, permittedCall: true });
    await env.capture({ frame: { url: frame.url } }, result); expect(result).toHaveBeenLastCalledWith({});
    await env.capture({ frame }, result); expect(result).toHaveBeenLastCalledWith({ video: { id: 'screen-fixture' }, audio: 'loopback' });
    await env.capture({ frame }, result); expect(result).toHaveBeenLastCalledWith({});
  });
  it('rejects a delayed source callback after Stop', async () => {
    const env = harness(); await env.ready(); let resolve;
    env.desktopCapturer.getSources.mockReturnValue(new Promise(done => { resolve = done; }));
    env.handlers.get('audio-proof:arm-capture')(env.event(), { acknowledgeAllSystem: true, permittedCall: true });
    const result = vi.fn(), pending = env.capture({ frame: env.event().senderFrame }, result);
    env.handlers.get('audio-proof:cancel')(env.event()); resolve([{ id: 'screen' }]); await pending;
    expect(result).toHaveBeenCalledWith({});
  });
  it.each(['packaged', 'capacityConfirmed', 'permittedCall', 'routeVerified', 'sender'])('blocks Orpheus with missing %s proof before reading a credential', async missing => {
    const env = harness({ packaged: missing !== 'packaged' }); await env.ready();
    const args = { ...request }; delete args[missing]; const event = missing === 'sender' ? { ...env.event(), sender: {} } : env.event();
    expect(await env.handlers.get('audio-proof:orpheus')(event, args)).toHaveProperty('error');
    expect(env.reads).toEqual([]); expect(env.speech).not.toHaveBeenCalled();
  });
  it('reads only after authorization, sends a fixed sentence in main, and permits only one request per run', async () => {
    const env = harness(); await env.ready(); const invoke = env.handlers.get('audio-proof:orpheus');
    const reply = await invoke(env.event(), request);
    expect(env.speech).toHaveBeenCalledWith({ text: 'MeetScribe audio route test. The blue lantern is ready.',
      config: { groqApiKey: 'fixture-only' }, signal: expect.any(AbortSignal) });
    expect(JSON.stringify(reply)).not.toContain('fixture-only'); expect(env.reads).toHaveLength(1);
    expect(await invoke(env.event(), request)).toEqual({ error: 'ONE_REQUEST_PER_RUN' }); expect(env.speech).toHaveBeenCalledOnce();
  });
  it('cancels a pending provider and withholds its late result after Stop', async () => {
    const env = harness(); await env.ready(); let resolve;
    env.speech.mockReturnValue(new Promise(done => { resolve = done; }));
    const result = env.handlers.get('audio-proof:orpheus')(env.event(), request);
    env.handlers.get('audio-proof:cancel')(env.event()); expect(env.speech.mock.calls[0][0].signal.aborted).toBe(true);
    resolve({ audio: new Uint8Array([1]) }); expect(await result).toEqual({ error: 'CANCELLED' });
  });
});
