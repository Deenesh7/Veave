/**
 * The content and design plan made BEFORE any component is written.
 *
 *   input   the knowledge base (typed, sourced records of whatever kinds the research found), the page, the owner's request, the researched
 *           pictures and what the page shows now;
 *   output  the sections the page should have, for each one which records it shows, its layout, its pictures and spacing, and what happens
 *           to each section the page already has (retain, update, replace, remove, reorder, split, merge) or what is added.
 *
 * Nothing here knows a kind of organisation, a section name or a layout per content kind. A model (when one is available) reads the groups of
 * records, the existing page and the list of layout capabilities and plans the page; its plan is then CHECKED by code (every record exists,
 * every picture exists, a record is shown once, a layout is one that can be built). Without a model (or when its answer is unusable) the same
 * plan is made from the SHAPE of each group of records (how many, how long, with numbers, dates, names or pictures: templateLayoutCatalog).
 *
 * A record is never invented to fill a layout, a section needs real records, and a section without a real picture is planned image-free.
 */
const catalog = require('./templateLayoutCatalog');
const logger = require('../../utils/logger');

const squash = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const words = (value) => (String(value || '').toLowerCase().match(/[a-z]{4,}/g) || []);
const humanize = (type) => String(type || 'other').replace(/_/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase());
const OPERATIONS = ['retain', 'update', 'replace', 'remove', 'reorder', 'split', 'merge', 'add'];
// Person-like by shape: a name together with another short attribute (a role, a place ...) or a portrait. A thing that only has a name (a place, a product) is not.
const dateLike = (value) => /^\s*(?:\d{4}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}[./-]\d{1,2}(?:[./-]\d{1,2})?)\s*$/.test(String(value));
const shortAttributes = (record) => Object.entries(record.fields).filter(([key, value]) => key !== 'name' && typeof value === 'string' && value.length >= 2 && value.length <= 80 && !dateLike(value)).length;
const isNumeric = (record) => record.fields.value !== undefined && Number.isFinite(Number(record.fields.value));
const hasName = (record) => Boolean(record.fields.name);
const isPersonLike = (record) => hasName(record) && !isNumeric(record) && (shortAttributes(record) >= 1 || record.image?.role === 'portrait');

/* ---------------------------------------------------------------- groups and their shape */

// The most records one planned section shows (a longer list continues in the evidence the writer is given; nothing is dropped silently).
const SECTION_RECORDS = Math.max(6, Number.parseInt(process.env.TEMPLATE_SECTION_MAX_RECORDS, 10) || 24);

/** Records grouped by the kind the research gave them (any kind), in the order the research found them. */
function groupsOf(kb) {
  const groups = new Map();
  for (const record of kb.records || []) {
    const group = groups.get(record.type) || { type: record.type, records: [] };
    group.records.push(record);
    groups.set(record.type, group);
  }
  return [...groups.values()];
}

const textOf = (record) => String(record.summary || '').length;
const dateOf = (record) => Boolean(/\b(?:1[5-9]|20)\d\d\b/.test(String(record.fields.year ?? record.fields.date ?? record.fields.filed ?? record.asOf ?? '')));

function shapeOf(records) {
  const n = records.length || 1;
  const share = (fn) => records.filter(fn).length / n;
  const attrs = records.reduce((sum, record) => sum + Object.values(record.fields).filter((value) => value !== '' && value !== null && value !== undefined).length, 0) / n;
  return { n: records.length, text: records.reduce((sum, record) => sum + textOf(record), 0) / n, numeric: share((record) => record.fields.value !== undefined && Number.isFinite(Number(record.fields.value))), dated: share(dateOf), named: share(hasName), person: share(isPersonLike), pictures: share((record) => Boolean(record.image)), attrs };
}

/* ---------------------------------------------------------------- pictures */

const isPersonPicture = (image) => /\b(portrait|headshot|profile photo)\b/i.test(`${image.alt || ''} ${image.caption || ''} ${image.note || ''}`) || ['faculty', 'people', 'team', 'staff', 'leadership'].includes(String(image.section || '').toLowerCase());
const imageText = (image) => `${image.alt || ''} ${image.caption || ''} ${image.note || ''} ${image.title || ''} ${image.nearHeading || ''} ${image.section || ''}`.toLowerCase();

/** How much a picture is about a piece of content: shared distinctive words (a name, a thing), counted once each. */
function overlap(imageWords, textWords) {
  let hits = 0;
  for (const word of new Set(textWords)) if (imageWords.has(word)) hits += 1;
  return hits;
}

