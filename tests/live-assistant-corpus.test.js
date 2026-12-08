import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createLiveAssistantCorpus } = require('../electron/live-assistant/corpus');
const { extractFile } = require('../electron/live-assistant/corpus-extraction');
const { LIMITS } = require('../electron/live-assistant/corpus-limits');
const ref = ({ documentId, versionId }) => ({ documentId, versionId });

function pdfFixture(pages) {
  const font = 3 + pages.length * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] >>`,
  ];
  for (const [index, text] of pages.entries()) {
    const content = text === null
      ? 'q 40 0 0 40 20 40 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID 777777>\nEI Q'
      : `BT /F1 12 Tf 40 700 Td (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let body = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [i, object] of objects.entries()) {
    offsets.push(`${String(Buffer.byteLength(body)).padStart(10, '0')} 00000 n \n`);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return `${body}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${Buffer.byteLength(body)}\n%%EOF\n`;
}

let root;
let directory;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'meetscribe-corpus-test-'));
  directory = join(root, 'live-assistant');
});
afterEach(async () => rm(root, { recursive: true, force: true, maxRetries: 3 }));

async function file(name, contents) {
  const picked = join(root, name);
  await writeFile(picked, contents);
  return picked;
}

// Real workers can consume most of the 24-second import window on a busy runner.
describe('Live Assistant local corpus', { timeout: 30_000 }, () => {
  it('imports UTF-8 text, Markdown and PDF text layers in workers with exact excerpts and locators', async () => {
    const corpus = createLiveAssistantCorpus({ directory });
    const plain = '   Neha ने ४२ units approved.  \r\n';
    const markdown = '# Project Blue\r\n\r\n```md\r\n# Example only\r\n```\r\n\r\nPriority delivery moved to Monday.\r\n## Schedule ###\r\n\r\nMilestone on 12 May.\r\n\r\nFollow-up\r\n---------\r\nSatellite date.\r\n';
    const paths = await Promise.all([
      file('पाठ.txt', Buffer.from(`\uFEFF${plain}`, 'utf16le')), file('Plan.markdown', markdown),
      file('Handout.pdf', pdfFixture(['First page', 'Exact PDF delivery 314 units.', null])),
    ]);
    const { imported, rejected } = await corpus.importPicked(paths);
    expect(rejected).toEqual([]);
    expect(imported.map(({ title, format, pageCount }) => [title, format, pageCount])).toEqual([
      ['पाठ.txt', 'txt', null], ['Plan.markdown', 'md', null], ['Handout.pdf', 'pdf', 3],
    ]);
    const selection = imported.map(ref);
    const [txt] = corpus.retrieve(selection, 'Neha 42');
    expect(txt).toMatchObject({ title: 'पाठ.txt', excerpt: plain.trim(), matches: [{ term: 'Neha', kind: 'exact' }, { term: '42', kind: 'exact' }] });
    expect(plain.slice(txt.locator.start, txt.locator.end)).toBe(txt.excerpt);
    const [plan] = corpus.retrieve(selection, 'priority Monday');
    expect(plan.locator).toMatchObject({ section: 'Project Blue', page: null });
    expect(markdown.slice(plan.locator.start, plan.locator.end)).toBe(plan.excerpt);
    expect(corpus.retrieve(selection, 'milestone')[0].locator.section).toBe('Schedule');
    expect(corpus.retrieve(selection, 'satellite')[0].locator.section).toBe('Follow-up');
    const [pdf] = corpus.retrieve(selection, '314');
    expect(pdf).toMatchObject({ title: 'Handout.pdf', locator: { page: 2, section: null, start: 0, end: 29 }, excerpt: 'Exact PDF delivery 314 units.' });
  });

  it('indexes byte-identical titles once, reloads stable IDs and keeps the Recall database isolated', async () => {
    const db = await file('novameet.db', Buffer.from('Recall and Notes fixture'));
    const extract = vi.fn(extractFile);
    const corpus = createLiveAssistantCorpus({ directory, extract });
    const text = '# Plan\nOur renewal deadline is 18 May.';
    const original = await file('Plan.md', text);
    const alias = await file('Copy.txt', text);
    const { imported: [first, second, repeated] } = await corpus.importPicked([original, alias, original]);
    expect(first.documentId).not.toBe(second.documentId);
    expect(first.versionId).not.toBe(second.versionId);
    expect(repeated).toEqual({ ...first, alreadyImported: true });
    expect(await extract.mock.results[1].value).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const saved = await readFile(join(directory, 'corpus-v1.json'), 'utf8');
    expect(JSON.parse(saved).contents).toHaveLength(1);
    expect(saved).not.toContain(root);
    const [firstPassage] = corpus.retrieve([ref(first)], 'renewal');
    const [aliasPassage] = corpus.retrieve([ref(second)], 'renewal');
    expect(firstPassage).toMatchObject({ title: 'Plan.md', locator: aliasPassage.locator, excerpt: aliasPassage.excerpt });
    expect(aliasPassage.title).toBe('Copy.txt');
    expect(aliasPassage.passageId).not.toBe(firstPassage.passageId);
    expect(corpus.retrieve([ref(first), ref(second)], 'renewal')).toHaveLength(1);
    expect(corpus.retrieve([ref(first)], 'Recall fixture')).toEqual([]);
    expect(await readFile(db, 'utf8')).toBe('Recall and Notes fixture');
    await writeFile(original, '# Changed\nOriginal disk file changed.');
    const reopened = createLiveAssistantCorpus({ directory });
    expect(await reopened.list()).toMatchObject([ref(first), ref(second)]);
    expect(reopened.retrieve([ref(first)], 'renewal')).toEqual([firstPassage]);
    const { matches: _matches, ...exact } = firstPassage;
    expect(reopened.resolve(ref(first), firstPassage.passageId)).toEqual(exact);
    await reopened.remove(ref(first));
    expect(reopened.retrieve([ref(second)], 'renewal')).toEqual([aliasPassage]);
    await reopened.remove(ref(second));
    expect(JSON.parse(await readFile(join(directory, 'corpus-v1.json'), 'utf8')).contents).toEqual([]);
  });

  it('bounds results to five passages, respects selection and preserves mixed-language query terms', async () => {
    const corpus = createLiveAssistantCorpus({ directory });
    const pairs = [
      ['Gazette.md', '# Approved\nNeha ने बजट मंज़ूर किया: ४२ इकाइयाँ।'],
      ['Notes.md', '# Budget\nNeha approved the annual budget of 42 units.'],
      ['West.md', '# West\nThe budget for West was 42 units.'],
      ['East.md', '# East\nThe budget for East was 42 units.'],
      ['North.md', '# North\nThe budget for North was 42 units.'],
      ['South.md', '# South\nThe budget for South was 42 units.'],
      ['Private.txt', 'Neha bajat ४२ manzoori azalea'],
    ];
    const paths = await Promise.all(pairs.map(([name, content]) => file(name, content)));
    const { imported } = await corpus.importPicked(paths);
    const selected = corpus.validateSelection(imported.slice(0, -1).map(ref));
    const results = corpus.retrieve(selected, 'Neha bajat ४२ manzoori?');
    expect(results).toHaveLength(5);
    expect(results.some(item => item.title === 'Private.txt')).toBe(false);
    expect(results.find(item => item.title === 'Gazette.md').matches).toContainEqual({ term: 'bajat', kind: 'equivalent' });
    expect(results.find(item => item.title === 'Notes.md').matches).toContainEqual({ term: '४२', kind: 'exact' });
    expect(corpus.retrieve(selected, 'azalea')).toEqual([]);
    expect(corpus.retrieve([], 'Neha')).toEqual([]);
  });

  it('rotates the version on an actual replacement and revokes stale excerpts', async () => {
    const corpus = createLiveAssistantCorpus({ directory });
    const path = await file('Forecast.txt', 'Freshwater forecast 31 units.');
    const { imported: [doc] } = await corpus.importPicked([path]);
    const [old] = corpus.retrieve([ref(doc)], 'Freshwater');
    expect(await corpus.replacePicked(ref(doc), path)).toMatchObject(ref(doc));
    const invalid = await file('Invalid.pdf', 'no PDF header');
    await expect(corpus.replacePicked(ref(doc), invalid)).rejects.toMatchObject({ code: 'PDF_MALFORMED' });
    expect(corpus.retrieve([ref(doc)], 'Freshwater')).toEqual([old]);
    await writeFile(path, 'Rainwater forecast 84 units.');
    const changed = await corpus.replacePicked(ref(doc), path);
    expect(changed.documentId).toBe(doc.documentId);
    expect(changed.versionId).not.toBe(doc.versionId);
    expect(corpus.currentRefs([ref(doc)])).toEqual([]);
    expect(() => corpus.resolve(ref(doc), old.passageId)).toThrow(expect.objectContaining({ code: 'DOCUMENT_CHANGED' }));
    expect(() => corpus.resolve(ref(changed), old.passageId)).toThrow(expect.objectContaining({ code: 'DOCUMENT_CHANGED' }));
    expect(corpus.retrieve([ref(changed)], 'Rainwater')[0]).toMatchObject({ excerpt: 'Rainwater forecast 84 units.' });
  });

  it('reports unsupported, unreadable, oversized, malformed, scanned, and empty sources explicitly', async () => {
    const corpus = createLiveAssistantCorpus({ directory, limits: { ...LIMITS, fileBytes: 2048, pdfPages: 2 } });
    const paths = await Promise.all([
      file('scan.pdf', pdfFixture([null])), file('blank.pdf', pdfFixture([''])),
      file('bad.pdf', '%PDF-1.7\ntruncated\n%%EOF'), file('pages.pdf', pdfFixture(['One', 'Two', 'Three'])),
      file('empty.txt', '\n  '), file('latin.txt', Buffer.from([0xff])), file('unsupported.docx', 'text'), file('oversized.pdf', 'A'.repeat(2049)),
      file('valid.md', '# Working\nApproved source.'),
    ]);
    const result = await corpus.importPicked([...paths, join(root, 'absent.pdf')]);
    expect(result.imported).toMatchObject([{ title: 'valid.md' }]);
    expect(result.rejected).toEqual([
      { title: 'scan.pdf', code: 'PDF_NO_TEXT' }, { title: 'blank.pdf', code: 'PDF_NO_TEXT' },
      { title: 'bad.pdf', code: 'PDF_MALFORMED' }, { title: 'pages.pdf', code: 'PDF_PAGE_LIMIT' },
      { title: 'empty.txt', code: 'EMPTY_DOCUMENT' }, { title: 'latin.txt', code: 'INVALID_TEXT_ENCODING' },
      { title: 'unsupported.docx', code: 'FILE_UNSUPPORTED' }, { title: 'oversized.pdf', code: 'FILE_TOO_LARGE' },
      { title: 'absent.pdf', code: 'FILE_UNREADABLE' },
    ]);
  });

  it.each([
    ['file count', { files: 1 }, 'FILE_COUNT_LIMIT'], ['total file bytes', { totalFileBytes: 45 }, 'TOTAL_BYTES_LIMIT'],
    ['passage count', { indexPassages: 1 }, 'INDEX_LIMIT'], ['index bytes', { indexBytes: 640 }, 'INDEX_LIMIT'],
  ])('enforces %s across imports and keeps the accepted index', async (_label, overrides, code) => {
    const corpus = createLiveAssistantCorpus({ directory, limits: { ...LIMITS, ...overrides } });
    const paths = await Promise.all([file('First.txt', 'Budget for April is 10.'), file('Second.txt', 'Budget for March is 20.')]);
    if (overrides.files) await expect(corpus.importPicked(paths)).rejects.toMatchObject({ code });
    expect((await corpus.importPicked(paths.slice(0, 1))).imported).toHaveLength(1);
    const result = await corpus.importPicked(paths.slice(1));
    expect(result).toEqual({ imported: [], rejected: [{ title: 'Second.txt', code }] });
    expect(await corpus.list()).toMatchObject([{ title: 'First.txt' }]);
  });

  it('bounds extracted text and handles a worker timeout or cancellation', async () => {
    const large = await file('Expanded.pdf', pdfFixture(['Delivery '.repeat(13)]));
    const corpus = createLiveAssistantCorpus({ directory, limits: { ...LIMITS, textBytes: 64 } });
    expect(await corpus.importPicked([large])).toEqual({ imported: [], rejected: [{ title: 'Expanded.pdf', code: 'INDEX_LIMIT' }] });
    const worker = await file('stalled.js', 'setInterval(() => {}, 1000);');
    const options = { file: large, format: 'pdf', knownHashes: [], limits: { ...LIMITS, extractionMs: 100 } };
    await expect(extractFile(options, worker)).rejects.toMatchObject({ code: 'EXTRACTION_TIMEOUT' });
    const abort = new AbortController();
    const job = extractFile({ ...options, signal: abort.signal }, worker);
    abort.abort();
    await expect(job).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
