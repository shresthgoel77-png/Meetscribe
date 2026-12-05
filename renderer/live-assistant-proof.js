import './live-assistant-proof.css';
import { createMeetingProofInput, createProofPlayback, isCableInput, isExplicitDevice, knownProofWav, PRODUCTION_SPEECH_ENABLED } from './lib/liveAssistantProofAudio';

const $ = id => document.getElementById(id);
const api = window.audioProof;
const events = [];
const checks = {
  remoteInput: 'Remote-only speech is present in the independently captured sample',
  physicalMicRejected: 'Physical-mic-only speech is absent while remote is silent',
  knownWavRemote: 'Second participant heard the three known WAV tones',
  orpheusRemote: 'Second participant heard the fixed Orpheus sentence',
  normalRecording: 'Actual product recording continued across proof Start, both WAVs and Stop; saved recording inspected',
  missingSink: 'Missing CABLE Input blocked playback with no default output',
  remappedSink: 'Remapped/replaced sink disarmed playback; explicit selection required',
  permissionRejected: 'Rejected capture/output permission failed without physical-mic or default-output fallback',
  disconnect: 'Device disconnect during playback stopped audio and disarmed route',
  stopDuringPlayback: 'Stop during playback was immediate; no late playback or provider result',
  inputEnded: 'Ended display audio stopped proof audio without touching normal recording',
  physicalMicRestored: 'Original physical microphone restored in Meet; participant confirmed normal local speech',
};
for (const [id, label] of Object.entries(checks)) {
  const row = document.createElement('label');
  const select = document.createElement('select'); select.id = `check-${id}`;
  for (const value of ['NOT TESTED', 'PASS', 'FAIL']) {
    const option = document.createElement('option'); option.value = value; option.textContent = value; select.append(option);
  }
  row.append(label, select); $('checks').append(row);
}
function record(type, metadata = {}) {
  if (events.length >= 200) events.shift();
  events.push({ at: new Date().toISOString(), type, ...metadata });
}
function status(message) { $('status').textContent = message; }
let sample = null, run = 0, metadata, busy = false;
function stop(reason = 'STOPPED') {
  run++; busy = false; sample = null; input.stop(); cable.stop(); headphones.stop();
  api.cancel().catch(() => {}); $('route').textContent = 'No verified output. Select and verify devices again.';
  record(reason); status(`${reason}. All proof capture/playback stopped. Restore your physical mic in Meet.`);
}
const input = createMeetingProofInput({ onLost: stop });
const cable = createProofPlayback({ onLost: stop });
const headphones = createProofPlayback({ onLost: stop,
  acceptDevice: device => device.kind === 'audiooutput' && !/cable|virtual|voicemeeter|vb-audio/i.test(device.label) && Boolean(device.label) });