/**
 * A picture goes where its own words say it belongs: to the record it names (a portrait to the person it names, a photograph to the thing
 * it shows), else to the group whose records share its words, else to the first prose section as a picture of the place. A picture of a
 * person that names no record is used nowhere. Each picture is used once.
 */
function assignImages(groups, images = []) {
  for (const group of groups) for (const record of group.records) delete record.image;
  const used = new Set();
  const pool = images.filter((image) => image && image.url && image.section !== 'logo').map((image) => ({ image, words: new Set(words(imageText(image))) }));
  const take = (entry, role) => { used.add(entry.image.url); return { url: entry.image.url, alt: String(entry.image.alt || entry.image.note || entry.image.caption || '').slice(0, 160), width: entry.image.width || 0, height: entry.image.height || 0, role, source: entry.image.sourcePage || entry.image.sourceHost || '' }; };
  // Pass 1, the strong evidence: a picture whose words name a record goes to that record (and so to its group).
  for (const group of groups) {
    group.images = [];
    for (const record of group.records) {
      const titleWords = words(record.title);
      if (!titleWords.length) continue;
      const need = Math.min(2, new Set(titleWords).size);
      const best = pool.filter((entry) => !used.has(entry.image.url)).map((entry) => ({ entry, hits: overlap(entry.words, titleWords) })).filter((item) => item.hits >= need).sort((a, b) => b.hits - a.hits)[0];
      if (best) { record.image = take(best.entry, isPersonPicture(best.entry.image) ? 'portrait' : 'record'); group.images.push(record.image); }
    }
  }
  // Pass 2, the weaker evidence: a group with no picture takes the unused pictures that share its words (never a picture of a person).
  for (const group of groups) {
    if (group.images.length) continue;
    const groupWords = words(`${group.type} ${group.records.map((record) => `${record.title} ${record.summary}`).join(' ')}`);
    const hits = pool.filter((entry) => !used.has(entry.image.url) && !isPersonPicture(entry.image)).map((entry) => ({ entry, score: overlap(entry.words, groupWords) })).filter((item) => item.score >= 2).sort((a, b) => b.score - a.score).slice(0, 5);
    for (const item of hits) group.images.push(take(item.entry, 'group'));
  }
  // What no section claimed: a picture of the place for the first section made of prose.
  const prose = groups.find((group) => !group.images.length && shapeOf(group.records).text >= 120);
  const ambient = pool.find((entry) => !used.has(entry.image.url) && !isPersonPicture(entry.image));
  if (prose && ambient) prose.images.push(take(ambient, 'place'));
}

/* ---------------------------------------------------------------- the plan */

/** A record as the page writer is shown it: the attributes it states, its sources, date, verification, relations and picture. */
function present(record) {
  const base = { id: record.id, type: record.type, title: record.title, summary: record.summary, sources: record.sources.slice(0, 2), confidence: record.confidence, verification: record.verification };
  if (record.asOf) base.asOf = record.asOf;
  if (record.publishedAt) base.publishedAt = record.publishedAt;
  if (record.lastVerified) base.lastVerified = String(record.lastVerified).slice(0, 10);
  if (record.status === 'conflict') { base.status = 'sources disagree'; base.values = (record.values || []).map((item) => ({ value: item.value, unit: item.unit || '', asOf: item.asOf || '', source: (item.sources || [])[0] || '' })); }
  if (record.relations?.length) base.relations = record.relations.slice(0, 4);
  const attributes = Object.fromEntries(Object.entries(record.fields).filter(([, value]) => value !== undefined && value !== '' && value !== null && !Array.isArray(value)));
  if (record.image) base.picture = record.image.url;
  return { ...base, attributes };
}

function finish(spec) {
  const layout = catalog.get(spec.layout) || catalog.get('editorial-list');
  spec.layout = catalog.get(spec.layout) ? spec.layout : 'editorial-list';
  Object.assign(spec, { component: layout.family, columns: layout.columns, spacing: layout.spacing, typography: layout.typography, responsive: `${Object.entries(layout.columns).map(([bp, n]) => `${bp}:${n}`).join(' ')}; one column below sm; no horizontal scroll from 375px` });
  spec.imageFree = !spec.images.length;
  return spec;
}

