/**
 * The structured knowledge base of a research run.
 *
 * The browser agent records FINDINGS (a claim, its page and the exact quote that proves it). A website must not be written from a flat list
 * of claims: a person, a statistic, a patent, an award and a laboratory are different things and are shown differently. This module turns
 * the verified findings into typed RECORDS before anything is generated:
 *
 *   person, metric, project, patent, publication, award, accreditation, ranking, funding, facility, collaboration, milestone,
 *   programme, news, contact, overview
 *
 * - The kinds of record are NOT a fixed list: whatever the subject has (a person, a dish, a case result, a release, a branch ...) becomes its
 *   own type, with its own fields and relations. A finding is typed, in this order, by (1) the agent that read the page (save_finding with
 *   entity_type, fields, relations), (2) a model that structures the remaining verified findings (extractTypes), (3) offline, by cues in the
 *   sentence (the `RULES` below: a fallback for when no model is available, KNOWLEDGE_EXTRACTION=rules). Nothing here knows an organisation, a
 *   name or a number.
 * - Every record keeps its source URLs, the date it is valid for and a confidence. Duplicates are merged; two sources that disagree on a
 *   value are kept as an unresolved conflict (never silently resolved) unless one is strictly newer.
 * - Invariants are enforced, not hoped for: a person's name never becomes a metric, a metric always has a number, a record without a
 *   source is dropped.
 */
const { classifyHost, hostOf } = require('./browser/search');

const TYPES = ['person', 'metric', 'project', 'patent', 'publication', 'award', 'accreditation', 'ranking', 'funding', 'facility', 'collaboration', 'milestone', 'programme', 'news', 'contact', 'overview', 'other'];

const HONORIFIC = '(?:Dr|Prof|Mr|Mrs|Ms|Shri|Smt|Sri|Er|Ar|Hon|Rev|Sir|Dame)';
const DESIGNATIONS = [
  'pro vice-chancellor', 'pro vice chancellor', 'pro-chancellor', 'vice-chancellor', 'vice chancellor', 'chancellor', 'deputy director', 'managing director', 'executive director', 'director general', 'director', 'co-founder', 'founder',
  'chairman', 'chairperson', 'chairwoman', 'chair', 'vice president', 'vice-president', 'president', 'chief executive officer', 'chief medical officer', 'chief operating officer', 'chief technology officer', 'chief financial officer', 'ceo', 'cto', 'cfo', 'coo',
  'principal', 'vice principal', 'dean', 'associate dean', 'registrar', 'controller of examinations', 'head of department', 'head of the department', 'hod', 'professor', 'associate professor', 'assistant professor', 'provost', 'rector', 'secretary', 'treasurer', 'trustee',
  'medical superintendent', 'superintendent', 'managing partner', 'partner', 'commissioner', 'headmaster', 'headmistress', 'head'
].sort((a, b) => b.length - a.length);
const DESIGNATION_RE = new RegExp(`\\b(${DESIGNATIONS.map((item) => item.replace(/[-\s]/g, '[-\\s]')).join('|')})\\b(?:\\s*\\(([^)]{2,40})\\))?`, 'i');
const DESIGNATION_WORD = new Set(DESIGNATIONS.flatMap((item) => item.split(/[-\s]+/)).filter((word) => word.length >= 3));
const NAME_RE = new RegExp(`\\b((?:${HONORIFIC}\\.?\\s+)+(?:[A-Z][\\w'’.-]*\\s?){1,5})`, 'g');
const PLAIN_NAME = '((?:[A-Z][\\w\'’.-]*\\s){1,4}[A-Z][\\w\'’.-]*)';

