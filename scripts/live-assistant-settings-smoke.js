// Isolated Settings and Suggest acceptance using the built renderer and actual preload.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

if (!process.argv.includes('--isolated')) {
  console.error('Pass --isolated after building the renderer.');
  process.exit(2);
}
const suggestSmoke = process.argv.includes('--suggest');
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawnSync(require('electron'), [__filename, '--isolated', ...(suggestSmoke ? ['--suggest'] : [])],
    { env, stdio: 'inherit', windowsHide: true });
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, nativeTheme, session } = require('electron');
const { registerLiveAssistantIpc } = require('../electron/live-assistant/ipc');
const { createLiveAssistantCorpus } = require('../electron/live-assistant/corpus');
const { MODEL, prepareSuggest } = require('../electron/live-assistant/suggest');
const groq = require('../electron/providers/llm/groq');
const { llmRegistry, sttRegistry } = require('../electron/providers');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meetscribe-settings-05-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const destination = path.join(root, 'dist/live-assistant-settings-evidence');
const file = path.join(root, 'dist/renderer/index.html');
const tabs = ['General', 'Transcription', 'Notes', 'Meeting Recall', 'Live Assistant', 'Integrations', 'System'];
const defaultPrefs = { enabled: false, language: 'en', voice: 'hannah' };
const config = { theme: 'light', sttService: 'groq', llmProvider: 'groq', groqApiKey: 'fixture-key-only', liveAssistant: { ...defaultPrefs } };
let window, registration, signal;
let calls = 0, writes = 0;
const route = new AbortController();
const answer = 'Neha approved 42 units.';
const picked = path.join(profile, 'QA notes.txt');
let modelRequests = 0, playbackCalls = 0, synthesisCalls = 0, heldAudit, holdAudit = false;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = code => window.webContents.executeJavaScript(code);
const input = (kind, data) => window.webContents.debugger.sendCommand(`Input.dispatch${kind}Event`, data);
async function until(query) {
  for (let tries = 0; tries < 160; tries++) {
    if (await read(query)) return;
    await wait(40);
  }
  throw new Error(`Timed out waiting for ${query}`);
}
async function click(selector) {
  const point = await read(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled || !button.offsetWidth) return null;
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert(point, selector);
  await input('Mouse', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
  await input('Mouse', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
}
async function clickText(text) {
  const selector = await read(`(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.offsetWidth && item.textContent.trim() === ${JSON.stringify(text)});
    if (!button) return null;
    button.setAttribute('data-settings-smoke-target', '');
    return '[data-settings-smoke-target]';
  })()`);
  assert(selector, text);
  await click(selector);
  await read(`document.querySelectorAll(${JSON.stringify(selector)}).forEach(item => item.removeAttribute('data-settings-smoke-target'))`);
}
async function key(name, keyCode) {
  const options = { key: name, code: name, windowsVirtualKeyCode: keyCode };
  await input('Key', { ...options, type: 'rawKeyDown' });
  await input('Key', { ...options, type: 'keyUp' });
}
async function capture(name) {
  // Offscreen rendering gives the committed frame without displaying a test window.
  await wait(400); // Let the existing Settings entrance and segmented icon transitions finish.
  const image = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`No painted frame for ${name}`)), 5000);
    window.webContents.once('paint', (_event, _dirty, frame) => { clearTimeout(timeout); resolve(frame); });
    window.webContents.invalidate();
  });
  fs.writeFileSync(path.join(destination, `${name}.png`), image.toPNG());
}
async function showSettings() {
  await until(`!!document.querySelector('nav[aria-label="Main"]')`);
  await until(`!document.getElementById('splash')`);
  await clickText('Settings');
  await until(`!!document.querySelector('#settings-tab-live-assistant')`);
}