/** The plan made from the shape of each group of records. */
function planByShape({ groups, cap }) {
  // Without a model nothing decides which kinds of record this page has a use for, so every group is planned (a model plan selects by meaning).
  const chosen = groups.slice(0, cap);
  // Prose first (it introduces), then the other groups in the order the research found them.
  const ordered = [...chosen.filter((group) => shapeOf(group.records).text >= 120 && group.records.length <= 3), ...chosen.filter((group) => !(shapeOf(group.records).text >= 120 && group.records.length <= 3))];
  const specs = [];
  for (const group of ordered) {
    const records = group.records.slice(0, SECTION_RECORDS);
    specs.push({ title: humanize(group.type), purpose: '', types: [group.type], records, omittedRecords: Math.max(0, group.records.length - records.length), images: group.images || [] });
  }
  return { sections: specs, existing: [], omitted: groups.filter((group) => !chosen.includes(group)).map((group) => ({ types: [group.type], reason: 'not about this page' })) };
}

/** What happens to each section the page already has, from how much of its wording the research supports (nothing here knows what the section is). */
function decideExisting({ existing = [], corpusWords, replacing }) {
  return existing.map((section) => {
    const own = words(`${section.name} ${section.text || ''}`);
    const supported = own.length ? own.filter((word) => corpusWords.has(word)).length / own.length : 1;
    const operation = !replacing ? 'retain' : supported < 0.15 ? 'replace' : supported < 0.45 ? 'update' : 'retain';
    return { name: section.name, operation, reason: replacing ? `${Math.round(supported * 100)}% of its wording is supported by the research` : 'the request does not change existing content' };
  });
}

const PLAN_SYSTEM = `You are the content and design planner of a website builder. You receive what research found about a subject, as RECORDS grouped by kind, the sections the page has now, the owner's request, and the layouts that can be built. Plan the page.

Answer JSON only:
{"sections":[{"title":"...","purpose":"one line","recordIds":["K1","K2"],"layout":"a layout id from LAYOUTS","why":"one short reason"}],
 "existing":[{"name":"an existing section's name","operation":"retain|update|replace|remove|reorder|split|merge","reason":"..."}],
 "omitted":[{"recordIds":["K9"],"reason":"..."}]}

Rules:
- Decide from what the records MEAN. Each section shows records that belong together; a record is in at most one section. Do not make a section for a group the page has no use for, and do not force different kinds of records into one section.
- Choose each section's layout from LAYOUTS by what suits THOSE records: how many, how long, whether they carry numbers, dates, names or pictures, how they relate. Vary the layouts: neighbouring sections do not repeat one, and not everything is cards. Use "has picture" only as the records say.
- "existing": say what happens to EVERY section the page has now, by meaning and by what the owner asked: retain (still right), update (same place, new wording), replace (its content belongs to something else), remove (nothing fits and it would repeat), reorder, split, merge. Do not assume the request means adding a section or replacing everything: read its scope.
- Never invent a record or a section without records. Fewer sections are right when there is little to show.`;

