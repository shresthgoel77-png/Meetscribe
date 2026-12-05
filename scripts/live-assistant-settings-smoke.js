// Isolated UI acceptance using the built renderer and actual preload. No provider network or live audio.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

if (!process.argv.includes('--isolated')) {
  console.error('Pass --isolated after building the renderer.');
  process.exit(2);
}
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawnSync(require('electron'), [__filename, '--isolated'], { env, stdio: 'inherit', windowsHide: true });
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow, ipcMain, nativeTheme, session } = require('electron');
const { registerLiveAssistantIpc } = require('../electron/live-assistant/ipc');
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
  registration = registerLiveAssistantIpc({ ipcMain, getMainWindow: () => window, isAvailable: () => true,
    getEnabled: () => config.liveAssistant.enabled, getGroqKeyConfigured: () => true,
    getAccountGrant: () => ({ expiresAt: Date.now() + 60000, limits: { ttsRequests: 5, ttsCharacters: 500 } }),
    providers: { synthesize: options => {
      calls++;
      signal = options.signal;
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled fixture')), { once: true }));
    } },
  });
  registration.attachMainWindow(window, pathToFileURL(file).href);
  window.webContents.debugger.attach('1.3');
  await window.loadFile(file);
  await showSettings();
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

const clock = setTimeout(() => { console.error('Stage 05 native Settings check timed out.'); app.exit(1); }, 60000);
run().then(() => { clearTimeout(clock); registration?.dispose(); app.exit(0); }).catch(error => {
  clearTimeout(clock);
  console.error(error);
  if (window && !window.isDestroyed()) window.webContents.capturePage().then(image => {
    fs.writeFileSync(path.join(destination, 'failure.png'), image.toPNG()); app.exit(1);
  }).catch(() => app.exit(1));
  else app.exit(1);
});
