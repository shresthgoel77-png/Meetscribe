// Offline native checks only. No physical capture, audible playback, cloud traffic or saved profile.
// node scripts/live-assistant-proof-smoke.js --isolated
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
if (!process.argv.includes('--isolated')) { console.error('Requires --isolated.'); process.exit(2); }
if (!process.versions.electron) {
  const { spawnSync } = require('child_process');
  const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require('electron'), [__filename, '--isolated'], { env: environment, stdio: 'inherit', windowsHide: true });
  if (result.error) console.error(result.error.code);
  process.exit(result.status ?? 1);
}
const { app } = require('electron');
const source = fs.readFileSync(path.resolve('renderer/lib/liveAssistantProofAudio.js'), 'utf8').replace(/^export /gm, '');
let win, passed = false;
const timer = setTimeout(() => { console.error('Audio proof smoke: TIMEOUT'); app.exit(1); }, 25000);
require('../electron/live-assistant/proof-harness').run({ show: false }).then(async target => {
  win = target; assert(win, 'Harness window did not load');
  const result = await win.webContents.executeJavaScript(`(async () => {
    ${source}
    const assert = (value, message) => { if (!value) throw new Error(message); };
    assert(document.querySelector('#status').textContent.includes('Development harness'), 'Expected development/idle state');
    assert(document.querySelector('#report').value === '', 'No fabricated evidence');
    const info = await window.audioProof.info();
    assert(info.productionSpeechEnabled === false && info.scope === 'all-system', 'Speech must remain gated');
    const denied = await window.audioProof.orpheus({ capacityConfirmed: true, permittedCall: true, routeVerified: true });
    assert(denied.error === 'LIVE_PROOF_NOT_READY', 'Development cannot dispatch speech');
    const ctx = new AudioContext();
    const decoded = await ctx.decodeAudioData(await knownProofWav().arrayBuffer());
    assert(decoded.duration === 3 && decoded.sampleRate > 0, 'Native known WAV decoding');
    const oscillator = ctx.createOscillator(), sentinel = ctx.createMediaStreamDestination(), fixture = ctx.createMediaStreamDestination();
    oscillator.connect(sentinel); oscillator.connect(fixture); oscillator.start(); await ctx.resume();
    let chunks = 0; const recorder = new MediaRecorder(sentinel.stream); recorder.ondataavailable = () => chunks++; recorder.start(50);
    let micRequests = 0;
    const capture = createMeetingProofInput({ mediaDevices: { getDisplayMedia: async () => fixture.stream,
      getUserMedia: async () => { micRequests++; throw new Error('Physical mic forbidden'); } } });
    await capture.start({ acknowledgeAllSystem: true, permittedCall: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    const sample = await capture.sample({ ms: 300 });
    assert(sample.size > 0 && (await ctx.decodeAudioData(await sample.arrayBuffer())).duration > 0, 'Native transient sample encode/decode');
    capture.stop(); await new Promise(resolve => setTimeout(resolve, 150));
    assert(fixture.stream.getTracks().every(track => track.readyState === 'ended'), 'Owned tracks ended');
    assert(sentinel.stream.getTracks().every(track => track.readyState === 'live') && recorder.state === 'recording' && chunks > 2, 'Independent recorder continues');
    assert(micRequests === 0, 'No microphone substitution');
    recorder.stop(); sentinel.stream.getTracks().forEach(track => track.stop()); oscillator.stop(); await ctx.close();
    const audio = new Audio(); audio.muted = true;
    assert(typeof audio.setSinkId === 'function', 'Native setSinkId availability');
    let missingRejected = false;
    try { await audio.setSinkId('stage03-deliberately-missing-sink'); } catch { missingRejected = true; }
    assert(missingRejected, 'Native missing sink rejection');
    return { packaged: info.packaged, os: info.os, release: info.release, electron: info.electron, chromium: info.chromium,
      checks: ['idle gated harness and restricted IPC', 'native known WAV decode', 'native synthetic stream capture/graph',
        'native five-second-bounded WebM sample encode/decode', 'no mic substitution', 'independent native MediaRecorder continuity', 'setSinkId exists and rejects missing sink'],
      input: 'synthetic oscillator, injected display stream; no physical capture', sampleBytes: sample.size, sentinelChunks: chunks,
      outputs: await navigator.mediaDevices.enumerateDevices().then(devices => devices.filter(device => device.kind === 'audiooutput').map(device => ({ label: device.label, explicit: isExplicitDevice(device) }))),
      productionSpeechEnabled: false };
  })()`, true);
  const destination = path.resolve('dist/audio-proof-evidence'); fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'offline-smoke.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(destination, 'harness-idle.png'), (await win.webContents.capturePage()).toPNG());
  console.log(JSON.stringify({ audioProofSmoke: 'PASS', ...result })); passed = true;
}).catch(error => console.error(`Audio proof smoke: FAIL (${error.name}: ${error.message})`))
  .finally(() => { clearTimeout(timer); win?.destroy(); app.exit(passed ? 0 : 1); });
