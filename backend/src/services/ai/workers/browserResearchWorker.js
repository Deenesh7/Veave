/**
 * Browser research worker: before a site is planned or written, an AI agent drives a real Chromium browser (Playwright) to research the
 * organisation named in the request.
 *
 *   1. understand   the model reads the request and works out what is being researched (nothing is hardcoded per organisation)
 *   2. launch       one isolated, headless Chromium for this job (visible when RESEARCH_BROWSER_HEADED=true)
 *   3. research     the model calls the browser tools (search_web, open_page, extract_content, get_internal_links, discover_images,
 *                   inspect_image, navigate_to_page, capture_screenshot ...) in whatever order it decides, within hard budgets
 *   4. structure    a research object: organisation, sections of verified facts with their sources, unverified facts, missing
 *                   information, validated images, design signals
 *   5. images       the selected, validated images are saved as project assets in the same form the rest of the pipeline uses
 *
 * It returns data and never edits the job or the generation prompt; the orchestrator decides what a failure means.
 */
const openrouterService = require('../openrouterService');
const entityImages = require('../entityImages');
const { ResearchSession, researchLimits } = require('../research/browser/session');
const { createToolbox } = require('../research/browser/tools');
const { runResearchAgent } = require('../research/browser/agent');
const { FindingsBook, buildResearchObject, labelOf } = require('../research/browser/researchObject');
const { ImageBook } = require('../research/browser/images');
const { ResearchProgress } = require('../research/browser/progress');
const { classifyHost, hostOf } = require('../research/browser/search');
const imageDiscovery = require('../research/browser/imageDiscovery');
const siteExplorer = require('../research/browser/siteExplorer');
const contentCapture = require('../research/contentCapture');
const verification = require('../research/verification');
const contentPlanner = require('../research/contentPlanner');
const knowledgeBase = require('../research/knowledgeBase');
const { makeAsk: makeContentAsk } = require('./modelClients');

const enabled = (value) => String(value ?? 'true').toLowerCase() !== 'false';
const GENERIC = new Set(['the', 'and', 'for', 'of', 'in', 'a', 'an', 'college', 'university', 'school', 'institute', 'institution', 'hospital', 'medical', 'website', 'site', 'web', 'page', 'create', 'build', 'make', 'complete', 'full', 'new', 'modern', 'professional', 'official', 'company', 'business', 'clinic', 'centre', 'center', 'academy', 'group', 'limited', 'ltd', 'pvt', 'inc', 'corp', 'about', 'with', 'that', 'this', 'please', 'generate', 'design', 'institutional', 'portal', 'landing']);

function parseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/** Distinctive words of the organisation's name (used to recognise its own website and its own pictures). */
function nameTokens(name, extra = []) {
  const tokens = [...String(name || '').split(/[^A-Za-z0-9]+/), ...extra].map((word) => word.toLowerCase()).filter((word) => word.length >= 3 && !GENERIC.has(word));
  return [...new Set(tokens)].slice(0, 6);
}

