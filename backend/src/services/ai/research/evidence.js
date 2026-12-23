/**
 * The research evidence of one job: one authoritative, serialisable dataset that the planner, the page writer, the validation gates, the
 * coverage report and a retry of the same job all read. It is built from the typed knowledge base (knowledgeBase.js) and the research
 * object (researchObject.js), never from a conversational summary, and it is never silently cut: whatever does not reach the writer is
 * recorded with the reason.
 *
 *   buildEvidence({ research, knowledge, target })   the dataset: facts (one per typed record, id = the record's id), unverified claims,
 *                                                    facts the knowledge base could not store, information never found, pictures
 *   evidenceBlock(evidence, { planned, budget })     the facts the writer is given beyond the planned sections (retrieved by relevance
 *                                                    within a budget), with the ids passed and the ids held back and why
 *   coverageReport({ evidence, files, passed, planned, removedTexts })
 *                                                    per fact and per category: found, verified, passed to the writer, used on the page,
 *                                                    removed by validation, and why anything is missing
 *   toJSON / fromJSON                                 the dataset as stored on the job and read back for a retry (no second research)
 */
const { recordUsed, wordingOf } = require('./traceability');

// The categories of the brief, from the knowledge base's record types (an overview's topic can say it is history or contact).
const CATEGORY_OF_TYPE = {
  overview: 'overview', contact: 'contact', milestone: 'history', metric: 'metrics', ranking: 'metrics', person: 'people', programme: 'programmes',
  facility: 'facilities', accreditation: 'accreditations', award: 'accreditations', project: 'research', patent: 'research', publication: 'research',
  funding: 'research', collaboration: 'organisations', news: 'news', other: 'other'
};
const CATEGORIES = ['identity', 'overview', 'contact', 'history', 'metrics', 'people', 'programmes', 'facilities', 'accreditations', 'research', 'organisations', 'news', 'images', 'other'];
const TOPIC_CATEGORY = [[/histor|found|establish|milestone/, 'history'], [/contact|address|location/, 'contact'], [/leader|faculty|people|team/, 'people'], [/program|course|admission/, 'programmes'], [/infra|facilit|campus|hospital/, 'facilities'], [/accredit|recogni|ranking|award/, 'accreditations']];

function categoryOf(record) {
  const byType = CATEGORY_OF_TYPE[record.type] || 'other';
  if (byType !== 'overview' && byType !== 'other') return byType;
  const topic = String(record.topic || record.fields?.topic || '').toLowerCase();
  for (const [pattern, category] of TOPIC_CATEGORY) if (pattern.test(topic)) return category;
  return byType;
}

