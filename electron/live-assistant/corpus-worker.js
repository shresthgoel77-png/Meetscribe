const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { CORPUS_ERRORS, corpusError } = require('./corpus-limits');
const { readBoundedFile } = require('./corpus-file');
const { buildIndex, textUnits } = require('./corpus-index');

async function pdfIndex(bytes, limits) {
  let getDocumentProxy;
  try { ({ getDocumentProxy } = await import('unpdf')); }
  catch { throw corpusError('PDF_PARSER_UNAVAILABLE'); }

  let pdf;
  try {
    pdf = await getDocumentProxy(Uint8Array.from(bytes), {
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      useWasm: false,
      isEvalSupported: false,
      stopAtErrors: true,
      maxImageSize: 1000000,
      verbosity: 0,
    });
    const pageCount = pdf.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1) throw corpusError('PDF_MALFORMED');
    if (pageCount > limits.pdfPages) throw corpusError('PDF_PAGE_LIMIT');
    let extractedBytes = 0;
    const units = [];
    // Stream each page's text layer. The worker never renders or follows PDF actions/links.
    for (let page = 1; page <= pageCount; page++) {
      const proxy = await pdf.getPage(page);
      const reader = proxy.streamTextContent({ disableNormalization: true }).getReader();
      const parts = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue;
            const text = item.hasEOL ? `${item.str}\n` : item.str;
            extractedBytes += Buffer.byteLength(text);
            if (extractedBytes > limits.textBytes) throw corpusError('INDEX_LIMIT');
            if (text) parts.push(text);
          }
        }
      } finally {
        reader.releaseLock();
        proxy.cleanup();
      }
      units.push({ text: parts.join(''), page, section: null, offset: 0 });
    }
    return buildIndex(units, pageCount, limits);
  } catch (error) {
    if (CORPUS_ERRORS.has(error?.code)) throw error;
    throw corpusError(error?.name === 'PasswordException' ? 'PDF_ENCRYPTED' : 'PDF_MALFORMED');
  } finally {
    if (pdf) await pdf.loadingTask.destroy().catch(() => {});
  }
}

async function indexFile({ file, format, knownHashes, limits }) {
  const bytes = await readBoundedFile(file, limits.fileBytes);
  const bodyStartsLikePdf = /%PDF-\d\.\d/.test(bytes.subarray(0, 1024).toString('latin1'));
  if (format === 'pdf') {
    if (!bodyStartsLikePdf || !bytes.subarray(-1024).includes(Buffer.from('%%EOF'))) throw corpusError('PDF_MALFORMED');
  } else if (bodyStartsLikePdf) {
    throw corpusError('INVALID_TEXT_ENCODING');
  }
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (knownHashes.includes(hash)) return { hash };

  let index;
  if (format === 'pdf') {
    index = await pdfIndex(bytes, limits);
  } else {
    const bom = bytes.subarray(0, 2).toString('hex');
    const encoding = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf-8';
    let text;
    try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw corpusError('INVALID_TEXT_ENCODING'); }
    if (text.includes('\0')) throw corpusError('INVALID_TEXT_ENCODING');
    if (Buffer.byteLength(text) > limits.textBytes) throw corpusError('INDEX_LIMIT');
    index = buildIndex(textUnits(text, limits), null, limits);
  }
  return { hash, content: { hash, bytes: bytes.length, ...index } };
}

// Parsing bytes from the picker never needs to make a network request from this worker.
globalThis.fetch = async () => { throw corpusError('EXTRACTION_FAILED'); };
indexFile(workerData).then(value => parentPort.postMessage({ value })).catch(error => {
  parentPort.postMessage({ code: CORPUS_ERRORS.has(error?.code) ? error.code : 'EXTRACTION_FAILED' });
});
