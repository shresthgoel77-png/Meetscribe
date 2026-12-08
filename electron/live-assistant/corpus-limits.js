const LIMITS = Object.freeze({
  files: 12,
  fileBytes: 5 * 1024 * 1024,
  totalFileBytes: 20 * 1024 * 1024,
  pdfPages: 60,
  extractionMs: 8000,
  batchMs: 24000,
  textBytes: 256 * 1024,
  indexBytes: 4 * 1024 * 1024,
  indexPassages: 1200,
  titleChars: 255,
  sectionChars: 160,
  passageBytes: 760,
  passageTerms: 128,
  queryBytes: 2000,
  queryTerms: 24,
  results: 5,
});

const FILE_TYPES = Object.freeze({ '.txt': 'txt', '.md': 'md', '.markdown': 'md', '.pdf': 'pdf' });
const CORPUS_ERRORS = new Set([
  'CORPUS_BUSY', 'CORPUS_UNAVAILABLE', 'PICKER_UNAVAILABLE', 'PICK_FAILED', 'DOCUMENT_CHANGED',
  'FILE_UNSUPPORTED', 'FILE_UNREADABLE', 'FILE_TOO_LARGE', 'FILE_COUNT_LIMIT', 'TOTAL_BYTES_LIMIT',
  'INVALID_TEXT_ENCODING', 'EMPTY_DOCUMENT', 'PDF_MALFORMED', 'PDF_ENCRYPTED', 'PDF_NO_TEXT', 'PDF_PAGE_LIMIT',
  'PDF_PARSER_UNAVAILABLE', 'EXTRACTION_TIMEOUT', 'EXTRACTION_FAILED', 'INDEX_LIMIT',
]);

const corpusError = code => Object.assign(new Error(code), { code });

module.exports = { LIMITS, FILE_TYPES, CORPUS_ERRORS, corpusError };
