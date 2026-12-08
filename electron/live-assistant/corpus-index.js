const { createHash } = require('node:crypto');
const { LIMITS, corpusError } = require('./corpus-limits');

const STOP = new Set('a an and are as at be by did do does for from how i in is it of on or that the this to was were what when where which who will with you aur hai hain ka ke ki ko kya mein se ne par tha kab किस क्या कब कौन कैसे का के की को में ने से था थे है हैं और पर'.split(' '));
// A small closed set of meeting/document terms. Equivalents never replace exact query terms.
const EQUIVALENTS = new Map();
for (const group of [
  ['budget', 'bajat', 'बजट'], ['cost', 'price', 'kharcha', 'lagat', 'लागत', 'खर्च'],
  ['approval', 'approved', 'approve', 'manzoori', 'manjuri', 'मंजूरी', 'मंज़ूरी', 'मंजूर', 'मंज़ूर', 'अनुमोदन', 'स्वीकृति'],
  ['decision', 'decided', 'faisla', 'nirnay', 'फैसला', 'फ़ैसला', 'निर्णय'],
  ['deadline', 'duedate', 'samayseema', 'समयसीमा', 'समय-सीमा'], ['date', 'tarikh', 'tareekh', 'तारीख', 'तारीख़', 'तिथि'],
  ['owner', 'assignee', 'zimmedar', 'jimedaar', 'जिम्मेदार', 'ज़िम्मेदार', 'उत्तरदायी'],
  ['task', 'kaam', 'कार्य', 'काम'], ['risk', 'jokhim', 'जोखिम'], ['delivery', 'deliver', 'डिलीवरी', 'वितरण'],
  ['release', 'launch', 'रिलीज', 'रिलीज़', 'लॉन्च'], ['quantity', 'units', 'matra', 'मात्रा', 'इकाइयाँ', 'इकाइयां'],
  ['plan', 'yojana', 'योजना'], ['delay', 'deri', 'देरी', 'विलंब'],
]) {
  for (const word of group) EQUIVALENTS.set(normalize(word), group[0]);
}

function normalize(word) {
  return word.normalize('NFKC').toLowerCase().replace(/[\u200c\u200d]/g, '')
    .replace(/[०-९]/g, digit => String(digit.charCodeAt(0) - 0x966));
}

function tokenPairs(text) {
  return Array.from(text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}\u200c\u200d]*/gu), match => {
    const original = match[0];
    return { original, term: normalize(original) };
  }).filter(({ term }) => term.length <= 64 && !STOP.has(term));
}

