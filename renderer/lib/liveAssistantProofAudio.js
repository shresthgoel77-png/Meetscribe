// Stage 03 primitives. No recorder/Recall resources, physical microphone or default sink.
const fail = code => Object.assign(new Error(code), { code });
const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());
export const isCableInput = device => device.kind === 'audiooutput' &&
  /^(?:\d+- )?CABLE Input \(VB-Audio Virtual Cable\)$/i.test(device.label);
export const isExplicitDevice = device => Boolean(device?.deviceId && !['default', 'communications'].includes(device.deviceId));

export function createMeetingProofInput({
  mediaDevices = navigator.mediaDevices, AudioContextClass = globalThis.AudioContext,
  onLost = () => {}, maxMs = 120000,
} = {}) {
  let generation = 0, owned = null, context = null, source = null, analyser = null, timer = null, sampleJob = null;
  const active = () => Boolean(owned && owned.getAudioTracks().length &&
    owned.getAudioTracks().every(track => track.readyState === 'live' && !track.muted));
  function stop() {
    generation++;
    clearTimeout(timer); timer = null;
    sampleJob?.cancel(); sampleJob = null;
    const stream = owned; owned = null;
    if (stream) for (const track of stream.getAudioTracks()) {
      track.removeEventListener('ended', lost); track.removeEventListener('mute', lost);
    }
    stopTracks(stream); source?.disconnect(); source = null; analyser = null;
    context?.close().catch(() => {}); context = null;
  }
  function lost() { stop(); onLost('INPUT_LOST'); }
  return {
    active,
    async start({ acknowledgeAllSystem = false, permittedCall = false } = {}) {
      if (!acknowledgeAllSystem || !permittedCall) throw fail('EXPLICIT_START_REQUIRED');
      stop(); const token = generation;
      let stream;
      try {
        stream = await mediaDevices.getDisplayMedia({ audio: true, video: true });
        // Video is mandatory for this API, but never consumed, retained or recorded.
        stream.getVideoTracks().forEach(track => track.stop());
        if (token !== generation) throw fail('CANCELLED');
        const tracks = stream.getAudioTracks();
        if (!tracks.length || tracks.some(track => track.readyState !== 'live' || track.muted)) throw fail('NO_MEETING_INPUT');
        owned = stream;
        for (const track of tracks) {
          track.addEventListener('ended', lost); track.addEventListener('mute', lost);
        }
        context = new AudioContextClass();
        const currentContext = context;
        source = context.createMediaStreamSource(stream); analyser = context.createAnalyser();
        analyser.fftSize = 2048; source.connect(analyser); // Never connect inbound audio to speakers or cable.
        await currentContext.resume();
        if (token !== generation || !active()) throw fail('CANCELLED');
        timer = setTimeout(() => { stop(); onLost('CAPTURE_EXPIRED'); }, maxMs);
        return { scope: 'all-system', sampleRate: currentContext.sampleRate, audioTracks: tracks.length };
      } catch (error) {
        stopTracks(stream);
        if (token === generation) stop();
        throw fail(['CANCELLED', 'NO_MEETING_INPUT'].includes(error.code) ? error.code :
          error.name === 'NotAllowedError' ? 'PERMISSION_DENIED' : 'CAPTURE_FAILED');
      }
    },
    level() {
      if (!active() || !analyser) return 0;
      const values = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(values);
      return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
    },
    // Disposable five-second audition, not the product recorder or an STT pipeline.
    sample({ MediaRecorderClass = globalThis.MediaRecorder, ms = 5000 } = {}) {
      if (!active() || sampleJob) return Promise.reject(fail('INPUT_NOT_READY'));
      if (!Number.isInteger(ms) || ms < 100 || ms > 5000) return Promise.reject(fail('INVALID_SAMPLE'));
      return new Promise((resolve, reject) => {
        let recorder, deadline, size = 0; const chunks = [];
        const job = { cancel: () => finish(fail('CANCELLED')) };
        const finish = error => {
          if (sampleJob !== job) return;
          clearTimeout(deadline); sampleJob = null;
          if (recorder && recorder.state !== 'inactive') recorder.stop();
          if (error) reject(error);
          else if (!size) reject(fail('EMPTY_SAMPLE'));
          else resolve(new Blob(chunks, { type: recorder.mimeType }));
        };
        sampleJob = job;
        try {
          recorder = new MediaRecorderClass(owned, { mimeType: 'audio/webm;codecs=opus' });
          recorder.ondataavailable = event => {
            size += event.data.size;
            if (size > 2 * 1024 * 1024) finish(fail('SAMPLE_TOO_LARGE'));
            else if (event.data.size) chunks.push(event.data);
          };
          recorder.onerror = () => finish(fail('SAMPLE_FAILED'));
          recorder.onstop = () => finish();
          recorder.start(250); deadline = setTimeout(() => recorder.stop(), ms);
        } catch { finish(fail('SAMPLE_FAILED')); }
      });
    },
    stop,
  };
}

