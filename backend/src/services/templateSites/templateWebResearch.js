/**
 * "Search online for the programmes this college offers, with their fees": an instruction that needs facts only the web has.
 * Without this the AI could only write "set by the college each year" (it must never invent a figure), and a reviewer rightly
 * refused that as not what was asked.
 *
 * One model call with the provider's web search switched on (OpenRouter's web plugin: the same key, nothing to scrape, and it works from
 * a server that search engines block). The answer is structured facts with the address each one came from. The facts go into the prompt
 * as material to use; a missing figure stays missing (the page says to ask the admissions office), it is never guessed.
 * Research never fails a job: when it cannot run the AI is told so and writes only what it can stand behind.
 */
const crypto = require('node:crypto');
const logger = require('../../utils/logger');
const researchPolicy = require('../ai/research/researchPolicy');

const enabled = (deps = {}) => (deps.webResearch !== undefined ? Boolean(deps.webResearch) : String(process.env.WEB_RESEARCH || 'on').toLowerCase() !== 'off');

const SYSTEM = `You research facts on the web for the owner of a website, then report them.

Search the web for what the owner's request needs (for example the programmes a college offers, with their duration and fees). Report ONLY what the pages you found state.
FIRST decide which organisation the request is about. The owner may misspell its name ("Riversde" for "Riverside") and the website name may be an abbreviation ("SMC"): use the BRAND ON THE WEBSITE ITSELF and the name in the request to find the exact organisation, with its city or country. Several organisations share an abbreviation (there are many colleges called SMC): never mix them up, never report another organisation's facts, and say which organisation you researched.

Answer JSON only:
{"organisation":"the exact full name of the organisation researched","official_website":"its own website address","topic":"what was researched","items":[{"name":"the thing (a programme, a service, a product ...)","facts":{"duration":"as stated","fee":"as stated, with the currency and the period (per year, total)","level":"...","anything else the request asks for":"..."},"source":"the address of the page that states it"}],"notes":"one short sentence: what could not be found"}

Rules:
- A fact is a value the page states. If a page does not state a figure, leave that key out. Never estimate, round or invent a figure, a year, a name or a rule.
- Prefer the organisation's own website, then official or well known reference pages. Skip social media and videos.
- Keep each value short and exactly as the page states it (keep the currency symbol and the unit).
- Every item must belong to the organisation above. If you cannot tell which organisation is meant, or the pages are about another one, return {"organisation":"","items":[],"notes":"which organisations could be meant"}.
- At most 40 items, the most relevant first. If nothing reliable was found, return {"topic":"...","items":[],"notes":"why"}.`;

const ownerPart = (instruction) => String(instruction || '').split(/\n\n(?:SECTION(?: \d+)? CONTENT|PAGE CONTEXT|\(The owner|\(A previous try|This applies to the text)/)[0].replace(/^In section \d+ \("[^"]*"\)(?:(?:, | and )section \d+ \("[^"]*"\))*: /, '').trim();

function parseJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw.startsWith('{') ? raw : (raw.match(/\{[\s\S]*\}/) || [''])[0]); } catch { return null; }
}

function defaultAsk() {
  const openrouter = require('../ai/openrouterService');
  const model = process.env.WEB_RESEARCH_MODEL || undefined;
  return async (messages, { signal } = {}) => {
    const result = await openrouter.generateCompletion(messages, {
      task: 'research', ...(model ? { model } : {}), temperature: 0, max_tokens: 4000, response_format: false, reasoning: { effort: 'minimal', exclude: true },
      plugins: [{ id: 'web', max_results: Number.parseInt(process.env.WEB_RESEARCH_RESULTS, 10) || 6 }],
      timeout: Number.parseInt(process.env.WEB_RESEARCH_TIMEOUT_MS, 10) || 120000, signal
    });
    return { content: String(result?.content || ''), annotations: result?.annotations || [], usage: result?.usage || null };
  };
}

const cache = new Map();
const CACHE_MS = 30 * 60 * 1000;

