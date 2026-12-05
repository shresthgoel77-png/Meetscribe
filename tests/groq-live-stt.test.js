import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUtteranceDetector } from '../renderer/lib/liveAssistantCaptureProcessor.js';

const require = createRequire(import.meta.url);
const { MODEL, transcribeUtterance } = require('../electron/providers/stt/groq-live');
let audio;
const detector = createUtteranceDetector(48000, wav => { audio = wav; });
detector.push([new Float32Array(12000).fill(0.21)]);
detector.push([new Float32Array(12000)]);
const call = (fetchImpl, values = {}, options = {}) => transcribeUtterance({ audio, apiKey: 'fixture-key', ...values }, { fetchImpl, ...options });
afterEach(() => vi.useRealTimers());

describe('single-utterance Groq adapter', () => {
  it.each([
    ['auto', '  Asha approved 42 units.  '],
    ['auto', '  आशा ने 42 इकाइयाँ मंज़ूर कीं।  '],
    ['auto', '  Asha ने 42 units approve किए।  '],
    ['en', '  Asha approved 42 units.  '],
  ])('posts exact PCM once in %s mode and preserves the provider text', async (language, transcript) => {
    const fetch = vi.fn(async (_url, request) => {
      const form = request.body;
      expect(form.get('model')).toBe(MODEL);
      expect(form.get('response_format')).toBe('json');
      expect(form.get('language')).toBe(language === 'en' ? 'en' : null);
      expect(form.get('file').name).toBe('utterance.wav');
      expect(form.get('file').type).toBe('audio/wav');
      expect(new Uint8Array(await form.get('file').arrayBuffer())).toEqual(audio);
      expect(form.has('url')).toBe(false);
      expect(request.headers).toEqual({ Authorization: 'Bearer fixture-key' });
      expect(request.redirect).toBe('error');
      return Response.json({ text: transcript });
    });
    expect(await call(fetch, { language })).toBe(transcript);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
  });

  it.each([['5', 5000], ['Thu, 01 Jan 2026 00:00:07 GMT', 7000], [null, undefined]])('preserves Retry-After %s without reading error text or retrying', async (header, delay) => {
    const fetch = vi.fn(async () => new Response('private provider response', { status: 429, headers: header ? { 'Retry-After': header } : {} }));
    await expect(call(fetch, {}, { now: () => Date.UTC(2026, 0, 1) })).rejects.toMatchObject({ message: 'RATE_LIMITED', status: 429, retryAfterMs: delay });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 404, 500])('returns sanitized status %i with no model fallback', async status => {
    const fetch = vi.fn(async () => Response.json({ error: 'private' }, { status }));
    await expect(call(fetch)).rejects.toMatchObject({ status, code: status === 404 ? 'MODEL_UNAVAILABLE' : status === 500 ? 'PROVIDER_FAILED' : 'GROQ_ACCESS_DENIED' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not contact Groq for invalid/missing input, empty PCM, or pre-cancelled work', async () => {
    const fetch = vi.fn();
    const silent = audio.slice(); silent.fill(0, 44);
    for (const [value, code] of [[{ audio: audio.subarray(0, -2) }, 'INVALID_AUDIO'], [{ audio: silent }, 'NO_SPEECH'],
      [{ language: 'hi' }, 'INVALID_REQUEST'], [{ apiKey: '' }, 'GROQ_KEY_REQUIRED'], [{ signal: AbortSignal.abort() }, 'CANCELLED']]) {
      await expect(call(fetch, value)).rejects.toMatchObject({ code });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('enforces a response byte cap and accepts empty provider text for downstream no-speech handling', async () => {
    await expect(call(async () => Response.json({ text: 'ह'.repeat(1500) }))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(call(async () => Response.json({ text: 'a'.repeat(16000) }))).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    await expect(call(async () => Response.json({ text: '' }))).resolves.toBe('');
  });

  it.each(['abort', 'timeout'])('settles on %s even when fetch ignores cancellation and returns late', async reason => {
    vi.useFakeTimers();
    const abort = new AbortController();
    let finish;
    const fetch = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const result = call(fetch, { signal: abort.signal }, { timeoutMs: 500 });
    const failure = expect(result).rejects.toMatchObject({ code: reason === 'abort' ? 'CANCELLED' : 'TIMEOUT' });
    if (reason === 'abort') abort.abort(); else await vi.advanceTimersByTimeAsync(500);
    await failure;
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    const late = Response.json({ text: 'late' });
    const cancel = vi.spyOn(late.body, 'cancel');
    finish(late); await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