function extractJson(text) { try { return JSON.parse((String(text || '').match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch { return null; } }

/** A model's plan, checked against the records, pictures and layouts that really exist. Returns null when nothing usable is left. */
function checkPlan(parsed, { groups, kb, existing, cap }) {
  if (!parsed || !Array.isArray(parsed.sections)) return null;
  const byId = new Map((kb.records || []).map((record) => [record.id, record]));
  const taken = new Set();
  const specs = [];
  for (const raw of parsed.sections.slice(0, cap)) {
    const records = (Array.isArray(raw.recordIds) ? raw.recordIds : []).map((id) => byId.get(String(id))).filter((record) => record && !taken.has(record.id)).slice(0, SECTION_RECORDS);
    if (!records.length) continue;
    records.forEach((record) => taken.add(record.id));
    const images = records.filter((record) => record.image).map((record) => record.image);
    const groupImages = groups.filter((group) => records.some((record) => record.type === group.type)).flatMap((group) => group.images || []).filter((image) => !images.some((item) => item.url === image.url));
    const layout = catalog.get(String(raw.layout || '')) ? String(raw.layout) : null;
    specs.push({ title: String(raw.title || '').trim().slice(0, 100) || humanize(records[0].type), purpose: String(raw.purpose || '').trim().slice(0, 200), why: String(raw.why || '').trim().slice(0, 200), types: [...new Set(records.map((record) => record.type))], records, omittedRecords: 0, images: [...images, ...groupImages].slice(0, 6), layout });
  }
  if (!specs.length) return null;
  const known = new Set(existing.map((section) => squash(section.name)));
  const decisions = (Array.isArray(parsed.existing) ? parsed.existing : []).map((item) => ({ name: String(item?.name || '').trim().slice(0, 100), operation: OPERATIONS.includes(String(item?.operation)) ? String(item.operation) : '', reason: String(item?.reason || '').trim().slice(0, 200) })).filter((item) => item.operation && (known.has(squash(item.name)) || !existing.length));
  const omitted = (Array.isArray(parsed.omitted) ? parsed.omitted : []).map((item) => ({ types: [...new Set((Array.isArray(item?.recordIds) ? item.recordIds : []).map((id) => byId.get(String(id))?.type).filter(Boolean))], reason: String(item?.reason || '').slice(0, 200) })).filter((item) => item.types.length);
  return { sections: specs, existing: decisions, omitted };
}

function defaultAsk() {
  const openrouter = require('../ai/openrouterService');
  return async (system, user, { signal } = {}) => String((await openrouter.generateCompletion([{ role: 'system', content: system }, { role: 'user', content: user }], { temperature: 0, max_tokens: 3500, response_format: false, reasoning: { effort: 'low', exclude: true }, timeout: 90000, signal }))?.content || '');
}

/**
 * @param input { kb, page, instruction, images, existing: [{ name, text }], intent, ask?(system, user), signal }
 * @returns { sections: [spec], dropped: [{ category, reason }], existing: [{ name, operation, reason }], source: 'model'|'shape' }
 */
async function planArchitecture({ kb, page = {}, instruction = '', images = [], existing = [], intent = null, ask = undefined, signal, cap = Number.parseInt(process.env.TEMPLATE_PLAN_MAX_SECTIONS, 10) || 10 } = {}) {
  if (!kb?.records?.length) return { sections: [], dropped: [], existing: [], source: 'none' };
  const groups = groupsOf(kb);
  assignImages(groups, images);
  const replacing = Boolean(intent?.replaces_existing_content);
  const corpusWords = new Set(words((kb.records || []).map((record) => `${record.title} ${record.summary} ${Object.values(record.fields).join(' ')}`).join(' ')));
  let plan = null;
  let source = 'shape';
  const model = ask === undefined ? (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key' && String(process.env.TEMPLATE_DESIGN_PLANNER || 'auto').toLowerCase() !== 'shape' ? defaultAsk() : null) : ask;
  if (model) {
    try {
      const summary = groups.map((group) => `KIND "${group.type}" (${group.records.length}): ${group.records.slice(0, 14).map((record) => `${record.id} ${JSON.stringify({ title: record.title, ...Object.fromEntries(Object.entries(record.fields).filter(([, value]) => value !== '' && typeof value !== 'object').slice(0, 5)), ...(record.image ? { picture: true } : {}), ...(record.status === 'conflict' ? { sourcesDisagree: true } : {}) })}`).join('\n   ')}`).join('\n');
      const user = `PAGE: ${page.name || ''} ${page.route ? `(${page.route})` : ''}${page.description || page.purpose ? ` - ${page.description || page.purpose}` : ''}\nOWNER REQUEST: ${String(instruction).slice(0, 700)}${intent ? `\nREAD AS: ${intent.intent}, scope ${intent.scope}${replacing ? ', the existing content is to be REPLACED by this subject\'s' : ''}` : ''}\n\nSECTIONS THE PAGE HAS NOW:\n${existing.map((section) => `- ${section.name}: ${String(section.text || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') || '(none known)'}\n\nRECORDS:\n${summary}\n\nLAYOUTS:\n${catalog.describeAll()}`;
      const answer = await model(PLAN_SYSTEM, user, { signal });
      plan = checkPlan(extractJson(answer), { groups, kb, existing, cap });
      if (plan) source = 'model';
      else logger.warn(`The design planner's answer was not a usable plan (${String(answer || '').length} characters${/\{/.test(String(answer)) ? '' : ', no JSON'}); the plan is made from the shape of the records.`);
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`The design planner could not be used (${error.message}); the plan is made from the shape of the records.`);
    }
  }
  if (!plan) plan = planByShape({ groups, cap });
  // Layouts the model did not choose are chosen by shape, with the neighbours avoided; then every spec is completed.
  const used = [];
  // The shape of a section, with the pictures it really has (its records' own and its group's).
  const featuresOf = (spec) => { const shape = shapeOf(spec.records); return { ...shape, pictures: spec.images.length ? Math.max(shape.pictures, Math.min(1, spec.images.length / Math.max(1, spec.records.length))) : 0 }; };
  for (const spec of plan.sections) {
    if (!spec.layout) spec.layout = catalog.bestFor(featuresOf(spec), { avoid: used.slice(-2) });
    // A layout that is made of pictures is not used when the section has none.
    if (['image-gallery', 'image-led-split', 'portrait-grid', 'editorial-split', 'prose-split'].includes(spec.layout) && !spec.images.length) spec.layout = catalog.bestFor(featuresOf(spec), { avoid: used.slice(-2) });
    if (used[used.length - 1] === spec.layout && !spec.why) spec.layout = catalog.bestFor(featuresOf(spec), { avoid: [spec.layout, ...used.slice(-2)] });
    finish(spec);
    used.push(spec.layout);
  }
  const decisions = plan.existing.length ? plan.existing : decideExisting({ existing, corpusWords, replacing });
  return { sections: plan.sections, dropped: (plan.omitted || []).flatMap((item) => item.types.map((type) => ({ category: type, reason: item.reason || 'not used on this page' }))), existing: decisions, source };
}

/** The plan as text for the page writer (and the reviewer): these sections, in this order, with these records, and what to do with the existing ones. */
function architectureBlock(plan, { organisation = '' } = {}) {
  if (!plan?.sections?.length) return '';
  const lines = [`CONTENT ARCHITECTURE for this page${organisation ? ` of ${organisation}` : ''} (planned from the verified research records${plan.source === 'model' ? ' and the page as it is' : ''}; build the page's sections from it, in this order):`];
  if (plan.existing?.length) {
    lines.push('\nTHE SECTIONS THE PAGE HAS NOW, and what happens to each (decide in this way; keep the design, layout components and theme):');
    for (const item of plan.existing) lines.push(`- "${item.name}": ${item.operation.toUpperCase()}${item.reason ? ` - ${item.reason}` : ''}`);
  }
  plan.sections.forEach((spec, index) => {
    lines.push(`\nSECTION ${index + 1}: ${spec.title}${spec.purpose ? ` — ${spec.purpose}` : ''}`);
    lines.push(`- layout: ${spec.layout} (put data-layout="${spec.layout}" on the section's root element). ${catalog.recipeOf(spec.layout)}`);
    lines.push(`- columns ${Object.entries(spec.columns).map(([bp, n]) => `${bp}:${n}`).join(' ')}; spacing ${spec.spacing}; type: ${spec.typography}`);
    lines.push(spec.imageFree ? '- pictures: none are available for this section: build its image-free layout. Do NOT draw an image frame, a placeholder or a stock picture.' : `- pictures (use exactly these, each once, where it fits this section; keep their aspect ratio, crop with object-cover and a sensible object-position, never distort): ${spec.images.map((image) => `${image.url} [${image.role}${image.width && image.height ? `, ${image.width}x${image.height}` : ''}] alt="${image.alt}"`).join('; ')}`);
    lines.push(`- records (${spec.records.length}${spec.omittedRecords ? `, ${spec.omittedRecords} more exist but are not shown` : ''}; show EVERY one, exactly as given, and no others):`);
    for (const record of spec.records) lines.push(`  * ${JSON.stringify(present(record))}`);
  });
  if (plan.dropped.length) lines.push(`\nNOT USED ON THIS PAGE (do not add them, do not write a short stand-in): ${plan.dropped.map((item) => `${item.category}${item.reason ? ` (${item.reason})` : ''}`).join('; ')}.`);
  lines.push(`\nARCHITECTURE RULES:
1. Build the sections above in this order, each with its layout. Do not add a section that is not listed, and do not turn every record into the same kind of card: each kind of record is shown the way its own attributes suggest.
2. Show every record exactly once, with its attributes word for word (names, roles, figures with their unit, dates, titles). Never merge records, never move a record into another section, never turn a name into a figure or a figure into a name.
3. A record shows its source: a small "Source" link to the first URL (opens in a new tab, rel="noopener noreferrer") and its date when it has one. A record whose status is "sources disagree" shows each value with its source and date.
4. The number of entries is the number of records. Add NO entry that is not a record: no placeholder, no sample, no "details will be confirmed", no "coming soon".
5. Text of a section (introductions, transitions) uses only the facts of the records of that section; it adds no number, name, date or claim.
6. ${catalog.DESIGN_BRIEF}`);
  return lines.join('\n');
}

module.exports = { planArchitecture, planByShape, checkPlan, architectureBlock, assignImages, groupsOf, shapeOf, decideExisting, present, OPERATIONS };
