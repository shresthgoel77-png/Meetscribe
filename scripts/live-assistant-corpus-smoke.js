// Runs the corpus, parser, and real preload from a disposable ASAR on the installed Electron runtime.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function runInElectron(profile) {
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  const { exportPdf } = require('./electron/services/pdf-export');
  const { createLiveAssistantCorpus } = require('./electron/live-assistant/corpus');
  const { registerLiveAssistantIpc } = require('./electron/live-assistant/ipc');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, reply) => reply({ cancel: true }));
  ipcMain.handle('window:isVisible', () => false);
  const rendererFile = path.join(__dirname, 'fixture.html');
  assert.match(rendererFile, /app\.asar[/\\]/);
  const window = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'electron/preload.js'),
    contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const pdf = await exportPdf({ dir: profile, fileName: 'Exported Notes.pdf',
    html: '<!doctype html><article>First page Marigold 12.</article><article style="break-before:page">Second page Cobalt 42.</article>' });
  assert(pdf.success, pdf.error);

  const registration = registerLiveAssistantIpc({ ipcMain, getMainWindow: () => window, isAvailable: () => true, getEnabled: () => true,
    corpus: createLiveAssistantCorpus({ directory: path.join(profile, 'live-assistant') }),
    pickDocuments: async (parent, multiple) => {
      assert.equal(parent, window);
      assert.equal(multiple, true);
      return [pdf.path];
    },
  });
  try {
    registration.attachMainWindow(window, pathToFileURL(rendererFile).href);
    await window.loadURL(pathToFileURL(rendererFile).href);
    const result = await window.webContents.executeJavaScript(`(async () => {
      const bridge = meetscribe.liveAssistant;
      const imported = await bridge.documents.import();
      const start = await bridge.start('text-only');
      if (!imported.value?.imported.length || !start.ok) return { imported, start };
      const { sessionId } = start.value;
      const { documentId, versionId } = imported.value.imported[0];
      const selected = await bridge.documents.select(sessionId, [{ documentId, versionId }]);
      const retrieved = await bridge.documents.retrieve(sessionId, 'Cobalt');
      const passageId = retrieved.value?.passages[0]?.passageId;
      const resolved = await bridge.documents.resolve(sessionId, documentId, versionId, passageId);
      await bridge.stop(sessionId);
      return { imported, selected, retrieved, resolved };
    })()`);
    assert.equal(result.imported?.ok, true, JSON.stringify(result));
    assert.equal(result.imported.value.rejected.length, 0, JSON.stringify(result.imported.value.rejected));
    assert.equal(result.imported.value.imported[0].pageCount, 2);
    assert.equal(result.selected.ok, true);
    assert.equal(result.retrieved.value.passages.length, 1);
    const [passage] = result.retrieved.value.passages;
    assert.equal(passage.locator.page, 2);
    assert(passage.excerpt.includes('Second page Cobalt 42.'));
    assert.equal(result.resolved.value.passage.excerpt, passage.excerpt);
    assert(!(await fs.readdir(profile)).includes('novameet.db'));
    console.log(JSON.stringify({ stage07Native: 'PASS', electron: process.versions.electron, platform: process.platform,
      arch: process.arch, input: 'printToPDF', sourcePage: passage.locator.page, archive: true }));
  } finally {
    registration.dispose();
  }
}

async function launch() {
  const root = path.resolve(__dirname, '..');
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'meetscribe-stage07-'));
  const source = path.join(temporary, 'fixture-app');
  const archive = path.join(temporary, 'app.asar');
  const profile = path.join(temporary, 'profile');
  const files = ['electron/live-assistant', 'electron/services/pdf-export.js', 'electron/utils/logger.js',
    'electron/preload.js', 'electron/providers/speech/orpheus.js', 'node_modules/unpdf'];
  try {
    await fs.mkdir(source);
    await Promise.all(files.map(file => fs.cp(path.join(root, file), path.join(source, file), { recursive: true, dereference: true })));
    await Promise.all([
      fs.copyFile(__filename, path.join(source, 'smoke.js')),
      fs.writeFile(path.join(source, 'fixture.html'), '<!doctype html><title>Stage 07 corpus smoke</title>'),
      fs.writeFile(path.join(source, 'package.json'), JSON.stringify({ name: 'stage07-corpus-smoke', version: '1.0.0', main: 'smoke.js' })),
      fs.mkdir(profile),
    ]);
    await require('@electron/asar').createPackage(source, archive);
    const env = { ...process.env, MEETSCRIBE_CORPUS_SMOKE_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = require('node:child_process').spawnSync(require('electron'), [archive, '--isolated'],
      { env, encoding: 'utf8', windowsHide: true, timeout: 45000 });
    process.stdout.write(child.stdout || '');
    process.stderr.write(child.stderr || '');
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    assert(child.stdout.includes('"stage07Native":"PASS"'), 'The Electron fixture exited without completing.');
  } finally { await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

if (!process.argv.includes('--isolated')) {
  console.error('Pass --isolated to run the temporary Electron fixture.');
  process.exitCode = 2;
} else if (process.versions.electron) {
  const { app } = require('electron');
  runInElectron(process.env.MEETSCRIBE_CORPUS_SMOKE_PROFILE).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  launch().catch(error => { console.error(error); process.exitCode = 1; });
}
