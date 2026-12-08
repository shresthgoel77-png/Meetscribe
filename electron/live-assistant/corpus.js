const fs = require('node:fs/promises');
const { renameSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { LIMITS, FILE_TYPES, CORPUS_ERRORS, corpusError } = require('./corpus-limits');
const { readBoundedFile } = require('./corpus-file');
const { extractFile, cancellation } = require('./corpus-extraction');
const { retrievePassages, publicPassage, passageId } = require('./corpus-index');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const FORMATS = new Set(Object.values(FILE_TYPES));
const compareRef = (doc, ref) => doc.documentId === ref.documentId && doc.versionId === ref.versionId;
const validId = value => typeof value === 'string' && UUID.test(value);
const validHash = value => typeof value === 'string' && HASH.test(value);
const validInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const displayTitle = (file, limit) => Array.from(path.basename(file).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim()).slice(0, limit).join('') || 'Document';

function verifyContent(content, limits) {
  return content && validHash(content.hash) && validInt(content.bytes, 1, limits.fileBytes) &&
    (content.pageCount === null || validInt(content.pageCount, 1, limits.pdfPages)) &&
    Array.isArray(content.passages) && validInt(content.passages.length, 1, limits.indexPassages) &&
    content.passages.every(passage => passage && (content.pageCount === null ? passage.page === null : validInt(passage.page, 1, content.pageCount)) &&
      (passage.section === null || (typeof passage.section === 'string' && Array.from(passage.section).length <= limits.sectionChars)) &&
      validInt(passage.start, 0, limits.textBytes) && validInt(passage.end, passage.start + 1, limits.textBytes) &&
      typeof passage.excerpt === 'string' && passage.excerpt.length === passage.end - passage.start && Buffer.byteLength(passage.excerpt) <= limits.passageBytes &&
      Array.isArray(passage.terms) && passage.terms.length <= limits.passageTerms && passage.terms.every(term =>
        Array.isArray(term) && term.length === 2 && typeof term[0] === 'string' && validInt(term[0].length, 1, 64) && validInt(term[1], 1, limits.passageBytes)));
}

function verifyState(data, limits) {
  if (data?.version !== 1 || !Array.isArray(data.documents) || !Array.isArray(data.contents) ||
      data.documents.length > limits.files || data.contents.length > data.documents.length) throw corpusError('CORPUS_UNAVAILABLE');
  if (data.contents.some(content => !verifyContent(content, limits))) throw corpusError('CORPUS_UNAVAILABLE');
  const contents = new Map(data.contents.map(content => [content.hash, content]));
  const ids = new Set();
  const hashes = new Set();
  let totalBytes = 0;
  for (const doc of data.documents) {
    const content = contents.get(doc?.hash);
    if (!doc || !validId(doc.documentId) || !validId(doc.versionId) || ids.has(doc.documentId) ||
        !FORMATS.has(doc.format) || !content || (doc.format === 'pdf') !== (content.pageCount !== null) ||
        typeof doc.title !== 'string' || !doc.title || doc.title !== displayTitle(doc.title, limits.titleChars)) {
      throw corpusError('CORPUS_UNAVAILABLE');
    }
    ids.add(doc.documentId);
    hashes.add(doc.hash);
    totalBytes += content.bytes;
  }
  const passages = data.contents.reduce((sum, content) => sum + content.passages.length, 0);
  if (hashes.size !== data.contents.length || passages > limits.indexPassages || totalBytes > limits.totalFileBytes) {
    throw corpusError('CORPUS_UNAVAILABLE');
  }
  return { documents: data.documents, contents };
}

function publicDocument(doc, content) {
  return { documentId: doc.documentId, versionId: doc.versionId, title: doc.title, format: doc.format,
    bytes: content.bytes, pageCount: content.pageCount, passageCount: content.passages.length };
}

function createLiveAssistantCorpus({ directory, extract = extractFile, limits = LIMITS }) {
  const file = path.join(directory, 'corpus-v1.json');
  const listeners = new Set();
  let loaded = null;
  let loading = null;
  let writing = false;

  function load() {
    if (loaded) return Promise.resolve(loaded);
    if (!loading) {
      loading = (async () => {
        try {
          const raw = await readBoundedFile(file, limits.indexBytes, { optional: true });
          loaded = raw === null ? { documents: [], contents: new Map() } : verifyState(JSON.parse(raw.toString('utf8')), limits);
          return loaded;
        } catch { throw corpusError('CORPUS_UNAVAILABLE'); }
        finally { loading = null; }
      })();
    }
    return loading;
  }

  function serialize(next) {
    if (next.documents.length > limits.files) throw corpusError('FILE_COUNT_LIMIT');
    const contents = Array.from(next.contents.values());
    const totalBytes = next.documents.reduce((sum, doc) => sum + next.contents.get(doc.hash).bytes, 0);
    if (totalBytes > limits.totalFileBytes) throw corpusError('TOTAL_BYTES_LIMIT');
    if (contents.reduce((sum, content) => sum + content.passages.length, 0) > limits.indexPassages) throw corpusError('INDEX_LIMIT');
    const encoded = JSON.stringify({ version: 1, documents: next.documents, contents });
    if (Buffer.byteLength(encoded) > limits.indexBytes) throw corpusError('INDEX_LIMIT');
    return encoded;
  }

  function check(context = {}) {
    if (context.signal?.aborted) throw cancellation(context.signal);
    context.assertActive?.();
  }

  async function commit(state, encoded, context) {
    const pending = path.join(directory, `.corpus-${randomUUID()}.tmp`);
    let committed = false;
    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(pending, encoded, { flag: 'wx', mode: 0o600, signal: context.signal });
      check(context);
      // Keep publication and in-memory invalidation in one turn after the final owner check.
      renameSync(pending, file);
      committed = true;
      loaded = state;
    } catch (error) {
      check(context);
      throw corpusError(CORPUS_ERRORS.has(error?.code) ? error.code : 'CORPUS_UNAVAILABLE');
    } finally {
      if (!committed) await fs.rm(pending, { force: true }).catch(() => {});
    }
    for (const listener of listeners) {
      try { listener(); } catch { /* The committed version is authoritative even if a notification fails. */ }
    }
  }

  async function mutate(action, context = {}) {
    check(context);
    if (writing) throw corpusError('CORPUS_BUSY');
    writing = true;
    try {
      const original = await load();
      check(context);
      const { next, value } = await action(original);
      check(context);
      if (next !== original) await commit(next, serialize(next), context);
      return value;
    } finally { writing = false; }
  }

  async function indexPickedFile(picked, next, context) {
    check(context);
    const format = FILE_TYPES[path.extname(picked).toLowerCase()];
    if (!format) throw corpusError('FILE_UNSUPPORTED');
    const { hash, content } = await extract({ file: picked, format, knownHashes: Array.from(next.contents.keys()), limits, signal: context.signal });
    check(context);
    const indexed = next.contents.get(hash) || content;
    if (!verifyContent(indexed, limits) || indexed.hash !== hash || (format === 'pdf') !== (indexed.pageCount !== null)) {
      throw corpusError('EXTRACTION_FAILED');
    }
    return { title: displayTitle(picked, limits.titleChars), format, indexed };
  }

  function withDocument(next, document, content) {
    const documents = [...next.documents];
    const index = documents.findIndex(doc => doc.documentId === document.documentId);
    if (index < 0) documents.push(document);
    else documents[index] = document;
    const contents = new Map(next.contents);
    contents.set(content.hash, content);
    if (index >= 0) prune(contents, documents, next.documents[index].hash);
    const updated = { documents, contents };
    serialize(updated); // Reject this document before moving on to the next picked file.
    return updated;
  }

  function prune(contents, documents, hash) {
    if (!documents.some(doc => doc.hash === hash)) contents.delete(hash);
  }

  function find(state, ref) {
    const doc = state?.documents.find(candidate => compareRef(candidate, ref));
    if (!doc) throw corpusError('DOCUMENT_CHANGED');
    return doc;
  }

  function selectedEntries(refs) {
    const seen = new Set();
    const entries = [];
    for (const ref of refs) {
      const document = find(loaded, ref);
      if (seen.has(document.hash)) continue;
      seen.add(document.hash);
      entries.push({ document, content: loaded.contents.get(document.hash) });
    }
    return entries;
  }

  function timed(context = {}) {
    const deadline = AbortSignal.timeout(limits.batchMs);
    const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
    return { ...context, signal };
  }

  return {
    limits,
    async list() {
      const state = await load();
      return state.documents.map(doc => publicDocument(doc, state.contents.get(doc.hash)));
    },
    async importPicked(files, options) {
      if (!Array.isArray(files) || files.length > limits.files) throw corpusError('FILE_COUNT_LIMIT');
      const context = timed(options);
      return mutate(async original => {
        let next = original;
        const imported = [];
        const rejected = [];
        for (const picked of files) {
          try {
            const { title, format, indexed } = await indexPickedFile(picked, next, context);
            const existing = next.documents.find(doc => doc.hash === indexed.hash && doc.title === title && doc.format === format);
            const doc = existing || { documentId: randomUUID(), versionId: randomUUID(), title, format, hash: indexed.hash };
            if (!existing) next = withDocument(next, doc, indexed);
            imported.push({ ...publicDocument(doc, indexed), alreadyImported: Boolean(existing) });
          } catch (error) {
            check(context);
            rejected.push({ title: displayTitle(picked, limits.titleChars), code: CORPUS_ERRORS.has(error?.code) ? error.code : 'EXTRACTION_FAILED' });
          }
        }
        return { next, value: { imported, rejected } };
      }, context);
    },
    async replacePicked(ref, picked, options) {
      const context = timed(options);
      return mutate(async original => {
        const prior = find(original, ref);
        const { title, format, indexed } = await indexPickedFile(picked, original, context);
        if (prior.title === title && prior.format === format && prior.hash === indexed.hash) {
          return { next: original, value: publicDocument(prior, indexed) };
        }
        const doc = { ...prior, title, format, hash: indexed.hash, versionId: randomUUID() };
        return { next: withDocument(original, doc, indexed), value: publicDocument(doc, indexed) };
      }, context);
    },
    async remove(ref, context) {
      return mutate(original => {
        const doc = find(original, ref);
        const documents = original.documents.filter(item => item !== doc);
        const contents = new Map(original.contents);
        prune(contents, documents, doc.hash);
        return { next: { documents, contents }, value: { documentId: doc.documentId } };
      }, context);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    currentRefs(refs) {
      return refs.filter(ref => loaded?.documents.some(doc => compareRef(doc, ref)));
    },
    validateSelection(refs) {
      if (!Array.isArray(refs) || refs.length > limits.files) throw corpusError('INVALID_REQUEST');
      const ids = new Set();
      const selection = refs.map(ref => {
        const { documentId, versionId } = find(loaded, ref);
        if (ids.has(documentId)) throw corpusError('INVALID_REQUEST');
        ids.add(documentId);
        return { documentId, versionId };
      });
      return selection.sort((a, b) => a.documentId.localeCompare(b.documentId));
    },
    retrieve(refs, question) {
      if (typeof question !== 'string' || !question.trim() || question.length > limits.queryBytes ||
          Buffer.byteLength(question) > limits.queryBytes) throw corpusError('INVALID_REQUEST');
      return retrievePassages(question, selectedEntries(refs), limits);
    },
    somePassage(refs, predicate) {
      return selectedEntries(refs).some(({ content }) => content.passages.some(passage => predicate(passage.excerpt)));
    },
    resolve(ref, id) {
      const doc = find(loaded, ref);
      const passage = loaded.contents.get(doc.hash).passages.find(item => passageId(doc.versionId, item) === id);
      if (!passage) throw corpusError('DOCUMENT_CHANGED');
      return publicPassage(doc, passage);
    },
  };
}

module.exports = { createLiveAssistantCorpus };
