/**
 * The two AI steps of the PDF-to-website workflow, on the same OpenRouter service and model setting as the rest of Veave:
 *   analyse(index, ...) -> what the document is, who it is for, what it contains and what is missing (nothing is invented);
 *   plan(index, analysis, ...) -> the website plan (pages, sections, the content and pictures of each section, the design).
 * Both only ever refer to the content by id. The plan is checked by planValidator afterwards; anything the AI invents is removed there.
 * `deps.ask({ system, user, maxTokens })` replaces the model call (used by the tests).
 */
const BaseLLMProvider = require('../llm/baseProvider');
const contentIndex = require('./contentIndex');
const validator = require('./planValidator');
const logger = require('../../utils/logger');

const MODEL = 'Veave AI';
const TIMEOUT = Number.parseInt(process.env.DOCPROJECT_AI_TIMEOUT_MS, 10) || 300000;

class DocumentAIError extends Error {
  constructor(message, code = 'AI_FAILED') { super(message); this.name = 'DocumentAIError'; this.code = code; this.statusCode = 502; }
}

async function ask({ system, user, maxTokens = 12000, signal }, deps = {}) {
  if (deps.ask) return deps.ask({ system, user, maxTokens, signal });
  const openrouter = require('../ai/openrouterService');
  if (!process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY === 'your_openrouter_api_key') throw new DocumentAIError('The AI service is not configured.', 'AI_NOT_CONFIGURED');
  const completion = await openrouter.generateCompletion([{ role: 'system', content: system }, { role: 'user', content: user }], { model: MODEL, temperature: 0.2, max_tokens: maxTokens, timeout: TIMEOUT, reasoning: { effort: 'low', exclude: true }, signal });
  return completion?.content || '';
}

/** One model call that must return a JSON object; one retry with a reminder when the answer is not valid JSON. */
async function askJson(args, deps = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let raw;
    try {
      raw = await ask({ ...args, user: attempt === 1 ? args.user : `${args.user}\n\nYour previous answer was not valid JSON (it may have been cut off). Answer again with ONE complete, compact JSON object and nothing else.` }, deps);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      lastError = error;
      logger.warn(`Document AI call failed (attempt ${attempt}): ${error.message}`);
      continue;
    }
    const data = typeof raw === 'object' && raw ? raw : BaseLLMProvider.safeParseJson(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    lastError = new DocumentAIError('The AI answer could not be read.', 'AI_BAD_RESPONSE');
  }
  if (lastError instanceof DocumentAIError) throw lastError;
  throw new DocumentAIError(`The AI request failed: ${String(lastError?.message || 'unknown error').slice(0, 160)}`, 'AI_FAILED');
}

const IDS = 'Items are referred to ONLY by their ids exactly as shown (for example d1.p3-5). A run of neighbouring items on one page can be written "d1.p3-2~d1.p3-9"; all content of one page as "page:d1.p3".';

const ANALYSIS_SYSTEM = [
  'You are a senior website strategist. You are given the extracted content of one or more documents (PDF text with ids, and the pictures found in them).',
  'Understand the documents so a website can be built from them. Answer with ONE JSON object only.',
  'Strict rules: use only what the documents say. Never invent names, statistics, contact details, accreditations, awards or history. Separate three things: facts explicitly in the documents ("explicit"), your suggestions ("recommendations") and what is missing ("missing").',
  IDS,
  'JSON shape: {"documentPurpose":string,"organisation":{"name":string,"type":string,"tagline":string,"evidence":[id]},"websiteObjective":string,"audience":string,"category":string,',
  '"categories":[{"name":string,"summary":string,"itemIds":[id]}],"services":[string],"departments":[string],',
  '"contact":{"emails":[string],"phones":[string],"addresses":[string],"websites":[string],"evidence":[id]},',
  '"branding":{"colours":[string],"tone":string,"logoCandidates":[imageId]},',
  '"images":[{"imageId":string,"subject":string,"suggestedUse":string}],',
  '"suggestedStructure":[{"page":string,"reason":string}],"explicit":[string],"recommendations":[string],"missing":[string]}',
  'Contact details must be copied exactly from the documents; leave a list empty when the documents have none. Picture ids are the ones in the IMAGES list; judge a picture only from its caption, the text near it and what it looks like if that is given.'
].join('\n');