const GENERIC = new Set(['college', 'colleges', 'medical', 'university', 'institute', 'school', 'hospital', 'academy', 'website', 'page', 'the', 'and', 'for', 'of', 'with', 'from', 'online', 'search', 'find', 'programs', 'programmes', 'program', 'programme', 'fees', 'list', 'each', 'show', 'cards', 'card', 'offered', 'details', 'change', 'section', 'listing', 'below', 'above', 'photograph', 'put', 'all', 'this', 'that', 'their', 'sciences', 'science', 'education', 'health', 'campus']);
const words = (value) => (String(value || '').toLowerCase().match(/[a-z]{4,}/g) || []).filter((word) => !GENERIC.has(word));
/** Does the organisation the research reports share a distinctive name word with what the owner wrote (a misspelling of it counts)? */
function samesOrganisation(organisation, given) {
  const found = words(organisation);
  if (!found.length) return false;
  const wanted = new Set(words(given));
  const { distance } = require('../ai/intentUnderstandingService');
  // A misspelling ("Riversde" for "Riverside") is corrected by the research, so a close word counts: same first letter, within half its length.
  const nameShared = found.some((word) => [...wanted].some((other) => other === word || (Math.min(word.length, other.length) >= 6 && word[0] === other[0] && distance(word, other) <= Math.floor(Math.max(word.length, other.length) * 0.5))));
  if (!nameShared) return false;
  // A shared name word is not enough: "Saveetha Engineering College" is not "Saveetha Medical College". When both state their kind
  // (medical, dental, engineering ...) and the kinds do not overlap, they are different institutions.
  const { kindsOf } = require('../ai/research/identity');
  const a = kindsOf(organisation);
  const b = kindsOf(given);
  return !(a.size && b.size && ![...a].some((kind) => b.has(kind)));
}

