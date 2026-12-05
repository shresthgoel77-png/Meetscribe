/* global AudioWorkletProcessor, registerProcessor, sampleRate */
const RATE = 16000;
const FRAME = 320;
const PRE_ROLL_FRAMES = 10;
const END_SILENCE_FRAMES = 12;
export const MAX_SAMPLES = RATE * 8;

export function createResampler(inputRate, onSample) {
  if (!Number.isInteger(inputRate) || inputRate < 8000 || inputRate > 192000) throw new RangeError('Invalid capture sample rate');
  let remaining = inputRate;
  let area = 0;
  return {
    push(channels) {
      const first = channels[0];
      if (!first?.length) return;
      for (let index = 0; index < first.length; index++) {
        let sample = 0;
        for (const channel of channels) {
          const value = channel[index];
          if (Number.isFinite(value)) sample += Math.max(-1, Math.min(1, value));
        }
        sample /= channels.length;
        let available = RATE;
        while (available) {
          const use = Math.min(available, remaining);
          area += sample * use;
          available -= use;
          remaining -= use;
          if (remaining === 0) {
            onSample(area / inputRate);
            area = 0;
            remaining = inputRate;
          }
        }
      }
    },
    reset() { remaining = inputRate; area = 0; },
  };
}

function encodeWav(samples, length) {
  const wav = new Uint8Array(44 + length * 2);
  const view = new DataView(wav.buffer);
  for (const [offset, word] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
    for (let i = 0; i < word.length; i++) wav[offset + i] = word.charCodeAt(i);
  }
  view.setUint32(4, wav.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    view.setInt16(44 + 2 * i, Math.round(samples[i] * (samples[i] < 0 ? 32768 : 32767)), true);
  }
  return wav;
}

export function createUtteranceDetector(inputRate, onUtterance, now = () => Date.now()) {
  const frame = new Float32Array(FRAME);
  const preRoll = new Float32Array(PRE_ROLL_FRAMES * FRAME);
  const utterance = new Float32Array(MAX_SAMPLES);
  let used = 0, energy = 0, cursor = 0, remembered = 0;
  let onset = 0, len = 0, voiced = 0, quiet = 0, waitForSilence = false;

  function finish(atLimit) {
    const wav = voiced >= 6 ? encodeWav(utterance, len) : null;
    utterance.fill(0, 0, len);
    len = voiced = quiet = onset = cursor = remembered = 0;
    // A long monologue generates one bounded clip instead of repeated overlapping calls.
    waitForSilence = atLimit;
    if (wav) onUtterance(wav, now());
  }

  function analyzeFrame() {
    const rmsSquared = energy / FRAME;
    if (waitForSilence) {
      quiet = rmsSquared < 0.01 ** 2 ? quiet + 1 : 0;
      if (quiet >= END_SILENCE_FRAMES) { waitForSilence = false; quiet = 0; }
      return;
    }
    if (len) {
      utterance.set(frame, len);
      len += FRAME;
      if (rmsSquared >= 0.01 ** 2) { voiced++; quiet = 0; }
      else quiet++;
      if (len === MAX_SAMPLES || quiet >= END_SILENCE_FRAMES) finish(quiet < END_SILENCE_FRAMES);
      return;
    }
    preRoll.set(frame, cursor * FRAME);
    cursor = (cursor + 1) % PRE_ROLL_FRAMES;
    remembered = Math.min(remembered + 1, PRE_ROLL_FRAMES);
    onset = rmsSquared >= 0.016 ** 2 ? onset + 1 : 0;
    if (onset < 3) return;
    let oldest = (cursor - remembered + PRE_ROLL_FRAMES) % PRE_ROLL_FRAMES;
    for (let i = 0; i < remembered; i++) {
      utterance.set(preRoll.subarray(oldest * FRAME, (oldest + 1) * FRAME), i * FRAME);
      oldest = (oldest + 1) % PRE_ROLL_FRAMES;
    }
    len = remembered * FRAME;
    voiced = onset;
  }

  const resampler = createResampler(inputRate, sample => {
    frame[used++] = sample;
    energy += sample * sample;
    if (used === FRAME) { analyzeFrame(); used = energy = 0; }
  });
  return {
    push: resampler.push,
    reset() {
      resampler.reset();
      frame.fill(0);
      preRoll.fill(0);
      utterance.fill(0, 0, len);
      used = energy = cursor = remembered = onset = len = voiced = quiet = 0;
      waitForSilence = false;
    },
  };
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  class LiveAssistantCapture extends AudioWorkletProcessor {
    constructor() {
      super();
      this.epoch = 0;
      this.sequence = 0;
      this.active = false;
      this.inFlight = null;
      this.detector = createUtteranceDetector(sampleRate, (audio, capturedAt) => {
        if (this.inFlight !== null) return;
        const sequence = ++this.sequence;
        this.inFlight = sequence;
        this.port.postMessage({ audio, capturedAt, sequence, epoch: this.epoch }, [audio.buffer]);
      });
      this.port.onmessage = ({ data }) => {
        if (data.ack === this.inFlight) this.inFlight = null;
        if (data.epoch === undefined) return;
        this.epoch = data.epoch;
        this.active = data.active;
        this.detector.reset();
      };
    }

    process(inputs) {
      if (this.active) this.detector.push(inputs[0] || []);
      return true; // Output buffer stays silent to keep the worklet alive without monitoring.
    }
  }
  registerProcessor('live-assistant-capture', LiveAssistantCapture);
}