const PLAN_SYSTEM = [
  'You are a senior web designer and information architect. Using the extracted document content, the analysis and the owner\'s instructions, write the plan of a complete, professional, multi-page website.',
  'Answer with ONE JSON object only. The pages are decided by the content of THIS document (examples: Home, About, Departments, Courses, Facilities, Gallery, Events, Contact); do not add pages the document gives nothing for and do not squeeze a long document into a landing page. A long document needs many pages and many sections.',
  'Every section lists the content it shows by id (sourceItemIds) and the pictures it uses (imageIds). Use the pictures of the documents only: never invent a picture and never reuse a picture without reason. Place a picture where it belongs (logo -> header via design.logoImageId; buildings -> about or infrastructure; people -> their own page; laboratories -> facilities; events -> gallery). Pictures flagged UNSUITABLE or DUPLICATE are not used.',
  'Every important piece of content must be placed on some page. Keep the document\'s order and logic inside a section. Do not repeat the same content on several pages.',
  'Facts: never invent names, numbers, statistics, dates, contact details or certifications. "aiSuggestions" may only hold short wording the website needs and the document does not give (a headline, a button label, an intro line) and must not contain any fact that is not in the documents. List what the documents do not provide in "missing" (per section) and "missingInformation" (overall).',
  IDS,
  'JSON shape: {"overview":{"name":string,"tagline":string,"organisation":string,"purpose":string,"audience":string,"category":string,"designDirection":string},',
  '"pages":[{"id":string,"title":string,"slug":string,"navLabel":string,"showInNav":boolean,"objective":string,"callsToAction":[string],',
  '"sections":[{"id":string,"heading":string,"type":"hero|intro|text|cards|list|table|stats|timeline|gallery|team|faq|features|split|banner|cta|contact|links|other","purpose":string,"sourceItemIds":[id],"imageIds":[imageId],"imagePlacement":"left|right|top|background|gallery|inline|none","imageNote":string,"contentNote":string,"aiSuggestions":[string],"interactive":[string],"cta":{"label":string,"target":string}|null,"missing":[string]}]}],',
  '"design":{"palette":{"primary":"#hex","secondary":"#hex","accent":"#hex","background":"#hex","text":"#hex"},"typography":{"heading":string,"body":string,"notes":string},"layout":string,"header":string,"footer":string,"sections":string,"cards":string,"imageTreatment":string,"responsive":string,"logoImageId":imageId|null},',
  '"missingInformation":[string],"recommendations":[string],"omitted":[{"itemId":id,"reason":string}]}',
  'MENU: the website\'s main menu is short. "navLabel" is the menu label: ONE or TWO short words (for example "Research", "Student Life", "Admissions"), never the full page title. Show at most 6 pages in the main menu (showInNav true); the Contact page (if there is one) is always in the main menu; secondary pages get showInNav false (they are still reachable from the footer and from links on other pages).',
  'The first page is the home page with slug "home". slugs are short lowercase words. Use colours taken from the logo or the document\'s own branding when they are known; otherwise choose a palette that suits the organisation and say so in design.layout.'
].join('\n');

const REPAIR_SYSTEM = [
  'You complete a website plan. Some content of the documents is not placed on any page yet. For each listed item, either put it in the best existing section (by section id) or in a new section on an existing page, or leave it out with a short reason (only for repeated, meaningless or purely administrative text).',
  'Answer with ONE JSON object only: {"assignments":[{"itemId":id,"sectionId":string}],"newSections":[{"pageId":string,"heading":string,"type":string,"itemIds":[id]}],"omitted":[{"itemId":id,"reason":string}]}.',
  'Every listed item must appear exactly once.'
].join('\n');

/** The colours the owner picked on the first screen, in the shape of the plan's palette. */
function ownerPalette(design) {
  const t = design?.customTokens;
  if (!t || typeof t !== 'object' || !t.primary) return null;
  const out = { primary: t.primary, secondary: t.secondary, accent: t.accent, background: t.background || t.bg, surface: t.card || t.cardBg, text: t.text || t.foreground };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)));
}