const squash = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const clean = (value, max = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const stripHonorific = (name) => String(name || '').replace(new RegExp(`\\b${HONORIFIC}\\.?\\s+`, 'gi'), '').trim();

function tidyName(raw) {
  const tokens = String(raw || '').replace(/[,;:()]+$/g, '').trim().split(/\s+/);
  while (tokens.length && DESIGNATION_WORD.has(tokens[tokens.length - 1].toLowerCase().replace(/[^a-z]/g, ''))) tokens.pop();
  const name = tokens.join(' ').replace(/[.,;:\s]+$/, (end) => (/\.$/.test(end.trim()) && /\b[A-Z]$/.test(tokens.join(' ').replace(/\.$/, '')) ? '.' : '')).trim();
  return name;
}

/** { name, designation, qualifier } when the sentence says who somebody is, or null. */
function parsePerson(claim) {
  const text = clean(claim, 600);
  const designation = DESIGNATION_RE.exec(text);
  if (!designation) return null;
  const des = clean(`${designation[1]}${designation[2] ? ` (${designation[2]})` : ''}`, 80).replace(/\b\w/g, (letter) => letter.toUpperCase()).replace(/-(\w)/g, (_, letter) => `-${letter.toUpperCase()}`);
  const named = [...text.matchAll(NAME_RE)].map((match) => ({ name: tidyName(match[1]), index: match.index })).filter((item) => stripHonorific(item.name).split(/\s+/).filter((token) => /[A-Za-z]{1}/.test(token)).length >= 2);
  let pick = named.sort((a, b) => Math.abs(a.index - designation.index) - Math.abs(b.index - designation.index))[0];
  if (!pick) {
    // "Chancellor: N. M. Veeraiyan" / "Vice-Chancellor - Ashwani Kumar": a name without an honorific right after the designation.
    const after = new RegExp(`${DESIGNATION_RE.source}\\s*(?:is|:|-|–|—|,)\\s*${PLAIN_NAME}`, 'i').exec(text);
    if (after) pick = { name: tidyName(after[after.length - 1]), index: after.index };
  }
  if (!pick || !pick.name || /^(?:the|our|its|a|an)\b/i.test(pick.name)) return null;
  const letters = stripHonorific(pick.name).replace(/[^A-Za-z]/g, '');
  if (letters.length < 4) return null;
  return { name: pick.name, designation: des };
}

const UNIT_WORDS = '(?:crore|crores|lakh|lakhs|million|billion|thousand|trillion)';
const STOP = new Set(['indexed', 'listed', 'recorded', 'reported', 'published', 'total', 'totalling', 'totaling', 'registered', 'in', 'as', 'by', 'from', 'during', 'until', 'since', 'between', 'across', 'with', 'are', 'were', 'is', 'was', 'have', 'has', 'for', 'at', 'on', 'of', 'to', 'and', 'that', 'which', 'including', 'over', 'under', 'among', 'through']);

/** { label, value, unit, qualifier, asOf } when the sentence states a figure, or null. */
function parseMetric(claim) {
  const text = clean(claim, 600);
  const named = /\b(h-?index|i10-?index|impact factor|citation(?:s)? count|total citations)\b\s*(?:of|is|was|:|=)?\s*(\d[\d,]*(?:\.\d+)?)/i.exec(text);
  let value = null; let label = ''; let unit = ''; let qualifier = '';
  if (named) { label = named[1].toLowerCase().replace(/^h-?index$/, 'h-index'); value = Number(named[2].replace(/,/g, '')); }
  if (value === null) {
    const money = new RegExp(`(?:₹|Rs\\.?|INR|US\\$|\\$|£|€)\\s?(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_WORDS})?`, 'i').exec(text);
    const money2 = money ? null : new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_WORDS})\\b`, 'i').exec(text);
    const hit = money || money2;
    if (hit) {
      value = Number(hit[1].replace(/,/g, ''));
      unit = [hit[2], money ? (/₹|Rs|INR/i.test(hit[0]) ? 'INR' : /£/.test(hit[0]) ? 'GBP' : /€/.test(hit[0]) ? 'EUR' : 'USD') : ''].filter(Boolean).join(' ').toLowerCase();
      const rest = text.slice(hit.index + hit[0].length).split(/\s+/).filter(Boolean);
      const words = []; for (const word of rest) { if (STOP.has(word.toLowerCase().replace(/[^a-z]/g, '')) || words.length >= 3) break; words.push(word.replace(/[.,;:]+$/, '')); }
      label = words.join(' ').toLowerCase() || 'amount';
    }
  }
  if (value === null) {
    const plain = /(?<![\w.-])(\d[\d,]*(?:\.\d+)?)(\+|%)?\s+((?:[A-Za-z][A-Za-z-]*\s?){1,6})/.exec(text);
    if (plain) {
      const number = Number(plain[1].replace(/,/g, ''));
      const words = []; for (const word of plain[3].trim().split(/\s+/)) { if (STOP.has(word.toLowerCase())) break; words.push(word); if (words.length >= 3) break; }
      if (!(number >= 1900 && number <= 2100 && !plain[2]) && words.length) {
        value = number; unit = plain[2] === '%' ? '%' : ''; label = words.join(' ').toLowerCase();
        const after = plain[3].trim().split(/\s+/).slice(words.length).join(' ');
        const q = /\b(?:in|from|by|on|per|via)\s+([A-Z][\w&.-]*(?:\s+[A-Z][\w&.-]*){0,3})/.exec(after || text.slice(plain.index + plain[0].length));
        if (q) qualifier = q[1];
      }
    }
  }
  if (value === null || !Number.isFinite(value) || !label) return null;
  if (!qualifier) { const q = /\b(?:indexed in|listed in|according to|as per|reported by|recorded (?:in|by)|in)\s+([A-Z][\w&.-]*(?:\s+[A-Z][\w&.-]*){0,3})/.exec(text); if (q) qualifier = q[1]; }
  const year = [...text.matchAll(/\b(19\d\d|20\d\d)\b/g)].map((match) => match[1]).find((item) => Number(item) !== value);
  const asOf = year || '';
  return { label: clean(label, 80), value, unit, qualifier: clean(qualifier, 60), asOf };
}

const RULES = [
  ['patent', /\bpatents?\b/i, (t) => /\b(?:titled|entitled|inventors?|patent (?:no|number)|application (?:no|number)|filed (?:a|for)|granted (?:a|for)|"[^"]{6,}"|“[^”]{6,}”)/i.test(t)],
  ['publication', /\b(?:published (?:in|a|an)|journal|paper titled|article|doi\b|et al\.)/i, (t) => /["“][^"”]{12,}["”]/.test(t)],
  ['award', /\b(?:award(?:ed|s)?|prize|medal|laureate|fellowship|honou?rs?|recogni[sz]ed as|felicitat|trophy)\b/i],
  ['accreditation', /\b(?:accredit\w*|NAAC|NBA|NABH|NABL|ABET|AACSB|EQUIS|AMBA|WASC|ISO\s?\d{3,5}|approved by|recogni[sz]ed by (?:the )?(?:UGC|AICTE|MCI|NMC|DCI|UNESCO)|deemed)\b/],
  ['ranking', /\b(?:rank(?:ed|ing|ings|s)?|NIRF|QS World|Times Higher Education|U\.?S\.? News|Nature Index|league table)\b/i],
  ['funding', /\b(?:fund(?:ed|ing|s)|grants?|investments?|invested|sanctioned|corpus|endowment|budget|outlay)\b/i, (t) => /(?:₹|Rs\.?|INR|\$|£|€|\bcrores?\b|\blakhs?\b|\bmillion\b|\bbillion\b)/i.test(t)],
  ['collaboration', /\b(?:MoU|memorandum of understanding|collaborat\w*|partnership|partner(?:ed|s)? (?:with|institution)|affiliat\w*|tie-?ups?|joint (?:research|degree|programme|program))\b/i],
  ['milestone', /\b(?:founded|established|inaugurated|launched|commenced|began|incorporated|instituted|set up|opened|formed|started (?:in|as))\b/i, (t) => /\b(?:18|19|20)\d\d\b/.test(t)],
  ['project', /\b(?:research project|project titled|principal investigator|funded project|clinical trial|study on|investigat\w+ (?:the|into|of)|ongoing project|sponsored project)\b/i],
  ['facility', /\b(?:laborator(?:y|ies)|labs?|(?:centre|center) (?:of|for)|research (?:centre|center)|facility|facilities|equipment|instrument|library|simulation|auditorium|hostels?|workshop|studio|museum|incubator|cleanroom|animal house)\b/i]
];

const SECTION_TYPE = { leadership: 'person', accreditation: 'accreditation', events: 'news', contact: 'contact', programs: 'programme', departments: 'programme', about: 'overview', history: 'overview', vision_mission: 'overview', admissions: 'programme' };

/** The type of a finding by what its sentence says. `section` is only the last resort. */
function classify(claim, section = 'other') {
  const text = clean(claim, 700);
  const person = parsePerson(text);
  if (person && (section === 'leadership' || !/\d{2,}/.test(text.replace(/\b(?:19|20)\d\d\b/g, '')))) return { type: 'person', person };
  for (const [type, pattern, extra] of RULES) if (pattern.test(text) && (!extra || extra(text))) return { type, metric: parseMetric(text) };
  const metric = parseMetric(text);
  if (metric && ['research', 'achievements', 'about', 'infrastructure', 'other', 'programs', 'departments', 'history'].includes(section) && !/^(?:founded|established)/i.test(text)) return { type: 'metric', metric };
  return { type: SECTION_TYPE[section] || 'other', metric };
}

/**
 * The items of a list written into one field of a typed record ("Division of A; Division of B; Division of C"): split at semicolons,
 * vertical bars or line breaks (never at commas, which names contain), two or more, each item's words all in the finding's verified
 * claim and quote. Anything else: no items.
 */
function typedListItems(entry, fact) {
  const fields = entry?.fields || {};
  const value = ['name', 'title', 'label', 'heading'].map((key) => fields[key]).find((item) => typeof item === 'string' && item) || Object.values(fields).find((item) => typeof item === 'string' && /;|\|/.test(item));
  if (typeof value !== 'string' || !/;|\||\n/.test(value)) return [];
  const parts = value.split(/\s*(?:;|\||\n)\s*/).map((part) => clean(part, 160).replace(/^(?:and|or)\s+/i, '').replace(/[.,]+$/, '')).filter((part) => part.length >= 2);
  const haystack = ` ${squash(`${fact.claim} ${fact.quote || ''}`)} `;
  const grounded = parts.filter((part) => { const words = squash(part).split(' ').filter((word) => word.length >= 2); return words.length && words.every((word) => haystack.includes(` ${word} `) || haystack.includes(word)); });
  const unique = grounded.filter((part, index) => grounded.findIndex((other) => squash(other) === squash(part)) === index);
  // Navigation and interface labels ("Research Highlights; Featured Research; About Us") are not records; a list mostly of them is not split.
  // Semicolons and bars are list separators (names hold commas, not semicolons): two items are already a list.
  const meaningful = require('./listItems').meaningfulItems(unique);
  if (meaningful.items.length < 2) return unique.length >= 2 ? Object.assign([], { navigation: true }) : [];
  // Things have names: a capital, a figure or an acronym ("Biological Sciences", "M.Tech", "Rs. 800"). Phrases of a sentence the model cut at
  // semicolons ("promotion of innovation; world-class education") are not separate things: such a field is not split.
  const nameLike = (part) => /^[\p{Lu}\p{N}]/u.test(part) || /\b[A-Z][A-Za-z.]*[A-Z]|\d/.test(part);
  if (meaningful.items.filter(nameLike).length < Math.ceil(meaningful.items.length * 0.6)) return [];
  return meaningful.items.length >= Math.ceil(parts.length * 0.6) ? meaningful.items.slice(0, 60) : [];
}

/** The record type of the items of a list, from the finding's topic: "academic_programmes" -> "academic_programme". */
const listType = (section) => {
  const slug = String(section || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug || slug === 'other') return 'item';
  return slug.replace(/ies$/, 'y').replace(/(?<!s)s$/, '').slice(0, 30) || 'item';
};

const yearOf = (text) => (/\b(19\d\d|20\d\d)\b/.exec(String(text || '')) || [])[1] || '';

function fieldsFor(type, claim, hints = {}) {
  const text = clean(claim, 600);
  switch (type) {
    case 'person': return { name: hints.person?.name || '', designation: hints.person?.designation || '' };
    case 'metric': return hints.metric ? { label: hints.metric.label, value: hints.metric.value, unit: hints.metric.unit, qualifier: hints.metric.qualifier, asOf: hints.metric.asOf } : {};
    case 'milestone': return { year: yearOf(text), event: text };
    case 'award': return { name: (/["“]([^"”]{4,120})["”]/.exec(text) || [])[1] || text.slice(0, 140), year: yearOf(text) };
    case 'patent': return { title: (/["“]([^"”]{6,200})["”]/.exec(text) || [])[1] || text.slice(0, 160), filed: yearOf(text) };
    case 'publication': return { title: (/["“]([^"”]{12,220})["”]/.exec(text) || [])[1] || text.slice(0, 160), year: yearOf(text) };
    case 'project': return { title: (/["“]([^"”]{6,200})["”]/.exec(text) || [])[1] || text.slice(0, 160) };
    case 'funding': return { amount: hints.metric ? `${hints.metric.value}${hints.metric.unit ? ` ${hints.metric.unit}` : ''}` : '', purpose: text.slice(0, 160), asOf: hints.metric?.asOf || yearOf(text) };
    case 'facility': return { name: (/["“]([^"”]{4,120})["”]/.exec(text) || [])[1] || text.slice(0, 120) };
    case 'collaboration': return { partner: (/\b(?:with|and)\s+((?:[A-Z][\w&.'-]*\s?){1,6})/.exec(text) || [])[1]?.trim() || text.slice(0, 120) };
    default: return {};
  }
}

const isNumeric = (record) => record.fields.value !== undefined && record.fields.value !== '' && Number.isFinite(Number(String(record.fields.value).replace(/,/g, '')));
/** The title of a record of any type: its own title-like field, else its first text field, else its sentence. */
const primaryTitle = (record) => { const f = record.fields; for (const key of ['title', 'name', 'label', 'heading', 'event', 'partner']) if (typeof f[key] === 'string' && f[key]) return f[key]; const first = Object.values(f).find((value) => typeof value === 'string' && value.length >= 3); return first || record.summary.slice(0, 120); };
const titleOf = (record) => {
  const f = record.fields;
  switch (record.type) {
    case 'person': return f.name;
    case 'metric': return `${f.label}${f.qualifier ? ` (${f.qualifier})` : ''}`;
    case 'person': return f.name;
    case 'milestone': return `${f.year || ''} ${f.event || ''}`.trim().slice(0, 140);
    case 'funding': return f.purpose || f.amount;
    default: return primaryTitle(record);
  }
};

function mergeKey(record) {
  const f = record.fields;
  // An item of a list is the same thing whatever type each finding's typing gave it ("division" / "academic_unit": Biological Sciences).
  if (record.derivedFrom === 'list') return `listitem:${squash(record.title).slice(0, 90)}`;
  switch (record.type) {
    case 'person': return `person:${squash(stripHonorific(f.name)).split(' ').filter((token) => token.length > 1).sort().join(' ')}`;
    case 'metric': return `metric:${squash(`${f.label} ${f.qualifier || ''}`)}`;
    case 'milestone': return `milestone:${f.year}:${squash(f.event).split(' ').slice(0, 6).join(' ')}`;
    case 'overview': return `overview:${squash(record.summary).slice(0, 80)}`;
    default: return `${record.type}:${squash(titleOf(record)).slice(0, 90)}`;
  }
}

/** Typed, deduplicated, source-linked records from a research object. */
function buildKnowledgeBase({ research, orgTokens = [], typed = {} } = {}) {
  const facts = research?.verifiedFacts || [];
  const tierOf = (url) => classifyHost(hostOf(url), orgTokens.length ? orgTokens : []);
  const tierByUrl = new Map((research?.sources || []).map((source) => [source.url, source.tier]));
  const records = [];
  const dropped = [];
  /** One record from one verified fact; `explicit` is a typing of the agent or the model, `list` marks an item of a list the fact states. */
  const recordOf = (fact, explicit, origin, list = null) => {
    const guess = explicit ? { type: explicit.type } : classify(fact.claim, fact.section);
    const type = explicit ? explicit.type : guess.type;
    const base = list ? {} : fieldsFor(type, fact.claim, { person: guess.person || parsePerson(fact.claim), metric: guess.metric || parseMetric(fact.claim) });
    const fields = { ...base, ...Object.fromEntries(Object.entries(explicit?.fields || {}).filter(([, value]) => value !== '' && value !== null && value !== undefined)) };
    const tier = tierByUrl.get(fact.sourceUrl) || tierOf(fact.sourceUrl);
    const record = {
      id: '', type, topic: fact.section, fields, summary: clean(fact.claim, 500), quote: clean(fact.quote, 300), context: clean(fact.quote, 300),
      relations: (explicit?.relations || []).slice(0, 6), sources: [fact.sourceUrl].filter(Boolean), tiers: [tier], official: ['official', 'government', 'academic'].includes(tier),
      retrievedAt: fact.retrievedAt || '', lastVerified: fact.retrievedAt || '', publishedAt: clean(fields.publishedAt || fields.date || '', 40), asOf: fields.asOf || fields.year || '',
      corroborated: (fact.corroboratedBy || []).length > 0, factIds: [fact.id], origin,
      // An item of a list keeps its parent finding: it is exactly as verified as that finding (same page, same quote), never more.
      // Its own value is the item ("100+ bed ICU"); the list's whole sentence is its provenance, kept apart so it is cited, not repeated.
      ...(list ? { parentFactId: fact.id, listGroup: fact.id, listIndex: list.index, listSize: list.size, derivedFrom: 'list', itemValue: clean(explicit?.fields?.name || '', 200), sourceSentence: clean(fact.claim, 500) } : {})
    };
    if (type === 'metric' || fields.value !== undefined) {
      const value = Number(String(fields.value).replace(/,/g, ''));
      if (!Number.isFinite(value) || (type === 'metric' && !fields.label)) { dropped.push({ claim: record.summary, reason: 'a figure without a number or label' }); return null; }
      fields.value = value;
    }
    if (type === 'person' && (!fields.name || stripHonorific(fields.name).replace(/[^A-Za-z]/g, '').length < 4)) { dropped.push({ claim: record.summary, reason: 'a person without a name' }); return null; }
    // A person (of any typing: person, leader, faculty_member ...) states its role kind and whether it holds it now, from the finding's own
    // words: a founder or a former head is never presented as the current one.
    if (!list && fields.name && (type === 'person' || fields.designation || fields.role || fields.position)) {
      const person = require('./people').classifyPerson({ claim: fact.claim, fields });
      if (person && (type === 'person' || person.roleKind !== 'other')) { fields.roleKind = person.roleKind; fields.tenure = person.tenure; record.personEvidence = person.evidence; }
    }
    if (!record.sources.length) { dropped.push({ claim: record.summary, reason: 'no source' }); return null; }
    record.title = titleOf(record);
    if (!record.title) { dropped.push({ claim: record.summary, reason: 'no title' }); return null; }
    return record;
  };
  for (const fact of facts) {
    // Every typing the model gave this fact (a fact can state several things), unless the agent typed it itself.
    const modelTypes = fact.entity?.type ? [] : [].concat(typed[fact.id] || []).filter((entry) => entry?.type);
    const explicit = fact.entity?.type ? fact.entity : (modelTypes[0] || null);
    const origin = fact.entity?.type ? 'agent' : (modelTypes.length ? 'model' : 'rules');
    let items = Array.isArray(fact.listItems) ? fact.listItems.filter(Boolean) : [];
    // The model (or the agent) may also have written a list into ONE field ("Division of A; Division of B; ..."): the same items, each grounded
    // in the finding's own verified words, become records too.
    let listEntry = null;
    let navigation = Boolean(fact.navigationList);
    if (items.length < 2) {
      for (const entry of [...(fact.entity?.type ? [fact.entity] : []), ...modelTypes]) {
        const parts = typedListItems(entry, fact);
        if (parts.navigation) { navigation = true; continue; }
        if (parts.length >= 2) { items = parts; listEntry = entry; break; }
      }
    }
    if (navigation && items.length < 2) {
      // A menu copied into a sentence ("its research section lists Research Highlights, Featured Research ..."): kept as what it is, an
      // overview of the site, never as programmes, divisions, people or achievements.
      dropped.push({ claim: clean(fact.claim, 200), reason: 'navigation labels, not records of their own' });
      const record = recordOf(fact, { type: 'overview', fields: { topic: fact.section || 'site' } }, 'rules');
      if (record) records.push(record);
      continue;
    }
    if (items.length >= 2) {
      // A list: one record per item the page shows. An item the model typed keeps the model's fields; the others are named by the page's words.
      const named = (entry) => squash(primaryTitle({ fields: entry.fields || {}, summary: '' }));
      const itemType = listEntry?.type || modelTypes.find((entry) => entry.type !== 'overview')?.type || (explicit && !['metric', 'person', 'overview', 'other', 'milestone'].includes(explicit.type) ? explicit.type : '') || listType(fact.section);
      const used = new Set(listEntry ? [listEntry] : []);
      items.forEach((item, index) => {
        const match = modelTypes.find((entry) => !used.has(entry) && entry.type !== 'overview' && named(entry) === squash(item));
        if (match) used.add(match);
        const typing = match ? { ...match, fields: { name: item, ...match.fields } } : { type: itemType, fields: { name: item }, relations: listEntry?.relations || [] };
        const record = recordOf(fact, typing, origin === 'rules' ? 'list' : origin, { index, size: items.length });
        if (record) records.push(record);
      });
      // What else the model found in the same fact (a thing that is not one of the items) is kept too.
      for (const entry of modelTypes.filter((entry) => !used.has(entry) && entry.type !== 'overview' && !items.some((item) => squash(item) === named(entry)))) {
        const record = recordOf(fact, entry, 'model');
        if (record) records.push(record);
      }
      continue;
    }
    if (modelTypes.length > 1) {
      // Several things in one fact, as the model typed them: one record each (the first used to be the only one kept).
      for (const entry of modelTypes) { const record = recordOf(fact, entry, 'model'); if (record) records.push(record); }
      continue;
    }
    const record = recordOf(fact, explicit, origin);
    if (record) records.push(record);
  }

  // Merge duplicates; a metric whose value differs between sources is a conflict.
  const merged = new Map();
  const conflicts = [];
  let duplicates = 0;
  for (const record of records) {
    const key = mergeKey(record);
    const known = merged.get(key);
    if (!known) { merged.set(key, record); continue; }
    if (isNumeric(record) && isNumeric(known) && Number(known.fields.value) !== Number(record.fields.value)) {
      const list = known.alternatives || (known.alternatives = []);
      list.push({ value: record.fields.value, unit: record.fields.unit, asOf: record.asOf, sources: record.sources, official: record.official });
      continue;
    }
    duplicates += 1;
    for (const url of record.sources) if (!known.sources.includes(url)) known.sources.push(url);
    known.official = known.official || record.official;
    known.corroborated = known.corroborated || record.corroborated || known.sources.length > 1;
    known.factIds.push(...record.factIds);
    if (record.type === 'person') {
      if (!known.fields.designation && record.fields.designation) known.fields.designation = record.fields.designation;
      else if (record.fields.designation && record.fields.designation.toLowerCase() !== known.fields.designation.toLowerCase()) {
        // Official institutional information wins for who holds which position; otherwise both are kept.
        if (record.official && !known.official) known.fields.designation = record.fields.designation;
        else (known.fields.otherDesignations = known.fields.otherDesignations || []).push(record.fields.designation);
      }
    }
  }
  const final = [...merged.values()];
  for (const record of final) {
    if (!isNumeric(record) || !record.alternatives?.length) continue;
    const all = [{ value: record.fields.value, unit: record.fields.unit, asOf: record.asOf, sources: record.sources, official: record.official }, ...record.alternatives];
    const dated = all.filter((item) => /^\d{4}$/.test(String(item.asOf)));
    const newest = dated.length === all.length ? [...all].sort((a, b) => Number(b.asOf) - Number(a.asOf)) : null;
    if (newest && Number(newest[0].asOf) > Number(newest[1].asOf)) {
      Object.assign(record.fields, { value: newest[0].value, unit: newest[0].unit }); record.asOf = String(newest[0].asOf); record.sources = newest[0].sources; record.official = newest[0].official;
      record.superseded = all.filter((item) => item !== newest[0]);
    } else {
      record.status = 'conflict';
      record.values = all;
      conflicts.push({ label: record.title, values: all.map((item) => ({ value: item.value, unit: item.unit, asOf: item.asOf || '', sources: item.sources })), message: `"${record.title}": sources disagree (${all.map((item) => `${item.value}${item.asOf ? ` as of ${item.asOf}` : ''}`).join(' vs ')}); left unresolved` });
    }
    delete record.alternatives;
  }
  // The same thing found twice in other words ("25-bed PICU" on one page, "25-bed paediatric ICU with ECMO" on another): the record that
  // says everything the other says carries both, with both sources. Nothing is lost; the page is not asked to show one thing twice.
  const mergedRecords = [];
  for (let index = final.length - 1; index >= 0; index -= 1) {
    const record = final[index];
    const keeper = final.find((other, at) => other !== record && subsumes(other, record) && (!subsumes(record, other) || at < index));
    if (!keeper) continue;
    for (const url of record.sources) if (!keeper.sources.includes(url)) keeper.sources.push(url);
    keeper.official = keeper.official || record.official;
    keeper.corroborated = keeper.corroborated || keeper.sources.length > 1;
    keeper.factIds.push(...record.factIds.filter((id) => !keeper.factIds.includes(id)));
    (keeper.alsoStatedAs = keeper.alsoStatedAs || []).push(record.title, ...(record.alsoStatedAs || []));
    mergedRecords.push({ title: record.title, into: keeper.title, sources: record.sources.slice(0, 2) });
    final.splice(index, 1);
    duplicates += 1;
  }
  final.forEach((record, index) => { record.id = `K${index + 1}`; record.confidence = record.status === 'conflict' ? 'low' : (record.corroborated || (record.official && record.quote) ? 'high' : 'medium'); record.verification = record.status === 'conflict' ? 'conflicting' : (record.corroborated ? 'corroborated' : 'single-source'); });
  const byType = {};
  for (const record of final) (byType[record.type] = byType[record.type] || []).push(record);
  const sources = (research?.sources || []).map((source) => ({ url: source.url, title: source.title, tier: source.tier, official: ['official', 'government', 'academic'].includes(source.tier) }));
  return {
    organisation: research?.organization?.name || '', officialUrl: research?.organization?.officialUrl || '', records: final, byType, conflicts, dropped, sources, mergedRecords,
    stats: { facts: facts.length, records: final.length, duplicatesMerged: duplicates, dropped: dropped.length, conflicts: conflicts.length, byType: Object.fromEntries(Object.entries(byType).map(([type, list]) => [type, list.length])), pages: sources.length, official: sources.filter((s) => s.official).length, external: sources.filter((s) => !s.official).length }
  };
}

const MEANING = [[/\bpicu\b/g, 'paediatric icu'], [/\bnicu\b/g, 'neonatal icu'], [/\bpediatric/g, 'paediatric'], [/\bintensive care(?: unit)?s?\b/g, 'icu'], [/\blinac\b/g, 'linear accelerator'], [/\bcenters?\b/g, 'centre'], [/\bbedded\b/g, 'bed'],
  [/\bone\b/g, '1'], [/\btwo\b/g, '2'], [/\bthree\b/g, '3'], [/\bfour\b/g, '4'], [/\bfive\b/g, '5'], [/\bsix\b/g, '6'], [/\bseven\b/g, '7'], [/\beight\b/g, '8'], [/\bnine\b/g, '9'], [/\bten\b/g, '10']];
const MEANING_STOP = new Set(['the', 'a', 'an', 'and', 'of', 'with', 'on', 'in', 'at', 'for', 'site', 'more', 'than', 'over', 'its', 'has', 'have']);
/** What a record states, as words with one spelling per meaning, and the figures it states. */
function meaningOf(record) {
  let text = ` ${String([record.title, record.fields?.value ?? '', record.fields?.unit ?? ''].join(' ')).toLowerCase().replace(/(\d),(\d)/g, '$1$2').replace(/[^\p{L}\p{N}.]+/gu, ' ')} `;
  for (const [pattern, word] of MEANING) text = text.replace(pattern, word);
  const words = text.split(' ').map((word) => word.replace(/^\.+|\.+$/g, '')).filter((word) => word && !MEANING_STOP.has(word)).map((word) => (/\d/.test(word) ? word : word.replace(/(?:ies|es|s)$/, (end) => (end === 'ies' ? 'y' : ''))));
  return { words: new Set(words), figures: new Set(words.filter((word) => /^\d/.test(word))) };
}
const NEVER_MERGED = /person|people|program|course|degree|fee|contact|address|news|event|award|rank|accredit|publication/i;
/** `keeper` says everything `record` says: every word and every figure of the record is in it. People, programmes, fees, contacts and dated items are never merged this way. */
function subsumes(keeper, record) {
  if (NEVER_MERGED.test(keeper.type) || NEVER_MERGED.test(record.type) || keeper.status === 'conflict' || record.status === 'conflict' || keeper.alternatives?.length || record.alternatives?.length) return false;
  const one = meaningOf(keeper); const two = meaningOf(record);
  if (!two.words.size || two.words.size > one.words.size) return false;
  // A bare figure or a single common word says too little to be "the same thing".
  if ([...two.words].every((word) => /^\d/.test(word))) return false;
  if ([...two.figures].some((figure) => !one.figures.has(figure))) return false;
  // A record with a figure is not carried by one that states a different figure for it.
  if (two.figures.size === 0 && one.figures.size > 0 && two.words.size === 1 && [...two.words][0].length < 4) return false;
  return [...two.words].every((word) => one.words.has(word));
}

/** A person's name is never a statistic, a figure is never a person: returns the violations (empty when the base is sound). */
function validateKnowledgeBase(kb) {
  const problems = [];
  // A figure whose label is the title of a different, non-numeric record is a name (or any other thing) that was turned into a statistic.
  const titles = new Set(kb.records.filter((record) => !isNumeric(record)).map((record) => squash(stripHonorific(record.title))));
  for (const record of kb.records) {
    if (isNumeric(record)) {
      if (record.fields.label && titles.has(squash(stripHonorific(record.fields.label)))) problems.push(`${record.id} turns "${record.fields.label}", which is another record, into a figure`);
    }
    if (record.fields.name && /^\d/.test(String(record.fields.name))) problems.push(`${record.id} is named by a number`);
    if (!record.sources.length) problems.push(`${record.id} has no source`);
  }
  return problems;
}

const EXTRACT_SYSTEM = `You structure VERIFIED findings (each a statement read from a web page, with an id) into typed records for a website. Answer JSON only:
{"records":[{"fact":"F3","type":"lowercase_label","fields":{"name":"...","value":123,"unit":"...","date":"..."},"relations":[{"type":"works_at","target":"..."}]}]}

Rules:
- Invent the record types that fit what the findings are: a person, a dish, a case result, a software release, a branch office, a figure, a partnership ... Use a short lowercase label (letters, digits, underscores). Do NOT force a finding into a type that does not fit, and do NOT reuse a type for things of a different kind.
- fields are the attributes THE FINDING STATES, with the finding's own words and numbers: a name, a role, a value (a number), a unit, who counted it, a date, a place. A value or a name that is not in the finding is never written. Leave an unknown attribute out.
- Two things in one finding are two records (use the same fact id twice). A finding that is only context (no distinct thing) gets type "overview" with a field "topic".
- relations link a record to another thing the finding names (the role it holds, where it is, who it belongs to).
- A person's name is never a figure; a figure is never a person.`;

const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Keeps only the fields the finding itself states: numbers that are in its text, words that are in its text. */
function groundFields(fields, text) {
  const haystack = ` ${norm(text)} `;
  const figures = new Set((String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []).map((figure) => figure.replace(/,/g, '')));
  const out = {};
  for (const [key, value] of Object.entries(fields && typeof fields === 'object' ? fields : {}).slice(0, 20)) {
    if (!/^[a-zA-Z][\w]{0,30}$/.test(key)) continue;
    if (typeof value === 'number') { if (figures.has(String(value))) out[key] = value; continue; }
    if (typeof value !== 'string' || !value.trim()) continue;
    const words = norm(value).split(' ').filter((word) => word.length >= 3);
    if (!words.length || words.every((word) => haystack.includes(` ${word}`) || haystack.includes(word))) out[key] = clean(value, 300);
  }
  return out;
}

/**
 * Types the verified findings that the research agent did not type itself, with a model, into records of whatever kinds they are.
 * @returns { [factId]: [{ type, fields, relations }, ...] } (every thing the fact states; empty without a model: the cue rules then type the findings)
 */
async function extractTypes({ research, ask, batch = 30, maxBatches = 4, signal } = {}) {
  const facts = (research?.verifiedFacts || []).filter((fact) => !fact.entity?.type);
  if (!ask || !facts.length) return {};
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const typed = {};
  for (let start = 0, round = 0; start < facts.length && round < maxBatches; start += batch, round += 1) {
    signal?.throwIfAborted?.();
    const part = facts.slice(start, start + batch);
    let parsed = null;
    try {
      const raw = await ask(EXTRACT_SYSTEM, `ORGANISATION / SUBJECT: ${research.organization?.name || ''}\n\nFINDINGS:\n${part.map((fact) => `[${fact.id}] (${fact.section}) ${fact.claim}`).join('\n')}`);
      parsed = JSON.parse((String(raw).match(/\{[\s\S]*\}/) || ['{}'])[0]);
    } catch (error) { if (/abort|cancel/i.test(error?.message || '')) throw error; continue; }
    for (const item of Array.isArray(parsed?.records) ? parsed.records : []) {
      const fact = byId.get(String(item?.fact));
      const type = String(item?.type || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (!fact || !/^[a-z][a-z0-9_]{1,30}$/.test(type) || (typed[fact.id] || []).length >= 60) continue;
      const fields = groundFields(item.fields, `${fact.claim} ${fact.quote || ''}`);
      const relations = (Array.isArray(item.relations) ? item.relations : []).slice(0, 6).map((relation) => ({ type: clean(relation?.type, 40), target: clean(relation?.target, 120) })).filter((relation) => relation.type && relation.target && norm(`${fact.claim} ${fact.quote || ''}`).includes(norm(relation.target).split(' ')[0] || '\u0000'));
      if (type !== 'overview' && !Object.keys(fields).length) continue;
      // A fact can state several things ("two things in one finding are two records"): every one is kept, duplicates aside.
      const list = typed[fact.id] || (typed[fact.id] = []);
      if (!list.some((entry) => entry.type === type && JSON.stringify(entry.fields) === JSON.stringify(fields))) list.push({ type, fields, relations });
    }
  }
  return typed;
}

/** Everything the knowledge base states, as text: what a generated sentence's figures and names are checked against. */
const corpusOf = (kb) => (kb?.records || []).map((record) => `${record.summary} ${record.title} ${Object.values(record.fields).flat().join(' ')}`).join('\n');

/** A short, storable summary (no long texts) for the job record. */
const summarizeKnowledge = (kb) => kb && ({ organisation: kb.organisation, stats: kb.stats, conflicts: kb.conflicts.slice(0, 10), dropped: kb.dropped.slice(0, 10), records: kb.records.slice(0, 120).map(({ id, type, title, sources, official, confidence, asOf, status }) => ({ id, type, title: String(title).slice(0, 140), sources: sources.slice(0, 3), official, confidence, asOf, ...(status ? { status } : {}) })) });

module.exports = { subsumes, meaningOf, TYPES, extractTypes, groundFields, buildKnowledgeBase, validateKnowledgeBase, classify, parsePerson, parseMetric, corpusOf, summarizeKnowledge, stripHonorific, squash };
