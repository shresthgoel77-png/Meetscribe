import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveAssistantInput } from '../renderer/lib/liveAssistantInput.js';
import { createResampler, createUtteranceDetector } from '../renderer/lib/liveAssistantCaptureProcessor.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const samples = (length, amplitude = 0) => new Float32Array(length).fill(amplitude);

describe('Live Assistant DSP', () => {
  it.each([8000, 16000, 44100, 48000, 96000])('resamples %i Hz stereo downmix continuously across arbitrary worklet chunks', rate => {
    const output = [];
    const resampler = createResampler(rate, value => output.push(value));
    for (let offset = 0; offset < rate; offset += 127) {
      const count = Math.min(127, rate - offset);
      resampler.push([samples(count, 0.8), samples(count, -0.2)]);
    }
    expect(output).toHaveLength(16000);
    expect(Math.max(...output)).toBeCloseTo(0.3, 6);
    expect(Math.min(...output)).toBeCloseTo(0.3, 6);
  });

  it('box-averages source samples instead of aliasing every third sample', () => {
    const output = [];
    const resampler = createResampler(48000, value => output.push(value));
    resampler.push([Float32Array.of(1, -1)]);
    expect(output).toEqual([]);
    resampler.push([Float32Array.of(0, 1, 1, 1)]);
    expect(output).toEqual([0, 1]);
  });

  it('drops zero input, nonfinite samples and short transients, using onset, pre-roll and an end pause', () => {
    const emit = vi.fn();
    const detector = createUtteranceDetector(48000, emit, () => 123);
    detector.push([]);
    detector.push([samples(48000)]);
    detector.push([samples(48000, NaN)]);
    detector.push([samples(2880, 0.35)]); // 60 ms is enough to start, too short to emit.
    detector.push([samples(14400)]);
    expect(emit).not.toHaveBeenCalled();
    detector.push([samples(48000)]);
    detector.push([samples(9600, 0.4)]);
    detector.push([samples(11520)]);
    expect(emit).toHaveBeenCalledOnce();
    const [wav, capturedAt] = emit.mock.calls[0];
    const view = new DataView(wav.buffer);
    expect(capturedAt).toBe(123);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getInt16(44, true)).toBe(0); // The 140 ms before onset survived the pre-roll.
    expect(view.getInt16(44 + 2240 * 2, true)).toBeCloseTo(13107, 0);
    expect(wav.byteLength).toBe(44 + (2240 + 3200 + 3840) * 2);
  });

  it('caps continuous input at eight seconds and requires a silence boundary before another utterance', () => {
    const emit = vi.fn();
    const detector = createUtteranceDetector(16000, emit);
    detector.push([samples(16000 * 25, 0.25)]);
    expect(emit).toHaveBeenCalledOnce();
    expect(emit.mock.calls[0][0].byteLength).toBe(256044);
    detector.push([samples(4000)]);
    detector.push([samples(3200, 0.35)]);
    detector.push([samples(4000)]);
    expect(emit).toHaveBeenCalledTimes(2);
    detector.push([samples(3200, 0.4)]);
    detector.reset();
    detector.push([samples(4000)]);
    expect(emit).toHaveBeenCalledTimes(2);
  });
});

function fakeTrack(kind) {
  const track = Object.assign(new EventTarget(), { kind, readyState: 'live', muted: false });
  track.stop = vi.fn(() => { track.readyState = 'ended'; });
  return track;
}

