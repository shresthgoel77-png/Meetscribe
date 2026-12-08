const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { CORPUS_ERRORS, corpusError } = require('./corpus-limits');

function cancellation(signal) {
  return corpusError(signal?.reason?.name === 'TimeoutError' ? 'EXTRACTION_TIMEOUT' : 'CANCELLED');
}

function extractFile({ file, format, knownHashes, limits, signal }, workerFile = path.join(__dirname, 'corpus-worker.js')) {
  if (signal?.aborted) return Promise.reject(cancellation(signal));
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, {
      workerData: { file, format, knownHashes, limits },
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    // Never print untrusted parser diagnostics or picked paths in app logs.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(value);
    }
    const abort = () => finish(cancellation(signal));
    const timer = setTimeout(() => finish(corpusError('EXTRACTION_TIMEOUT')), limits.extractionMs);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', ({ value, code }) => {
      if (value) finish(null, value);
      else finish(corpusError(CORPUS_ERRORS.has(code) ? code : 'EXTRACTION_FAILED'));
    });
    worker.once('error', error => finish(corpusError(error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'INDEX_LIMIT' : 'EXTRACTION_FAILED')));
    worker.once('exit', () => finish(corpusError('EXTRACTION_FAILED')));
  });
}

module.exports = { extractFile, cancellation };