// Words that describe a KIND of organisation, not one in particular: "a dental clinic" is not something to look up.
const KIND_WORDS = new Set(['dental', 'clinic', 'clinics', 'nursing', 'pharmacy', 'engineering', 'arts', 'law', 'business', 'management', 'technology', 'public', 'private', 'international', 'primary', 'secondary', 'high', 'kids', 'local', 'small', 'company', 'restaurant', 'hotel', 'store', 'shop', 'agency', 'firm', 'studio', 'startup', 'bakery', 'cafe', 'salon', 'church', 'temple', 'real', 'estate', 'portfolio', 'blog', 'personal', 'new', 'some', 'kind', 'type', 'other']);
/** Does the subject name ONE real organisation ("Saveetha Medical College"), rather than a kind of one ("a medical college")? */
const namesOrganisation = (subject) => words(subject).some((word) => !KIND_WORDS.has(word));
/** Research is also run, without being asked, when a page is rewritten for a named organisation (WEB_RESEARCH_AUTO=off turns that off). */
const autoEnabled = () => String(process.env.WEB_RESEARCH_AUTO || 'on').toLowerCase() !== 'off';
/** The research request for a page rewritten for a named organisation. */
const autoRequest = (subject, pageName) => `Find the facts about ${subject} that its "${pageName || 'main'}" web page needs: what it is, where it is (city, address), what it offers (programmes, courses, departments, services or products, with their details), facilities, admissions or how to get started, and contact details (phone, email), as stated on its official website.`;

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const cleanUrl = (url) => String(url || '').replace(/[?&]utm_[a-z]+=[^&#]*/gi, '').replace(/[?&]$/, '');
const text = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Turns the model's answer and the pages it used into { items, sources } (anything that is not a plain string/number fact is dropped). */
function normalise(parsed, annotations = []) {
  const items = (Array.isArray(parsed?.items) ? parsed.items : []).slice(0, 40).map((item) => {
    const facts = {};
    for (const [key, value] of Object.entries(item?.facts && typeof item.facts === 'object' ? item.facts : {}).slice(0, 12)) {
      if (['string', 'number'].includes(typeof value) && text(value)) facts[text(key, 40)] = text(value, 160);
    }
    return { name: text(item?.name, 140), facts, source: cleanUrl(text(item?.source, 300)).replace(/^.*?\((https?:\/\/[^)\s]+)\).*$/, '$1') };
  }).filter((item) => item.name);
  const cited = (annotations || []).map((entry) => entry?.url_citation).filter((entry) => entry?.url).map((entry) => ({ url: cleanUrl(entry.url), title: text(entry.title, 120) }));
  const fromItems = items.map((item) => item.source).filter((url) => /^https?:\/\//.test(url)).map((url) => ({ url, title: '' }));
  const seen = new Set();
  const sources = [...cited, ...fromItems].filter((entry) => !seen.has(entry.url) && seen.add(entry.url)).slice(0, 8);
  return { items, sources };
}

function blockFor({ items, sources, notes, organisation = '', website = '' }, instruction, { auto = false } = {}) {
  if (!items.length) return auto ? autoUnavailableBlock(notes || 'the search found nothing reliable') : unavailableBlock(notes || 'the search found nothing reliable');
  if (auto) {
    const lines = items.map((item) => `- ${item.name}${Object.keys(item.facts).length ? ` | ${Object.entries(item.facts).map(([key, value]) => `${key}: ${value}`).join(' | ')}` : ''}${item.source ? ` | source: ${item.source}` : ''}`).join('\n').slice(0, 7000);
    return `WEB RESEARCH (found online just now about ${organisation || 'the organisation the page is for'}${website ? ` (${website})` : ''}, with the page each fact came from):\n${lines}\n${notes ? `Not found: ${text(notes, 240)}\n` : ''}Always write the organisation's correct name${organisation ? ` (${organisation})` : ''}, never a misspelling. USE THESE REAL FACTS to write the page's content (headings, descriptions, the programmes / services / departments it offers, the location and contact details) instead of general wording or placeholders. Show only facts listed here, exactly as written; anything not listed is left out or described in general, truthful words without invented figures, names or dates; never a stand-in entry, milestone or award.`;
  }
  const lines = items.map((item) => `- ${item.name}${Object.keys(item.facts).length ? ` | ${Object.entries(item.facts).map(([key, value]) => `${key}: ${value}`).join(' | ')}` : ''}${item.source ? ` | source: ${item.source}` : ''}`).join('\n').slice(0, 7000);
  return `WEB RESEARCH (the owner asked to search the web; this was found online just now, with the page each fact came from)${organisation ? ` about ${organisation}${website ? ` (${website})` : ''}` : ''}:\n${lines}\n${notes ? `Not found: ${text(notes, 240)}\n` : ''}The owner may have misspelt the name: always write the organisation's correct name${organisation ? ` (${organisation})` : ''}, never the misspelling.
USE THESE FACTS for what the owner asked (${text(ownerPart(instruction), 160)}): there are ${items.length} items, and the page lists EVERY one of them (one entry or card per item, never grouped, merged or summarised into general ones), with the facts shown exactly as written here (keep the currency and the unit). Add nothing that is not listed here: where a fact is missing for an item, leave that fact out (show nothing in its place: no stand-in text, no "contact us for the figure"). Say where the figures come from in one short line on the page (the site names: ${sources.map((entry) => hostOf(entry.url)).filter(Boolean).slice(0, 3).join(', ') || 'the sources above'}) and that they should be confirmed with the organisation.`;
}

const unavailableBlock = (reason) => `WEB RESEARCH: the owner asked to search the web, but ${text(reason, 200)}. Write the page from what is certainly known and never invent a fee, a date, a duration or any other figure: leave a figure that is not known out (no stand-in text). Do not claim that anything was found online.`;
// Nothing verified: the writer keeps the section's purpose with neutral wording only. Template facts (the old organisation's people, years,
// figures) are not kept, and nothing stands in for what was not found; the identity gate refuses a page that does either.
const autoUnavailableBlock = (reason) => `WEB RESEARCH: nothing verified could be found online about the organisation (${text(reason, 200)}). Write only neutral wording about what the organisation is and does, using only what the owner's request says. State no person's name, year, figure, ranking, accreditation or achievement, keep none of the people, dates or figures the section showed before, and add no placeholder or "to be confirmed" text: leave out what is not known.`;

/**
 * @returns {Promise<{ found: boolean, items: object[], sources: object[], block: string, usage: object|null, error?: string }>}
 */
async function research({ instruction, siteName = '', brand = '', pageName = '', page = null, existing = [], intent = null, signal, deps: givenDeps = {}, policy = null, auto = false, organisation: named = '', officialUrl = '', onStep } = {}) {
  const deps = policy ? { ...givenDeps, researchPolicy: policy } : givenDeps;
  // Every way of getting facts from outside (the browser, the model's own web search) starts here, and starts only when the task's research
  // plan authorised content research. Nothing below can be reached without it.
  if (!researchPolicy.permits(deps.researchPolicy, 'content')) researchPolicy.assertPermitted(deps.researchPolicy, 'content', 'web-research');
  const request = ownerPart(instruction);
  const noneBlock = auto ? autoUnavailableBlock : unavailableBlock;
  const key = crypto.createHash('sha1').update(`${auto ? 'auto|' : ''}${named}|${officialUrl}|${siteName}|${brand}|${request}`).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS && !deps.noCache) return { ...hit.value, usage: null, cached: true };
  // The browser research first: a real Chromium searches, opens the organisation's pages and reads them (nothing here depends on the
  // model's built-in web search). When it is off or finds nothing, the model's web search below runs as before.
  if (!deps.askWebResearch) {
    const browser = require('./templateBrowserResearch');
    // The organisation the owner NAMED is the subject; the brand on the current website (the template's old organisation) is used only when
    // no organisation was named, and is then never evidence for another one.
    const subject = named || brand || siteName;
    const browsed = subject ? await browser.research({ organisation: subject, target: Boolean(named), officialUrl, instruction, request, pageName, page, existing, intent, signal, deps: { ...deps, auto }, normalise, blockFor, samesOrganisation, brand: named ? '' : `${brand} ${siteName}`, onStep }) : null;
    if (browsed) {
      cache.set(key, { at: Date.now(), value: browsed });
      return browsed;
    }
  }
  const ask = deps.askWebResearch || (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key' ? defaultAsk() : null);
  if (!ask) return { found: false, items: [], sources: [], block: noneBlock('no search is available right now'), usage: null, error: 'No model is configured.' };
  researchPolicy.assertPermitted(deps.researchPolicy, 'content', 'openrouter-web-search');
  const startedAt = Date.now();
  logger.info(`Web research for the ${pageName || 'page'}: searching the web (${siteName || brand || 'website'}).`);
  try {
    const answer = await ask([{ role: 'system', content: SYSTEM }, { role: 'user', content: `${named ? `TARGET ORGANISATION (research ONLY this one; the website's current brand is a template to be replaced): ${named}${officialUrl ? `\nOFFICIAL WEBSITE: ${officialUrl}` : ''}\n` : ''}WEBSITE NAME (the owner's label, may be an abbreviation): ${siteName || '(not named)'}\nBRAND ON THE WEBSITE ITSELF: ${named ? '(a template; ignore it)' : brand || '(not known)'}\nPAGE: ${pageName || '(not named)'}\n\nOWNER REQUEST:\n${request.slice(0, 1500)}` }], { signal });
    const parsed = parseJson(answer.content);
    if (!parsed) throw new Error('The research answer could not be read.');
    const { items, sources } = normalise(parsed, answer.annotations);
    const organisation = text(parsed.organisation, 160);
    // The facts must be about the organisation the owner means. A different one with a similar name or the same abbreviation is refused,
    // not used: a wrong fee on a college's website is worse than none.
    if (items.length && !samesOrganisation(organisation, named || `${request} ${brand}`)) {
      logger.warn(`Web research for the ${pageName || 'page'}: the results were about a different organisation (${organisation || 'not identified'}) and were not used.`);
      const refused = { found: false, items: [], sources: [], block: noneBlock(`the search matched a different organisation (${organisation || 'not identified'}), so nothing from it can be used`), usage: answer.usage || null, error: `Different organisation: ${organisation || 'not identified'}` };
      cache.set(key, { at: Date.now(), value: refused });
      return refused;
    }
    logger.info(`Web research for the ${pageName || 'page'}: ${items.length} item(s) from ${sources.length} source(s) in ${Math.round((Date.now() - startedAt) / 1000)}s${organisation ? ` (${organisation})` : ''}.`);
    const value = { found: items.length > 0, auto, items, sources, organisation, block: blockFor({ items, sources, notes: parsed.notes, organisation, website: text(parsed.official_website, 120) }, instruction, { auto }), usage: answer.usage || null };
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`Web research was skipped: ${error.message}`);
    return { found: false, items: [], sources: [], block: noneBlock('the search could not be completed'), usage: null, error: error.message };
  }
}

/**
 * How many of the researched items does the page really carry? An item counts when most of the distinctive words of its name are on the page
 * (a name may be shortened: "M.D. Anatomy" needs "anatomy"). The owner asked for the list found online, not for a summary of it.
 */
function coverage(items, pageText) {
  const present = new Set((String(pageText || '').toLowerCase().match(/[a-z]{3,}/g) || []));
  const missing = [];
  let covered = 0;
  for (const item of items) {
    // The part in brackets is an expansion of the name ("MBBS (Bachelor of Medicine ...)"), not what a page must repeat.
    const tokens = (String(item.name || '').replace(/\([^)]*\)/g, ' ').toLowerCase().match(/[a-z]{3,}/g) || []).filter((word) => !GENERIC.has(word) && !['degree', 'bachelor', 'master', 'doctor', 'diploma', 'certificate', 'course', 'courses'].includes(word));
    const all = tokens.length ? tokens : (String(item.name || '').toLowerCase().match(/[a-z]{3,}/g) || []);
    if (!all.length || all.filter((word) => present.has(word)).length / all.length >= 0.6) covered += 1; else missing.push(item.name);
  }
  return { covered, total: items.length, share: items.length ? covered / items.length : 1, missing };
}

/** A short, storable account of what research did (for the job record). */
const summarize = (result) => result && ({ depth: result.depth || null, knowledge: result.knowledge ? require('../ai/research/knowledgeBase').summarizeKnowledge(result.knowledge) : null, architecture: result.architecture ? { sections: result.architecture.sections.map((spec) => ({ category: spec.category, layout: spec.layout, records: spec.records.length, imageFree: spec.imageFree })), omitted: result.architecture.dropped } : null, organisation: result.organisation || null, found: result.found, items: result.items.length, sources: result.sources.map((entry) => entry.url), error: result.error || null, cached: Boolean(result.cached), timings: result.researchObject?.timings || null });

module.exports = { enabled, autoEnabled, namesOrganisation, autoRequest, coverage, research, summarize, normalise, blockFor, unavailableBlock, ownerPart, samesOrganisation, SYSTEM };