function fixture() {
  let listener, port;
  const audio = fakeTrack('audio'), video = fakeTrack('video');
  const stream = { getTracks: () => [audio, video], getVideoTracks: () => [video], getAudioTracks: () => [audio] };
  const media = Object.assign(new EventTarget(), { getDisplayMedia: vi.fn(async () => stream), getUserMedia: vi.fn() });
  const bridge = {
    start: vi.fn(async () => ({ ok: true, value: { sessionId: 'session' } })),
    pause: vi.fn(async () => ({ ok: true })), resume: vi.fn(async () => ({ ok: true, value: { captureBlockedUntil: 0 } })),
    stop: vi.fn(async () => ({ ok: true })), inputLost: vi.fn(async () => ({ ok: true })),
    submitAudio: vi.fn(async () => ({ ok: true, value: { turnId: 'turn' } })),
    onEvent: fn => { listener = fn; return () => { listener = null; }; },
  };
  class Context {
    audioWorklet = { addModule: vi.fn(async () => {}) };
    state = 'running'; destination = {};
    createMediaStreamSource = vi.fn(() => ({ connect() {}, disconnect() {} }));
    resume = async () => {};
    close = async () => { this.state = 'closed'; };
  }
  class Worklet {
    constructor() { this.port = port = { postMessage: vi.fn(), close: vi.fn() }; }
    connect() {}
    disconnect() {}
  }
  const input = createLiveAssistantInput({ bridge, mediaDevices: media, AudioContextClass: Context, WorkletNodeClass: Worklet, makeId: () => 'utterance' });
  const epoch = () => port.postMessage.mock.calls.filter(([data]) => 'epoch' in data).at(-1)[0].epoch;
  const send = (sequence, fields = {}) => port.onmessage?.({ data: { sequence, epoch: epoch(), capturedAt: Date.now(), audio: Uint8Array.of(sequence), ...fields } });
  const event = (type, props = {}) => listener?.({ type, sessionId: 'session', ...props });
  return { input, media, bridge, stream, video, audio, epoch, send, event, start: () => input.start({ acknowledgeAllSystem: true }) };
}

afterEach(() => vi.useRealTimers());

