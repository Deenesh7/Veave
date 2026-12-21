/**
 * The tools the research model controls. Each tool is a thin, bounded wrapper over the browser session; the model decides which to call,
 * in which order, and when the research is sufficient. Every handler returns plain JSON (never throws for an expected failure).
 */
const sharp = require('sharp');
const { searchWeb, searchImages, classifyHost, hostOf } = require('./search');
const { inspectImage, publicView, SECTIONS, words } = require('./images');
const { FACT_SECTIONS, ENTITY_TYPES } = require('./researchObject');
const { normalize, ResearchError } = require('./session');
const completeness = require('../completeness');
const harvest = require('../harvest');
const { listItemsOf } = require('../listItems');

const SECOND_LEVEL = new Set(['co', 'ac', 'edu', 'gov', 'org', 'com', 'net', 'nic', 'res']);
function siteKey(host) {
  const labels = String(host || '').toLowerCase().replace(/^www\./, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const keep = SECOND_LEVEL.has(labels[labels.length - 2]) && labels[labels.length - 1].length === 2 ? 3 : 2;
  return labels.slice(-keep).join('.');
}
const PDF = /\.pdf(?:[?#]|$)/i;
const FILE_EXT = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|jpe?g|png|gif|webp|svg|ico|mp4|mp3|avi|mov|css|js|json|xml|csv|apk|exe)(?:[?#]|$)/i;
const SKIP_PATH = /\/(?:login|log-in|signin|sign-in|signup|register|account|cart|checkout|wp-admin|wp-login|wp-json|feed|rss|logout|cdn-cgi)(?:\/|$|\?)/i;

const str = { type: 'string' };
const TOOL_DEFS = [
  { name: 'search_web', description: 'Search the web in the browser (no API). Returns result titles, addresses, snippets and a source tier (official, government, academic, reference, news, other, social, stock, aggregator). Use varied, specific queries about what is still missing.', parameters: { type: 'object', properties: { query: str }, required: ['query'] } },
  { name: 'open_page', description: 'Open a page in the browser, let its JavaScript render, scroll for lazy content and read it. Returns a digest: title, headings, the start of the text, navigation links, PDF documents linked from it, counts. Use extract_content to read more of the same page. A PDF address (a prospectus, annual report, fee structure, brochure) is read as a document: its text and tables, quotable like any page; it counts as one page.', parameters: { type: 'object', properties: { url: str }, required: ['url'] } },
  { name: 'extract_content', description: 'Read more of a page: its text from an offset, its tables, or only the lines that mention the words in `focus`. Opens the page first if needed.', parameters: { type: 'object', properties: { url: str, offset: { type: 'integer' }, focus: { type: 'string', description: 'words to look for, e.g. "vision mission"' } }, required: ['url'] } },
  { name: 'get_internal_links', description: 'List the links of a page that stay on the same website (navigation menu first), ranked by how well they match `filter`. Also reports pagination, a few external links, and the PDF documents the page links to (official documents often hold the figures, fees, courses and reports a website needs: open_page reads them).', parameters: { type: 'object', properties: { url: str, filter: { type: 'string', description: 'what you are looking for, e.g. "departments faculty"' }, limit: { type: 'integer' } }, required: ['url'] } },
  { name: 'navigate_to_page', description: 'Follow a link you saw on a page you already read or in search results (including a "next page" link). An address that was not seen anywhere is refused: search for it or find it through links instead.', parameters: { type: 'object', properties: { url: str, from_url: { type: 'string', description: 'the page the link was on' } }, required: ['url'] } },
  { name: 'discover_images', description: 'Find real images. With `query`: a browser image search (add the organisation name). With `source_page_url`: the images of a page you already opened (with alt text, size, section hints). Candidates are NOT yet verified: inspect_image each one you want.', parameters: { type: 'object', properties: { query: str, source_page_url: str } } },
  { name: 'inspect_image', description: `Download and validate one image: reachable, decodable, format, dimensions, not blank, not a duplicate, not a stock-photo site, licence information and a relevance score. section is one of: ${SECTIONS.join(', ')}.`, parameters: { type: 'object', properties: { url: str, section: str, source_page_url: str, subject: { type: 'string', description: 'what it should show, e.g. "anatomy laboratory"' } }, required: ['url', 'section'] } },
  { name: 'capture_screenshot', description: 'Take a screenshot of a page to learn the organisation\'s visual identity (colour palette, style). Use it on the official homepage.', parameters: { type: 'object', properties: { url: str }, required: ['url'] } },
  { name: 'save_finding', description: `Record one fact you found, with the exact words from the page that prove it. The page must have been opened. Facts whose quote is not on the page are kept as unverified. section is the name of the research plan category the fact belongs to (when there is a plan and it fits); otherwise a short topic label of your own choosing that says what the fact is about for THIS subject (for example ${FACT_SECTIONS.slice(0, 6).join(', ')}: only examples, use whatever labels the subject needs). When the fact is about a distinct THING (a person, a figure, a product, a place, an event, a case, a document ...), also give entity_type (a lowercase label you choose, such as the examples ${ENTITY_TYPES.slice(0, 8).join(', ')}, or any other the subject has) and fields (the attributes the page states: a name, a role, a value, a unit, a date, who counted it ...), and relations ([{type, target}] to other things the page links it to) so it is stored as that kind of record and never mixed with the others. A figure keeps its number, unit, who counted it and the date it is valid for. A person's name is never recorded as a figure.`, parameters: { type: 'object', properties: { section: str, claim: { type: 'string', description: 'one self-contained factual statement' }, source_url: str, evidence_quote: { type: 'string', description: 'an exact sentence or phrase copied from that page' }, subtopic: { type: 'string', description: 'the research plan subtopic this fact answers, if any (e.g. "Eligibility")' }, entity_type: { type: 'string', description: 'a lowercase label for the kind of thing this is' }, fields: { type: 'object', description: 'the attributes the page states (strings and numbers only)' }, relations: { type: 'array', items: { type: 'object', properties: { type: str, target: str } } } }, required: ['section', 'claim', 'source_url', 'evidence_quote'] } },
  { name: 'select_image', description: 'Choose an inspected, valid image for the website. Only images that passed inspect_image and are relevant are accepted. Never choose an image that does not really show what the caption says.', parameters: { type: 'object', properties: { url: str, section: str, caption: { type: 'string', description: 'an honest caption for what the image shows' }, usage: { type: 'string', description: 'where on the website it should go, e.g. "home hero", "facilities page"' } }, required: ['url', 'section', 'caption'] } },
  { name: 'finish_research', description: 'Declare the research sufficient (or that nothing more can be found). Give the organisation details, a summary and what is still missing.', parameters: { type: 'object', properties: { organization_name: str, official_url: str, organization_type: str, location: str, summary: str, missing: { type: 'array', items: str } }, required: ['organization_name', 'summary'] } }
].map((def) => ({ type: 'function', function: def }));

function digest(page, limits) {
  const nav = (page.links || []).filter((link) => link.nav && link.text).slice(0, 30).map((link) => ({ text: link.text, url: link.url }));
  const preview = page.text.slice(0, Math.min(3500, limits.toolResultChars - 2500));
  const redirectedOffSite = siteKey(hostOf(page.url)) !== siteKey(hostOf(page.finalUrl || page.url));
  return {
    url: page.finalUrl || page.url, title: page.title, description: page.description, http_status: page.status, language: page.lang,
    ...(redirectedOffSite ? { warning: `The address ${page.url} redirected to a different website (${hostOf(page.finalUrl)}). Do not treat this page as the organisation's own unless its content clearly is.` } : {}),
    headings: page.headings.slice(0, 28).map((heading) => `${'#'.repeat(heading.level)} ${heading.text}`),
    text_preview: preview, text_total_chars: page.text.length, text_truncated: page.text.length > preview.length,
    tables: page.tables.length, navigation_links: nav, link_counts: { all: page.links.length, same_site: page.links.filter((link) => siteKey(hostOf(link.url)) === siteKey(hostOf(page.finalUrl || page.url))).length },
    pdf_documents: (() => { const docs = (page.links || []).filter((link) => PDF.test(link.url)).slice(0, 8).map((link) => ({ text: link.text, url: link.url })); return docs.length ? docs : undefined; })(),
    ...(page.kind === 'pdf' ? { document: page.document } : {}),
    images_found: page.images.length, structured_data: page.structured.slice(0, 2), contacts: page.contacts, next_page_url: page.nextUrl || undefined, page_links: page.pageLinks.length ? page.pageLinks : undefined, license_hint: page.licenseHint || undefined
  };
}

function dominantColors(buffer) {
  return sharp(buffer).resize(48, 48, { fit: 'cover' }).removeAlpha().raw().toBuffer({ resolveWithObject: true }).then(({ data }) => {
    const buckets = new Map();
    for (let i = 0; i + 2 < data.length; i += 3) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
      const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
      bucket.r += r; bucket.g += g; bucket.b += b; bucket.n += 1;
      buckets.set(key, bucket);
    }
    const total = data.length / 3;
    const hex = (v) => Math.round(v).toString(16).padStart(2, '0');
    return [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, 6).map((bucket) => ({ hex: `#${hex(bucket.r / bucket.n)}${hex(bucket.g / bucket.n)}${hex(bucket.b / bucket.n)}`, share: Math.round((bucket.n / total) * 100) }));
  });
}

const stem = (word) => word.slice(0, Math.max(4, word.length - 2));
/** Is a planned topic covered: a verified fact is about it (its topic label or its words), or the agent has said it could not be found. */
function topicCovered(topic, items = [], missing = []) {
  const words = String(topic).toLowerCase().match(/[a-z]{4,}/g) || [];
  if (!words.length) return true;
  const about = (text) => { const lower = String(text).toLowerCase(); return words.some((word) => lower.includes(stem(word))); };
  return items.some((item) => item.status === 'verified' && about(`${item.section} ${item.claim}`)) || (Array.isArray(missing) ? missing : []).some(about);
}

/** Builds the handlers bound to one research job. `ctx` = { session, findings, images, orgTokens, vision, state }. */
/**
 * The tables of a page as a focused read needs them: the header and the rows that hold a focus word (dates, fees, eligibility often live
 * only in a table, and a focused read used to leave every table out). undefined when no table matches.
 */
function focusTables(tables, wanted) {
  const out = [];
  for (const table of tables || []) {
    const header = (table.header || []).join(' ').toLowerCase();
    const headerHit = wanted.some((word) => header.includes(word));
    const rows = (table.rows || []).filter((row) => headerHit || wanted.some((word) => row.join(' ').toLowerCase().includes(word)));
    if (rows.length) out.push({ ...table, rows: rows.slice(0, 25) });
    if (out.length >= 4) break;
  }
  return out.length ? out : undefined;
}

function createToolbox(ctx) {
  const { session, findings, images } = ctx;
  const state = ctx.state;
  const limits = session.limits;
  const emit = (event) => ctx.onEvent?.(event);
  const fail = (error) => ({ error: String(error.message || error).split('\n')[0].slice(0, 300), code: error.code || 'ERROR', ...(error instanceof ResearchError && ['ROBOTS', 'BLOCKED'].includes(error.code) ? { note: 'This was respected and not bypassed. Look for the information elsewhere.' } : {}) });

  // Pages read, by the turn they were read in: a relevant page the agent read and recorded nothing from is pointed out to it, once.
  const readLog = new Map();
  let turn = 0;
  // The statements of a page just read that answer still-open required subtopics, ready to save (harvest.suggestions): the agent read the
  // right pages and often saved nothing from them.
  const answersHere = (page) => {
    const plan = ctx.plan?.source === 'model' && ctx.plan.categories?.length ? ctx.plan : null;
    if (!plan || !page || state.finished) return {};
    try {
      const evaluation = completeness.evaluateCompleteness({ plan, findings: findings.items, missing: [], pages: session.counters.pages, settings: completeness.completenessSettings(ctx.env || process.env) });
      const found = harvest.suggestions(page, { plan, evaluation, nameWords: [plan.identity?.organization || ''], listItemsOf, limit: 4 });
      return found.length ? { answers_on_this_page: found, answers_note: 'These statements on this page answer still-open subtopics of the plan: save_finding each one that is right (copy claim and evidence_quote, set subtopic) in this same turn.' } : {};
    } catch { return {}; }
  };
  const noteRead = (page) => { const url = page?.finalUrl || page?.url; if (url && !readLog.has(url)) readLog.set(url, { turn, page, nudged: false }); };

  async function ensurePage(url) {
    const known = session.getPage(url);
    if (known) return known;
    emit({ type: 'opening', url, tool: 'open_page' });
    return session.openPage(url, { via: 'tool' });
  }

  const handlers = {
    async search_web({ query }) {
      if (session.counters.searches >= limits.maxSearches) return { error: `The search budget (${limits.maxSearches}) is used up. Work with what you have.` };
      if (session.searches.some((item) => item.query.toLowerCase() === String(query || '').trim().toLowerCase())) return { error: 'You already ran this exact search. Use a different query.' };
      session.counters.searches += 1;
      emit({ type: 'searching', query });
      const startedAt = Date.now();
      try {
        const found = await searchWeb(session, query, { orgTokens: ctx.orgTokens });
        const ms = Date.now() - startedAt;
        session.searches.push({ query: found.query, engine: found.engine, results: found.results, ms, tried: found.tried });
        session.timings.searches.push({ query: found.query, engine: found.engine, ms, results: found.results.length, tried: found.tried });
        emit({ type: 'searched', query, results: found.results.length, engine: found.engine, ms, tried: found.tried });
        return { engine: found.engine, results: found.results, searches_left: limits.maxSearches - session.counters.searches };
      } catch (error) {
        session.timings.searches.push({ query, engine: null, ms: Date.now() - startedAt, results: 0, tried: error.tried || [], error: String(error.message).slice(0, 200) });
        // No search engine can answer now: repeating searches only spends the budget. The official website, when known, is read instead.
        const official = error.useOfficial && !session.getPage?.(error.useOfficial) ? { next_step: `Search is unavailable. Open the official website ${error.useOfficial} with open_page and follow its menu (get_internal_links) instead of searching again.` } : (session.searchFailures >= 2 ? { next_step: 'Search is unavailable. Do not search again: read the pages you already have and follow their links.' } : {});
        return { ...fail(error), ...official, searches_left: limits.maxSearches - session.counters.searches };
      }
    },

    async open_page({ url }) {
      emit({ type: 'opening', url, tool: 'open_page' });
      try {
        const page = await session.openPage(url, { via: 'open_page' });
        noteRead(page);
        return { ...answersHere(page), ...digest(page, limits), pages_left: limits.maxPages - session.counters.pages };
      } catch (error) { return { ...fail(error), pages_left: limits.maxPages - session.counters.pages }; }
    },

    async navigate_to_page({ url, from_url }) {
      if (!session.getPage(url) && !session.hasDiscovered(url)) return { error: 'That address was not seen on any page you read or in any search result. Follow a real link (get_internal_links) or search for it.' };
      emit({ type: 'opening', url, tool: 'navigate_to_page' });
      try {
        const page = await session.openPage(url, { via: 'navigate' });
        noteRead(page);
        return { ...answersHere(page), came_from: from_url || null, ...digest(page, limits), pages_left: limits.maxPages - session.counters.pages };
      } catch (error) { return { ...fail(error), pages_left: limits.maxPages - session.counters.pages }; }
    },

    async extract_content({ url, offset = 0, focus = '' }) {
      let page;
      try { page = await ensurePage(url); } catch (error) { return fail(error); }
      noteRead(page);
      const size = Math.max(1500, limits.toolResultChars - 1500);
      const wanted = words(focus);
      let body;
      let next = null;
      if (wanted.length) {
        const lines = page.text.split('\n');
        const hit = new Set();
        lines.forEach((line, index) => { const low = line.toLowerCase(); if (wanted.some((word) => low.includes(word))) { hit.add(index); if (index + 1 < lines.length) hit.add(index + 1); if (index > 0 && /^#/.test(lines[index - 1])) hit.add(index - 1); } });
        body = [...hit].sort((a, b) => a - b).map((index) => lines[index]).join('\n').slice(0, size);
      } else {
        const start = Math.max(0, Number(offset) || 0);
        body = page.text.slice(start, start + size);
        next = start + size < page.text.length ? start + size : null;
      }
      return {
        ...(offset ? {} : answersHere(page)),
        url: page.finalUrl || page.url, title: page.title, text: body, next_offset: next,
        tables: !wanted.length && !offset ? page.tables.slice(0, 4) : (wanted.length ? focusTables(page.tables, wanted) : undefined), structured_data: !wanted.length && !offset ? page.structured.slice(0, 3) : undefined,
        ...(wanted.length && page.tables.length && !focusTables(page.tables, wanted) ? { tables_on_page: page.tables.length, note: 'the page has tables and none matches the focus: call extract_content without focus to see them' } : {}),
        next_page_url: page.nextUrl || undefined, page_links: page.pageLinks.length ? page.pageLinks : undefined
      };
    },

    async get_internal_links({ url, filter = '', limit = 40 }) {
      let page;
      try { page = await ensurePage(url); } catch (error) { return fail(error); }
      const base = siteKey(hostOf(page.finalUrl || page.url));
      const wanted = words(filter);
      const rank = (link) => {
        const text = `${link.text} ${decodeURIComponent((() => { try { return new URL(link.url).pathname; } catch { return ''; } })())}`.toLowerCase();
        const hits = wanted.filter((word) => text.includes(word)).length;
        return hits * 10 + (link.nav ? 3 : 0) - (link.footer ? 1 : 0);
      };
      const same = [];
      const external = new Map();
      const documents = [];
      const seen = new Set();
      for (const link of page.links) {
        // An official document is listed on its own (same site, or a government / academic / the organisation's own host elsewhere).
        if (PDF.test(link.url) && !seen.has(normalize(link.url))) { seen.add(normalize(link.url)); const tier = classifyHost(hostOf(link.url), ctx.orgTokens); if (siteKey(hostOf(link.url)) === base || ['official', 'government', 'academic'].includes(tier)) documents.push({ url: link.url, text: link.text, read: Boolean(session.getPage(link.url)), _rank: rank(link) }); continue; }
        if (FILE_EXT.test(link.url) || SKIP_PATH.test(link.url)) continue;
        const key = normalize(link.url);
        if (seen.has(key)) continue;
        seen.add(key);
        if (siteKey(hostOf(link.url)) === base) same.push({ url: link.url, text: link.text, in_menu: link.nav, visited: Boolean(session.getPage(link.url)), _rank: rank(link) });
        else if (!external.has(hostOf(link.url)) && link.text) external.set(hostOf(link.url), { url: link.url, text: link.text, tier: classifyHost(hostOf(link.url), ctx.orgTokens) });
      }
      same.sort((a, b) => b._rank - a._rank);
      return {
        page: page.finalUrl || page.url, same_site_links: same.slice(0, Math.min(80, Number(limit) || 40)).map(({ _rank, ...rest }) => rest), total_same_site: same.length,
        pagination: page.nextUrl || page.pageLinks.length ? { next: page.nextUrl || null, pages: page.pageLinks } : undefined, external_links: [...external.values()].slice(0, 8),
        documents: documents.length ? documents.sort((a, b) => b._rank - a._rank).slice(0, 15).map(({ _rank, ...rest }) => rest) : undefined
      };
    },

    async discover_images({ query, source_page_url }) {
      if (source_page_url) {
        let page;
        try { page = await ensurePage(source_page_url); } catch (error) { return fail(error); }
        const list = page.images.filter((image) => image.kind !== 'icon' || image.logo).slice(0, 60).map((image) => ({
          url: image.url, alt: image.alt, caption: image.caption || undefined, near_heading: image.nearHeading || undefined, width: image.width || image.renderedWidth, height: image.height || image.renderedHeight,
          likely_logo: image.logo || undefined, kind: image.kind, loaded: image.loaded, already_inspected: images.get(image.url) ? (images.get(image.url).valid ? 'valid' : 'rejected') : undefined
        }));
        return { source_page: page.finalUrl || page.url, page_title: page.title, images: list, note: 'Not verified yet: call inspect_image on the ones you want.' };
      }
      if (!query) return { error: 'Give a query or a source_page_url.' };
      if (session.counters.imageSearches >= limits.maxImageSearches) return { error: `The image search budget (${limits.maxImageSearches}) is used up. Use images from pages you opened.` };
      session.counters.imageSearches += 1;
      emit({ type: 'image_search', query });
      try {
        const found = await searchImages(session, query);
        return {
          engine: found.engine, query: found.query, searches_left: limits.maxImageSearches - session.counters.imageSearches,
          candidates: found.results.map((item) => ({ image_url: item.imageUrl, source_page_url: item.pageUrl, title: item.title, source_tier: classifyHost(item.pageHost, ctx.orgTokens), already_inspected: images.get(item.imageUrl) ? (images.get(item.imageUrl).valid ? 'valid' : 'rejected') : undefined })),
          note: 'Not verified yet. Prefer images whose source page is the organisation\'s own site; stock and social sources are rejected.'
        };
      } catch (error) { return fail(error); }
    },

    async inspect_image({ url, section, source_page_url, subject }) {
      emit({ type: 'inspecting_image', url });
      const result = await inspectImage(session, images, url, { orgTokens: ctx.orgTokens, sourcePage: source_page_url, section, subject });
      emit({ type: 'inspected_image', url, valid: result.valid });
      return result;
    },

    async capture_screenshot({ url }) {
      if (session.screenshots.size >= 4 && !session.screenshots.has(normalize(url))) return { error: 'Enough screenshots were taken (4). Use what you learned.' };
      emit({ type: 'screenshot', url });
      try {
        const shot = await session.screenshot(url);
        const palette = await dominantColors(shot.buffer).catch(() => []);
        let description = '';
        if (ctx.vision) {
          try { description = String(await ctx.vision({ system: 'You describe the visual identity of a website screenshot for a designer. Be factual and brief.', user: 'In under 70 words: colour palette, typography style, layout style, imagery style, and the overall feel of this website.', image: `data:image/jpeg;base64,${shot.buffer.toString('base64')}` }) || '').slice(0, 500); } catch { /* the palette alone is still useful */ }
        }
        state.palettes.push({ url: shot.finalUrl, colors: palette, description });
        return { url: shot.finalUrl, dominant_colors: palette, visual_description: description || undefined, note: description ? undefined : 'Only the measured colours are available (no vision model).' };
      } catch (error) { return fail(error); }
    },

    save_finding({ section, claim, source_url, evidence_quote, subtopic, entity_type, fields, relations }) {
      const result = findings.add({ section, claim, sourceUrl: source_url, quote: evidence_quote, subtopic, entity: entity_type ? { type: entity_type, fields, relations } : null });
      if (result.ok) emit({ type: 'finding', status: result.status });
      return result.ok ? { recorded: true, id: result.id, status: result.status, ...(result.reason ? { note: result.reason } : {}), ...(result.listItems ? { list_items_kept: result.listItems } : {}), ...findings.counts() } : { recorded: false, error: result.reason };
    },

    select_image({ url, section, caption, usage }) {
      const record = images.get(url);
      if (!record) return { selected: false, error: 'Inspect this image first (inspect_image).' };
      if (!record.valid) return { selected: false, error: `This image failed inspection: ${record.reasons.join('; ')}` };
      if (images.selected.some((item) => item.url === record.url)) return { selected: true, note: 'already selected' };
      if (images.selected.length >= limits.maxSelectedImages) return { selected: false, error: `At most ${limits.maxSelectedImages} images can be selected.` };
      const sec = SECTIONS.includes(section) ? section : record.section;
      const perSection = images.selected.filter((item) => item.section === sec).length;
      if (perSection >= (sec === 'logo' ? 1 : 3)) return { selected: false, error: `Enough images are already selected for "${sec}".` };
      const own = ['official', 'government', 'academic'].includes(record.tier);
      const names = ctx.orgTokens.some((token) => token.length >= 3 && `${record.alt} ${record.caption} ${record.title} ${record.url} ${record.sourcePage}`.toLowerCase().includes(token.toLowerCase()));
      if (record.relevance < (own ? 40 : 55)) return { selected: false, error: `Relevance ${record.relevance}/100 is too low for "${sec}" (${record.relevanceEvidence.join('; ')}). Do not use it.` };
      if (!own && !names) return { selected: false, error: 'This image comes from a third-party site and nothing on it names the organisation, so it cannot be presented as the organisation\'s own.' };
      Object.assign(record, { section: sec, note: String(caption || '').slice(0, 200), usedFor: String(usage || sec).slice(0, 80), ownership: own ? 'organisation-source' : 'third-party-source' });
      images.selected.push(record);
      emit({ type: 'image_selected', section: sec });
      return { selected: true, ownership: record.ownership, selected_total: images.selected.length };
    },

    finish_research(args) {
      // The model decides when it is done, but a finish with almost nothing recorded is questioned (twice at most) with specifics.
      const counts = findings.counts();
      const intOr = (value, fallback) => (Number.isFinite(Number.parseInt(value, 10)) ? Number.parseInt(value, 10) : fallback);
      const minFacts = intOr(ctx.minFacts, 8);
      const minPages = Math.min(intOr(ctx.minPages, 6), session.limits.maxPages);
      const concerns = [];
      if (counts.verified < minFacts) {
        const empty = (Array.isArray(ctx.topics) ? ctx.topics : []).filter((topic) => !topicCovered(topic, findings.items, args.missing));
        concerns.push(`only ${counts.verified} verified fact(s) are recorded (aim for at least ${minFacts})${empty.length ? `; nothing recorded yet about: ${empty.join(', ')}` : ''}. Read the pages in full (extract_content) and call save_finding for each important fact`);
      }
      const own = [...session.pages.values()].filter((page) => ['official', 'government', 'academic'].includes(classifyHost(hostOf(page.finalUrl || page.url), ctx.orgTokens)));
      if (session.counters.pages < minPages && own.length) {
        const unread = [];
        for (const page of own) for (const link of page.links) if (link.nav && link.text && !session.getPage(link.url) && siteKey(hostOf(link.url)) === siteKey(hostOf(page.finalUrl || page.url)) && !FILE_EXT.test(link.url) && !SKIP_PATH.test(link.url) && !unread.some((item) => item.url === link.url)) unread.push({ text: link.text, url: link.url });
        concerns.push(`only ${session.counters.pages} page(s) were read (aim for at least ${minPages}); unread menu pages of the official site include: ${unread.slice(0, 8).map((item) => `"${item.text}" ${item.url}`).join(' ; ') || 'none listed (use get_internal_links)'}`);
      }
      if (ctx.wantsImages && !session.counters.imageInspections && !session.counters.imageSearches) concerns.push('no images were looked for: use discover_images (source_page_url on the official pages, then an image search) and inspect_image the best candidates, or state why none are appropriate');
      if (!session.screenshots.size && own.length) concerns.push('no screenshot of the official homepage was taken for the design (capture_screenshot)');
      // Coverage: the research is not finished while the key topics of an organisation have nothing recorded, no independent source was
      // read, or the typed records (people, figures ...) are missing, as long as budget is left. Nothing is invented to satisfy any of it.
      const pagesLeft = session.counters.pages < session.limits.maxPages;
      const budgetLeft = pagesLeft && session.timeLeftMs > 60000;
      // With a research plan, the required categories decide (not a share of all topics): each must have verified facts, or be named missing.
      const plan = ctx.plan?.source === 'model' && ctx.plan.categories?.length ? ctx.plan : null;
      let planGap = false;
      if (plan) {
        const evaluation = completeness.evaluateCompleteness({ plan, findings: findings.items, missing: args.missing, pages: session.counters.pages, settings: completeness.completenessSettings(ctx.env || process.env) });
        state.evaluation = evaluation;
        const open = completeness.requiredGaps(evaluation);
        if (open.length) {
          planGap = true;
          // Links already seen on the pages read that look like they hold what is missing (official site first): the cheapest next step.
          const isRead = (url) => Boolean(session.getPage(url));
          const official = (url) => ['official', 'government', 'academic'].includes(classifyHost(hostOf(url), ctx.orgTokens));
          const leads = open.flatMap((gap) => { const category = plan.categories.find((item) => item.id === gap.id); return category ? completeness.relevantLinks([...new Set(session.pages.values())], category, { open: (category.subtopics || []).filter((sub) => (gap.open || []).includes(sub.label)), isRead, official, limit: 3 }) : []; });
          concerns.push(`these REQUIRED categories of the research plan are not answered yet: ${open.map((gap) => (gap.open?.length ? `${gap.label} (still to find: ${gap.open.join('; ')})` : `${gap.label} (${gap.state === 'partial' ? `${gap.verified} verified` : 'nothing'})`)).join('; ')}. A general statement that a category exists does not answer it.${leads.length ? ` Unopened links on pages you read that look relevant: ${leads.slice(0, 5).map((link) => `"${link.text}" ${link.url}`).join(' ; ')}.` : ''} ${pagesLeft ? `Suggested searches: ${evaluation.suggestedQueries.slice(0, 4).map((query) => `"${query}"`).join(', ')}; or find them through the official site's links (get_internal_links with a filter)` : 'The page budget is used up: record what the pages you already read state about them (reading them again is free: extract_content with a focus), and name in "missing" what they do not state'}. Use the category name as the section of save_finding`);
        }
      }
      // Topic coverage comes from the research plan made for THIS subject (analysis.topics, written by the model from the request), never from a fixed list:
      // a planned topic is covered when a verified fact is about it, or when the agent says it could not be found.
      const topics = Array.isArray(ctx.topics) ? ctx.topics : [];
      const share = Number.parseFloat(ctx.minTopicShare);
      if (!plan && topics.length && own.length && Number.isFinite(share) && share > 0) {
        const uncovered = topics.filter((topic) => !topicCovered(topic, findings.items, args.missing));
        if ((topics.length - uncovered.length) / topics.length < share) concerns.push(`these planned topics have no verified fact yet: ${uncovered.join('; ')}. Find the pages that cover them (get_internal_links with a filter, or a search) and record what they state; if the subject really has nothing on one, name it in finish_research "missing"`);
      }
      const external = [...session.pages.values()].filter((page) => !['official', 'government', 'academic'].includes(classifyHost(hostOf(page.finalUrl || page.url), ctx.orgTokens)) && !['social', 'stock', 'aggregator'].includes(classifyHost(hostOf(page.finalUrl || page.url), ctx.orgTokens)));
      if (intOr(ctx.minExternal, 0) && own.length && external.length < intOr(ctx.minExternal, 0)) concerns.push(`only ${external.length} independent source page(s) were read (aim for at least ${intOr(ctx.minExternal, 0)}): check the figures and recognitions the organisation claims against a registry, an index, an accreditation or ranking body, a government portal, a journal or credible news, and record what they state with their own page as the source`);
      const typed = findings.items.filter((item) => item.status === 'verified' && item.entity).length;
      if (intOr(ctx.minTyped, 0) && typed < intOr(ctx.minTyped, 0)) concerns.push(`only ${typed} fact(s) were recorded as typed records (aim for at least ${intOr(ctx.minTyped, 0)}): when you record a person, a figure, a project, a patent, an award, a facility, a collaboration or a milestone give entity_type and fields`);
      state.pushbacks = state.pushbacks || 0;
      // A gap in a required category is worth one more look even at the page cap (pages already read can be read again for free).
      if (concerns.length && state.pushbacks < intOr(ctx.maxPushbacks, 3) && (budgetLeft || (planGap && session.timeLeftMs > 60000))) {
        state.pushbacks += 1;
        return { accepted: false, error: `Not finished yet: ${concerns.join('; ')}. Budget left: ${session.limits.maxPages - session.counters.pages} pages, ${session.limits.maxSearches - session.counters.searches} searches. Do this now, then call finish_research again.` };
      }
      let officialUrl = '';
      if (args.official_url) { const page = session.getPage(args.official_url); if (page) { try { officialUrl = `${new URL(page.finalUrl || page.url).origin}/`; } catch { officialUrl = page.finalUrl || page.url; } } }
      Object.assign(state, {
        finished: true, summary: String(args.summary || '').slice(0, 1200), missing: Array.isArray(args.missing) ? args.missing.map((item) => String(item).slice(0, 200)).slice(0, 25) : [],
        organization: { name: String(args.organization_name || '').slice(0, 160), type: String(args.organization_type || '').slice(0, 80), location: String(args.location || '').slice(0, 160), officialUrl }
      });
      return { accepted: true };
    }
  };

  /**
   * Called by the agent loop after each turn. Returns a note when pages read at least one turn ago look relevant to a planned category that
   * still lacks verified facts, and nothing at all was recorded from them; each page is named once, irrelevant pages never.
   */
  function afterTurn() {
    turn += 1;
    const categories = ctx.plan?.categories || [];
    if (!categories.length || state.finished) return null;
    const settings = completeness.completenessSettings(ctx.env || process.env);
    // Categories that are not answered yet: by the subtopic verdict when the plan has subtopics, else by the facts-per-category rule.
    const verdict = new Map(completeness.evaluateCompleteness({ plan: { ...ctx.plan, categories }, findings: findings.items, missing: [], pages: session.counters.pages, settings }).categories.map((row) => [row.id, row]));
    const short = categories.filter((category) => !['covered', 'declared_missing'].includes(verdict.get(category.id)?.state) && !verdict.get(category.id)?.resolved);
    if (!short.length) return null;
    const cited = new Set(findings.items.map((item) => item.sourceUrl));
    const pages = [];
    for (const [url, entry] of readLog) {
      if (entry.nudged || entry.turn >= turn - 1 || cited.has(url)) continue;
      const about = short.map((category) => ({ category, score: completeness.pageRelevance(entry.page, category) })).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || (a.category.priority === 'required' ? -1 : 1));
      if (!about.length) continue;
      entry.nudged = true;
      pages.push({ url, title: entry.page.title, about: about.slice(0, 3).map((item) => `${item.category.label}${item.category.priority === 'required' ? ' (required)' : ''}`) });
      if (pages.length >= 4) break;
    }
    if (!pages.length) return null;
    state.extractionNudges = (state.extractionNudges || 0) + pages.length;
    return `READ BUT NOT RECORDED: you read these pages and recorded nothing from them, but they look relevant to categories that still lack verified facts:\n${pages.map((page) => `- ${page.url}${page.title ? ` ("${String(page.title).slice(0, 60)}")` : ''} -> ${page.about.join(', ')}`).join('\n')}\nBefore opening new pages: record their facts with save_finding, ONE fact per call and several calls per page, each with an exact quote (extract_content re-reads a page from the cache and costs no page budget). If a page has nothing usable after all, move on.`;
  }

  return { handlers, definitions: TOOL_DEFS, emit, afterTurn };
}

module.exports = { createToolbox, TOOL_DEFS, siteKey };