/** Step 1: what is being researched. The model decides; a plain reading of the request is the fallback. */
async function understandRequest({ prompt, ask, mode = 'create', projectName = '' }) {
  let data = null;
  const editNote = mode === 'edit'
    ? ` The request is an instruction to EDIT an existing website${projectName ? ` named "${String(projectName).slice(0, 80)}"` : ''}. Name an organization only when carrying it out needs real facts or real pictures about an organisation, person, place or product (for example "add the faculty page", "write our history", "add real photos of the campus"; for "our/the site" use the website's own name). For styling, layout, wording, colour, bug-fix or other generic interface edits, answer with an empty "organization".`
    : '';
  if (ask) {
    try {
      data = parseJson(await ask(
        `You read a website request and say what must be researched on the web.${editNote} Reply with JSON only: {"organization": "exact name or the main subject", "type": "e.g. medical college, restaurant, law firm, software company", "location": "city/country if stated or well known from the request, else empty", "official_url": "only if the request contains an address, else empty", "name_tokens": ["distinctive words of the name, not generic words like college or company"], "topics": ["the kinds of information a visitor of this kind of website needs and that should be looked up"], "wants_images": true}`,
        String(prompt).slice(0, 2500)
      ));
    } catch (error) { if (/abort|cancel/i.test(error?.message || '')) throw error; }
  }
  const quoted = /["“']([^"”']{3,80})["”']/.exec(prompt)?.[1];
  const capitalised = (String(prompt).match(/\b(?:[A-Z][\w&'.-]+(?:\s+(?:of|and|&|the)\s+|\s+))+[A-Z][\w&'.-]+/g) || []).sort((a, b) => b.length - a.length)[0];
  const organization = String(data?.organization || (mode === 'edit' ? '' : (quoted || capitalised || ''))).trim().slice(0, 160);
  return {
    organization, type: String(data?.type || '').slice(0, 80), location: String(data?.location || '').slice(0, 120),
    officialUrl: /^https?:\/\//i.test(data?.official_url || '') ? data.official_url : (/https?:\/\/[^\s)]+/i.exec(prompt) || [''])[0],
    nameTokens: nameTokens(organization, Array.isArray(data?.name_tokens) ? data.name_tokens : []),
    topics: Array.isArray(data?.topics) ? data.topics.map((topic) => String(topic).slice(0, 100)).slice(0, 16) : [],
    wantsImages: data?.wants_images !== false
  };
}

/** Does the request name something that can be researched at all? */
function worthResearching(analysis) { return Boolean(analysis.organization) && analysis.nameTokens.length > 0; }

const short = (url) => { try { const u = new URL(url); return `${u.hostname.replace(/^www\./, '')}${u.pathname.length > 1 ? u.pathname.slice(0, 40) : ''}`; } catch { return String(url).slice(0, 60); } };

/** The step line + stage updates for what the browser just did. */
function trackEvents({ progress, session, findings, images, step }) {
  const state = { firstPage: false, officialFound: false };
  return (event) => {
    switch (event.type) {
      case 'searching': progress.begin('search', `“${event.query.slice(0, 70)}”`); step(`Searching the web: “${event.query.slice(0, 80)}”`); break;
      case 'searched': progress.detail('search', `${session.counters.searches} search${session.counters.searches === 1 ? '' : 'es'} · last: ${event.results} results via ${event.engine} in ${((event.ms || 0) / 1000).toFixed(1)}s`); break;
      case 'opening': step(`Opening ${short(event.url)}...`); break;
      case 'page': {
        const host = hostOf(event.url);
        if (!state.firstPage) {
          state.firstPage = true;
          if (session.counters.searches) progress.complete('search', `${session.counters.searches} search${session.counters.searches === 1 ? '' : 'es'}`);
          else progress.skip('search', 'the address was already known');
        }
        const tier = classifyHost(host, session.orgTokens || []);
        if (!state.officialFound && ['official', 'government', 'academic'].includes(tier)) { state.officialFound = true; progress.begin('official', host.replace(/^www\./, '')); progress.complete('official', host.replace(/^www\./, '')); }
        progress.begin('explore', `${session.counters.pages} page${session.counters.pages === 1 ? '' : 's'} read · ${short(event.url)}`);
        step(`Reading ${short(event.url)}${event.title ? ` — ${event.title.slice(0, 60)}` : ''}`);
        break;
      }
      case 'finding': { const c = findings.counts(); progress.begin('collect', `${c.verified} verified fact${c.verified === 1 ? '' : 's'}${c.unverified ? ` · ${c.unverified} unverified` : ''}`); step(`Collecting information (${c.verified} verified facts)...`); break; }
      case 'image_search': progress.begin('images', `searching images: “${event.query.slice(0, 60)}”`); step(`Searching for images: “${event.query.slice(0, 70)}”`); break;
      case 'inspecting_image': progress.begin('validate_images', 'checking each image'); step('Validating a candidate image...'); break;
      case 'inspected_image': { const all = [...images.byUrl.values()]; progress.begin('validate_images', `${all.filter((item) => item.valid).length} valid of ${all.length} inspected`); break; }
      case 'image_selected': progress.begin('images', `${images.selected.length} image${images.selected.length === 1 ? '' : 's'} selected`); break;
      case 'screenshot': step(`Looking at the visual identity of ${short(event.url)}...`); break;
      default: break;
    }
  };
}

/** The research as written into the generation prompt: facts with their sources, what is unverified, what is missing. */
function buildResearchBlock(research, { maxChars = 12000 } = {}) {
  if (!research) return '';
  const org = research.organization;
  const lines = ['WEB RESEARCH (collected live by a browser from the pages cited below; this is the ONLY source of factual claims about the organisation):'];
  lines.push(`ORGANISATION: ${org.name || 'unknown'}${org.type ? ` (${org.type})` : ''}${org.officialUrl ? ` | official website: ${org.officialUrl}` : ''}${org.location ? ` | location: ${org.location}` : ''}`);
  const contact = [research.contact.address, ...research.contact.phones, ...research.contact.emails].filter(Boolean);
  if (contact.length) lines.push(`CONTACT (from the site): ${contact.join(' | ')}`);
  if (research.summary) lines.push(`RESEARCH SUMMARY: ${research.summary}`);
  let used = lines.join('\n').length;
  const keys = Object.keys(research.sections).filter((key) => research.sections[key].length);
  for (const key of keys) {
    const block = [`\n## ${labelOf(key)}`];
    for (const fact of research.sections[key].slice(0, 12)) block.push(`- ${fact.claim.slice(0, 420)} [source: ${fact.sourceUrl}]${fact.corroborated ? ' (confirmed by a second source)' : ''}`);
    const text = block.join('\n');
    if (used + text.length > maxChars) break;
    lines.push(text);
    used += text.length;
  }
  if (research.unverifiedFacts.length) lines.push(`\nUNVERIFIED (seen but not confirmed by evidence on the page: do NOT state as fact):\n${research.unverifiedFacts.slice(0, 8).map((fact) => `- ${fact.claim.slice(0, 200)}`).join('\n')}`);
  if (research.missingInformation.length) lines.push(`\nNOT FOUND (do not invent any of this; leave it out or use neutral wording that claims nothing specific; never fake names, numbers, dates or testimonials):\n${research.missingInformation.slice(0, 14).map((gap) => `- ${gap}`).join('\n')}`);
  const palette = research.design.palettes.find((item) => item.colors?.length);
  if (palette || research.design.navigation.length) {
    lines.push(`\nORGANISATION IDENTITY (measured from its own website; let the design reflect it, do not copy its layout):${palette ? `\n- colours seen: ${palette.colors.map((color) => `${color.hex} (${color.share}%)`).join(', ')}${palette.description ? `\n- look and feel: ${palette.description}` : ''}` : ''}${research.design.navigation.length ? `\n- the organisation's own menu labels: ${research.design.navigation.slice(0, 14).join(', ')}` : ''}`);
  }
  lines.push('\nRESEARCH RULES: write every factual statement from the facts above, in your own words and with the organisation\'s real names, programmes, places and figures. Do not add facts that are not above. Real researched images (below, when present) are the organisation\'s own or credited third-party pictures; never describe a picture as showing something it does not.');
  return lines.join('\n');
}

/** A short factual brief the page planner reads together with the request. */
function planningBrief(research) {
  if (!research) return '';
  const present = Object.keys(research.sections).filter((key) => research.sections[key].length).map((key) => `${labelOf(key)} (${research.sections[key].length} facts)`);
  return `RESEARCHED MATERIAL AVAILABLE for ${research.organization.name || 'the organisation'}: ${present.join('; ') || 'none'}. NOT FOUND: ${research.missingInformation.slice(0, 8).join('; ') || 'nothing notable'}. Images found: ${research.images.map((image) => image.section).join(', ') || 'none'}. Plan sections only for content that exists or can be written without inventing facts.`;
}

/** Selected images -> project assets (the same shape the entity-image stage produces), annotated with their research evidence. */
async function materializeImages({ images, orgName, deps = {} }) {
  const materialize = deps.materializeAssets || entityImages.materializeAssets;
  const picked = images.selected.filter((item) => item.buffer);
  if (!picked.length) return { assets: [], files: [] };
  const raws = picked.map((item) => ({
    buffer: item.buffer, entity: orgName || 'Organisation', entityType: 'organization', kind: item.section === 'logo' ? 'logo' : 'photo', url: item.url, pageUrl: item.sourcePage,
    title: `${item.section}${item.note ? `: ${item.note}` : ''}`.slice(0, 120), source: item.sourceHost,
    identity: { level: item.ownership === 'organisation-source' ? 'high' : 'medium', tier: item.tier, host: item.sourceHost, via: [item.ownership === 'organisation-source' ? 'the organisation\'s own page' : 'third-party page naming the organisation'] }
  }));
  const out = await materialize({ assets: raws });
  out.assets.forEach((asset) => {
    // A prefix keeps these files apart from the pictures of the named-subject stage (same organisation name, same numbering).
    const oldPath = asset.path;
    const id = `research-${asset.id}`;
    const path = `public/assets/images/${id}.webp`;
    Object.assign(asset, { id, path, publicPath: `/${path.slice('public/'.length)}`, url: `/${path.slice('public/'.length)}` });
    const file = out.files.find((entry) => entry.path === oldPath);
    if (file) file.path = path;
    const item = picked.find((entry) => entry.url === asset.sourceUrl);
    if (!item) return;
    Object.assign(asset, {
      researchSection: item.section, relevance: item.relevance, ownership: item.ownership, licenseStatus: item.license?.status, license: item.license?.detail || asset.license,
      provider: item.sourceHost || asset.provider, sourcePage: item.sourcePage || asset.sourcePage, usedFor: item.usedFor,
      alt: item.ownership === 'organisation-source' ? (item.note || asset.alt) : `${item.note || asset.alt} (photo from ${item.sourceHost})`.slice(0, 200)
    });
  });
  return out;
}

/**
 * @param input { prompt, signal, log, ask(system,user)|null, vision|null, progress: ResearchProgress, onStep(text), env, model, wantsNoImages, limits? }
 * @param deps  { service, createSession, runAgent, materializeAssets }  (injected for tests)
 * @returns {Promise<null | { research, researchBlock, planningBrief, entityLocal, officialUrl, analysis }>}  null when the request names nothing to research
 */
async function runBrowserResearch(input, deps = {}) {
  const { mode = 'create', projectName = '', prompt, signal = null, log = null, ask = null, vision = null, progress = new ResearchProgress(), onStep = () => {}, env = process.env, model, wantsNoImages = false } = input;
  const service = deps.service || openrouterService;
  const step = (() => { let last = 0; return (text) => { const now = Date.now(); if (now - last > 700) { last = now; try { onStep(text); } catch { /* progress text is advisory */ } } }; })();

  progress.begin('understand', 'reading your request');
  step('Understanding your prompt...');
  // A follow-up run (more pictures, a fresh image search) already knows the organisation: nothing is read or guessed again.
  const analysis = input.known ? { organization: input.known.organization, type: input.known.type || '', location: '', officialUrl: input.known.officialUrl || '', nameTokens: input.known.nameTokens?.length ? input.known.nameTokens : nameTokens(input.known.organization), topics: [], wantsImages: true } : await understandRequest({ prompt, ask, mode, projectName });
  if (!worthResearching(analysis)) { progress.skip('understand', 'nothing specific to research'); progress.settleResearch(); return null; }
  progress.complete('understand', `${analysis.organization}${analysis.type ? ` · ${analysis.type}` : ''}`);
  signal?.throwIfAborted();

  const limits = researchLimits(env, input.limits || {});
  const stop = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limits.totalTimeoutMs + 45000 + (Number.parseInt(env.RESEARCH_IMAGE_STAGE_MS, 10) || 120000))]);
  const session = (deps.createSession || ((options) => new ResearchSession(options)))({ env, limits, signal: stop, log, validate: deps.validate || null });
  session.orgTokens = analysis.nameTokens;
  const book = new FindingsBook(session);
  book.setPlace(analysis.location);
  const images = new ImageBook();
  // Pictures the owner already reviewed are never offered again.
  for (const url of input.excludeUrls || []) images.set(url, { url, valid: false, reasons: ['already in the image review'], section: 'general' });
  const state = { finished: false, palettes: [], organization: null, summary: '', missing: [] };
  const tracker = trackEvents({ progress, session, findings: book, images, step });
  session.onEvent = tracker;
  const toolbox = createToolbox({ session, findings: book, images, orgTokens: analysis.nameTokens, vision, state, onEvent: tracker, wantsImages: analysis.wantsImages && !wantsNoImages, minFacts: input.focus === 'images' ? 0 : env.RESEARCH_MIN_FACTS, minPages: input.focus === 'images' ? 2 : env.RESEARCH_MIN_PAGES,
    // Coverage the research must reach before it may finish (while budget is left); all off unless configured, so existing callers behave as before.
    topics: analysis.topics, minTopicShare: input.focus === 'images' ? 0 : env.RESEARCH_MIN_TOPIC_SHARE, minExternal: input.focus === 'images' ? 0 : env.RESEARCH_MIN_EXTERNAL, minTyped: input.focus === 'images' ? 0 : env.RESEARCH_MIN_TYPED, maxPushbacks: env.RESEARCH_MAX_PUSHBACKS });

  let agentResult;
  let explorerReport = null;
  let imageReport = null;
  try {
    progress.begin('launch', env.RESEARCH_BROWSER_HEADED === 'true' ? 'visible browser (debug mode)' : 'headless Chromium');
    step('Launching the research browser...');
    try { await session.start(); } catch (error) { progress.fail('launch', 'the browser could not start'); throw error; }
    progress.complete('launch', `${env.RESEARCH_BROWSER_HEADED === 'true' ? 'visible browser (debug mode)' : 'isolated headless Chromium'} · started in ${((session.timings.launchMs || 0) / 1000).toFixed(1)}s`);
    log?.info(`[RESEARCH] Chromium started in ${session.timings.launchMs}ms`);
    agentResult = await (deps.runAgent || runResearchAgent)({
      prompt, analysis: { focus: input.focus || undefined, organization: analysis.organization, type: analysis.type, location: analysis.location, address_in_request: analysis.officialUrl || undefined, topics_to_consider: analysis.topics, wants_images: analysis.wantsImages && !wantsNoImages },
      toolbox, ctx: { session, state }, service, model, signal: stop, limits, log
    });
    // The research is only counted as done when pages were really read and facts really recorded. When the agent stopped early, the
    // site explorer searches for the official website, opens its pages by following the menu and records verified findings from each.
    if (input.focus !== 'images' && !stop.aborted && String(env.RESEARCH_EXPLORER ?? 'true').toLowerCase() !== 'false' && (session.counters.pages < 3 || book.counts().verified < 3)) {
      progress.begin('explore', 'the agent stopped early: exploring the official website');
      step('Exploring the official website...');
      try {
        const organisationName = state.organization?.name || analysis.organization;
        explorerReport = await siteExplorer.exploreOfficialSite({ session, book, organisation: organisationName, orgTokens: analysis.nameTokens, location: state.organization?.location || analysis.location, officialUrl: state.organization?.officialUrl || analysis.officialUrl, ask, onEvent: tracker, env });
        log?.info(`[RESEARCH] explorer: ${explorerReport.opened.filter((item) => item.ok).length} page(s) opened, ${explorerReport.extracted.length} page(s) read for facts, ${explorerReport.searches.length} search(es); official site: ${explorerReport.official || 'not found'}`);
      } catch (error) {
        if (signal?.aborted) throw error;
        log?.warn(`[RESEARCH] explorer stopped: ${error.message}`);
      }
    }
    // Dedicated image discovery: whatever the agent chose to do, the organisation's own pictures are looked for (its pages, then browser image
    // searches per kind of picture) and every candidate is inspected. Not used for edits: they never save pictures.
    if (mode === 'create' && analysis.wantsImages && !wantsNoImages && input.dedicatedImages !== false && String(env.RESEARCH_DEDICATED_IMAGES ?? 'true').toLowerCase() !== 'false' && !stop.aborted) {
      progress.begin('images', 'looking for the organisation\'s own pictures');
      step('Discovering images of the organisation...');
      try {
        const organisationName = state.organization?.name || analysis.organization;
        const kinds = input.imageQuery ? undefined : await imageDiscovery.chooseKinds({ ask, organisation: organisationName, type: state.organization?.type || analysis.type, prompt, topics: analysis.topics, findings: book.items.filter((item) => item.status === 'verified').map((item) => item.claim) });
        const report = imageReport = await imageDiscovery.discoverImages({ session, book: images, organisation: organisationName, orgTokens: analysis.nameTokens, query: input.imageQuery || '', kinds, onEvent: tracker, env });
        log?.info(`image discovery: ${report.valid} valid of ${report.inspected} inspected (${report.candidates} candidates, ${report.searches} image searches).`);
        progress.detail('images', `${report.valid} validated picture${report.valid === 1 ? '' : 's'} found`);
      } catch (error) {
        if (signal?.aborted) throw error;
        log?.warn(`image discovery stopped: ${error.message}`);
      }
    }
  } finally {
    progress.settleResearch();
    await session.close();
  }
  signal?.throwIfAborted();
  const counts = book.counts();
  const discovered = [...images.byUrl.values()].filter((item) => item.valid && item.buffer).length;
  // Honest status: tool calls are not research. It is complete only with pages read and facts recorded.
  const researchStatus = session.counters.pages >= 3 && counts.verified >= 3 ? 'completed' : (session.counters.pages >= 1 && counts.verified + counts.unverified > 0 ? 'partial' : 'insufficient');
  const statusReason = researchStatus === 'completed' ? '' : `${session.counters.pages} page(s) read and ${counts.verified} verified finding(s) (at least 3 of each are needed)`;
  log?.info(`[RESEARCH] ${researchStatus}: stop=${agentResult.stopReason}, ${agentResult.toolCalls} tool calls, ${session.counters.searches} web searches, ${session.counters.pages} pages read, ${counts.verified} verified and ${counts.unverified} unverified findings${statusReason ? ` (${statusReason})` : ''}`);
  log?.info(`[IMAGE_DISCOVERY] ${analysis.organization}: ${imageReport ? imageReport.candidates : 0} candidates, ${session.counters.imageInspections} inspected, ${discovered} technically valid, ${images.selected.length} chosen by the agent, ${images.rejected.length} rejected`);

  const organization = { ...(state.organization || {}), name: state.organization?.name || analysis.organization, type: state.organization?.type || analysis.type, location: state.organization?.location || analysis.location };
  const research = buildResearchObject({
    prompt, organization, summary: state.summary, missing: state.missing, findings: book, images, session, orgTokens: analysis.nameTokens, palettes: state.palettes, topics: analysis.topics,
    stopReason: agentResult.stopReason, stats: { iterations: agentResult.iterations, toolCalls: agentResult.toolCalls, trace: agentResult.trace, status: researchStatus, statusReason, explorer: explorerReport, imageDiscovery: imageReport, imagesDiscovered: discovered }
  });
  research.timings = session.timings;
  for (const item of session.timings.searches) log?.info(`[RESEARCH] search “${String(item.query).slice(0, 60)}” → ${item.engine || 'FAILED'} in ${item.ms}ms (${(item.tried || []).map((t) => `${t.engine}: ${t.outcome} ${t.ms}ms`).join('; ')})`);
  // The typed knowledge base: people, figures, projects, patents, awards, facilities ... as separate records, each with its source.
  let knowledge = null;
  if (input.focus !== 'images' && research.verifiedFacts.length) {
    progress.begin('organize', 'sorting the findings into people, figures, projects, awards and facilities');
    // The findings the agent did not type itself are typed by a model into whatever kinds of record they are (KNOWLEDGE_EXTRACTION=rules keeps the offline cues only).
    let typed = {};
    if (String(env.KNOWLEDGE_EXTRACTION || 'auto').toLowerCase() !== 'rules') {
      try { typed = await knowledgeBase.extractTypes({ research, ask: input.askKnowledge || input.askContent || (ask ? makeContentAsk({ model, maxTokens: 6000, signal }) : null), signal }); }
      catch (error) { if (signal?.aborted) throw error; log?.warn(`[KNOWLEDGE] the findings could not be typed by a model (${error.message}); the offline cues are used`); }
    }
    knowledge = knowledgeBase.buildKnowledgeBase({ research, orgTokens: analysis.nameTokens, typed });
    const broken = knowledgeBase.validateKnowledgeBase(knowledge);
    log?.info(`[KNOWLEDGE] ${knowledge.stats.records} record(s) from ${knowledge.stats.facts} verified fact(s): ${Object.entries(knowledge.stats.byType).map(([type, count]) => `${count} ${type}`).join(', ') || 'none'}; ${knowledge.stats.duplicatesMerged} duplicate(s) merged, ${knowledge.stats.conflicts} unresolved conflict(s), ${knowledge.dropped.length} dropped${broken.length ? `; INVALID: ${broken.slice(0, 3).join('; ')}` : ''}`);
  }
  // Verify, organise and map the researched content (new websites only: an edit needs the facts, not a whole content plan).
  let captured = null; let checks = null; let contentPlan = null;
  if (mode === 'create' && input.focus !== 'images' && (book.items.length || session.pages.size)) {
    progress.begin('verify', 'checking identity, dates, conflicts and repeated statements');
    step('Verifying the researched information...');
    captured = contentCapture.captureContent([...session.pages.values()], { orgTokens: analysis.nameTokens });
    checks = verification.verifyResearch({ findings: book.items, organisation: research.organization.name, orgTokens: analysis.nameTokens, pages: captured.pages });
    log?.info(`[RESEARCH] verification: ${checks.summary}`);
    progress.complete('verify', checks.ok ? 'consistent' : `${checks.conflicts.length} conflict(s), ${checks.dateIssues.length} date problem(s)${checks.identity.ok ? '' : ', identity not confirmed'}`);
    progress.begin('organize', `${captured.stats.sections} sections from ${captured.stats.pages} pages`);
    log?.info(`[RESEARCH] content captured: ${captured.stats.pages} page(s), ${captured.stats.sections} section(s), ${captured.stats.furnitureLinesRemoved} repeated site lines and ${captured.stats.duplicateParagraphsRemoved} duplicate paragraph(s) removed`);
    progress.complete('organize', `${captured.stats.sections} sections kept from ${captured.stats.pages} pages`);
    progress.begin('map', 'writing the pages from the researched material');
    step('Mapping the researched content to website pages...');
    try {
      contentPlan = await contentPlanner.planContent({ research, captured, verification: checks, ask: input.askContent || (ask ? makeContentAsk({ model, maxTokens: 9000, signal }) : null) });
      log?.info(`[RESEARCH] content plan (${contentPlan.source}): ${contentPlan.stats.pages} page(s), ${contentPlan.stats.sections} section(s) from ${contentPlan.stats.facts} fact(s) and ${contentPlan.stats.blocks} text block(s); ${contentPlan.stats.removed} unsupported or repeated item(s) removed; ${contentPlan.missingInformation.length} missing item(s)`);
      progress.complete('map', `${contentPlan.stats.pages} pages, ${contentPlan.stats.sections} sections`);
    } catch (error) {
      if (signal?.aborted) throw error;
      log?.warn(`[RESEARCH] content mapping failed: ${error.message}`);
      progress.fail('map', 'the content could not be mapped');
    }
  } else { progress.skip('verify', 'not needed'); progress.skip('organize', 'not needed'); progress.skip('map', 'not needed'); }
  const entityLocal = wantsNoImages || input.saveImages === false ? { assets: [], files: [] } : await materializeImages({ images, orgName: research.organization.name, deps });
  // Not stored on the job: what a caller that builds its own prompt (the template studio) needs from the pages that were read.
  const tables = [...new Set(session.pages.values())].flatMap((page) => (page.tables || []).map((table) => ({ source: page.finalUrl || page.url, caption: table.caption, header: table.header, rows: table.rows.slice(0, 30) }))).slice(0, 10);
  const discoveredImages = [...images.byUrl.values()].filter((item) => item.valid && item.buffer);
  // Pictures of this organisation already stored in S3 join the new ones (so they are offered and used first); the new ones are recorded for next time.
  if (!input.noStore && research.organization.name && !wantsNoImages) {
    const store = require('../../storage/researchImageStore');
    const stored = await store.loadImages(research.organization.name);
    for (const image of stored) if (!discoveredImages.some((item) => item.sha256 === image.sha256)) discoveredImages.push(image);
    await store.saveManifest(research.organization.name, discoveredImages);
  }
  return { knowledge, discoveredImages, selectedImages: images.selected, tables, research, researchBlock: buildResearchBlock(research, { maxChars: contentPlan?.pages?.length ? 5000 : 12000 }), planningBrief: [planningBrief(research), contentPlanner.contentBrief(contentPlan)].filter(Boolean).join(' '), contentPlan, contentBlock: contentPlanner.contentBlock(contentPlan), capturedContent: captured, checks, entityLocal, officialUrl: research.organization.officialUrl, analysis, evidence: { verified: book.counts().verified, pages: session.counters.pages } };
}

/** The part of the research that is stored on the job (no image bytes). */
function researchRecord(result) {
  if (!result) return null;
  return { ...result.research, knowledge: result.knowledge ? knowledgeBase.summarizeKnowledge(result.knowledge) : undefined, images: result.research.images.map((image) => ({ ...image })), savedImages: (result.entityLocal?.assets || []).map(({ id, publicPath, researchSection, sourcePage, width, height, ownership, licenseStatus }) => ({ id, publicPath, researchSection, sourcePage, width, height, ownership, licenseStatus })) };
}

module.exports = { runBrowserResearch, researchRecord, buildResearchBlock, planningBrief, understandRequest, nameTokens, materializeImages, enabled };
