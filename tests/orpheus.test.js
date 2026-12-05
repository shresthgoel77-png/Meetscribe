import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { synthesize, LIMITS } = require('../electron/providers/speech/orpheus.js');
const config = { groqApiKey: 'fixture-key-only' };
const text = 'This is a short speech test.';

function chunk(id, payload) {
  const header = Buffer.alloc(8);
  header.write(id);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}

function riff(...chunks) {
  const audio = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE'), ...chunks]);
  audio.writeUInt32LE(audio.length - 8, 4);
  return audio;
}

function streamedWav(...chunks) {
  const audio = riff(...chunks);
  const lastChunk = chunks.at(-1);
  audio.writeUInt32LE(0xffffffff, 4);
  audio.writeUInt32LE(0xffffffff, audio.length - lastChunk.length + 4);
  return audio;
}

function pcmFormat() {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(24000, 4);
  format.writeUInt32LE(48000, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  return format;
}

const samples = Buffer.alloc(480);
for (let i = 0; i < 240; i++) samples.writeInt16LE(Math.round(1000 * Math.sin(i / 8)), i * 2);
const fmt = chunk('fmt ', pcmFormat());
const data = chunk('data', samples);
const wav = riff(fmt, data);

const reply = (body = wav, headers = {}) => new Response(body, {
  headers: { 'Content-Type': 'audio/wav', ...headers },
});
const speak = (fetchImpl, options = {}, deps = {}) => synthesize({ text, config, ...options }, { fetchImpl, ...deps });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected real transport'); }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Live Assistant Orpheus TTS', () => {
  it('uses the existing Groq credential and sends the documented English WAV request at exactly 200 characters', async () => {
    const fetchImpl = vi.fn(async () => reply(wav, { 'Content-Length': String(wav.length) }));
    const input = 'A'.repeat(199) + '.';
    const result = await speak(fetchImpl, { text: input, voice: 'troy', config: { groqApiKey: ` ${config.groqApiKey} ` } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/audio/speech');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
      headers: { Authorization: 'Bearer fixture-key-only', 'Content-Type': 'application/json', Accept: 'audio/wav' } });
    expect(JSON.parse(init.body)).toEqual({ model: 'canopylabs/orpheus-v1-english', input, voice: 'troy', response_format: 'wav' });
    expect(result).toEqual({ audio: Uint8Array.from(wav), mimeType: 'audio/wav', sampleRate: 24000, durationSeconds: 0.01 });
  });

  it.each([
    ['201 characters', { text: 'A'.repeat(201) }, 'INVALID_TEXT'],
    ['200 characters followed by whitespace', { text: 'A'.repeat(200) + ' ' }, 'INVALID_TEXT'],
    ['blank text', { text: ' \n' }, 'INVALID_TEXT'],
    ['non-string text', { text: 123 }, 'INVALID_TEXT'],
    ['a voice from a different model', { voice: 'abdullah' }, 'INVALID_REQUEST'],
    ['missing credentials', { config: {} }, 'AUTH_REQUIRED'],
    ['a credential containing a header break', { config: { groqApiKey: 'first\r\nsecond' } }, 'INVALID_REQUEST'],
  ])('rejects %s before any request', async (_label, options, code) => {
    const fetchImpl = vi.fn();
    await expect(speak(fetchImpl, options)).rejects.toMatchObject({ code });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts streamed WAV with an odd-sized padded ancillary chunk and derives metadata from its PCM frames', async () => {
    const audio = riff(fmt, chunk('JUNK', Buffer.from([42])), data);
    const fetchImpl = vi.fn(async () => reply(new ReadableStream({
      start(controller) {
        controller.enqueue(audio.subarray(0, 13));
        controller.enqueue(audio.subarray(13));
        controller.close();
      },
    }), { 'Content-Type': 'application/octet-stream' }));
    const result = await speak(fetchImpl);
    expect(result).toEqual({ audio: Uint8Array.from(audio), mimeType: 'audio/wav', sampleRate: 24000, durationSeconds: 0.01 });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).voice).toBe('hannah');
  });

  it('finalizes Groq WAV sizes around a LIST chunk and retains the PCM samples', async () => {
    const list = chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('ISFT', Buffer.from('Lavf61.7.100\0\0'))]));
    const audio = streamedWav(fmt, list, data);
    const result = await speak(async () => reply(audio));
    expect(result).toEqual({
      audio: Uint8Array.from(riff(fmt, list, data)), mimeType: 'audio/wav', sampleRate: 24000, durationSeconds: 0.01,
    });
  });

  it.each([
    ['non-WAV bytes', () => Buffer.alloc(44)],
    ['truncated WAV', () => wav.subarray(0, -2)],
    ['truncated data with a matching RIFF length', () => {
      const audio = Buffer.from(wav.subarray(0, -2));
      audio.writeUInt32LE(audio.length - 8, 4);
      return audio;
    }],
    ['missing data', () => riff(fmt, chunk('JUNK', samples))],
    ['empty data', () => riff(fmt, chunk('data', Buffer.alloc(0)))],
    ['incomplete PCM frames', () => riff(fmt, chunk('data', Buffer.from([1, 2, 3])))],
    ['a placeholder only in the RIFF size', () => {
      const audio = Buffer.from(wav);
      audio.writeUInt32LE(0xffffffff, 4);
      return audio;
    }],
    ['a placeholder only in the data size', () => {
      const audio = streamedWav(fmt, data);
      audio.writeUInt32LE(audio.length - 8, 4);
      return audio;
    }],
    ['a placeholder in an ancillary chunk', () => streamedWav(fmt, chunk('JUNK', samples))],
    ['empty streamed data', () => streamedWav(fmt, chunk('data', Buffer.alloc(0)))],
    ['truncated streamed PCM frames', () => streamedWav(fmt, data).subarray(0, -1)],
    ['duplicate data', () => riff(fmt, data, data)],
    ['a partial chunk header after valid samples', () => riff(fmt, data, Buffer.from('JUNK'))],
    ['a missing RIFF pad byte after valid samples', () => riff(fmt, data, chunk('JUNK', Buffer.from([1])).subarray(0, -1))],
    ['inconsistent byte rate', () => {
      const format = pcmFormat();
      format.writeUInt32LE(1, 8);
      return riff(chunk('fmt ', format), data);
    }],
  ])('rejects %s', async (_label, fixture) => {
    await expect(speak(async () => reply(fixture()))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects an HTTP body shorter than its declared size', async () => {
    await expect(speak(async () => reply(wav, { 'Content-Length': String(wav.length + 1) })))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects non-audio responses even when the status is 200', async () => {
    await expect(speak(async () => Response.json({ error: 'fixture' }))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects oversized declared length before reading any bytes', async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    await expect(speak(async () => reply(stream, { 'Content-Length': String(LIMITS.audioBytes + 1) })))
      .rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels when streamed bytes cross the cap without a declared length', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(LIMITS.audioBytes));
        controller.enqueue(Buffer.from([1]));
      },
      cancel,
    });
    await expect(speak(async () => reply(stream))).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects redirects without accessing the destination', async () => {
    const fetchImpl = vi.fn(async () => Response.redirect('https://example.invalid/speech', 307));
    await expect(speak(fetchImpl)).rejects.toMatchObject({ code: 'REDIRECT', status: 307 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([[401, 'AUTH_FAILED'], [403, 'FORBIDDEN'], [429, 'RATE_LIMITED']])(
    'preserves HTTP %s without reading or retaining the error body', async (status, code) => {
      const pull = vi.fn();
      const cancel = vi.fn();
      const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
      const fetchImpl = vi.fn(async () => new Response(stream, { status, headers: { 'Retry-After': '12' } }));
      const expected = { code, status, ...(status === 429 ? { retryAfterMs: 12000 } : {}) };
      await expect(speak(fetchImpl)).rejects.toMatchObject(expected);
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it('uses a valid HTTP-date Retry-After and omits a malformed value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const rateLimit = value => async () => new Response(null, { status: 429, headers: { 'Retry-After': value } });
    await expect(speak(rateLimit('Thu, 03 Dec 2026 00:00:07 GMT'))).rejects.toMatchObject({ retryAfterMs: 7000 });
    await expect(speak(rateLimit('Invalid Date'))).rejects.not.toHaveProperty('retryAfterMs');
  });

  it('rejects a pre-aborted signal without making a request', async () => {
    const fetchImpl = vi.fn();
    await expect(speak(fetchImpl, { signal: AbortSignal.abort(new Error('private reason')) }))
      .rejects.toMatchObject({ code: 'CANCELLED', message: 'Groq speech was cancelled.' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('settles before headers and cancels a response that arrives after the abort', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let sendHeaders;
    const fetchImpl = vi.fn(() => new Promise(resolve => { sendHeaders = resolve; }));
    const pending = speak(fetchImpl, { signal: controller.signal });
    controller.abort(new Error('private reason'));
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED', message: 'Groq speech was cancelled.' });
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);

    sendHeaders(reply(new ReadableStream({ cancel })));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['caller abort', 'deadline'])('cancels a stalled body after headers on %s', async mode => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const cancel = vi.fn();
    let beginRead;
    const reading = new Promise(resolve => { beginRead = resolve; });
    const stream = new ReadableStream({ pull: beginRead, cancel }, { highWaterMark: 0 });
    const fetchImpl = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      return reply(stream);
    });
    const pending = speak(fetchImpl, { signal: controller.signal }, { timeoutMs: 50 });
    const assertion = expect(pending).rejects.toMatchObject({ code: mode === 'deadline' ? 'TIMEOUT' : 'CANCELLED' });
    await vi.advanceTimersByTimeAsync(40);
    await reading;
    if (mode === 'deadline') await vi.advanceTimersByTimeAsync(10);
    else controller.abort();
    await assertion;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('times out when fetch hangs before headers', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise(() => {}));
    const assertion = expect(speak(fetchImpl, {}, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
