// Standalone opt-in experiment. Never import the product config store, DB or recorder here.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { synthesize, MODEL, DEFAULT_VOICE } = require('../providers/speech/orpheus');

const SENTENCE = 'MeetScribe audio route test. The blue lantern is ready.';
function trusted(event, win, url) {
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === url);
}

function run({ show = true } = {}) {
  const { app, BrowserWindow, ipcMain, desktopCapturer, session } = require('electron');
  const offlineSmoke = process.argv.includes('--audio-proof-offline-smoke');
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.error('Stage 03 proof requires Windows x64.'); app.exit(2); return;
  }
  // Read only this credential, only following a deliberate, capacity-confirmed test request.
  const credentialPath = path.join(app.getPath('appData'), 'NovaMeet', 'novameet-config.json');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meetscribe-audio-proof-'));
  fs.writeFileSync(path.join(profile, 'proof-owned.txt'), 'Stage 03 disposable profile; no audio retained.');
  app.setPath('userData', profile); app.setPath('sessionData', profile);
  let win, pending, authorizedUntil = 0, usedSpeech = false, captureEpoch = 0;
  const html = path.join(__dirname, '../../dist/renderer/live-assistant-proof.html');
  const url = pathToFileURL(html).href;
  function cancel() { captureEpoch++; authorizedUntil = 0; pending?.abort(); pending = null; }
  app.on('before-quit', cancel);
  app.on('window-all-closed', () => app.quit());
  return app.whenReady().then(async () => {
    const proofSession = session.fromPartition(`audio-proof-${path.basename(profile)}`, { cache: false });
    proofSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_request, callback) => callback({ cancel: true }));
    // Speaker identity enumeration is permitted only in this temporary trusted window.
    // No physical microphone permission or request is used to unlock labels.
    proofSession.setPermissionCheckHandler((contents, permission) =>
      contents === win?.webContents && contents.getURL() === url &&
      (permission === 'speaker-selection' || permission === 'display-capture'));
    proofSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    // This handler belongs ONLY to the harness partition. defaultSession is untouched.
    proofSession.setDisplayMediaRequestHandler(async (request, callback) => {
      if (!win || request.frame !== win.webContents.mainFrame || request.frame.url !== url || Date.now() > authorizedUntil) {
        callback({}); return;
      }
      authorizedUntil = 0; // A single explicit Start, never a persistent capture grant.
      const token = captureEpoch;
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        if (!sources.length || win.isDestroyed() || token !== captureEpoch || request.frame !== win.webContents.mainFrame) { callback({}); return; }
        callback({ video: sources[0], audio: 'loopback' });
      } catch { try { callback({}); } catch { /* frame disappeared */ } }
    }, { useSystemPicker: false });
    win = new BrowserWindow({ title: 'MeetScribe Stage 03 audio proof', width: 980, height: 850, show: show && !offlineSmoke,
      webPreferences: { preload: path.join(__dirname, 'proof-preload.js'), session: proofSession,
        contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => { event.preventDefault(); cancel(); });
    win.webContents.on('render-process-gone', cancel); win.on('closed', cancel);
    const own = event => trusted(event, win, url);
    ipcMain.handle('audio-proof:info', event => own(event) ? {
      os: os.version(), release: os.release(), platform: process.platform, arch: process.arch,
      packaged: app.isPackaged, version: app.getVersion(), electron: process.versions.electron,
      chromium: process.versions.chrome, executable: process.execPath, profile,
      scope: 'all-system', productionSpeechEnabled: false, model: MODEL, voice: DEFAULT_VOICE, sentence: SENTENCE,
    } : { error: 'FORBIDDEN' });
    ipcMain.handle('audio-proof:arm-capture', (event, request) => {
      if (!own(event) || request?.acknowledgeAllSystem !== true || request?.permittedCall !== true) return { error: 'EXPLICIT_START_REQUIRED' };
      authorizedUntil = Date.now() + 3000; return { armed: true };
    });
    ipcMain.handle('audio-proof:cancel', event => { if (own(event)) cancel(); return true; });
    ipcMain.handle('audio-proof:orpheus', async (event, request) => {
      if (!own(event)) return { error: 'FORBIDDEN' };
      if (offlineSmoke || !app.isPackaged || request?.capacityConfirmed !== true || request?.permittedCall !== true || request?.routeVerified !== true) return { error: 'LIVE_PROOF_NOT_READY' };
      if (pending || usedSpeech) return { error: 'ONE_REQUEST_PER_RUN' };
      const controller = new AbortController(); pending = controller;
      let config;
      try {
        // Deliberately avoid electron-store: reading a setting must not migrate/write the saved profile.
        const stat = fs.statSync(credentialPath);
        if (stat.size > 256 * 1024) return { error: 'CONFIG_UNAVAILABLE' };
        config = { groqApiKey: JSON.parse(fs.readFileSync(credentialPath, 'utf8')).groqApiKey };
        usedSpeech = true;
        const result = await synthesize({ text: SENTENCE, config, signal: controller.signal });
        if (controller.signal.aborted || !own(event)) return { error: 'CANCELLED' };
        return { ...result, model: MODEL, voice: DEFAULT_VOICE, sentence: SENTENCE };
      } catch (error) { return { error: typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'SPEECH_FAILED' }; }
      finally { config = null; if (pending === controller) pending = null; }
    });
    await win.loadFile(html);
    if (offlineSmoke) {
      const watchdog = setTimeout(() => app.exit(1), 15000);
      try { await require('./proof-offline-smoke').check(win); clearTimeout(watchdog); app.exit(0); }
      catch { clearTimeout(watchdog); console.error('Packaged audio proof smoke: FAIL'); app.exit(1); }
    }
    return win;
  }).catch(() => { console.error('Stage 03 harness failed to open. Build the renderer first.'); app.exit(1); });
}

module.exports = { run, trusted, SENTENCE };