// Units retain the exact source string. Only locators and matching terms are derived from it.
function textUnits(text, limits = LIMITS) {
  const units = [];
  let section = null;
  let offset = 0;
  let fence = null;
  let previous = null;
  for (const { 0: line, index } of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    if (!line.length) continue;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      previous = null;
      continue;
    }
    const title = /^ {0,3}#{1,6}[\t ]+([^\r\n]+)/.exec(line)?.[1];
    const underline = /^ {0,3}(?:=+|-+)[\t ]*(?:\r\n|\r|\n|$)$/.test(line);
    const heading = title ? { index, title: title.replace(/[\t ]+#+[\t ]*$/, '') } : underline ? previous : null;
    if (heading) {
      if (offset < heading.index) units.push({ text: text.slice(offset, heading.index), section, page: null, offset });
      if (units.length > limits.indexPassages) throw corpusError('INDEX_LIMIT');
      section = Array.from(heading.title.trim()).slice(0, limits.sectionChars).join('') || null;
      offset = heading.index;
    }
    const candidate = /^ {0,3}([^\s#>+*\-`~][^\r\n]*)/.exec(line);
    previous = !heading && !underline && candidate ? { index, title: candidate[1] } : null;
  }
  if (offset < text.length) units.push({ text: text.slice(offset), section, page: null, offset });
  return units;
}

function passageEnd(text, start, bytes) {
  let end = start;
  let count = 0;
  let breakAt = start;
  for (const char of text.slice(start, start + bytes + 2)) {
    const cost = Buffer.byteLength(char);
    if (count + cost > bytes) break;
    count += cost;
    end += char.length;
    if (count >= bytes / 2 && /\s/.test(char)) breakAt = end;
  }
  // A boundary near the byte cap makes excerpts easier to read without changing source offsets.
  return end === text.length || breakAt === start ? end : breakAt;
}

function buildIndex(units, pageCount, limits = LIMITS) {
  const passages = [];
  for (const unit of units) {
    let cursor = 0;
    while (cursor < unit.text.length) {
      const end = passageEnd(unit.text, cursor, limits.passageBytes);
      if (end <= cursor) throw corpusError('INDEX_LIMIT');
      const chunk = unit.text.slice(cursor, end);
      const excerpt = chunk.trim();
      const terms = new Map();
      for (const { term } of tokenPairs(excerpt)) {
        if (terms.has(term) || terms.size < limits.passageTerms) terms.set(term, (terms.get(term) || 0) + 1);
      }
      if (excerpt) {
        if (passages.length >= limits.indexPassages) throw corpusError('INDEX_LIMIT');
        const start = unit.offset + cursor + chunk.length - chunk.trimStart().length;
        passages.push({ page: unit.page, section: unit.section, start, end: start + excerpt.length, excerpt, terms: Array.from(terms) });
      }
      cursor = end;
    }
  }
  if (!passages.length) throw corpusError(pageCount === null ? 'EMPTY_DOCUMENT' : 'PDF_NO_TEXT');
  return { pageCount, passages };
}

function passageId(versionId, passage) {
  return createHash('sha256').update(JSON.stringify([versionId, passage.page, passage.start, passage.end])).digest('hex').slice(0, 32);
}

function publicPassage(document, passage) {
  return {
    documentId: document.documentId,
    versionId: document.versionId,
    passageId: passageId(document.versionId, passage),
    title: document.title,
    locator: { page: passage.page, section: passage.section, start: passage.start, end: passage.end },
    excerpt: passage.excerpt,
  };
}

function retrievePassages(question, entries, limits = LIMITS) {
  const query = [];
  const usedTerms = new Set();
  for (const pair of tokenPairs(question)) {
    if (usedTerms.has(pair.term)) continue;
    query.push({ ...pair, equivalent: EQUIVALENTS.get(pair.term) });
    usedTerms.add(pair.term);
    if (query.length === limits.queryTerms) break;
  }
  if (!query.length) return [];

  const ranked = [];
  const counts = new Uint16Array(query.length);
  let passageCount = 0;
  for (const { document, content } of entries) {
    for (const passage of content.passages) {
      passageCount++;
      const exact = new Map(passage.terms);
      const synonyms = new Map();
      for (const [term, count] of exact) {
        const concept = EQUIVALENTS.get(term);
        if (concept && count > (synonyms.get(concept) || 0)) synonyms.set(concept, count);
      }
      const hits = [];
      query.forEach(({ original, term, equivalent }, index) => {
        const count = exact.get(term) || 0;
        const aliasCount = equivalent ? synonyms.get(equivalent) : 0;
        if (!count && !aliasCount) return;
        counts[index]++;
        hits.push({ index, original, kind: count ? 'exact' : 'equivalent', frequency: count || aliasCount });
      });
      if (hits.length) ranked.push({ document, passage, hits });
    }
  }

  for (const item of ranked) item.score = item.hits.reduce((score, hit) => {
    const rarity = Math.log1p((passageCount - counts[hit.index] + 0.5) / (counts[hit.index] + 0.5));
    const weight = hit.kind === 'exact' ? 1 : 0.55;
    return score + weight * (1 + rarity) * (1 + Math.log1p(hit.frequency));
  }, 0);
  ranked.sort((a, b) => b.score - a.score || a.document.documentId.localeCompare(b.document.documentId) ||
    (a.passage.page ?? 0) - (b.passage.page ?? 0) || a.passage.start - b.passage.start);
  return ranked.slice(0, limits.results).map(({ document, passage, hits }) => ({
    ...publicPassage(document, passage),
    matches: hits.map(hit => ({ term: hit.original, kind: hit.kind })),
  }));
}

module.exports = { textUnits, buildIndex, retrievePassages, publicPassage, passageId };