const IMAGE_SYSTEM = [
  'You place pictures on a website plan. Some pictures of the owner\'s documents are not on any page yet. For each listed picture choose the existing section it belongs in (judge by its caption, what it looks like and the heading it sat under in the document), so that every picture the owner supplied is shown.',
  'Answer with ONE JSON object only: {"assignments":[{"imageId":id,"sectionId":string}]}. Use "gallery" as sectionId when a picture fits no section (it is then shown in a gallery page). Every listed picture must appear exactly once.'
].join('\n');

const compact = (value, max = 24000) => { const json = JSON.stringify(value); return json.length > max ? `${json.slice(0, max)}…` : json; };

/** Expands "a~b" runs and "page:dN.pM" tokens into item ids. */
function expandIds(ids, index) {
  const out = [];
  const order = index.order;
  const position = new Map(order.map((id, i) => [id, i]));
  for (const raw of Array.isArray(ids) ? ids : []) {
    const token = String(raw || '').trim();
    if (token.startsWith('page:')) {
      const match = /^page:d(\d+)\.p(\d+)$/.exec(token);
      if (!match) continue;
      for (const page of index.pages) if (page.doc === Number(match[1]) && page.number === Number(match[2])) for (const id of page.itemIds) if (index.items.get(id)?.covered) out.push(id);
    } else if (token.includes('~')) {
      const [from, to] = token.split('~');
      if (position.has(from) && position.has(to) && position.get(from) <= position.get(to)) for (const id of order.slice(position.get(from), position.get(to) + 1)) if (index.items.get(id)?.covered) out.push(id);
    } else out.push(token);
  }
  return out;
}

function expandPlan(plan, index) {
  const copy = JSON.parse(JSON.stringify(plan || {}));
  for (const page of copy.pages || []) for (const section of page.sections || []) section.sourceItemIds = expandIds(section.sourceItemIds, index);
  copy.omitted = (copy.omitted || []).flatMap((entry) => expandIds([entry?.itemId], index).map((itemId) => ({ itemId, reason: entry?.reason })));
  return copy;
}

async function analyse({ index, instructions = '', deps = {}, signal }) {
  const raw = await askJson({
    system: ANALYSIS_SYSTEM,
    user: `${contentIndex.digest(index)}\n\n${instructions ? `OWNER'S INSTRUCTIONS:\n${instructions}\n` : ''}Write the analysis JSON.`,
    maxTokens: 9000, signal
  }, deps);
  const corpus = validator.sourceCorpus(index);
  const dropped = [];
  const keepFact = (value) => {
    const bad = validator.unsupportedFacts(value, corpus);
    if (bad.length || (String(value).includes('@') && !corpus.lower.includes(String(value).toLowerCase()))) { dropped.push(String(value).slice(0, 80)); return false; }
    return true;
  };
  const strings = (value, max = 30) => (Array.isArray(value) ? value.map((entry) => contentIndex.oneLine(entry, 400)).filter(Boolean).slice(0, max) : []);
  const ids = (value) => expandIds(value, index).filter((id) => index.items.has(id));
  const imageIds = (value) => (Array.isArray(value) ? value.map(String).filter((id) => index.images.has(id)) : []);
  const analysis = {
    documentPurpose: contentIndex.oneLine(raw.documentPurpose, 800), websiteObjective: contentIndex.oneLine(raw.websiteObjective, 800), audience: contentIndex.oneLine(raw.audience, 500), category: contentIndex.oneLine(raw.category, 100),
    organisation: { name: contentIndex.oneLine(raw.organisation?.name, 160), type: contentIndex.oneLine(raw.organisation?.type, 100), tagline: contentIndex.oneLine(raw.organisation?.tagline, 200), evidence: ids(raw.organisation?.evidence).slice(0, 12) },
    categories: (Array.isArray(raw.categories) ? raw.categories : []).slice(0, 30).map((entry) => ({ name: contentIndex.oneLine(entry?.name, 120), summary: contentIndex.oneLine(entry?.summary, 400), itemIds: ids(entry?.itemIds).slice(0, 60) })).filter((entry) => entry.name),
    services: strings(raw.services), departments: strings(raw.departments),
    contact: { emails: strings(raw.contact?.emails, 10).filter(keepFact), phones: strings(raw.contact?.phones, 10).filter(keepFact), addresses: strings(raw.contact?.addresses, 6), websites: strings(raw.contact?.websites, 10).filter(keepFact), evidence: ids(raw.contact?.evidence).slice(0, 12) },
    branding: { colours: strings(raw.branding?.colours, 8).filter((c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c)), tone: contentIndex.oneLine(raw.branding?.tone, 200), logoCandidates: imageIds(raw.branding?.logoCandidates).slice(0, 4) },
    images: (Array.isArray(raw.images) ? raw.images : []).slice(0, 200).map((entry) => ({ imageId: String(entry?.imageId || ''), subject: contentIndex.oneLine(entry?.subject, 200), suggestedUse: contentIndex.oneLine(entry?.suggestedUse, 200) })).filter((entry) => index.images.has(entry.imageId)),
    suggestedStructure: (Array.isArray(raw.suggestedStructure) ? raw.suggestedStructure : []).slice(0, 30).map((entry) => ({ page: contentIndex.oneLine(entry?.page, 100), reason: contentIndex.oneLine(entry?.reason, 300) })).filter((entry) => entry.page),
    explicit: strings(raw.explicit, 40), recommendations: strings(raw.recommendations, 30), missing: strings(raw.missing, 40), removedUnsupported: dropped
  };
  if (!analysis.organisation.name && !analysis.documentPurpose) throw new DocumentAIError('The documents did not give the AI enough to understand them.', 'ANALYSIS_EMPTY');
  return analysis;
}

