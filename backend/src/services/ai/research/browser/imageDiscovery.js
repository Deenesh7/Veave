/**
 * Dedicated image discovery: after the research agent has read the organisation's pages, a deterministic pass looks for its real pictures in
 * the browser, whatever the agent chose to do. It is not a fixed script for one organisation: the queries are built from the organisation's own
 * name and a generic list of the kinds of pictures any organisation shows, and every candidate is inspected (downloaded, decoded, measured,
 * checked for duplicates, scored against what it must show) by the same inspector the agent uses.
 *
 *   1. pictures on the organisation's own pages that were already read (and a few more of its pages likely to hold photographs)
 *   2. browser image searches per kind of picture, keeping only results whose source page is the organisation's own, an official source,
 *      or a page that names the organisation
 *   3. every candidate is inspected; only valid, relevant pictures are kept
 * Bounded by the image budgets of the session; stock, social and aggregator sources are never downloaded.
 */
const { searchImages, classifyHost, hostOf } = require('./search');
const { inspectImage, NOT_A_PHOTO } = require('./images');
const { normalize } = require('./session');

// The kinds of picture an organisation's website uses. Generic on purpose: nothing here names an organisation or an industry.
const KINDS = [
  { id: 'logo', section: 'logo', query: 'official logo' },
  { id: 'campus', section: 'campus', query: 'campus' },
  { id: 'building', section: 'building', query: 'building entrance' },
  { id: 'infrastructure', section: 'infrastructure', query: 'infrastructure facilities' },
  { id: 'hospital', section: 'hospital', query: 'hospital' },
  { id: 'laboratory', section: 'laboratory', query: 'laboratory' },
  { id: 'event', section: 'event', query: 'events ceremony' },
  { id: 'research', section: 'research', query: 'research facility' }
];

// What else a website may show; chosen per organisation by chooseKinds (a technology company has offices and products, a clinic has wards).
const EXTRA_KINDS = [
  { id: 'office', section: 'infrastructure', query: 'office workspace' },
  { id: 'product', section: 'product', query: 'products' },
  { id: 'service', section: 'service', query: 'services' }
];

/**
 * Which kinds of picture this organisation really shows. The model decides from what the organisation is; without a model the kinds that
 * only some organisations have (hospital, laboratory, research) are kept when the request or the organisation's type mentions them.
 */
