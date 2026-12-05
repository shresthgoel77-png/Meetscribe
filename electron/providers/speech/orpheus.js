// Live Assistant English speech transport. Call from main with the existing Groq config.
const URL = 'https://api.groq.com/openai/v1/audio/speech';
const MODEL = 'canopylabs/orpheus-v1-english';
const DEFAULT_VOICE = 'hannah';
const VOICES = Object.freeze(['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy']);
const LIMITS = Object.freeze({ textCharacters: 200, audioBytes: 4 * 1024 * 1024, timeoutMs: 30000 });
const STREAMED_WAV_SIZE = 0xffffffff;
const WAV_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave', 'application/octet-stream']);

const MESSAGES = {
  AUTH_REQUIRED: 'A Groq API key is required.',
  AUTH_FAILED: 'Groq rejected the API key.',
  FORBIDDEN: 'Groq denied access to Orpheus.',
  RATE_LIMITED: 'Groq speech is rate limited.',
  REDIRECT: 'Groq speech returned a redirect.',
  HTTP_ERROR: 'Groq speech returned an unexpected HTTP status.',
  NETWORK_ERROR: 'Could not complete the Groq speech request.',
  TIMEOUT: 'Groq speech timed out.',
  CANCELLED: 'Groq speech was cancelled.',
  INVALID_TEXT: 'Orpheus requires non-empty text of at most 200 characters.',
  INVALID_REQUEST: 'Invalid Groq speech request.',
  INVALID_RESPONSE: 'Groq returned an invalid WAV response.',
  RESPONSE_TOO_LARGE: 'Groq speech exceeded the response size limit.',
};

class OrpheusSpeechError extends Error {
  constructor(code, status, retryAfterMs) {
    super(MESSAGES[code]);
    this.name = 'OrpheusSpeechError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function fail(code, status, retryAfterMs) {
  throw new OrpheusSpeechError(code, status, retryAfterMs);
}

function retryDelay(value) {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(delay) ? delay : undefined;
  }
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return Math.max(0, date.getTime() - Date.now());
}

function cancelStream(stream) {
  // A stalled cancellation must not hold up an error or extend the deadline.
  try { Promise.resolve(stream?.cancel()).catch(() => {}); } catch { /* already closed or locked */ }
}

async function readAudio(response, signal) {
  const { body, headers } = response;
  const rawLength = headers.get('content-length');
  const length = rawLength === null ? null : Number(rawLength);
  const encoding = headers.get('content-encoding');
  const expectedBytes = encoding && encoding.toLowerCase() !== 'identity' ? null : length;
  const type = headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (rawLength !== null && !/^\d+$/.test(rawLength)) {
    cancelStream(body);
    fail('INVALID_RESPONSE');
  }
  if (length > LIMITS.audioBytes) {
    cancelStream(body);
    fail('RESPONSE_TOO_LARGE');
  }
  if (!WAV_TYPES.has(type) || !body?.getReader) {
    cancelStream(body);
    fail('INVALID_RESPONSE');
  }

  const reader = body.getReader();
  const cancel = () => cancelStream(reader);
  signal.addEventListener('abort', cancel, { once: true });
  const bytes = Buffer.allocUnsafe(expectedBytes ?? LIMITS.audioBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) fail('CANCELLED');
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > LIMITS.audioBytes) fail('RESPONSE_TOO_LARGE');
      if (nextSize > bytes.length) fail('INVALID_RESPONSE');
      bytes.set(value, size);
      size = nextSize;
    }
    if (expectedBytes !== null && size !== expectedBytes) fail('INVALID_RESPONSE');
    return bytes.subarray(0, size);
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function validateAndFinalizeWav(bytes) {
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' ||
      bytes.toString('latin1', 8, 12) !== 'WAVE') fail('INVALID_RESPONSE');
  const riffSize = bytes.readUInt32LE(4);
  const streamed = riffSize === STREAMED_WAV_SIZE;
  if (!streamed && riffSize !== bytes.length - 8) fail('INVALID_RESPONSE');

  let format;
  let dataBytes;
  let dataSizeOffset;
  let offset = 12;
  while (offset < bytes.length) {
    const start = offset + 8;
    if (start > bytes.length) fail('INVALID_RESPONSE');
    const id = bytes.toString('latin1', offset, offset + 4);
    const declaredSize = bytes.readUInt32LE(offset + 4);
    // Groq can send paired unknown sizes. Only a final data chunk uses the rest of the body.
    const streamedData = streamed && id === 'data' && declaredSize === STREAMED_WAV_SIZE;
    const size = streamedData ? bytes.length - start : declaredSize;
    offset = start + size + (size % 2);
    if (offset > bytes.length) fail('INVALID_RESPONSE');

    if (id === 'fmt ') {
      if (format || (size !== 16 && !(size === 18 && bytes.readUInt16LE(start + 16) === 0))) fail('INVALID_RESPONSE');
      const channels = bytes.readUInt16LE(start + 2);
      const sampleRate = bytes.readUInt32LE(start + 4);
      const byteRate = bytes.readUInt32LE(start + 8);
      const frameBytes = bytes.readUInt16LE(start + 12);
      if (bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 14) !== 16 ||
          (channels !== 1 && channels !== 2) || sampleRate < 8000 || sampleRate > 48000 ||
          frameBytes !== channels * 2 || byteRate !== sampleRate * frameBytes) fail('INVALID_RESPONSE');
      format = { sampleRate, byteRate, frameBytes };
    } else if (id === 'data') {
      if (!format || dataBytes !== undefined || (streamed && !streamedData) ||
          !size || size % format.frameBytes) fail('INVALID_RESPONSE');
      dataBytes = size;
      dataSizeOffset = start - 4;
    }
  }
  if (!dataBytes) fail('INVALID_RESPONSE');
  if (streamed) {
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.writeUInt32LE(dataBytes, dataSizeOffset);
  }
  return { sampleRate: format.sampleRate, durationSeconds: dataBytes / format.byteRate };
}