/** Content that is still not on any page is asked about in rounds until it is placed or left out on purpose. */
async function completeCoverage({ rawPlan, index, deps, signal, rounds = 3 }) {
  let current = rawPlan;
  for (let round = 0; round < rounds; round += 1) {
    const checked = validator.validate(current, index);
    const open = checked.coverage.unmapped;
    if (!open.length) break;
    const batch = open.slice(0, 160);
    const outline = (current.pages || []).map((page) => ({ pageId: page.id, title: page.title, sections: (page.sections || []).map((section) => ({ sectionId: section.id, heading: section.heading, type: section.type })) }));
    const answer = await askJson({
      system: REPAIR_SYSTEM,
      user: `PLAN OUTLINE:\n${compact(outline, 12000)}\n\nCONTENT NOT PLACED YET:\n${batch.map((id) => `${id} [${index.items.get(id).type}] ${index.items.get(id).text.slice(0, 260)}`).join('\n')}\n\nAnswer the JSON.`,
      maxTokens: 6000, signal
    }, deps).catch((error) => { if (error?.name === 'AbortError') throw error; logger.warn(`Coverage completion failed: ${error.message}`); return null; });
    if (!answer) break;
    const next = JSON.parse(JSON.stringify(current));
    const sections = new Map();
    const pageMap = new Map();
    for (const page of next.pages || []) { pageMap.set(page.id, page); for (const section of page.sections || []) sections.set(section.id, section); }
    const open2 = new Set(batch);
    for (const entry of Array.isArray(answer.assignments) ? answer.assignments : []) {
      const section = sections.get(String(entry?.sectionId || ''));
      if (section && open2.has(entry?.itemId)) { section.sourceItemIds = [...(section.sourceItemIds || []), entry.itemId]; open2.delete(entry.itemId); }
    }
    for (const entry of Array.isArray(answer.newSections) ? answer.newSections : []) {
      const page = pageMap.get(String(entry?.pageId || ''));
      const itemIds = expandIds(entry?.itemIds, index).filter((id) => open2.has(id));
      if (page && itemIds.length) { page.sections = [...(page.sections || []), { id: `${page.id}-added-${(page.sections || []).length + 1}`, heading: entry.heading, type: entry.type, sourceItemIds: itemIds, imageIds: [] }]; itemIds.forEach((id) => open2.delete(id)); }
    }
    next.omitted = [...(next.omitted || [])];
    for (const entry of Array.isArray(answer.omitted) ? answer.omitted : []) if (open2.has(entry?.itemId)) { next.omitted.push({ itemId: entry.itemId, reason: entry.reason }); open2.delete(entry.itemId); }
    current = next;
  }
  return current;
}