const clean = (value, max = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const compactFields = (fields = {}) => Object.fromEntries(Object.entries(fields).filter(([, value]) => ['string', 'number'].includes(typeof value) && value !== '').slice(0, 10).map(([key, value]) => [key, typeof value === 'number' ? value : clean(value, 200)]));

/**
 * @param input { research: the research object, knowledge: the knowledge base, target: { name, officialUrl } }
 */
/** A fact's own value when it shares its source sentence with others: what the record names, with the attributes it carries. */
function itemValueOf(record) {
  const title = clean(record.itemValue || record.title, 200);
  const extra = Object.entries(record.fields || {}).filter(([key, value]) => ['string', 'number'].includes(typeof value) && value !== '' && !/^(?:name|title|label|topic|roleKind|tenure)$/.test(key) && norm(value) !== norm(title) && !norm(title).includes(norm(value)))
    .slice(0, 5).map(([key, value]) => `${key.replace(/_/g, ' ')}: ${clean(value, 80)}`);
  return extra.length ? `${title} (${extra.join('; ')})` : title;
}

const CONTENT_STOP = new Set(['the', 'and', 'for', 'with', 'its', 'has', 'have', 'are', 'was', 'were', 'that', 'this', 'from', 'into', 'more', 'than', 'also', 'which']);
const contentTokens = (value) => new Set(norm(value).split(' ').filter((word) => word.length >= 3 && !CONTENT_STOP.has(word)).map((word) => word.replace(/(?:ies|es|s)$/, '')));
const figuresOf = (value) => (String(value).match(/\d[\d,]*(?:\.\d+)?/g) || []).map((item) => item.replace(/,/g, '')).sort().join('|');
/** Two facts say the same thing: the same normalised words, or nearly all content words shared with the same figures. Different figures never merge. */
function sameStatement(a, b) {
  if (a.category !== b.category || figuresOf(a.value) !== figuresOf(b.value)) return false;
  if (norm(a.value) === norm(b.value)) return true;
  const one = contentTokens(a.value); const two = contentTokens(b.value);
  if (one.size < 3 || two.size < 3) return false;
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared / (one.size + two.size - shared) >= 0.85;
}

/**
 * @param input { research: the research object, knowledge: the knowledge base, target: { name, officialUrl } }
 *
 * Each fact has its OWN value and, apart from it, the source sentence it was read in (provenance). Records that share one source sentence
 * (the items of a list, several things one finding states) each get what they themselves say as the value: the sentence is kept once per
 * group, for citation, and is never the value of every item (the writer used to print it once per item).
 */
function buildEvidence({ research = null, knowledge = null, target = null } = {}) {
  const records = knowledge?.records || [];
  const seen = new Set();
  const facts = [];
  const bySentence = new Map();
  for (const record of records) { const key = norm(record.sourceSentence || record.summary); if (key) bySentence.set(key, (bySentence.get(key) || 0) + 1); }
  const merged = {};
  for (const record of records) {
    // One fact per statement: a record restating another word for word is not kept twice.
    const key = `${record.type}|${clean(record.title, 200).toLowerCase()}|${clean(record.summary, 300).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sentence = clean(record.sourceSentence || record.summary || record.title, 500);
    const shared = record.derivedFrom === 'list' || (bySentence.get(norm(sentence)) || 0) > 1;
    const fact = {
      id: record.id, category: categoryOf(record), type: record.type, title: clean(record.title, 200), value: shared ? itemValueOf(record) : sentence, fields: compactFields(record.fields),
      // Provenance: the sentence of the source this was read in, and the group of facts that share it.
      sourceSentence: sentence, item: shared, group: shared ? (record.listGroup || record.factIds?.[0] || '') : '',
      sourceUrl: record.sources?.[0] || '', sources: (record.sources || []).slice(0, 4), sourceType: record.official ? 'official' : (record.tiers?.[0] || 'other'),
      verification: record.status === 'conflict' ? 'conflicting' : (record.verification || 'verified'), context: clean(record.quote || record.context, 300),
      conflicts: (record.alternatives || record.superseded || []).slice(0, 4).map((item) => ({ value: item.value, unit: item.unit || '', asOf: item.asOf || '', source: item.sources?.[0] || '' })),
      asOf: record.asOf || '', retrievedAt: record.retrievedAt || '', confidence: confidenceOf(record), factIds: (record.factIds || []).slice(0, 6), mergedIds: []
    };
    // The same statement from another finding or source: one fact, with both sources and both ids (nothing is lost, nothing is said twice).
    const twin = facts.find((other) => sameStatement(other, fact));
    if (twin) {
      twin.mergedIds.push(fact.id);
      twin.sources = [...new Set([...twin.sources, ...fact.sources])].slice(0, 6);
      if (twin.confidence === 'medium' && fact.confidence !== 'low' && twin.sources.length > 1) twin.confidence = 'high'; // a second source says the same
      twin.factIds = [...new Set([...twin.factIds, ...fact.factIds])].slice(0, 8);
      if (fact.sourceType === 'official' && twin.sourceType !== 'official') { twin.sourceType = 'official'; twin.sourceUrl = fact.sourceUrl; }
      merged[fact.id] = twin.id;
      continue;
    }
    facts.push(fact);
  }
  const organisation = target?.name || research?.organization?.name || '';
  return {
    version: 1, organisation, officialUrl: target?.officialUrl || research?.organization?.officialUrl || '',
    identity: research?.identity ? { confirmed: research.identity.confirmed !== false, reasons: (research.identity.reasons || []).slice(0, 6) } : null,
    facts,
    // Ids of records that state what another fact states: each points to the fact that carries it.
    merged,
    // Found by the research but not verified (the quote was not on the page, another institution ...): never used, but reported.
    unverified: (research?.unverifiedFacts || []).slice(0, 80).map((fact) => ({ claim: clean(fact.claim, 300), sourceUrl: fact.sourceUrl || '', reason: clean(fact.reason, 200) })),
    // Verified, but the knowledge base could not store it as a record (no number for a figure, no name for a person ...).
    notStored: (knowledge?.dropped || []).slice(0, 80).map((item) => ({ claim: clean(item.claim, 300), reason: clean(item.reason, 200) })),
    // What the research looked for and did not find.
    missing: (research?.missingInformation || []).slice(0, 40).map((line) => clean(line, 240)),
    images: (research?.images || []).slice(0, 40).map((image) => ({ url: image.url, alt: clean(image.alt || image.caption, 160), section: image.section || '', sourcePage: image.sourcePage || '' })),
    stats: { facts: facts.length, byCategory: Object.fromEntries(CATEGORIES.map((category) => [category, facts.filter((fact) => fact.category === category).length]).filter(([, count]) => count)) }
  };
}

/**
 * How far a fact can be relied on, from what is known about its sources (no model is asked): "low" when sources disagree or it was not
 * verified, "high" when it is on the organisation's own or an official site or a second source confirms it, "medium" for one other source.
 */
function confidenceOf(record) {
  if (record.status === 'conflict' || (record.verification && !['corroborated', 'single-source', 'verified', 'official'].includes(String(record.verification)))) return 'low';
  return record.official || record.corroborated || record.verification === 'corroborated' || (record.sources || []).length > 1 ? 'high' : 'medium';
}

const factLine = (fact) => `- [${fact.id}] (${fact.category}) ${fact.value}${fact.conflicts.length ? ` [SOURCES DISAGREE: ${fact.conflicts.map((item) => `${item.value}${item.unit ? ` ${item.unit}` : ''}${item.asOf ? ` (${item.asOf})` : ''}`).join(' / ')}; show both with their sources or leave the figure out]` : ''} [${fact.sourceKey || `source: ${fact.sourceUrl || 'unknown'}`}]`;
const HIGH_VALUE = new Set(['overview', 'people', 'programmes', 'facilities', 'accreditations', 'contact', 'history', 'metrics']);
const wordsOf = (value) => new Set((String(value || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []));

/**
 * The evidence the writer gets in ADDITION to the planned sections' records: every other fact, the most relevant to the page first. A fact
 * that does not fit the budget is held back with the reason (never silently): the coverage report shows it as "not passed to generation".
 * @param options { planned: ids already given in the planned sections, budget: characters, focus: words of the page or section }
 */
function evidenceBlock(evidence, { planned = [], budget = Number.parseInt(process.env.TEMPLATE_EVIDENCE_CHARS, 10) || 10000, focus = '' } = {}) {
  if (!evidence?.facts?.length) return { block: '', passed: [...planned], notPassed: [] };
  const inPlan = new Set(planned);
  const focusWords = wordsOf(focus);
  const rest = evidence.facts.filter((fact) => !inPlan.has(fact.id));
  // Retrieval by relevance: facts that share words with the page or section first, official facts before others, then in research order.
  // A high-value kind of information that no planned section carries (the planner left the facilities out, say) is not silently
  // lost: its facts come first and are marked, so the writer gives them a place. Nothing becomes mandatory by this.
  const plannedCategories = new Set(evidence.facts.filter((fact) => inPlan.has(fact.id)).map((fact) => fact.category));
  const important = (fact) => HIGH_VALUE.has(fact.category) && !plannedCategories.has(fact.category);
  const sporty = (fact) => HIGH_VALUE.has(fact.category) && /\b(?:sport|gym|swimming|tennis|playground|stadium|hostel|librar|auditorium)/i.test(`${fact.title} ${fact.value}`) && planned.length > 0;
  const marked = (fact) => important(fact) || sporty(fact);
  const score = (fact) => (marked(fact) ? 100 : 0) + [...wordsOf(`${fact.title} ${fact.value} ${fact.category}`)].filter((word) => focusWords.has(word)).length * 2 + (fact.sourceType === 'official' ? 1 : 0);
  const ordered = rest.map((fact, index) => ({ fact, index, score: score(fact) })).sort((a, b) => b.score - a.score || a.index - b.index).map((item) => item.fact);
  const head = `VERIFIED EVIDENCE about ${evidence.organisation || 'the organisation'} that is not in a planned section above (id, category, statement, source). Lines marked IMPORTANT have no planned section: give them a place on this page. Use the others where they belong, in natural wording; never change a name, figure or date, and add nothing that is not here. Each line is ONE fact: state it once:`;
  const lines = [head];
  let used = head.length;
  const passed = [...planned];
  const notPassed = [];
  // Each source is written once (S1 = https://...) and every fact cites its key: the same traceability in a third less space.
  const sources = new Map();
  const keyOf = (url) => { if (!url) return 'source: unknown'; if (!sources.has(url)) sources.set(url, `S${sources.size + 1}`); return sources.get(url); };
  const chosen = [];
  for (const fact of ordered) {
    const fresh = fact.sourceUrl && !sources.has(fact.sourceUrl);
    const sourceKey = keyOf(fact.sourceUrl);
    const line = marked(fact) ? factLine({ ...fact, sourceKey }).replace(/^- /, '- IMPORTANT ') : factLine({ ...fact, sourceKey });
    const legendCost = fresh ? `${sourceKey} = ${fact.sourceUrl}`.length + 3 : 0;
    if (used + line.length + 1 + legendCost > budget) {
      if (fresh) sources.delete(fact.sourceUrl);
      notPassed.push({ id: fact.id, category: fact.category, reason: 'beyond the writer\'s evidence budget (TEMPLATE_EVIDENCE_CHARS)' });
      continue;
    }
    chosen.push(line);
    used += line.length + 1 + legendCost;
    passed.push(fact.id);
  }
  if (sources.size) lines.push(`SOURCES: ${[...sources.entries()].map(([url, key]) => `${key} = ${url}`).join(' ; ')}`);
  lines.push(...chosen);
  if (notPassed.length) lines.push(`(${notPassed.length} further verified fact(s) were held back for space; they are reported, not lost. Do not invent stand-ins for them.)`);
  if (evidence.missing.length) lines.push(`NOT FOUND BY THE RESEARCH (leave out; never fill with invented or generic content): ${evidence.missing.slice(0, 12).join('; ')}`);
  return { block: lines.length > 1 ? lines.join('\n') : '', passed, notPassed };
}

const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();

/**
 * Is this fact on the page? Semantically, not as a string: a person by their name, a figure by its number with a word of its label, any
 * other statement by most of its own distinctive words in any order and form. The organisation's own name is in nearly every statement and
 * proves nothing, so its words are not counted.
 */
function factUsed(fact, corpus, orgWords = []) {
  // An item of a shared source sentence is on the page when the item itself is (its own words and figures), not when the sentence's are.
  if (fact.item && fact.type !== 'person') {
    const phrase = norm(fact.title);
    if (!phrase) return false;
    if (corpus.includes(` ${phrase} `)) return true;
    const tokens = phrase.split(' ').filter((word) => word.length >= 3 || /\d/.test(word));
    return tokens.length > 0 && tokens.every((word) => corpus.includes(` ${/\d/.test(word) ? word : word.slice(0, Math.max(4, word.length - 2))}`));
  }
  if (fact.type === 'person' || (fact.fields?.value !== undefined && Number.isFinite(Number(fact.fields.value)))) return recordUsed({ type: fact.type, title: fact.title, fields: fact.fields }, corpus);
  const ignore = new Set(orgWords.map((word) => word.slice(0, 5)));
  // Reworded statements: most of the statement's distinctive words, and every figure it states.
  const numbers = (fact.value.match(/\d[\d,]*(?:\.\d+)?/g) || []).map((value) => value.replace(/,/g, ''));
  if (numbers.some((value) => !corpus.includes(` ${value} `) && !corpus.includes(` ${Number(value).toLocaleString('en-US').replace(/,/g, ' ')} `) && !corpus.includes(` ${Number(value).toLocaleString('en-IN').replace(/,/g, ' ')} `))) return false;
  const words = [...new Set(norm(fact.value).split(' ').filter((word) => word.length >= 5 && !ignore.has(word.slice(0, 5))))];
  if (words.length < 2) return false;
  const hits = words.filter((word) => corpus.includes(` ${word.slice(0, Math.max(5, word.length - 2))}`)).length;
  return hits / words.length >= 0.6;
}

/**
 * @param input { evidence, files: the page's own files after the change, passed: ids given to the writer, planned: ids of planned sections,
 *                notPassed: [{ id, reason }], removedTexts: texts the validation removed or sent back }
 * @returns { ok, facts: [{ id, category, status, reason }], categories: [...], neverFound, notStored, unverified, stats }
 *   status: used | passed_not_used | not_passed | removed_by_validation
 */
function coverageReport({ evidence, files = [], passed = [], planned = [], notPassed = [], removedTexts = [] }) {
  const corpus = ` ${norm(files.filter((file) => typeof file.content === 'string').map((file) => wordingOf(file.content).join(' ')).join(' '))} `;
  const removed = ` ${norm(removedTexts.join(' '))} `;
  const orgWords = norm(evidence?.organisation).split(' ').filter((word) => word.length >= 4);
  const used = (item, text) => factUsed(item, text, orgWords);
  // A record merged into the fact that states the same thing counts as that fact.
  const alias = (id) => evidence?.merged?.[id] || id;
  const passedSet = new Set(passed.map(alias));
  const plannedSet = new Set(planned.map(alias));
  const heldBack = new Map(notPassed.map((item) => [item.id, item.reason]));
  const facts = (evidence?.facts || []).map((fact) => {
    if (used(fact, corpus)) return { id: fact.id, category: fact.category, status: 'used' };
    if (removedTexts.length && used(fact, removed)) return { id: fact.id, category: fact.category, status: 'removed_by_validation', reason: 'the text that stated it was removed or sent back by the validation' };
    if (passedSet.has(fact.id)) return { id: fact.id, category: fact.category, status: 'passed_not_used', reason: plannedSet.has(fact.id) ? 'in a planned section, but not on the page' : 'given to the writer, not used on this page' };
    return { id: fact.id, category: fact.category, status: 'not_passed', reason: heldBack.get(fact.id) || 'not given to the writer for this change' };
  });
  const categories = CATEGORIES.map((category) => {
    const rows = facts.filter((fact) => fact.category === category);
    const count = (status) => rows.filter((row) => row.status === status).length;
    return { category, verified: rows.length, passed: rows.filter((row) => passedSet.has(row.id)).length, used: count('used'), passedNotUsed: count('passed_not_used'), notPassed: count('not_passed'), removedByValidation: count('removed_by_validation'),
      missingFromPage: rows.filter((row) => row.status !== 'used').map((row) => ({ id: row.id, status: row.status, reason: row.reason })) };
  }).filter((row) => row.verified);
  const plannedMissing = facts.filter((fact) => plannedSet.has(fact.id) && fact.status !== 'used');
  return {
    ok: plannedMissing.length === 0, facts, categories, plannedMissing: plannedMissing.map((fact) => fact.id),
    neverFound: evidence?.missing || [], notStored: evidence?.notStored || [], unverified: evidence?.unverified || [],
    stats: { verified: facts.length, passed: facts.filter((fact) => passedSet.has(fact.id)).length, used: facts.filter((fact) => fact.status === 'used').length, neverFound: (evidence?.missing || []).length, notStored: (evidence?.notStored || []).length, unverified: (evidence?.unverified || []).length }
  };
}

/** One line for the logs. */
const describeCoverage = (report) => `${report.stats.used}/${report.stats.verified} verified fact(s) on the page, ${report.stats.passed} given to the writer; ${report.categories.map((row) => `${row.category}=${row.used}/${row.verified}`).join(' ')}${report.plannedMissing.length ? `; planned but missing: ${report.plannedMissing.join(', ')}` : ''}; ${report.stats.notStored} not stored, ${report.stats.unverified} unverified, ${report.stats.neverFound} never found`;

const toJSON = (evidence) => JSON.parse(JSON.stringify(evidence));
function fromJSON(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.facts)) return null;
  return { unverified: [], notStored: [], missing: [], images: [], ...value };
}

/** Every fact as text, for the validation corpus (the complete dataset, never the writer's budgeted view). */
const corpusOf = (evidence) => (evidence?.facts || []).map((fact) => `${fact.title} ${fact.value} ${fact.sourceSentence || ''} ${Object.values(fact.fields).join(' ')} ${fact.context} ${fact.conflicts.map((item) => item.value).join(' ')}`).join('\n');

module.exports = { buildEvidence, confidenceOf, evidenceBlock, coverageReport, describeCoverage, factUsed, categoryOf, corpusOf, toJSON, fromJSON, CATEGORIES };