export function createProofPlayback({
  mediaDevices = navigator.mediaDevices, createAudio = () => new Audio(),
  urls = URL, acceptDevice = isCableInput, onLost = () => {},
} = {}) {
  let epoch = 0, route = null, player = null, objectUrl = null, guard = null, deadline = null, pending = null, preparing = null;
  const fingerprint = device => JSON.stringify([device.deviceId, device.label, device.groupId || '']);
  const snapshot = () => route ? { ...route } : null;
  function stop() {
    epoch++;
    clearInterval(guard); guard = null;
    clearTimeout(deadline); deadline = null;
    if (player) {
      player.muted = true; player.pause(); player.removeAttribute('src'); player.load(); player = null;
    }
    if (objectUrl) urls.revokeObjectURL(objectUrl);
    objectUrl = null; route = null; preparing = null;
    const job = pending; pending = null; job?.reject(fail('CANCELLED'));
  }
  function lost(code = 'ROUTE_LOST') { stop(); onLost(code); }
  async function check(token, audio) {
    const selected = route;
    if (!selected || token !== epoch || audio !== player || audio.sinkId !== selected.deviceId) throw fail('UNVERIFIED_SINK');
    const devices = await mediaDevices.enumerateDevices();
    if (token !== epoch || !devices.some(device => isExplicitDevice(device) && acceptDevice(device) && fingerprint(device) === selected.fingerprint)) throw fail('ROUTE_LOST');
  }
  const deviceChanged = () => lost('DEVICE_CHANGED'); // Always disarm; never rebind automatically.
  mediaDevices?.addEventListener('devicechange', deviceChanged);
  return {
    snapshot,
    async select(deviceId) {
      stop(); const token = epoch;
      try {
        const devices = await mediaDevices.enumerateDevices();
        if (token !== epoch) throw fail('CANCELLED');
        const device = devices.find(candidate => candidate.deviceId === deviceId && isExplicitDevice(candidate) && acceptDevice(candidate));
        if (!device) throw fail('INVALID_SINK');
        const audio = createAudio(); audio.muted = true; player = audio;
        if (typeof audio.setSinkId !== 'function') throw fail('SINK_API_UNAVAILABLE');
        await audio.setSinkId(device.deviceId);
        if (token !== epoch || audio.sinkId !== device.deviceId) throw fail('UNVERIFIED_SINK');
        route = { deviceId: device.deviceId, label: device.label, fingerprint: fingerprint(device) };
        await check(token, audio);
        return snapshot();
      } catch (error) {
        if (token === epoch) stop();
        throw fail(error.code || (error.name === 'NotAllowedError' ? 'PERMISSION_DENIED' : 'SINK_FAILED'));
      }
    },
    async play(blob) {
      if (!(blob instanceof Blob) || !blob.size || blob.size > 4 * 1024 * 1024) throw fail('INVALID_AUDIO');
      if (pending || preparing) throw fail('PLAYBACK_BUSY');
      const token = epoch, audio = player;
      const preparation = {}; preparing = preparation;
      try { await check(token, audio); } catch (error) { if (token === epoch) lost(); throw error; }
      finally { if (preparing === preparation) preparing = null; }
      if (token !== epoch) throw fail('CANCELLED');
      return new Promise((resolve, reject) => {
        let checking = false;
        const finish = error => {
          if (!pending || token !== epoch) return;
          pending = null; clearInterval(guard); guard = null;
          clearTimeout(deadline); deadline = null;
          audio.muted = true; audio.pause(); audio.removeAttribute('src'); audio.load();
          urls.revokeObjectURL(objectUrl); objectUrl = null;
          if (error) { stop(); reject(fail(error.code || 'PLAYBACK_FAILED')); }
          else resolve({ completed: true, sinkId: audio.sinkId });
        };
        pending = { reject };
        objectUrl = urls.createObjectURL(blob); audio.src = objectUrl;
        audio.onended = () => finish(); audio.onerror = () => finish(fail('PLAYBACK_FAILED'));
        deadline = setTimeout(() => finish(fail('PLAYBACK_TIMEOUT')), 30000);
        guard = setInterval(async () => {
          if (checking || token !== epoch) return;
          checking = true;
          try {
            await check(token, audio);
          } catch (error) { if (token === epoch) finish(error); }
          finally { checking = false; }
        }, 100);
        // setSinkId has completed and its readback and enumerated identity have both passed.
        audio.muted = false;
        try { Promise.resolve(audio.play()).catch(() => finish(fail('PLAYBACK_FAILED'))); }
        catch { finish(fail('PLAYBACK_FAILED')); }
      });
    },
    stop,
    dispose() { stop(); mediaDevices?.removeEventListener('devicechange', deviceChanged); },
  };
}

export function knownProofWav() {
  // Known PCM16 WAV: 440, 660, 880 Hz in three one-second blocks, half-second tone each.
  const rate = 24000, frames = rate * 3, buffer = new ArrayBuffer(44 + frames * 2), view = new DataView(buffer);
  const text = (offset, value) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const phase = i % rate, envelope = phase < rate / 2 ? Math.min(1, phase / 240, (rate / 2 - phase) / 240) : 0;
    view.setInt16(44 + i * 2, Math.round(4000 * envelope * Math.sin(2 * Math.PI * [440, 660, 880][Math.floor(i / rate)] * phase / rate)), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

// Stage 03 has no production speech switch. Human probe evidence is not an activation token.
export const PRODUCTION_SPEECH_ENABLED = false;