/** Every usable picture of the documents gets a place: the model assigns the loose ones to sections, and any left go to a gallery page. */
async function completeImages({ rawPlan, index, deps, signal }) {
  const checked = validator.validate(rawPlan, index);
  const open = checked.plan.unplacedImages.filter((entry) => entry.reason === 'Not placed by the plan.').map((entry) => entry.imageId);
  if (!open.length) return rawPlan;
  const next = JSON.parse(JSON.stringify(rawPlan));
  const sections = new Map();
  for (const page of next.pages || []) for (const section of page.sections || []) sections.set(section.id, section);
  const outline = (next.pages || []).map((page) => ({ page: page.title, sections: (page.sections || []).map((section) => ({ sectionId: section.id, heading: section.heading, type: section.type })) }));
  const lines = open.map((id) => { const image = index.images.get(id); return `${id} (page ${image.pages[0] ?? '?'}, ${image.width}x${image.height})${image.caption ? ` caption "${image.caption}"` : ''}${image.under ? ` under "${image.under}"` : ''}${image.description || image.alt ? ` looks like: ${image.description || image.alt}` : ''}`; });
  const answer = await askJson({ system: IMAGE_SYSTEM, user: `PLAN OUTLINE:\n${compact(outline, 10000)}\n\nPICTURES NOT PLACED:\n${lines.join('\n')}\n\nAnswer the JSON.`, maxTokens: 4000, signal }, deps).catch((error) => { if (error?.name === 'AbortError') throw error; logger.warn(`Picture placement failed: ${error.message}`); return null; });
  const left = new Set(open);
  for (const entry of Array.isArray(answer?.assignments) ? answer.assignments : []) {
    const section = sections.get(String(entry?.sectionId || ''));
    if (section && left.has(entry?.imageId)) { section.imageIds = [...(section.imageIds || []), entry.imageId]; if (!section.imagePlacement || section.imagePlacement === 'none') section.imagePlacement = 'right'; left.delete(entry.imageId); }
  }
  if (left.size) {
    const taken = new Set((next.pages || []).map((page) => String(page.slug || '')));
    const slug = taken.has('gallery') ? 'pictures' : 'gallery';
    next.pages = [...(next.pages || []), { id: slug, title: 'Gallery', slug, navLabel: 'Gallery', showInNav: true, objective: 'The pictures of the owner\'s documents.', sections: [{ id: `${slug}-pictures`, heading: 'Gallery', type: 'gallery', purpose: 'Show the pictures that came with the documents.', sourceItemIds: [], imageIds: [...left], imagePlacement: 'gallery' }] }];
  }
  return next;
}

/**
 * @param {{ index, analysis, instructions, design, previous, feedback, deps, signal }} args
 * @returns {{ plan, issues, coverage, approvable }}
 */
async function plan({ index, analysis, instructions = '', design = {}, previous = null, feedback = '', deps = {}, signal }) {
  const brief = [
    `DOCUMENT CONTENT:\n${contentIndex.digest(index)}`,
    `ANALYSIS (what the documents are):\n${compact(analysis, 14000)}`,
    instructions ? `OWNER'S INSTRUCTIONS (follow them):\n${instructions}` : '',
    ownerPalette(design) ? `THE OWNER CHOSE THIS COLOUR THEME (${design.customTokens.name || 'custom'}); use exactly these colours as design.palette: ${compact(ownerPalette(design), 600)}` : (design?.designSystem ? `DESIGN SYSTEM CHOSEN BY THE OWNER: ${design.designSystem}` : ''),
    previous ? `THE CURRENT PLAN (revise it, keep what the owner did not ask to change):\n${compact(previous, 40000)}` : '',
    feedback ? `WHAT THE OWNER WANTS CHANGED:\n${feedback}` : ''
  ].filter(Boolean).join('\n\n');
  const raw = await askJson({ system: PLAN_SYSTEM, user: `${brief}\n\nWrite the website plan JSON.`, maxTokens: 16000, signal }, deps);
  // The owner's colour choice is final for a new plan (a revised plan keeps the palette the owner already has).
  const chosen = !previous ? ownerPalette(design) : null;
  if (chosen) raw.design = { ...(raw.design || {}), palette: chosen };
  const expanded = expandPlan(raw, index);
  const completed = await completeCoverage({ rawPlan: expanded, index, deps, signal });
  return validator.validate(await completeImages({ rawPlan: completed, index, deps, signal }), index);
}

module.exports = { analyse, plan, expandIds, expandPlan, completeCoverage, completeImages, DocumentAIError, MODEL };
