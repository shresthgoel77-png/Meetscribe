// Packaged harness startup/sink-negative check. No capture, provider or audible output.
const fs = require('fs');
const path = require('path');
async function check(win) {
  const result = await win.webContents.executeJavaScript(`(async () => {
    const info = await window.audioProof.info();
    if (!info.packaged || info.productionSpeechEnabled !== false || info.scope !== 'all-system') throw new Error('Unexpected proof metadata');
    if (!document.querySelector('#start') || !document.querySelector('#stop') || document.querySelector('#consent').checked) throw new Error('Proof must open idle');
    const response = await window.audioProof.orpheus({ capacityConfirmed: false, permittedCall: false, routeVerified: false });
    if (response.error !== 'LIVE_PROOF_NOT_READY') throw new Error('Unarmed speech was not rejected');
    const audio = new Audio(); audio.muted = true;
    if (typeof audio.setSinkId !== 'function') throw new Error('setSinkId unavailable');
    let rejected = false;
    try { await audio.setSinkId('stage03-deliberately-missing-sink'); } catch { rejected = true; }
    if (!rejected) throw new Error('Missing sink accepted');
    return { ...info, checks: ['packaged Windows x64 startup', 'idle with no capture', 'unarmed Orpheus rejected', 'native setSinkId rejects missing sink'],
      outputs: await navigator.mediaDevices.enumerateDevices().then(list => list.filter(device => device.kind === 'audiooutput').map(device => ({ label: device.label, defaultAlias: ['default', 'communications'].includes(device.deviceId) }))),
      liveCallAcceptance: 'NOT TESTED' };
  })()`, true);
  const directory = process.env.MEETSCRIBE_AUDIO_PROOF_EVIDENCE_DIR;
  if (directory) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'packaged-offline-smoke.json'), JSON.stringify(result, null, 2));
    fs.writeFileSync(path.join(directory, 'packaged-harness-idle.png'), (await win.webContents.capturePage()).toPNG());
  }
  console.log(JSON.stringify({ packagedAudioProofSmoke: 'PASS', ...result }));
}
module.exports = { check };
