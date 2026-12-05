import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMeetingProofInput, createProofPlayback, knownProofWav, PRODUCTION_SPEECH_ENABLED } from '../renderer/lib/liveAssistantProofAudio';

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
class Track extends EventTarget {
  constructor(kind = 'audio') { super(); this.kind = kind; this.readyState = 'live'; this.muted = false; this.stop = vi.fn(() => { this.readyState = 'ended'; }); }
}
function stream(tracks = [new Track(), new Track('video')]) {
  return { getTracks: () => tracks, getAudioTracks: () => tracks.filter(track => track.kind === 'audio'), getVideoTracks: () => tracks.filter(track => track.kind === 'video') };
}
function inputEnv() {
  const recording = stream(), owned = stream(), context = { sampleRate: 48000, resume: vi.fn(async () => {}), close: vi.fn(async () => {}),
    createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    createAnalyser: vi.fn(() => ({ fftSize: 0, getFloatTimeDomainData: values => values.fill(0.02) })) };
  const mediaDevices = { getDisplayMedia: vi.fn(async () => owned), getUserMedia: vi.fn(() => { throw new Error('Physical microphone forbidden'); }) };
  const onLost = vi.fn();
  const capture = createMeetingProofInput({ mediaDevices, AudioContextClass: class { constructor() { return context; } }, onLost, maxMs: 1000 });
  return { capture, mediaDevices, owned, context, onLost, recording };
}
const consent = { acknowledgeAllSystem: true, permittedCall: true };
afterEach(() => vi.useRealTimers());