async function synthesize({ text, voice = DEFAULT_VOICE, config, signal } = {}, {
  fetchImpl = globalThis.fetch, timeoutMs = LIMITS.timeoutMs,
} = {}) {
  if (typeof text !== 'string' || text.length > LIMITS.textCharacters || !text.trim()) fail('INVALID_TEXT');
  if (!VOICES.includes(voice) || typeof fetchImpl !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.timeoutMs ||
      (signal !== undefined && !(signal instanceof AbortSignal))) fail('INVALID_REQUEST');
  if (signal?.aborted) fail('CANCELLED');
  const key = typeof config?.groqApiKey === 'string' ? config.groqApiKey.trim() : '';
  if (!key) fail('AUTH_REQUIRED');
  if (key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) fail('INVALID_REQUEST');

  const controller = new AbortController();
  let abortCode = 'CANCELLED';
  const cancel = () => controller.abort();
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new OrpheusSpeechError(abortCode)), { once: true });
  });
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => { abortCode = 'TIMEOUT'; cancel(); }, timeoutMs);

  async function request() {
    const response = await fetchImpl(URL, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: controller.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'audio/wav' },
      body: JSON.stringify({ model: MODEL, input: text, voice, response_format: 'wav' }),
    });
    if (controller.signal.aborted) {
      cancelStream(response.body);
      fail(abortCode);
    }
    const { status } = response;
    if (response.redirected || status !== 200) {
      cancelStream(response.body);
      if (response.redirected || (status >= 300 && status < 400)) fail('REDIRECT', status);
      if (status === 401) fail('AUTH_FAILED', status);
      if (status === 403) fail('FORBIDDEN', status);
      if (status === 429) fail('RATE_LIMITED', status, retryDelay(response.headers.get('retry-after')));
      fail('HTTP_ERROR', status);
    }

    const bytes = await readAudio(response, controller.signal);
    const wav = validateAndFinalizeWav(bytes);
    return { audio: Uint8Array.from(bytes), mimeType: 'audio/wav', ...wav };
  }

  try {
    // Also settle promptly if a transport ignores AbortSignal or resolves late.
    return await Promise.race([request(), aborted]);
  } catch (error) {
    if (controller.signal.aborted) fail(abortCode);
    if (error instanceof OrpheusSpeechError) throw error;
    fail('NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

module.exports = { synthesize, MODEL, DEFAULT_VOICE, VOICES, LIMITS };