describe('Live Assistant owned loopback and queue', () => {
  it('asks for explicit scope and runs main gates before opening display media', async () => {
    const env = fixture();
    await expect(env.input.start()).rejects.toMatchObject({ code: 'CAPTURE_CONSENT_REQUIRED' });
    env.bridge.start.mockResolvedValueOnce({ ok: false, code: 'ROUTE_UNVERIFIED' });
    await expect(env.start()).rejects.toMatchObject({ code: 'ROUTE_UNVERIFIED' });
    expect(env.media.getDisplayMedia).not.toHaveBeenCalled();
    await env.start();
    expect(env.bridge.start).toHaveBeenLastCalledWith('routed', 'auto', true);
    expect(env.media.getDisplayMedia).toHaveBeenCalledWith({ audio: true, video: true });
    expect(env.video.stop).toHaveBeenCalled();
    expect(env.media.getUserMedia).not.toHaveBeenCalled();
    env.input.dispose();
    expect(env.audio.stop).toHaveBeenCalled();
  });

  it.each(['missing', 'already ended', 'ended while listening', 'device loss', 'denied'])('fails closed when input is %s', async reason => {
    const env = fixture();
    if (reason === 'missing') env.stream.getAudioTracks = () => [];
    if (reason === 'already ended') env.audio.readyState = 'ended';
    if (reason === 'denied') env.media.getDisplayMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    const code = reason === 'denied' ? 'PERMISSION_LOST' : reason === 'device loss' ? 'DEVICE_LOST' : 'INPUT_ENDED';
    if (reason === 'ended while listening' || reason === 'device loss') {
      await env.start();
      if (reason === 'device loss') env.media.dispatchEvent(new Event('devicechange'));
      else env.audio.dispatchEvent(new Event('ended'));
    } else await expect(env.start()).rejects.toMatchObject({ code });
    expect(env.bridge.inputLost).toHaveBeenCalledWith('session', code);
    expect(env.media.getUserMedia).not.toHaveBeenCalled();
    expect(env.bridge.submitAudio).not.toHaveBeenCalled();
    env.input.dispose();
  });

  it('stops late permission results after Stop', async () => {
    const env = fixture(), pending = deferred();
    env.media.getDisplayMedia.mockReturnValueOnce(pending.promise);
    const start = env.start(); await settle();
    await env.input.stop();
    pending.resolve(env.stream);
    await expect(start).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.audio.readyState).toBe('ended');
    expect(env.video.readyState).toBe('ended');
    env.input.dispose();
  });

  it('skips system audio when main stops a session before the Start response arrives', async () => {
    const env = fixture();
    const pending = deferred();
    env.bridge.start.mockReturnValueOnce(pending.promise);
    const start = env.start();
    env.event('stopped', { reason: 'CONTROLS_HIDDEN' });
    pending.resolve({ ok: true, value: { sessionId: 'session' } });
    await expect(start).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.media.getDisplayMedia).not.toHaveBeenCalled();
    env.input.dispose();
  });

  it('keeps one latest waiting clip, ignores duplicate sequence numbers and drops expired work', async () => {
    vi.useFakeTimers();
    const env = fixture(); await env.start();
    const invoked = deferred();
    env.bridge.submitAudio.mockReturnValueOnce(invoked.promise);
    env.send(1); env.send(1); env.send(2); env.send(3);
    expect(env.bridge.submitAudio).toHaveBeenCalledOnce();
    env.event('turn-started', { turnId: 'one', kind: 'answer' });
    env.event('turn-ended', { turnId: 'one' });
    invoked.resolve({ ok: true, value: { turnId: 'one' } }); await settle();
    expect(env.bridge.submitAudio.mock.calls.map(call => call[1][0])).toEqual([1, 3]);
    env.send(4); await vi.advanceTimersByTimeAsync(5000);
    env.event('turn-ended', { turnId: 'turn' });
    expect(env.bridge.submitAudio).toHaveBeenCalledTimes(2);
    env.input.dispose();
  });

  it('clears a queued clip on playback, rejects stale epochs through the echo tail and accepts fresh speech afterwards', async () => {
    vi.useFakeTimers();
    const env = fixture(); await env.start();
    const initialEpoch = env.epoch();
    env.event('turn-started', { turnId: 'answer', kind: 'answer' });
    env.send(1);
    env.event('capture-suppression', { active: true });
    env.event('turn-ended', { turnId: 'answer' });
    env.send(2);
    env.event('capture-suppression', { active: false, until: Date.now() + 900 });
    env.send(3);
    await vi.advanceTimersByTimeAsync(900);
    env.send(4, { epoch: initialEpoch });
    expect(env.bridge.submitAudio).not.toHaveBeenCalled();
    env.send(5);
    expect(env.bridge.submitAudio.mock.calls.map(call => call[1][0])).toEqual([5]);
    env.input.dispose();
  });

  it('drops worklet audio from the old source revision when the selection changes', async () => {
    const env = fixture(); await env.start();
    const initialEpoch = env.epoch();
    env.event('turn-started', { turnId: 'old-answer', kind: 'answer' });
    env.send(1);
    env.event('sources-changed', { sourceRevision: 1, sources: [] });
    env.event('turn-ended', { turnId: 'old-answer', reason: 'SOURCES_CHANGED' });
    env.send(2, { epoch: initialEpoch });
    expect(env.bridge.submitAudio).not.toHaveBeenCalled();
    env.send(3);
    expect(env.bridge.submitAudio.mock.calls.map(call => call[1][0])).toEqual([3]);
    env.input.dispose();
  });

  it('drops a queued clip and late acknowledgements on Pause', async () => {
    const env = fixture(); await env.start();
    const invoked = deferred();
    env.bridge.submitAudio.mockReturnValueOnce(invoked.promise);
    env.send(1); env.send(2);
    await env.input.pause();
    invoked.resolve({ ok: true, value: { turnId: 'late' } }); await settle();
    env.event('turn-ended', { turnId: 'late' });
    expect(env.bridge.submitAudio).toHaveBeenCalledOnce();
    expect(env.audio.readyState).toBe('ended');
    env.input.dispose();
  });
});
