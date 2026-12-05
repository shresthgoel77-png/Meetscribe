// Loads the built worklet in an isolated native window. Synthetic audio and mocked HTTP only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

if (!process.argv.includes('--isolated')) { console.error('Pass --isolated after building the renderer.'); process.exit(2); }
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawnSync(require('electron'), [__filename, '--isolated'], { env, stdio: 'inherit', windowsHide: true });
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, session } = require('electron');
const { registerLiveAssistantIpc } = require('../electron/live-assistant/ipc');
const { transcribeUtterance } = require('../electron/providers/stt/groq-live');
const { inspectUtterance } = require('../electron/live-assistant/utterance');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meetscribe-stage06-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const target = path.join(profile, 'fixture.html');
const assets = path.join(root, 'dist/renderer/assets');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let window, registration;
const requests = [];
let pendingSignal;

async function until(check) {
  for (let tries = 0; tries < 160; tries++) {
    if (await check()) return;
    await wait(40);
  }
  throw new Error('Timed out waiting for Stage 06 fixture.');
}

async function run() {
  const emitted = fs.readdirSync(assets).find(file => /^liveAssistantCaptureProcessor-.+\.js$/.test(file));
  assert(emitted, 'Build the renderer first.');
  fs.copyFileSync(path.join(assets, emitted), path.join(profile, 'worklet.js'));
  fs.writeFileSync(target, '<!doctype html><title>MeetScribe Stage 06 fixture</title><canvas width="16" height="16"></canvas>');
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, reply) => reply({ cancel: true }));
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  ipcMain.handle('window:isVisible', () => false);
  window = new BrowserWindow({ show: false, webPreferences: { preload: path.join(root, 'electron/preload.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false } });
  const route = new AbortController();
  registration = registerLiveAssistantIpc({ ipcMain, getMainWindow: () => window, isAvailable: () => true, getEnabled: () => true,
    getVerifiedRoute: () => ({ signal: route.signal }),
    getAccountGrant: () => ({ expiresAt: Date.now() + 60000, limits: { sttRequests: 3, sttAudioMs: 20000, sttBilledMs: 30000 } }),
    providers: { transcribe: request => transcribeUtterance({ ...request, apiKey: 'fixture-only' }, {
      async fetchImpl(url, init) {
        assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
        assert.equal(init.body.get('model'), 'whisper-large-v3-turbo');
        assert.equal(init.body.get('language'), null);
        const { audioMs } = inspectUtterance(new Uint8Array(await init.body.get('file').arrayBuffer()));
        requests.push(audioMs);
        if (requests.length === 1) return Response.json({ text: 'Synthetic callback fixture.' });
        pendingSignal = init.signal;
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('cancelled fixture')), { once: true }));
      },
    }) },
  });
  registration.attachMainWindow(window, pathToFileURL(target).href);
  await window.loadFile(target);
  const read = code => window.webContents.executeJavaScript(code, true);
  const source = fs.readFileSync(path.join(root, 'renderer/lib/liveAssistantInput.js'), 'utf8')
    .replace(/^import processorUrl[^\n]+/, "const processorUrl = new URL('worklet.js', location.href).href;")
    .replace('export function createLiveAssistantInput', 'function createLiveAssistantInput');
  await read(`(async () => {
    ${source}
    const context = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
    await context.resume();
    const oscillator = context.createOscillator(), tone = context.createGain(), output = context.createMediaStreamDestination();
    tone.gain.value = 0;
    oscillator.connect(tone).connect(output);
    oscillator.start();
    const canvas = document.querySelector('canvas');
    canvas.getContext('2d').fillRect(0, 0, 16, 16);
    const [video] = canvas.captureStream(1).getVideoTracks();
    const [audio] = output.stream.getAudioTracks();
    const mediaDevices = new EventTarget();
    mediaDevices.getDisplayMedia = async () => new MediaStream([audio, video]);
    mediaDevices.getUserMedia = () => { throw new Error('Physical mic requested'); };
    const events = [];
    const stats = {};
    class FixtureContext extends AudioContext {
      createMediaStreamSource(stream) {
        const source = super.createMediaStreamSource(stream);
        stats.captureContext = this;
        stats.analyser = this.createAnalyser();
        source.connect(stats.analyser);
        return source;
      }
    }
    class FixtureWorklet extends AudioWorkletNode {
      constructor(...args) {
        super(...args);
        stats.workletMessages = 0;
        this.port.addEventListener('message', () => stats.workletMessages++);
      }
    }
    window.fixture = { context, oscillator, tone, output, video, audio, events, stats,
      input: createLiveAssistantInput({ mediaDevices, AudioContextClass: FixtureContext,
        WorkletNodeClass: FixtureWorklet, onEvent: event => events.push(event) }) };
    await fixture.input.start({ acknowledgeAllSystem: true });
  })()`);
  assert.equal(await read('fixture.video.readyState'), 'ended');
  await until(() => read('fixture.stats.captureContext.currentTime > 0.45'));
  assert.equal(requests.length, 0, 'Silent loopback made a request');
  const first = await read('fixture.tone.gain.value = 0.25; fixture.stats.captureContext.currentTime');
  await until(() => read(`fixture.stats.captureContext.currentTime >= ${first + 0.4}`));
  const before = await read(`(() => {
    const data = new Float32Array(fixture.stats.analyser.fftSize);
    fixture.stats.analyser.getFloatTimeDomainData(data);
    return { captureTime: fixture.stats.captureContext.currentTime, rms: Math.sqrt(data.reduce((sum, n) => sum + n*n, 0) / data.length) };
  })()`);
  await read('fixture.tone.gain.value = 0');
  assert(before.rms > 0.01, JSON.stringify(before));
  await until(() => read(`fixture.events.some(event => event.type === 'turn-ended' && event.reason === 'COMPLETED')`));
  assert.equal(requests.length, 1);
  const second = await read('fixture.tone.gain.value = 0.35; fixture.stats.captureContext.currentTime');
  await until(() => read(`fixture.stats.captureContext.currentTime >= ${second + 0.4}`));
  await read('fixture.tone.gain.value = 0');
  await until(() => pendingSignal);
  await read('fixture.input.pause()');
  assert(pendingSignal.aborted);
  assert.equal(await read('fixture.audio.readyState'), 'ended');
  const status = await read('meetscribe.liveAssistant.status()');
  assert.equal(status.value.session.state, 'paused');
  assert.deepEqual(status.value.sttUsage, { requests: 2, audioSeconds: requests.reduce((sum, n) => sum + n, 0) / 1000, billedSeconds: 20 });
  const events = await read('fixture.events');
  assert(!JSON.stringify(events).includes('Synthetic callback fixture.'));
  assert.equal(events.filter(event => event.type === 'turn-ended' && event.reason === 'COMPLETED').length, 1);
  await read('fixture.input.stop()');
  console.log(JSON.stringify({ stage06Native: 'PASS', electron: process.versions.electron, emittedWorklet: emitted, sttUsage: status.value.sttUsage }));
}

const watchdog = setTimeout(() => { console.error('Stage 06 native smoke timed out'); app.exit(1); }, 30000);
run().then(() => { clearTimeout(watchdog); registration.dispose(); app.exit(0); }).catch(async error => {
  clearTimeout(watchdog);
  console.error(error);
  if (window && !window.isDestroyed()) {
    const details = await window.webContents.executeJavaScript(`window.fixture && ({
      audioTime: fixture.context.currentTime, audioState: fixture.audio.readyState, workletMessages: fixture.stats.workletMessages,
      events: fixture.events.map(event => ({ type: event.type, code: event.code, reason: event.reason }))
    })`).catch(() => null);
    console.error(JSON.stringify({ requestedClips: requests.length, details }));
  }
  registration?.dispose();
  app.exit(1);
});