async function chooseKinds({ ask, organisation, type = '', prompt = '', topics = [], findings = [] }) {
  const vocabulary = [...KINDS, ...EXTRA_KINDS];
  if (ask) {
    try {
      // The model names the kinds of picture THIS subject needs, and the words to search for each (nothing is chosen from a fixed list).
      const raw = await ask(`You decide which real photographs the website of a subject needs, from what the subject is and what is being written about it. Reply with JSON only: {"kinds":[{"id":"short_lowercase_label","query":"2-6 search words describing the picture, WITHOUT the subject's name"}]}. At most 7 kinds, each a thing this subject really has and would show (its premises, products, work, people at work, events, equipment, places - whatever fits THIS subject; never something it does not have). The first kind is its logo.`, `Subject: ${organisation}\nType: ${type || 'unknown'}\nRequest: ${String(prompt).slice(0, 400)}${topics.length ? `\nTopics being written about: ${topics.slice(0, 12).join('; ')}` : ''}${findings.length ? `\nWhat research found so far (examples): ${findings.slice(0, 12).join(' | ').slice(0, 700)}` : ''}`);
      const parsed = JSON.parse((String(raw).match(/\{[\s\S]*\}/) || ['{}'])[0]);
      const chosen = (Array.isArray(parsed.kinds) ? parsed.kinds : []).map((item) => {
        const id = String(item?.id || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
        const query = String(item?.query || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return /^[a-z][a-z0-9_]{1,30}$/.test(id) && query.length >= 3 ? { id, section: id, query } : null;
      }).filter(Boolean);
      if (chosen.length >= 2) return [...new Map([KINDS[0], ...chosen.filter((kind) => kind.id !== 'logo')].map((kind) => [kind.id, kind])).values()].slice(0, 8);
    } catch { /* the neutral list below is used */ }
  }
  // No model: the neutral list of kinds (logo, premises, building, facilities, events). Nothing is guessed about the kind of subject.
  return vocabulary.filter((kind) => ['logo', 'campus', 'building', 'infrastructure', 'event'].includes(kind.id));
}

const PATTERNS = [
  ['logo', /\b(logo|emblem|crest|seal|brand)\b/i], ['laboratory', /\b(laborator\w*|labs?|microscope|experiment)\b/i], ['hospital', /\b(hospital|clinic|ward|patient|icu|operation theatre|emergency)\b/i],
  ['faculty', /\b(faculty|professor|dean|principal|director|chancellor|vice[- ]chancellor|founder|staff|doctor|dr\.?|portrait|headshot)\b/i], ['event', /\b(event|ceremony|convocation|graduation|festival|celebration|conference|seminar|inauguration|day)\b/i],
  ['research', /\b(research|innovation|centre for|center for)\b/i], ['infrastructure', /\b(infrastructure|facilit\w*|library|auditorium|hostel|sports|canteen|cafeteria|classroom|lecture)\b/i], ['campus', /\b(campus|aerial|grounds|garden|premises|skyline)\b/i], ['building', /\b(building|block|tower|entrance|facade|gate|architecture)\b/i]
];
const guessSection = (...parts) => { const text = parts.filter(Boolean).join(' '); for (const [section, pattern] of PATTERNS) if (pattern.test(text)) return section; return 'general'; };

const fileText = (url) => { try { return decodeURIComponent(new URL(url).pathname).replace(/[-_./]+/g, ' '); } catch { return ''; } };
const pageHints = (url) => { try { return decodeURIComponent(new URL(url).pathname).replace(/[-_./]+/g, ' '); } catch { return ''; } };

/** Candidates from the pictures of pages that were read. Sorted: the largest and best described first. */
function pageCandidates(session, orgTokens) {
  const out = [];
  for (const page of new Set(session.pages.values())) {
    const tier = classifyHost(hostOf(page.finalUrl || page.url), orgTokens);
    if (!['official', 'government', 'academic'].includes(tier)) continue;
    for (const image of page.images || []) {
      if (!image.url || image.kind === 'icon' && !image.logo) continue;
      const area = (image.width || image.renderedWidth || 0) * (image.height || image.renderedHeight || 0);
      if (!image.logo && area && area < 300 * 200) continue;
      if (!image.logo && !image.loaded && image.kind === 'img') continue;
      out.push({ url: image.url, sourcePage: page.finalUrl || page.url, alt: image.alt, caption: image.caption, nearHeading: image.nearHeading, area, logo: image.logo, section: guessSection(image.alt, image.caption, image.nearHeading, fileText(image.url), image.logo ? 'logo' : '', pageHints(page.finalUrl || page.url)), origin: 'page' });
    }
  }
  return out.sort((a, b) => (b.area || 0) - (a.area || 0));
}

/** More of the organisation's own pages that are likely to hold photographs (the menu entries about places, people and events). */
function photoPages(session, orgTokens, limit) {
  const wanted = /\b(campus|infrastructure|facilit\w*|gallery|photos?|hospital|laborator\w*|events?|news|research|about|leadership|departments?|life|tour)\b/i;
  const out = [];
  for (const page of new Set(session.pages.values())) {
    if (!['official', 'government', 'academic'].includes(classifyHost(hostOf(page.finalUrl || page.url), orgTokens))) continue;
    for (const link of page.links || []) {
      if (!link.nav || !link.text || session.getPage(link.url) || out.some((item) => normalize(item) === normalize(link.url))) continue;
      if (hostOf(link.url) !== hostOf(page.finalUrl || page.url) || !wanted.test(`${link.text} ${pageHints(link.url)}`)) continue;
      if (/\.(pdf|docx?|xlsx?|zip)(\?|$)/i.test(link.url)) continue;
      out.push(link.url);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * @param input { session, book (ImageBook), organisation, orgTokens, query, signal, onEvent, env }
 * @returns {{ candidates, inspected, valid }}
 */
async function discoverImages({ session, book, organisation, orgTokens, query = '', onEvent = () => {}, env = process.env, kinds = KINDS }) {
  if (!kinds) kinds = KINDS;
  const stageMs = Number.parseInt(env.RESEARCH_IMAGE_STAGE_MS, 10) || 150000;
  const wanted = Number.parseInt(env.RESEARCH_IMAGES_PER_KIND, 10) || 3;
  // The image stage has its own budget: the research itself may have used up the pages, searches and time.
  session.limits.totalTimeoutMs = (Date.now() - session.startedAt) + stageMs;
  session.limits.maxImageInspections = Math.max(session.limits.maxImageInspections, session.counters.imageInspections + (Number.parseInt(env.RESEARCH_IMAGE_STAGE_INSPECTIONS, 10) || 70));
  session.limits.maxImageSearches = Math.max(session.limits.maxImageSearches, session.counters.imageSearches + kinds.length + 1);
  session.limits.maxPages = Math.max(session.limits.maxPages, session.counters.pages + 4);
  const report = { candidates: 0, inspected: 0, valid: 0, searches: 0 };
  const validBy = new Map();
  const seen = new Set();
  const tryCandidate = async (candidate) => {
    if (seen.has(normalize(candidate.url))) return;
    seen.add(normalize(candidate.url));
    if ((validBy.get(candidate.section) || 0) >= wanted + 1 && candidate.section !== 'general') return;
    if (session.timeLeftMs <= 0 || session.counters.imageInspections >= session.limits.maxImageInspections) return;
    report.candidates += 1;
    onEvent({ type: 'inspecting_image', url: candidate.url });
    const result = await inspectImage(session, book, candidate.url, { orgTokens, sourcePage: candidate.sourcePage, section: candidate.section === 'general' ? 'general' : candidate.section, subject: `${organisation} ${candidate.section === 'general' ? '' : candidate.section}`, alt: candidate.alt, title: candidate.title, query: candidate.query });
    report.inspected += 1;
    onEvent({ type: 'inspected_image', url: candidate.url, valid: result.valid });
    if (result.valid) { report.valid += 1; validBy.set(candidate.section, (validBy.get(candidate.section) || 0) + 1); }
  };
  const guard = async (work) => { try { await work(); } catch (error) { if (session.signal?.aborted) throw error; } };

  // 1. The organisation's own pages (the ones already read, then a few more that are likely to hold photographs).
  onEvent({ type: 'image_search', query: `${organisation}: pictures on its own website` });
  for (const url of photoPages(session, orgTokens, 4)) await guard(() => session.openPage(url, { via: 'images' }));
  // Pictures that are plainly not photographs (by their name or description) are not even downloaded, JPEG files go first (graphics are mostly
  // PNG), and the pages' pictures use only part of the budget: the browser image searches below need the rest.
  const pageBudget = Number.parseInt(env.RESEARCH_PAGE_IMAGE_BUDGET, 10) || 16;
  const fromPages = pageCandidates(session, orgTokens)
    .filter((candidate) => candidate.logo || !NOT_A_PHOTO.test(`${candidate.alt || ''} ${candidate.caption || ''} ${fileText(candidate.url)}`))
    .sort((a, b) => (/\.jpe?g(?:[?#]|$)/i.test(b.url) ? 1 : 0) - (/\.jpe?g(?:[?#]|$)/i.test(a.url) ? 1 : 0) || (b.area || 0) - (a.area || 0));
  const inspectedBefore = session.counters.imageInspections;
  for (const candidate of fromPages.slice(0, 60)) {
    if (session.timeLeftMs <= 0 || session.counters.imageInspections - inspectedBefore >= pageBudget) break;
    await guard(() => tryCandidate(candidate));
  }

  // 2. Browser image searches per kind of picture. Only sources that are the organisation's own, official, or that name it are downloaded.
  const queries = query ? [{ id: 'asked', section: 'general', query }] : kinds;
  for (const kind of queries) {
    if (session.timeLeftMs <= 0 || (validBy.get(kind.section) || 0) >= wanted) continue;
    if (session.counters.imageSearches >= session.limits.maxImageSearches) break;
    session.counters.imageSearches += 1;
    report.searches += 1;
    onEvent({ type: 'image_search', query: `${organisation} ${kind.query}` });
    let found;
    try { found = await searchImages(session, `${organisation} ${kind.query}`); } catch (error) { if (session.signal?.aborted) throw error; continue; }
    const nameWords = orgTokens.map((token) => token.toLowerCase());
    const eligible = found.results.filter((item) => {
      const tier = classifyHost(item.pageHost, orgTokens);
      if (['stock', 'social', 'aggregator'].includes(tier)) return false;
      if (guessSection(item.title, fileText(item.imageUrl)) === 'faculty' && kind.section !== 'faculty') return false;
      if (['official', 'government', 'academic'].includes(tier)) return true;
      const text = `${item.title} ${item.pageUrl} ${item.imageUrl}`.toLowerCase();
      return nameWords.some((token) => token.length >= 4 && text.includes(token));
    }).sort((a, b) => ['official', 'government', 'academic'].indexOf(classifyHost(b.pageHost, orgTokens)) - ['official', 'government', 'academic'].indexOf(classifyHost(a.pageHost, orgTokens))).slice(0, 8);
    for (const item of eligible) {
      if ((validBy.get(kind.section) || 0) >= wanted || session.timeLeftMs <= 0) break;
      // A person's photograph found by search is only kept when the search was about people and the page is official; searches here never ask for people.
      await guard(() => tryCandidate({ url: item.imageUrl, sourcePage: item.pageUrl, title: item.title, alt: item.title, section: kind.section === 'general' ? guessSection(item.title, fileText(item.imageUrl)) : kind.section, query: `${organisation} ${kind.query}`, origin: 'search' }));
    }
  }
  return report;
}

module.exports = { chooseKinds, EXTRA_KINDS, discoverImages, guessSection, pageCandidates, photoPages, KINDS };
