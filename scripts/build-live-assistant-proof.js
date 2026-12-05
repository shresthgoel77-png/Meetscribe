// Build only the disposable Stage 03 harness. No dependency discovery, config/profile files,
// product recordings, installed drivers, installer integration or production app mutation.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const asar = require('@electron/asar');

async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 required.');
  const root = path.resolve(__dirname, '..');
  const destination = path.join(root, 'dist/desktop/audio-proof-stage03/win-unpacked');
  if (fs.existsSync(destination)) throw new Error('Output already exists; use a fresh proof output directory.');
  const runtime = path.dirname(require('electron'));
  const renderer = path.join(root, 'dist/renderer');
  const html = fs.readFileSync(path.join(renderer, 'live-assistant-proof.html'), 'utf8');
  const assets = fs.readdirSync(path.join(renderer, 'assets'))
    .filter(file => /^(audioProof-|liveAssistantProofAudio-|modulepreload-polyfill-).+\.(js|css)$/.test(file));
  if (!assets.some(file => /^audioProof-.+\.js$/.test(file)) || !html.includes('assets/audioProof-')) throw new Error('Build the renderer first.');
  const files = ['electron/live-assistant/proof-harness.js', 'electron/live-assistant/proof-preload.js',
    'electron/live-assistant/proof-offline-smoke.js', 'electron/providers/speech/orpheus.js',
    'dist/renderer/live-assistant-proof.html', ...assets.map(file => `dist/renderer/assets/${file}`)];
  const stage = fs.mkdtempSync(path.join(root, 'dist/audio-proof-stage03-src-'));
  const hashes = {};
  for (const relative of files) {
    const bytes = fs.readFileSync(path.join(root, relative));
    const target = path.join(stage, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
    hashes[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  // Check that all local JS imports of the compiled proof were explicitly included.
  for (const file of assets.filter(file => file.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(renderer, 'assets', file), 'utf8');
    for (const match of code.matchAll(/["']\.\/([^"']+\.js)["']/g)) {
      if (!assets.includes(match[1])) throw new Error('Unlisted proof dependency: ' + match[1]);
    }
  }
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
    name: 'meetscribe-audio-proof', productName: 'MeetScribe Stage 03 audio proof', version,
    main: 'electron/proof-entry.js', private: true, license: 'MIT',
  }, null, 2));
  fs.writeFileSync(path.join(stage, 'electron/proof-entry.js'),
    "const { app } = require('electron');\nif (!process.argv.includes('--live-assistant-audio-proof')) { app.exit(2); } else { require('./live-assistant/proof-harness').run(); }\n");
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(runtime, destination, { recursive: true,
    filter: source => source !== path.join(runtime, 'resources/default_app.asar') });
  fs.renameSync(path.join(destination, 'electron.exe'), path.join(destination, 'MeetScribe.exe'));
  const archive = path.join(destination, 'resources/app.asar');
  await asar.createPackage(stage, archive);
  const listed = asar.listPackage(archive).map(file => file.replaceAll('\\', '/').replace(/^\//, ''));
  const permitted = new Set([...files, 'package.json', 'electron/proof-entry.js']);
  for (const file of listed) {
    if (asar.statFile(archive, path.normalize(file)).files) continue;
    if (!permitted.has(file)) throw new Error('Unexpected archived file: ' + file);
  }
  for (const relative of files) {
    if (!asar.extractFile(archive, path.normalize(relative)).equals(fs.readFileSync(path.join(root, relative)))) throw new Error('Archive mismatch: ' + relative);
  }
  const info = { kind: 'standalone disposable harness; not the product installer',
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim(),
    version, electron: fs.readFileSync(path.join(runtime, 'version'), 'utf8').trim(),
    archivedFiles: [...permitted], fileHashes: hashes,
    archiveBytes: fs.statSync(archive).size, archiveSha256: crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),
    executableSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(destination, 'MeetScribe.exe'))).digest('hex') };
  fs.writeFileSync(path.join(destination, 'proof-build.json'), JSON.stringify(info, null, 2));
  console.log(JSON.stringify({ proofPackage: 'PASS', destination, ...info }));
}
build().catch(error => { console.error(error.message); process.exitCode = 1; });
