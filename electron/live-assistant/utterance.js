const RATE = 16000;
const MAX_AUDIO_BYTES = 44 + RATE * 2 * 8;
const MAX_AGE_MS = 5000;
const ECHO_TAIL_MS = 900;
const MIN_BILLED_MS = 10000;
const audioError = code => Object.assign(new Error(code), { code });

function inspectUtterance(audio) {
  if (!(audio instanceof Uint8Array) || !(audio.buffer instanceof ArrayBuffer) || audio.byteLength < 46 ||
      audio.byteLength > MAX_AUDIO_BYTES || audio.byteLength % 2) throw audioError('INVALID_AUDIO');
  const wav = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  const bytes = wav.length - 44;
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('ascii', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== RATE ||
      wav.readUInt32LE(28) !== RATE * 2 || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== bytes) throw audioError('INVALID_AUDIO');

  // Reject silent payloads at the IPC boundary too. The worklet applies the stricter VAD.
  const window = 320;
  let energy = 0, count = 0, voiced = 0;
  for (let offset = 44; offset < wav.length; offset += 2) {
    const sample = wav.readInt16LE(offset) / 32768;
    energy += sample * sample;
    if (++count === window) {
      if (energy / window >= 0.01 ** 2) voiced++;
      energy = count = 0;
    }
  }
  if (voiced < 3) throw audioError('NO_SPEECH');
  return { audioMs: Math.ceil(bytes / (RATE * 2) * 1000) };
}

module.exports = { inspectUtterance, MAX_AUDIO_BYTES, MAX_AGE_MS, ECHO_TAIL_MS, MIN_BILLED_MS };