async function askSuggest() {
  await click('#live-assistant-question');
  await window.webContents.debugger.sendCommand('Input.insertText', { text: 'Who approved 42 units?' });
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await input('Key', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
  await input('Key', { ...enter, type: 'keyUp' });
}

async function runSuggest() {
  const { 0: fileRef } = await read('meetscribe.liveAssistant.documents.list().then(reply => reply.value || [])');
  assert.equal(fileRef, undefined, 'Opening Settings must not import documents');
  await click('#settings-tab-live-assistant');
  await until(`!!document.querySelector('#live-assistant-enabled')`);
  assert.equal(await read('meetscribe.liveAssistant.status().then(reply => reply.value.session)'), null);
  await click('#live-assistant-enabled');
  await clickText('Save changes');
  await until(`document.querySelector('#live-assistant-listen-consent')?.disabled === false`);
  assert.equal(await read('meetscribe.liveAssistant.status().then(reply => reply.value.session)'), null);
  await clickText('Import documents');
  await until(`!!document.querySelector('input[id^="live-assistant-document-"]')`);
  await clickText('Start text-only');
  await until(`!!document.querySelector('#live-assistant-question')`);
  await click('input[id^="live-assistant-document-"]');
  await until(`document.querySelector('input[id^="live-assistant-document-"]').checked`);
  await askSuggest();
  await until(`document.querySelector('[aria-label="Cited claims"]')?.textContent.includes(${JSON.stringify(answer)})`);
  await click('section[aria-labelledby="live-assistant-draft-heading"] summary');
  assert(await read(`document.querySelector('details[open] blockquote').textContent === ${JSON.stringify(answer)}`));
  assert(await read(`document.querySelector('section[aria-labelledby="live-assistant-draft-heading"] button').disabled`));
  assert.equal(modelRequests, 2);
  assert.equal(synthesisCalls, 0);
  await clickText('Pause');
  await until(`document.querySelector('#live-assistant-question').disabled`);
  await clickText('Resume');
  await until(`!document.querySelector('#live-assistant-question').disabled`);
  await clickText('Stop');
  await until(`!document.querySelector('#live-assistant-question')`);

  // Live AudioWorklet wiring receives a silent synthetic track. The fixture never selects an OS device.
  await read(`(() => {
    const context = new AudioContext({ sinkId: { type: 'none' } });
    const output = context.createMediaStreamDestination();
    window.suggestFixture = { opens: 0 };
    navigator.mediaDevices.getDisplayMedia = async () => {
      suggestFixture.opens++;
      const stream = output.stream.clone();
      suggestFixture.track = stream.getAudioTracks()[0];
      return stream;
    };
    navigator.mediaDevices.getUserMedia = async () => { throw new Error('Physical microphone requested.'); };
  })()`);
  await click('#live-assistant-listen-consent');
  await clickText('Listen');
  await until(`document.querySelector('#live-assistant-question') && suggestFixture.opens === 1`);
  await click('input[id^="live-assistant-document-"]');
  await until(`document.querySelector('input[id^="live-assistant-document-"]').checked`);
  await askSuggest();
  await until(`!!document.querySelector('[aria-label="Cited claims"]')`);
  assert.equal(modelRequests, 4);
  assert.equal(synthesisCalls, 0);
  await clickText('Unmute');
  await until(`document.querySelector('section[aria-labelledby="live-assistant-draft-heading"] button')?.disabled === false`);
  assert.equal(playbackCalls, 0);
  await clickText('Speak');
  for (let tries = 0; !playbackCalls && tries < 80; tries++) await wait(25);
  assert.equal(playbackCalls, 1);
  assert.equal(synthesisCalls, 1);
  route.abort();
  await until(`!document.querySelector('#live-assistant-question')`);
  assert(await read(`document.body.innerText.includes('Session stopped because the audio route changed.')`));
  assert.equal(await read('suggestFixture.track.readyState'), 'ended');

  await clickText('Start text-only');
  await until(`document.querySelector('input[id^="live-assistant-document-"]')?.disabled === false`);
  await click('input[id^="live-assistant-document-"]');
  await until(`document.querySelector('input[id^="live-assistant-document-"]').checked`);
  holdAudit = true;
  await askSuggest();
  for (let tries = 0; !heldAudit && tries < 80; tries++) await wait(25);
  assert(heldAudit);
  await click('#settings-tab-integrations');
  for (let tries = 0; !heldAudit.aborted && tries < 80; tries++) await wait(25);
  assert(heldAudit.aborted);
  assert.equal(await read('meetscribe.liveAssistant.status().then(reply => reply.value.session)'), null);
  assert.equal(playbackCalls, 1);
  console.log(JSON.stringify({ suggestSmoke: 'PASS', electron: process.versions.electron, modelRequests,
    explicitPlayback: playbackCalls, mockedSynthesis: synthesisCalls, routeLoss: true, cancelledOnTabExit: heldAudit.aborted }));
}

async function run() {
  await app.whenReady();
  fs.mkdirSync(destination, { recursive: true });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_req, reply) => reply({ cancel: true }));
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const routes = {
    'window:isVisible': () => true,
    'config:get': () => config,
    'config:set-multiple': (_event, values) => { writes++; Object.assign(config, values); registration.refresh(); },
    'config:autoLaunchStatus': () => ({ isDev: true }),
    'providers:list': () => ({ llm: llmRegistry.describeAll(), stt: sttRegistry.describeAll() }),
    'sessions:list': () => [],
    'updater:get-status': () => null,
    'recall:get-state': () => ({ readiness: {} }),
    'calendar:status': () => ({ connected: false }),
    'gemini:default-system-prompt': () => '',
    'gemini:default-md-system-prompt': () => '',
    'pdf:default-dir': () => profile,
    'app:version': () => app.getVersion(),
  };
  for (const [channel, handler] of Object.entries(routes)) ipcMain.handle(channel, handler);
  window = new BrowserWindow({ width: 800, height: 760, frame: false, show: false,
    webPreferences: { preload: path.join(root, 'electron/preload.js'), contextIsolation: true, sandbox: false, backgroundThrottling: false, offscreen: true } });
  window.webContents.startPainting();
  if (suggestSmoke) fs.writeFileSync(picked, answer);
  registration = registerLiveAssistantIpc({ ipcMain, getMainWindow: () => window, isAvailable: () => true,
    getEnabled: () => config.liveAssistant.enabled, getGroqKeyConfigured: () => true,
    ...(suggestSmoke ? {
      corpus: createLiveAssistantCorpus({ directory: path.join(profile, 'live-assistant') }),
      pickDocuments: async () => [picked],
      getVerifiedRoute: () => ({ signal: route.signal, async play(wav) { assert.equal(wav, 'synthetic WAV fixture'); playbackCalls++; }, stopPlayback() {} }),
    } : {}),
    getAccountGrant: () => ({ expiresAt: Date.now() + 60000, llmModel: MODEL,
      limits: { ttsRequests: 5, ttsCharacters: 500, llmRequests: 8, llmTokens: 12000, sttRequests: 2, sttAudioMs: 16000, sttBilledMs: 20000 } }),
    providers: suggestSmoke ? {
      prepareAnswer: prepareSuggest,
      transcribe: () => { throw new Error('The fixture must remain silent.'); },
      generate: request => groq.generate({ ...request, json: true, liveAssistant: true, config }, {
        async fetchImpl(_url, init) {
          modelRequests++;
          const body = JSON.parse(init.body);
          assert.equal(body.model, MODEL);
          assert.equal(body.tool_choice, 'none');
          const data = JSON.parse(body.messages[1].content);
          if (data.claims && holdAudit) {
            heldAudit = init.signal;
            return new Promise((_, reject) => heldAudit.addEventListener('abort', () => reject(new Error('Canceled fixture.')), { once: true }));
          }
          const result = data.claims ? { claims: [{ index: 0, supported: true }] } :
            { status: 'answer', claims: [{ evidenceId: 'E1', text: answer, quote: answer }] };
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
        },
      }),
      async synthesize({ text }) { assert.equal(text, answer); synthesisCalls++; return 'synthetic WAV fixture'; },
    } : { synthesize: options => {
      calls++;
      signal = options.signal;
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled fixture')), { once: true }));
    } },
  });
  registration.attachMainWindow(window, pathToFileURL(file).href);
  window.webContents.debugger.attach('1.3');
  await window.loadFile(file);
  await showSettings();
  if (suggestSmoke) { await runSuggest(); return; }
  assert.deepEqual(await read(`[...document.querySelectorAll('[aria-label="Settings sections"] [role="tab"]')].map(tab => tab.textContent.trim())`), tabs);
  await click('#settings-tab-recall');
  await key('ArrowRight', 39);
  await until(`document.querySelector('#settings-tab-live-assistant').getAttribute('aria-selected') === 'true'`);
  assert.equal(await read('document.activeElement.id'), 'settings-tab-live-assistant');
  assert(await read(`document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle === 'solid'`));
  await until(`!!document.querySelector('#live-assistant-enabled')`);
  assert.equal(await read(`document.querySelector('[role="tabpanel"]:not([hidden])').id`), 'settings-panel-live-assistant');
  assert.equal(await read(`localStorage.getItem('novameet.settingsTab')`), 'live-assistant');
  assert(await read(`Array.from(document.querySelectorAll('#settings-panel-live-assistant button')).find(b => b.textContent === 'Test Orpheus').disabled`));
  assert.equal(calls, 0);
  await click('#live-assistant-enabled');
  await clickText('Discard');
  await until(`document.querySelector('#live-assistant-enabled').getAttribute('aria-checked') === 'false'`);
  assert.equal(writes, 0);
  await click('#live-assistant-enabled');
  await clickText('Save changes');
  await until(`!Array.from(document.querySelectorAll('#settings-panel-live-assistant button')).find(b => b.textContent === 'Test Orpheus').disabled`);
  assert.equal(writes, 1);
  assert.equal(calls, 0);
  await clickText('Test Orpheus');
  await until(`document.body.innerText.includes('Contacting Groq')`);
  await click('#settings-tab-integrations');
  for (let tries = 0; !signal?.aborted && tries < 80; tries++) await wait(25);
  assert(signal.aborted);
  assert.equal(calls, 1);
  await click('#settings-tab-live-assistant');
  await window.loadFile(file);
  await showSettings();
  await until(`!document.querySelector('#settings-panel-live-assistant').hidden && Boolean(document.querySelector('#live-assistant-enabled'))`);
  assert.equal(calls, 1);

  const layouts = [];
  for (const [theme, width] of [['light', 800], ['dark', 800], ['light', 1100], ['dark', 1100], ['system', 800]]) {
    nativeTheme.themeSource = theme === 'system' ? 'dark' : theme;
    config.theme = theme;
    window.setContentSize(width, 760);
    await window.loadFile(file);
    await showSettings();
    await until(`document.querySelector('#live-assistant-enabled') !== null && Math.abs(window.innerWidth - ${width}) <= 1`);
    const layout = await read(`(() => {
      const panel = document.querySelector('#settings-panel-live-assistant');
      const list = document.querySelector('[aria-label="Settings sections"]');
      const scroll = list.parentElement;
      const panelBox = panel.getBoundingClientRect();
      scroll.scrollLeft = scroll.scrollWidth;
      const last = list.lastElementChild.getBoundingClientRect();
      const scrollBox = scroll.getBoundingClientRect();
      const lastReachable = last.right <= scrollBox.right + 1;
      scroll.scrollLeft = 0;
      const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
      return { width: innerWidth, theme, tabOverflow: scroll.scrollWidth > scroll.clientWidth,
        lastReachable, panelFits: panel.scrollWidth <= panelBox.width + 1, documentFits: document.documentElement.scrollWidth <= innerWidth + 1 };
    })()`);
    assert(layout.lastReachable && layout.panelFits && layout.documentFits, JSON.stringify(layout));
    assert.equal(layout.theme, theme === 'system' ? 'dark' : theme);
    layouts.push({ requestedTheme: theme, requestedWidth: width, ...layout });
    if (theme !== 'system') await capture(`${theme}-${width}`);
    if (theme === 'dark' && width === 800) {
      await read(`document.getElementById('live-assistant-sink').scrollIntoView({ block: 'center', behavior: 'instant' })`);
      await capture('dark-800-route');
    }
  }
  const summary = { settingsSmoke: 'PASS', electron: process.versions.electron, layouts, writes, mockNetworkCalls: calls, cancelledOnTabExit: signal.aborted };
  fs.writeFileSync(path.join(destination, 'results.json'), JSON.stringify(summary, null, 2));
  fs.rmSync(path.join(destination, 'failure.png'), { force: true });
  console.log(JSON.stringify(summary));
}

const clock = setTimeout(() => { console.error('The native Settings check timed out.'); app.exit(1); }, 60000);
run().then(() => {
  clearTimeout(clock);
  // Destroying the window invalidates its owner. Queued IPC can still reach the handlers as Electron exits.
  if (window && !window.isDestroyed()) window.destroy();
  app.exit(0);
}).catch(error => {
  clearTimeout(clock);
  console.error(error);
  if (window && !window.isDestroyed()) window.webContents.capturePage().then(image => {
    fs.writeFileSync(path.join(destination, 'failure.png'), image.toPNG()); app.exit(1);
  }).catch(() => app.exit(1));
  else app.exit(1);
});
