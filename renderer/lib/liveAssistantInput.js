import processorUrl from './liveAssistantCaptureProcessor.js?url&no-inline';

const MAX_AGE_MS = 5000;
const MAX_BYTES = 256044;
const SETUP_MS = 5000;
const fail = code => Object.assign(new Error(code), { code });
const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());

// Explicitly started, feature-owned system loopback. The app's normal recorder keeps its own stream.
export function createLiveAssistantInput({
  bridge = globalThis.window?.meetscribe?.liveAssistant, mediaDevices = globalThis.navigator?.mediaDevices,
  AudioContextClass = globalThis.AudioContext, WorkletNodeClass = globalThis.AudioWorkletNode,
  onEvent = () => {}, now = () => Date.now(), makeId = () => globalThis.crypto.randomUUID(),
} = {}) {
  let sessionId = null, generation = 0, opening = false, listening = false, disposed = false;
  let stoppedBeforeStart = null;
  let stream, source, context, node, captureEpoch = 0, sequence = 0;
  let activeTurn = null, activeTurnKind = null, finishedTurn = null, invoking = null, queued = null;
  let playback = false, blockedUntil = 0, unblockTimer, setupTimer;
  const notify = code => onEvent({ type: 'capture-error', code });

  function updateWorklet() {
    clearTimeout(unblockTimer);
    const delay = blockedUntil - now();
    node?.port.postMessage({ epoch: ++captureEpoch, active: listening && !playback && delay <= 0 });
    if (listening && !playback && delay > 0) unblockTimer = setTimeout(updateWorklet, delay);
  }

  function closeCapture() {
    generation++;
    listening = false;
    queued = invoking = activeTurn = activeTurnKind = finishedTurn = null;
    clearTimeout(unblockTimer);
    clearTimeout(setupTimer);
    mediaDevices?.removeEventListener?.('devicechange', deviceChanged);
    if (node) {
      node.port.onmessage = null;
      node.port.close();
      node.onprocessorerror = null;
      node.disconnect();
    }
    source?.disconnect();
    for (const track of stream?.getAudioTracks() || []) {
      track.removeEventListener('ended', trackEnded);
      track.removeEventListener('mute', trackEnded);
    }
    stopTracks(stream);
    if (context && context.state !== 'closed') void context.close().catch(() => {});
    stream = source = context = node = null;
  }

  function lost(reason) {
    if (!sessionId) return;
    const id = sessionId;
    closeCapture();
    sessionId = null;
    void bridge.inputLost(id, reason).catch(() => {});
    notify(reason);
  }
  const trackEnded = () => lost('INPUT_ENDED');
  const deviceChanged = () => lost('DEVICE_LOST');

  async function drain() {
    if (!sessionId || !listening || playback || now() < blockedUntil || !queued || activeTurn || invoking) return;
    const clip = queued;
    queued = null;
    if (now() - clip.capturedAt >= MAX_AGE_MS) return;
    const marker = {};
    invoking = marker;
    try {
      const reply = await bridge.submitAudio(sessionId, clip.audio, makeId(), clip.capturedAt);
      if (invoking !== marker) return;
      if (reply?.ok && reply.value?.turnId && finishedTurn !== reply.value.turnId) activeTurn = reply.value.turnId;
      if (!reply?.ok && !['BUSY', 'NO_SPEECH', 'DUPLICATE_UTTERANCE', 'UTTERANCE_EXPIRED', 'PLAYBACK_SUPPRESSED'].includes(reply?.code)) {
        notify(reply?.code || 'UNAVAILABLE');
      }
    } catch { if (invoking === marker) notify('UNAVAILABLE'); }
    finally {
      if (invoking === marker) {
        invoking = null;
        void drain();
      }
    }
  }

  const unsubscribe = bridge?.onEvent(event => {
    if (event.type === 'stopped' && opening && !sessionId) stoppedBeforeStart = event.sessionId;
    if (event.sessionId !== sessionId) return;
    if (event.type === 'paused' || event.type === 'stopped') closeCapture();
    if (event.type === 'stopped') sessionId = null;
    if (event.type === 'turn-started') { activeTurn = event.turnId; activeTurnKind = event.kind; }
    if (event.type === 'turn-ended') {
      finishedTurn = event.turnId;
      if (activeTurn === event.turnId) activeTurn = activeTurnKind = null;
    }
    if (event.type === 'capture-suppression') {
      playback = event.active;
      if (!playback) {
        blockedUntil = event.until;
        if (activeTurnKind === 'speech') activeTurn = activeTurnKind = null;
      }
      queued = null;
      updateWorklet();
    }
    if (event.type === 'sources-changed') {
      queued = null;
      updateWorklet();
    }
    onEvent(event);
    void drain();
  });

  async function openCapture(token) {
    try {
      const opened = await mediaDevices.getDisplayMedia({ audio: true, video: true });
      opened.getVideoTracks().forEach(track => track.stop());
      if (generation !== token) { stopTracks(opened); throw fail('CANCELLED'); }
      stream = opened;
      const tracks = stream.getAudioTracks();
      if (!tracks.length || tracks.some(track => track.readyState !== 'live' || track.muted)) throw fail('INPUT_ENDED');
      for (const track of tracks) {
        track.addEventListener('ended', trackEnded);
        track.addEventListener('mute', trackEnded);
      }
      mediaDevices.addEventListener?.('devicechange', deviceChanged);
      setupTimer = setTimeout(() => lost('INPUT_ENDED'), SETUP_MS);
      context = new AudioContextClass({ sinkId: { type: 'none' } });
      await context.audioWorklet.addModule(processorUrl);
      if (generation !== token) throw fail('CANCELLED');
      await context.resume();
      if (generation !== token) throw fail('CANCELLED');
      if (context.state !== 'running') throw fail('INPUT_ENDED');
      source = context.createMediaStreamSource(stream);
      node = new WorkletNodeClass(context, 'live-assistant-capture', { outputChannelCount: [1] });
      const port = node.port;
      sequence = 0;
      port.onmessage = ({ data }) => {
        if (generation !== token) return;
        port.postMessage({ ack: data?.sequence });
        if (!listening || playback || now() < blockedUntil || data?.epoch !== captureEpoch ||
            !Number.isSafeInteger(data.sequence) || data.sequence <= sequence ||
            !(data.audio instanceof Uint8Array) || data.audio.byteLength > MAX_BYTES || !data.audio.byteLength ||
            !Number.isSafeInteger(data.capturedAt) || now() - data.capturedAt >= MAX_AGE_MS) return;
        sequence = data.sequence;
        queued = data; // One waiting utterance. Newer speech replaces older queued work.
        void drain();
      };
      node.onprocessorerror = trackEnded;
      source.connect(node);
      node.connect(context.destination);
      clearTimeout(setupTimer);
      listening = true;
      updateWorklet();
    } catch (error) {
      if (generation !== token) throw fail('CANCELLED');
      const reason = error?.name === 'NotAllowedError' || error?.name === 'SecurityError' ? 'PERMISSION_LOST' : 'INPUT_ENDED';
      lost(reason);
      throw fail(reason);
    }
  }

  async function stop() {
    const id = sessionId;
    closeCapture();
    sessionId = null;
    if (id) return bridge.stop(id);
  }

  return {
    async start({ acknowledgeAllSystem, language = 'auto' } = {}) {
      if (acknowledgeAllSystem !== true) throw fail('CAPTURE_CONSENT_REQUIRED');
      if (disposed || sessionId || opening) throw fail('BUSY');
      if (!bridge || !mediaDevices?.getDisplayMedia || !AudioContextClass || !WorkletNodeClass) throw fail('UNAVAILABLE');
      opening = true;
      stoppedBeforeStart = null;
      const token = ++generation;
      try {
        const reply = await bridge.start('routed', language, true);
        if (!reply?.ok) throw fail(reply?.code || 'UNAVAILABLE');
        const id = reply.value.sessionId;
        if (stoppedBeforeStart === id) throw fail('CANCELLED');
        if (token !== generation) { await bridge.stop(id); throw fail('CANCELLED'); }
        sessionId = id;
        playback = false;
        blockedUntil = 0;
        await openCapture(token);
        return id;
      } finally { opening = false; }
    },
    pause() {
      if (!sessionId) throw fail('STALE_SESSION');
      closeCapture();
      return bridge.pause(sessionId);
    },
    async resume() {
      if (!sessionId || listening || opening) throw fail('BUSY');
      opening = true;
      const token = ++generation;
      try {
        const reply = await bridge.resume(sessionId);
        if (token !== generation) throw fail('CANCELLED');
        if (!reply?.ok) throw fail(reply?.code || 'UNAVAILABLE');
        playback = false;
        blockedUntil = reply.value.captureBlockedUntil || 0;
        await openCapture(token);
      } finally { opening = false; }
    },
    stop,
    dispose() {
      disposed = true;
      unsubscribe?.();
      void stop().catch(() => {});
    },
  };
}
