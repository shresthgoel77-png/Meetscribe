const { fetchJson } = require('../shared/http');
const { inspectUtterance } = require('../../live-assistant/utterance');

const MODEL = 'whisper-large-v3-turbo';
const ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';
const DEADLINE_MS = 12000;
const MAX_TEXT_BYTES = 2000;
const fail = (code, fields) => Object.assign(new Error(code), { code, ...fields });

function retryAfterMs(value, now) {
  if (value == null) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(delay) ? delay : undefined;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now()) : undefined;
}

async function transcribeUtterance({ audio, apiKey, language = 'auto', signal }, {
  fetchImpl = globalThis.fetch, timeoutMs = DEADLINE_MS, now = () => Date.now(),
} = {}) {
  if (signal?.aborted) throw fail('CANCELLED');
  if (language !== 'auto' && language !== 'en') throw fail('INVALID_REQUEST');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key || key.length > 1024 || !/^[\x21-\x7e]+$/.test(key)) throw fail('GROQ_KEY_REQUIRED');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEADLINE_MS) throw fail('INVALID_REQUEST');
  inspectUtterance(audio);

  const form = new FormData();
  form.append('file', new Blob([audio], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model', MODEL);
  form.append('response_format', 'json');
  form.append('temperature', '0');
  if (language === 'en') form.append('language', 'en');

  const abort = new AbortController();
  const cancel = () => abort.abort(fail('CANCELLED'));
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => abort.abort(fail('TIMEOUT')), timeoutMs);
  timer.unref?.();
  const cancelled = new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }));
  try {
    const request = fetchJson(ENDPOINT, {
      method: 'POST', body: form, signal: abort.signal, redirect: 'error',
      headers: { Authorization: `Bearer ${key}` },
    }, {
      maxResponseBytes: 16000,
      async fetchImpl(url, init) {
        const response = await fetchImpl(url, init);
        if (response.ok && !abort.signal.aborted && !response.redirected) return response;
        // Preserve status even when an error body is HTML or oversized. Never read or log it.
        try { void response.body?.cancel().catch(() => {}); } catch {}
        if (abort.signal.aborted) throw abort.signal.reason;
        const { status } = response;
        if (status === 429) throw fail('RATE_LIMITED', { status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), now) });
        if (status === 401 || status === 403) throw fail('GROQ_ACCESS_DENIED', { status });
        if (status === 404) throw fail('MODEL_UNAVAILABLE', { status });
        throw fail('PROVIDER_FAILED', { status });
      },
    });
    const result = await Promise.race([request, cancelled]);
    if (abort.signal.aborted) throw abort.signal.reason;
    if (typeof result?.text !== 'string' || Buffer.byteLength(result.text) > MAX_TEXT_BYTES) throw fail('INVALID_RESPONSE');
    return result.text;
  } catch (error) {
    if (abort.signal.aborted) throw abort.signal.reason;
    if (['RATE_LIMITED', 'GROQ_ACCESS_DENIED', 'MODEL_UNAVAILABLE', 'INVALID_RESPONSE', 'PROVIDER_FAILED'].includes(error?.code)) throw error;
    throw fail('PROVIDER_FAILED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

module.exports = { MODEL, transcribeUtterance };