describe('Stage 03 independent meeting input', () => {
  it('does nothing before explicit Start and requires both disclosures', async () => {
    const env = inputEnv(); expect(env.capture.active()).toBe(false);
    for (const request of [{}, { permittedCall: true }, { acknowledgeAllSystem: true }]) await expect(env.capture.start(request)).rejects.toMatchObject({ code: 'EXPLICIT_START_REQUIRED' });
    expect(env.mediaDevices.getDisplayMedia).not.toHaveBeenCalled(); expect(PRODUCTION_SPEECH_ENABLED).toBe(false);
  });
  it('opens a separate display stream, stops video immediately, and never touches recorder or mic', async () => {
    const env = inputEnv();
    expect(await env.capture.start(consent)).toEqual({ scope: 'all-system', sampleRate: 48000, audioTracks: 1 });
    expect(env.mediaDevices.getDisplayMedia).toHaveBeenCalledWith({ audio: true, video: true });
    expect(env.owned.getVideoTracks()[0].stop).toHaveBeenCalledOnce(); expect(env.capture.level()).toBeCloseTo(0.02);
    expect(env.context.createMediaStreamSource).toHaveBeenCalledWith(env.owned);
    env.capture.stop();
    expect(env.owned.getAudioTracks()[0].stop).toHaveBeenCalledOnce(); expect(env.context.close).toHaveBeenCalledOnce();
    expect(env.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(env.recording.getTracks().every(track => track.readyState === 'live')).toBe(true);
  });
  it.each(['absent', 'ended', 'muted'])('fails on %s audio with no mic fallback', async mode => {
    const env = inputEnv();
    if (mode === 'absent') env.mediaDevices.getDisplayMedia.mockResolvedValue(stream([new Track('video')]));
    if (mode === 'ended') env.owned.getAudioTracks()[0].stop();
    if (mode === 'muted') env.owned.getAudioTracks()[0].muted = true;
    await expect(env.capture.start(consent)).rejects.toMatchObject({ code: 'NO_MEETING_INPUT' });
    expect(env.capture.active()).toBe(false); expect(env.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
  it('sanitizes permission rejection and never tries a physical microphone', async () => {
    const env = inputEnv(); env.mediaDevices.getDisplayMedia.mockRejectedValue(Object.assign(new Error('private detail'), { name: 'NotAllowedError' }));
    await expect(env.capture.start(consent)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED' });
    expect(env.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
  it('stops a late permission result after Stop without starting a graph', async () => {
    const env = inputEnv(), gate = deferred(); env.mediaDevices.getDisplayMedia.mockReturnValue(gate.promise);
    const result = env.capture.start(consent); env.capture.stop(); gate.resolve(env.owned);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.owned.getTracks().every(track => track.readyState === 'ended')).toBe(true);
    expect(env.context.createMediaStreamSource).not.toHaveBeenCalled();
  });
  it('cleans an old late permission result without stopping a newer capture', async () => {
    const env = inputEnv(), gate = deferred(), old = stream();
    env.mediaDevices.getDisplayMedia.mockReturnValueOnce(gate.promise);
    const first = env.capture.start(consent); await env.capture.start(consent); gate.resolve(old);
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.capture.active()).toBe(true); expect(env.owned.getAudioTracks()[0].readyState).toBe('live'); env.capture.stop();
  });
  it.each(['ended', 'mute'])('disarms on input %s and cleans only owned resources', async event => {
    const env = inputEnv(); await env.capture.start(consent); env.owned.getAudioTracks()[0].dispatchEvent(new Event(event));
    expect(env.capture.active()).toBe(false); expect(env.onLost).toHaveBeenCalledWith('INPUT_LOST');
    expect(env.recording.getTracks().every(track => track.readyState === 'live')).toBe(true);
  });
  it('expires capture and cancels pending graph activation', async () => {
    vi.useFakeTimers(); const env = inputEnv(); await env.capture.start(consent); await vi.advanceTimersByTimeAsync(1000);
    expect(env.onLost).toHaveBeenCalledWith('CAPTURE_EXPIRED'); expect(env.capture.active()).toBe(false);
    env.mediaDevices.getDisplayMedia.mockResolvedValue(stream());
    const gate = deferred(); env.context.resume.mockReturnValue(gate.promise);
    const result = env.capture.start(consent); await Promise.resolve(); env.capture.stop(); gate.resolve();
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  });
  it('bounds transient samples and cancels one on Stop without affecting the input of another recorder', async () => {
    vi.useFakeTimers(); const env = inputEnv(); await env.capture.start(consent);
    let recorder;
    class Recorder {
      constructor(input) { expect(input).toBe(env.owned); recorder = this; this.mimeType = 'audio/webm'; this.state = 'inactive'; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['fixture']) }); this.onstop(); }
    }
    const sample = env.capture.sample({ MediaRecorderClass: Recorder, ms: 100 });
    await vi.advanceTimersByTimeAsync(100); expect((await sample).size).toBe(7); expect(recorder.state).toBe('inactive');
    await expect(env.capture.sample({ ms: 5001 })).rejects.toMatchObject({ code: 'INVALID_SAMPLE' });
    const pending = env.capture.sample({ MediaRecorderClass: Recorder }); env.capture.stop();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.recording.getTracks().every(track => track.readyState === 'live')).toBe(true);
  });
});

const cableDevice = { kind: 'audiooutput', deviceId: 'cable-1', label: 'CABLE Input (VB-Audio Virtual Cable)', groupId: 'physical-route-1' };
function outputEnv() {
  const mediaDevices = new EventTarget(); mediaDevices.enumerateDevices = vi.fn(async () => [{ ...cableDevice }]);
  const players = [];
  const createAudio = vi.fn(() => {
    const audio = { sinkId: '', muted: true, src: '', pause: vi.fn(), load: vi.fn(), removeAttribute: vi.fn(),
      setSinkId: vi.fn(async id => { audio.sinkId = id; }), play: vi.fn(async () => {}) };
    players.push(audio); return audio;
  });
  const urls = { createObjectURL: vi.fn(() => 'blob:owned-fixture'), revokeObjectURL: vi.fn() }, onLost = vi.fn();
  return { mediaDevices, createAudio, players, urls, onLost,
    playback: createProofPlayback({ mediaDevices, createAudio, urls, onLost }) };
}

describe('Stage 03 verified output only', () => {
  it('never plays on startup or before selection', async () => {
    const env = outputEnv(); expect(env.createAudio).not.toHaveBeenCalled();
    await expect(env.playback.play(knownProofWav())).rejects.toMatchObject({ code: 'UNVERIFIED_SINK' });
    expect(env.urls.createObjectURL).not.toHaveBeenCalled(); env.playback.dispose();
  });
  it.each(['', 'default', 'communications', 'missing', 'headphones'])('rejects %s without a default sink fallback', async id => {
    const env = outputEnv(); await expect(env.playback.select(id)).rejects.toMatchObject({ code: 'INVALID_SINK' });
    expect(env.createAudio).not.toHaveBeenCalled(); env.playback.dispose();
  });
  it.each(['', 'CABLE Output (VB-Audio Virtual Cable)', 'Default - CABLE Input (VB-Audio Virtual Cable)'])('rejects unverified/wrong endpoint label %s', async label => {
    const env = outputEnv(); env.mediaDevices.enumerateDevices.mockResolvedValue([{ ...cableDevice, label }]);
    await expect(env.playback.select('cable-1')).rejects.toMatchObject({ code: 'INVALID_SINK' }); env.playback.dispose();
  });
  it('requires successful sink assignment and matching readback before unmuted playback', async () => {
    const env = outputEnv(); const route = await env.playback.select('cable-1'); const audio = env.players[0];
    expect(audio.muted).toBe(true); expect(audio.setSinkId).toHaveBeenCalledWith('cable-1');
    expect(route.label).toBe(cableDevice.label); expect(audio.play).not.toHaveBeenCalled();
    const result = env.playback.play(knownProofWav()); await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
    expect(audio.muted).toBe(false); audio.onended(); await expect(result).resolves.toEqual({ completed: true, sinkId: 'cable-1' });
    expect(audio.muted).toBe(true); expect(env.urls.revokeObjectURL).toHaveBeenCalledWith('blob:owned-fixture'); env.playback.dispose();
  });
  it.each(['permission', 'readback', 'unsupported'])('fails closed on %s', async mode => {
    const env = outputEnv(); const audio = env.createAudio();
    if (mode === 'permission') audio.setSinkId.mockRejectedValue(Object.assign(new Error('private'), { name: 'NotAllowedError' }));
    if (mode === 'readback') audio.setSinkId.mockImplementation(async () => {});
    if (mode === 'unsupported') delete audio.setSinkId;
    env.createAudio.mockReturnValue(audio);
    await expect(env.playback.select('cable-1')).rejects.toMatchObject({ code: mode === 'permission' ? 'PERMISSION_DENIED' : mode === 'readback' ? 'UNVERIFIED_SINK' : 'SINK_API_UNAVAILABLE' });
    expect(audio.play).not.toHaveBeenCalled(); expect(audio.muted).toBe(true); expect(env.playback.snapshot()).toBe(null); env.playback.dispose();
  });
  it('prevents delayed sink selection from rearming after Stop', async () => {
    const env = outputEnv(), gate = deferred(), audio = env.createAudio(); audio.setSinkId.mockReturnValue(gate.promise); env.createAudio.mockReturnValue(audio);
    const result = env.playback.select('cable-1'); await vi.waitFor(() => expect(audio.setSinkId).toHaveBeenCalled());
    env.playback.stop(); gate.resolve(); await expect(result).rejects.toMatchObject({ code: 'UNVERIFIED_SINK' });
    expect(env.playback.snapshot()).toBe(null); expect(audio.muted).toBe(true); env.playback.dispose();
  });
  it.each(['missing', 'remapped', 'renamed', 'readback'])('checks %s again before playback', async mode => {
    const env = outputEnv(); await env.playback.select('cable-1'); const audio = env.players[0];
    if (mode === 'missing') env.mediaDevices.enumerateDevices.mockResolvedValue([]);
    if (mode === 'remapped') env.mediaDevices.enumerateDevices.mockResolvedValue([{ ...cableDevice, groupId: 'other-route' }]);
    if (mode === 'renamed') env.mediaDevices.enumerateDevices.mockResolvedValue([{ ...cableDevice, label: 'Other output' }]);
    if (mode === 'readback') audio.sinkId = '';
    await expect(env.playback.play(knownProofWav())).rejects.toMatchObject({ code: mode === 'readback' ? 'UNVERIFIED_SINK' : 'ROUTE_LOST' });
    expect(audio.play).not.toHaveBeenCalled(); expect(env.playback.snapshot()).toBe(null); env.playback.dispose();
  });
  it.each(['stop', 'disconnect', 'sink-readback', 'remap', 'play-rejection', 'timeout'])('halts current playback on %s and revokes owned URL', async mode => {
    vi.useFakeTimers(); const env = outputEnv(); await env.playback.select('cable-1'); const audio = env.players[0];
    if (mode === 'play-rejection') audio.play.mockRejectedValue(new Error('private failure'));
    const result = env.playback.play(knownProofWav()); const assertion = expect(result).rejects.toHaveProperty('code');
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'stop') env.playback.stop();
    if (mode === 'disconnect') env.mediaDevices.dispatchEvent(new Event('devicechange'));
    if (mode === 'sink-readback') audio.sinkId = 'default';
    if (mode === 'remap') env.mediaDevices.enumerateDevices.mockResolvedValue([{ ...cableDevice, groupId: 'replaced' }]);
    await vi.advanceTimersByTimeAsync(mode === 'timeout' ? 30100 : 100); await assertion;
    expect(audio.muted).toBe(true); expect(audio.pause).toHaveBeenCalled(); expect(env.urls.revokeObjectURL).toHaveBeenCalledWith('blob:owned-fixture');
    expect(env.playback.snapshot()).toBe(null); env.playback.dispose();
  });
  it('invalidates a verified idle route on any device change and never auto-selects', async () => {
    const env = outputEnv(); await env.playback.select('cable-1'); env.mediaDevices.dispatchEvent(new Event('devicechange'));
    expect(env.playback.snapshot()).toBe(null); expect(env.onLost).toHaveBeenCalledWith('DEVICE_CHANGED');
    expect(env.players[0].setSinkId).toHaveBeenCalledOnce(); env.playback.dispose();
  });
  it('rejects concurrent playback during asynchronous route validation', async () => {
    const env = outputEnv(); await env.playback.select('cable-1');
    const gate = deferred(); env.mediaDevices.enumerateDevices.mockReturnValue(gate.promise);
    const first = env.playback.play(knownProofWav());
    await expect(env.playback.play(knownProofWav())).rejects.toMatchObject({ code: 'PLAYBACK_BUSY' });
    env.playback.stop(); gate.resolve([{ ...cableDevice }]); await expect(first).rejects.toMatchObject({ code: 'ROUTE_LOST' }); env.playback.dispose();
  });
  it('enforces the playback deadline even when subsequent device enumeration stalls', async () => {
    vi.useFakeTimers(); const env = outputEnv(); await env.playback.select('cable-1');
    const result = env.playback.play(knownProofWav()); const assertion = expect(result).rejects.toMatchObject({ code: 'PLAYBACK_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(0); env.mediaDevices.enumerateDevices.mockReturnValue(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(30000); await assertion;
    expect(env.players[0].muted).toBe(true); expect(env.playback.snapshot()).toBe(null); env.playback.dispose();
  });
  it('produces the declared known non-silent PCM WAV', async () => {
    const bytes = new DataView(await knownProofWav().arrayBuffer());
    expect(bytes.byteLength).toBe(144044); expect(bytes.getUint32(24, true)).toBe(24000);
    expect(bytes.getUint32(40, true)).toBe(144000); expect(bytes.getInt16(44 + 500 * 2, true)).not.toBe(0);
  });
});