const info = api.info().then(value => {
  metadata = value;
  $('build').textContent = JSON.stringify(value, null, 2);
  if (!value.packaged) status('Development harness only. Packaged Windows acceptance remains NOT TESTED.');
});
function callPermitted() {
  if (!$('consent').checked) throw new Error('Both participants must permit this test.');
}
function captureReady() {
  callPermitted();
  if (!input.active()) throw new Error('Explicitly start the independent capture first.');
}
function action(id, callback) {
  $(id).addEventListener('click', async () => {
    const expectedRun = run + (['start', 'refresh'].includes(id) ? 1 : 0);
    try { await callback(); }
    catch (error) {
      if (error.code === 'CANCELLED' || run !== expectedRun) return;
      // Every failed probe disarms; no retries or late playback after Stop.
      stop('PROBE_FAILED'); status(`Failed: ${error.code || error.message}. No fallback. Restore your physical mic if finished.`);
    }
  });
}
async function devices() {
  const list = await navigator.mediaDevices.enumerateDevices();
  for (const id of ['cable', 'headphones']) {
    $(id).replaceChildren();
    const empty = document.createElement('option'); empty.value = ''; empty.textContent = 'Choose an explicit device'; $(id).append(empty);
    for (const device of list.filter(device => device.kind === 'audiooutput' && isExplicitDevice(device) && device.label)) {
      if (id === 'cable' && !isCableInput(device)) continue;
      if (id === 'headphones' && /cable|virtual|voicemeeter|vb-audio/i.test(device.label)) continue;
      const option = document.createElement('option'); option.value = device.deviceId; option.textContent = device.label; $(id).append(option);
    }
  }
  status('Device list refreshed. Blank/missing devices cannot be verified; no microphone will be requested to unlock them.');
}
action('refresh', async () => { stop('DEVICE_LIST_REFRESHED'); await devices(); });
action('start', async () => {
  callPermitted(); if (!$('scope').checked) throw new Error('Acknowledge all-system audio.');
  stop('NEW_CAPTURE'); const token = run;
  const request = { acknowledgeAllSystem: true, permittedCall: true };
  const arm = await api.armCapture(request);
  if (token !== run) { await api.cancel(); return; }
  if (!arm.armed) throw new Error(arm.error);
  const capture = await input.start(request);
  if (token !== run) return;
  record('CAPTURE_STARTED', capture); status('Capturing all-system playback for this input proof. No microphone and no speech automation.');
});
$('stop').addEventListener('click', () => stop());
for (const id of ['consent', 'scope', 'physical', 'capacity', 'cable', 'headphones']) {
  $(id).addEventListener('change', () => stop('SELECTION_OR_CONSENT_CHANGED'));
}
action('verify', async () => {
  captureReady(); const route = await cable.select($('cable').value);
  record('CABLE_SINK_VERIFIED', route); $('route').textContent = `Verified selected CABLE sink: ${route.label}. Remote audibility NOT TESTED.`;
});
action('verify-headphones', async () => {
  captureReady(); if (!$('physical').checked) throw new Error('Confirm physical headphones.');
  record('HEADPHONES_SINK_VERIFIED', await headphones.select($('headphones').value)); status('Headphones sink verified for sample audition only.');
});
action('sample', async () => {
  captureReady(); if (busy) throw new Error('Wait for the current probe.');
  busy = true; const token = run; sample = null; status('Sampling independently owned input for five seconds…');
  const blob = await input.sample();
  if (token !== run) return;
  sample = blob; busy = false; record('INPUT_SAMPLE', { bytes: blob.size, mimeType: blob.type });
  status('Sample ready in RAM. Audition on verified headphones. Export contains no sample audio.');
});
async function play(player, blob, type) {
  captureReady(); if (busy) throw new Error('Wait for the current probe.');
  busy = true; const token = run;
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(value => value.toString(16).padStart(2, '0')).join('');
  if (token !== run) return;
  record(`${type}_STARTED`, { route: player.snapshot(), bytes: blob.size, sha256: digest });
  status('Playing explicit probe on the verified selected sink…');
  await player.play(blob);
  if (token !== run) return;
  busy = false; record(`${type}_COMPLETED`); status('Local playback completed. Obtain and record participant confirmation separately.');
}
action('audition', async () => {
  if (!sample) throw new Error('Capture a sample first.');
  if (!$('physical').checked) throw new Error('Confirm physical headphones.');
  await play(headphones, sample, 'HEADPHONES_AUDITION');
});
action('known', () => play(cable, knownProofWav(), 'KNOWN_WAV'));
action('orpheus', async () => {
  captureReady(); await info;
  if (busy || !cable.snapshot() || !$('capacity').checked) throw new Error('Verify the CABLE sink and available capacity first.');
  busy = true; const token = run; status('Requesting one fixed Orpheus WAV in main…');
  const result = await api.orpheus({ capacityConfirmed: true, permittedCall: true, routeVerified: true });
  if (token !== run) return;
  if (result.error) throw new Error(result.error);
  const { audio, ...speech } = result; record('ORPHEUS_RESPONSE', speech); busy = false;
  await play(cable, new Blob([audio], { type: result.mimeType }), 'ORPHEUS_WAV');
});
action('evidence', async () => {
  await info;
  const results = Object.fromEntries(Object.keys(checks).map(id => [id, $(`check-${id}`).value]));
  const fields = Object.fromEntries(['client', 'participant', 'original-mic', 'meet-mic', 'meet-speakers', 'recording'].map(id => [id, $(id).value]));
  $('report').value = JSON.stringify({ stage: '03', at: new Date().toISOString(), build: metadata, inputScope: 'all-system',
    productionSpeechEnabled: PRODUCTION_SPEECH_ENABLED, acceptance: 'MANUAL REVIEW REQUIRED; speech remains gated',
    currentCableRoute: cable.snapshot(), currentHeadphonesRoute: headphones.snapshot(),
    fields, humanAttestations: results, events }, null, 2);
});
const meterTimer = setInterval(() => {
  const level = input.level(); $('level').value = level; $('rms').value = level.toFixed(5);
}, 100);
window.addEventListener('pagehide', () => { stop('WINDOW_CLOSED'); clearInterval(meterTimer); cable.dispose(); headphones.dispose(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('WINDOW_HIDDEN'); });
