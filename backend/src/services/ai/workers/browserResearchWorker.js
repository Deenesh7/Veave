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
const researchPolicy = require('../research/researchPolicy');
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
const harvest = require('../research/harvest');
const identity = require('../research/identity');
const { listItemsOf } = require('../research/listItems');
const contentPlanner = require('../research/contentPlanner');
const profiler = require('../../../utils/jobProfiler');
const knowledgeBase = require('../research/knowledgeBase');
const researchPlan = require('../research/researchPlan');
const completeness = require('../research/completeness');
const traceability = require('../research/traceability');
const { makeAsk: makeContentAsk } = require('./modelClients');

const enabled = (value) => String(value ?? 'true').toLowerCase() !== 'false';
const GENERIC = new Set(['the', 'and', 'for', 'of', 'in', 'a', 'an', 'college', 'university', 'school', 'institute', 'institution', 'hospital', 'medical', 'website', 'site', 'web', 'page', 'create', 'build', 'make', 'complete', 'full', 'new', 'modern', 'professional', 'official', 'company', 'business', 'clinic', 'centre', 'center', 'academy', 'group', 'limited', 'ltd', 'pvt', 'inc', 'corp', 'about', 'with', 'that', 'this', 'please', 'generate', 'design', 'institutional', 'portal', 'landing']);

/** The first web address the owner wrote (trailing punctuation is not part of it). */
const givenUrl = (text) => ((/https?:\/\/[^\s)"'<>]+/i.exec(String(text || '')) || [''])[0]).replace(/[.,;:!?]+$/, '');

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
async function understandRequest({ prompt, ask, mode = 'create', projectName = '', organization: knownName = '', log = null }) {
  let data = null;
  const editNote = mode === 'edit'
    ? ` The request is an instruction to EDIT an existing website${projectName ? ` named "${String(projectName).slice(0, 80)}"` : ''}. Name an organization only when carrying it out needs real facts or real pictures about an organisation, person, place or product (for example "add the faculty page", "write our history", "add real photos of the campus"; for "our/the site" use the website's own name). For styling, layout, wording, colour, bug-fix or other generic interface edits, answer with an empty "organization".`
    : '';
  // The reading is asked again once when its answer cannot be used (an error or a reply that is not JSON): a failed reading must not turn
  // a request for a named organisation into "nothing to research".
  for (let attempt = 1; ask && !data && attempt <= 2; attempt += 1) {
    try {
      data = parseJson(await ask(
        `You read a website request and say what must be researched on the web.${editNote} Reply with JSON only: {"organization": "exact name or the main subject", "type": "e.g. medical college, restaurant, law firm, software company", "location": "city/country as written in the request if stated, or well known, else empty", "location_names": ["every other name or spelling of that place, such as a former or local name of a renamed city; empty if none"], "official_url": "only if the request contains an address, else empty", "name_tokens": ["distinctive words of the name, not generic words like college or company"], "topics": ["the kinds of information a visitor of this kind of website needs and that should be looked up"], "wants_images": true}`,
        String(prompt).slice(0, 2500)
      ));
    } catch (error) { if (/abort|cancel/i.test(error?.message || '')) throw error; log?.warn(`[RESEARCH] the request could not be read (try ${attempt} of 2): ${error.message}`); }
    if (!data && attempt === 1) log?.warn('[RESEARCH] the reading of the request was not usable; asking once more');
  }
  const quoted = /["“']([^"”']{3,80})["”']/.exec(prompt)?.[1];
  const capitalised = (String(prompt).match(/\b(?:[A-Z][\w&'.-]+(?:\s+(?:of|and|&|the)\s+|\s+))+[A-Z][\w&'.-]+/g) || []).sort((a, b) => b.length - a.length)[0];
  // The organisation the caller already resolved (the job's target) comes before any guess from the wording: the first quoted text of a
  // research prompt is often the page's name ("About"), never the organisation.
  const organization = String(data?.organization || knownName || (mode === 'edit' ? '' : (quoted || capitalised || ''))).trim().slice(0, 160);
  return {
    organization, type: String(data?.type || '').slice(0, 80), location: String(data?.location || '').slice(0, 120),
    locationNames: (Array.isArray(data?.location_names) ? data.location_names : []).map((name) => String(name || '').slice(0, 60)).filter(Boolean).slice(0, 6),
    // An address the owner wrote is the official site; the reading's own guess is only a hint (never treated as verified).
    officialUrl: givenUrl(prompt) || (/^https?:\/\//i.test(data?.official_url || '') ? data.official_url : ''),
    officialUrlGiven: Boolean(givenUrl(prompt)),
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
  const { mode = 'create', projectName = '', prompt, signal = null, log: rawLog = null, ask = null, vision = null, progress = new ResearchProgress(), onStep = () => {}, env = process.env, model, wantsNoImages: wantsNoImagesInput = false } = input;
  const service = deps.service || openrouterService;
  // One id for the whole research: every log line carries it, and the stored trace and the job's coverage audit name it.
  const researchId = String(input.researchId || `R${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`).slice(0, 60);
  const log = rawLog ? { info: (m) => rawLog.info?.(`[${researchId}] ${m}`), warn: (m) => rawLog.warn?.(`[${researchId}] ${m}`), error: (m) => (rawLog.error || rawLog.warn)?.(`[${researchId}] ${m}`) } : null;
  const startedAt = new Date().toISOString();
  const step = (() => { let last = 0; return (text) => { const now = Date.now(); if (now - last > 700) { last = now; try { onStep(text); } catch { /* progress text is advisory */ } } }; })();

  // The capabilities this run may use come from the task's research plan, never from this worker's own reading of the request: content facts
  // and photographs are authorised apart, and a run that is authorised for neither does not start.
  const policy = input.policy;
  const permitContent = researchPolicy.permits(policy, 'content');
  const permitImages = researchPolicy.permits(policy, 'images');
  if (!permitContent && !permitImages) {
    researchPolicy.skipped(policy, 'content', 'browser-research'); researchPolicy.skipped(policy, 'images', 'browser-research');
    log?.info('[RESEARCH] not run: this task is authorised for neither content nor image research');
    progress.skip?.('understand', 'research is not needed for this task'); progress.settleResearch?.();
    return null;
  }
  if (permitContent) researchPolicy.assertPermitted(policy, 'content', 'browser-research'); else researchPolicy.skipped(policy, 'content', 'browser-research');
  if (permitImages) researchPolicy.assertPermitted(policy, 'images', 'browser-research-images'); else researchPolicy.skipped(policy, 'images', 'browser-research-images');
  const focus = permitContent ? input.focus : 'images';
  const wantsNoImages = wantsNoImagesInput || !permitImages;

  progress.begin('understand', 'reading your request');
  step('Understanding your prompt...');
  // A follow-up run (more pictures, a fresh image search) already knows the organisation: nothing is read or guessed again.
  const analysis = input.known ? { organization: input.known.organization, type: input.known.type || '', location: '', officialUrl: input.known.officialUrl || '', officialUrlGiven: Boolean(input.known.officialUrl), nameTokens: input.known.nameTokens?.length ? input.known.nameTokens : nameTokens(input.known.organization), topics: [], wantsImages: true } : await understandRequest({ prompt, ask, mode, projectName, organization: input.organization || '', log });
  analysis.wantsImages = permitImages; // authorised photographs are searched for; unauthorised ones never, whatever the reading of the request says
  if (!worthResearching(analysis)) {
    // Never silent: a skipped research is why a page is written without verified facts.
    log?.warn(`[RESEARCH] skipped: nothing specific to research (organisation read as "${analysis.organization || ''}")`);
    progress.skip('understand', 'nothing specific to research'); progress.settleResearch(); return null;
  }
  // The research plan: what THIS website needs to know (categories with priorities, records, image needs, questions), made before browsing.
  // A new website only; an edit or a picture-only run keeps the request's own topics. Its categories become the topics every later check uses.
  let plan;
  if (mode === 'create' && focus !== 'images' && !input.known) {
    progress.detail?.('understand', 'planning what to research');
    step('Planning the research...');
    plan = await researchPlan.buildResearchPlan({ prompt, analysis, ask: input.askPlan || (ask ? (makeContentAsk({ model, maxTokens: 2500, signal }) || ask) : null) });
    if (plan.source === 'model') analysis.topics = researchPlan.topicsOf(plan);
  } else plan = researchPlan.fallbackPlan(analysis, focus === 'images' ? 'picture-only run' : (mode === 'edit' ? 'edit of an existing website' : 'known organisation'));
  log?.info(`[RESEARCH_PLAN] ${analysis.organization}: ${researchPlan.describePlan(plan)}`);
  progress.complete('understand', `${analysis.organization}${analysis.type ? ` · ${analysis.type}` : ''}${plan.categories.length ? ` · ${plan.categories.length} things to research` : ''}`);
  signal?.throwIfAborted();

  const limits = researchLimits(env, input.limits || {});
  const stop = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limits.totalTimeoutMs + 45000 + (Number.parseInt(env.RESEARCH_IMAGE_STAGE_MS, 10) || 120000))]);
  const session = (deps.createSession || ((options) => new ResearchSession(options)))({ env, limits, signal: stop, log, validate: deps.validate || null });
  session.orgTokens = analysis.nameTokens;
  const book = new FindingsBook(session);
  // The place check accepts every name of the place (a renamed city's site may use its former name: Bengaluru / Bangalore).
  book.setPlace(analysis.location, analysis.locationNames || []);
  // Who the research is FOR: facts about another institution of the same family (Saveetha Engineering College for Saveetha Medical
  // College) are not verified, and the given official site is the primary source.
  book.setIdentity(analysis.organization, { officialUrl: analysis.officialUrlGiven ? analysis.officialUrl : '', orgTokens: analysis.nameTokens });
  session.identity = book.target;
  const images = new ImageBook();
  // Pictures the owner already reviewed are never offered again.
  for (const url of input.excludeUrls || []) images.set(url, { url, valid: false, reasons: ['already in the image review'], section: 'general' });
  const state = { finished: false, palettes: [], organization: null, summary: '', missing: [] };
  const tracker = trackEvents({ progress, session, findings: book, images, step });
  session.onEvent = tracker;
  const toolbox = createToolbox({ session, findings: book, images, orgTokens: analysis.nameTokens, vision, state, onEvent: tracker, plan, env, wantsImages: analysis.wantsImages && !wantsNoImages, minFacts: focus === 'images' ? 0 : env.RESEARCH_MIN_FACTS, minPages: focus === 'images' ? 2 : env.RESEARCH_MIN_PAGES,
    // Coverage the research must reach before it may finish (while budget is left); all off unless configured, so existing callers behave as before.
    topics: analysis.topics, minTopicShare: focus === 'images' ? 0 : env.RESEARCH_MIN_TOPIC_SHARE, minExternal: focus === 'images' ? 0 : env.RESEARCH_MIN_EXTERNAL, minTyped: focus === 'images' ? 0 : env.RESEARCH_MIN_TYPED, maxPushbacks: env.RESEARCH_MAX_PUSHBACKS });

  let agentResult;
  const gapRounds = [];
  const settings = completeness.completenessSettings(env);
  // Only a model-made plan has priorities to judge by; without one, the old minimum decides (as before the plan existed).
  // What gap rounds already looked for: a subtopic the agent then says is not published counts as unavailable (looked for twice), never before.
  const tried = new Set();
  const harvested = [];
  const conflictIds = () => {
    try { return new Set(verification.verifyResearch({ findings: book.items, pages: [] }).conflicts.flatMap((item) => [item.a?.id, item.b?.id]).filter(Boolean)); } catch { return new Set(); }
  };
  const evaluate = () => completeness.evaluateCompleteness({ plan: plan.source === 'model' ? plan : null, findings: book.items, missing: state.missing, images: { selected: images.selected }, pages: session.counters.pages, settings, tried, conflictIds: conflictIds() });
  let explorerReport = null;
  let imageReport = null;
  try {
    progress.begin('launch', env.RESEARCH_BROWSER_HEADED === 'true' ? 'visible browser (debug mode)' : 'headless Chromium');
    step('Launching the research browser...');
    try { await session.start(); } catch (error) { progress.fail('launch', 'the browser could not start'); throw error; }
    progress.complete('launch', `${env.RESEARCH_BROWSER_HEADED === 'true' ? 'visible browser (debug mode)' : 'isolated headless Chromium'} · started in ${((session.timings.launchMs || 0) / 1000).toFixed(1)}s`);
    log?.info(`[RESEARCH] Chromium started in ${session.timings.launchMs}ms`);
    // The official address the owner gave is read first, before any search: it is the primary source. A page that cannot be opened is
    // reported (never assumed to exist) and the research goes on from search results.
    let officialStatus = null;
    if (analysis.officialUrlGiven && focus !== 'images') {
      try {
        const page = await session.openPage(analysis.officialUrl, { via: 'official' });
        officialStatus = { url: page.finalUrl || page.url, ok: true };
        log?.info(`[RESEARCH] official website read first: ${officialStatus.url}`);
      } catch (error) {
        if (stop.aborted) throw error;
        officialStatus = { url: analysis.officialUrl, ok: false, reason: String(error.message).split('\n')[0].slice(0, 160) };
        log?.warn(`[RESEARCH] the official website ${analysis.officialUrl} could not be opened: ${officialStatus.reason}`);
      }
    }
    state.officialStatus = officialStatus;
    agentResult = await (deps.runAgent || runResearchAgent)({
      prompt, analysis: { focus: focus || undefined, organization: analysis.organization, type: analysis.type, location: analysis.location, address_in_request: analysis.officialUrl || undefined, ...(state.officialStatus ? { official_site: state.officialStatus.ok ? `already opened (${state.officialStatus.url}): read its pages and follow its menu first` : `could not be opened (${state.officialStatus.reason}); find the official site through search` } : {}), ...(plan.source === 'model' ? { research_plan: researchPlan.agentView(plan) } : { topics_to_consider: analysis.topics }), wants_images: analysis.wantsImages && !wantsNoImages },
      toolbox, ctx: { session, state }, service, model, signal: stop, limits, log
    });
    // Gap rounds: the plan is compared with what was recorded, and while REQUIRED categories still lack verified facts the agent is sent back for
    // exactly those (same browser, same budgets: pages and searches already spent stay spent). A round that adds nothing ends the rounds.
    if (mode === 'create' && focus !== 'images' && plan.source === 'model' && plan.categories.length && agentResult.stopReason !== 'model_error') {
      // The official address the first pass found aims the gap searches at the official site (site: queries).
      if (!plan.identity.officialUrl && state.organization?.officialUrl) plan.identity.officialUrl = state.organization.officialUrl;
      let evaluation = evaluate();
      log?.info(`[RESEARCH_COMPLETENESS] after the first pass: ${completeness.describe(evaluation)}`);
      // What the pages already read answer and the agent did not save: harvested word for word (same verification), before any gap round.
      // Official: by its address (classifyHost), or the very site the research established as the official one.
      const officialHost = (() => { try { return new URL(state.organization?.officialUrl || plan.identity?.officialUrl || analysis.officialUrl || '').hostname.replace(/^www\./, ''); } catch { return ''; } })();
      const official = (url) => ['official', 'government', 'academic'].includes(classifyHost(hostOf(url), analysis.nameTokens)) || (Boolean(officialHost) && String(hostOf(url) || '').replace(/^www\./, '') === officialHost);
      // The model confirms which candidate statements really answer (one short call a pass); without a model nothing is harvested.
      const confirm = harvest.confirmWith(ask, plan.identity?.organization || analysis.organization);
      const reap = async (when) => {
        if (!settings.harvest || !confirm) return 0;
        const result = await harvest.harvest({ plan, book, session, evaluation, isOfficial: official, nameWords: [plan.identity?.organization || ''], listItemsOf, limit: settings.harvestLimit, confirm });
        harvested.push({ when, candidates: result.candidates, confirmed: result.confirmed, saved: result.saved.length, refused: result.refused, subtopics: result.saved.map((item) => `${item.category} › ${item.subtopic}`) });
        if (result.candidates) log?.info(`[RESEARCH_HARVEST] ${when}: ${result.saved.length} statement(s) saved from pages already read (${result.candidates} candidate(s), ${result.confirmed} confirmed by the model, ${result.refused} refused by verification): ${result.saved.map((item) => `${item.subtopic} <- ${item.url}`).join(' ; ').slice(0, 500)}`);
        return result.saved.length;
      };
      if (await reap('after the first pass')) { evaluation = evaluate(); log?.info(`[RESEARCH_COMPLETENESS] after the harvest: ${completeness.describe(evaluation)}`); }
      for (let round = 0; round < settings.gapRounds; round += 1) {
        const gaps = completeness.requiredGaps(evaluation);
        if (!gaps.length) break;
        for (const gap of gaps) {
          tried.add(gap.id);
          const category = plan.categories.find((item) => item.id === gap.id);
          for (const sub of category?.subtopics || []) if ((gap.open || []).includes(sub.label)) tried.add(`${gap.id}:${sub.id}`);
        }
        const noPages = session.counters.pages >= limits.maxPages;
        if (stop.aborted || session.timeLeftMs < 60000 || (noPages && session.counters.searches >= limits.maxSearches)) { gapRounds.push({ round: round + 1, skipped: noPages ? 'page and search budgets used up' : 'too little time left', gaps: gaps.map((gap) => gap.label) }); log?.info(`[RESEARCH_GAP] round ${round + 1} not run: ${gapRounds[gapRounds.length - 1].skipped}; still open: ${gaps.map((gap) => gap.label).join(', ')}`); break; }
        progress.begin('collect', `researching ${gaps.length} missing topic${gaps.length === 1 ? '' : 's'}: ${gaps.map((gap) => gap.label).slice(0, 3).join(', ')}`);
        step(`Researching what is still missing: ${gaps.map((gap) => gap.label).slice(0, 3).join(', ')}...`);
        log?.info(`[RESEARCH_GAP] round ${round + 1}: ${gaps.map((gap) => `${gap.label} (${gap.state})`).join(', ')}; queries: ${evaluation.suggestedQueries.slice(0, 6).join(' | ')}`);
        const before = { verified: book.counts().verified, pages: session.counters.pages, organization: state.organization, summary: state.summary };
        state.finished = false;
        state.pushbacks = 0;
        const read = [...new Set([...session.pages.values()].map((page) => page.finalUrl || page.url))].slice(0, 25);
        const more = await (deps.runAgent || runResearchAgent)({
          prompt: `${completeness.gapPrompt(evaluation, plan, round)}

${gapBrief({ gaps, plan, session, book, limits, turns: settings.gapIterations, orgTokens: analysis.nameTokens })}

PAGES ALREADY READ (free to read again): ${read.join(' , ') || 'none'}

ORIGINAL REQUEST:
${prompt}`,
          analysis: { organization: state.organization?.name || analysis.organization, type: analysis.type, location: analysis.location, research_plan: researchPlan.agentView(plan), wants_images: false },
          toolbox, ctx: { session, state }, service, model, signal: stop, limits: { ...limits, maxIterations: settings.gapIterations }, log,
          stall: { turns: settings.gapStallTurns, measure: () => book.counts().verified + session.counters.pages } // a new fact or a new page is progress; re-reads, searches and refused finishes are not
        });
        if (!state.organization?.name && before.organization) state.organization = before.organization;
        if (!state.summary && before.summary) state.summary = before.summary;
        agentResult = { stopReason: more.stopReason, iterations: agentResult.iterations + more.iterations, toolCalls: agentResult.toolCalls + more.toolCalls, trace: [...agentResult.trace, ...more.trace].slice(0, 300) };
        evaluation = evaluate();
        await reap(`after gap round ${round + 1}`);
        const after = evaluate();
        const added = book.counts().verified - before.verified;
        gapRounds.push({ round: round + 1, gaps: gaps.map((gap) => gap.label), queries: evaluation.suggestedQueries.slice(0, 6), pagesRead: session.counters.pages - before.pages, newVerifiedFacts: added, turns: more.iterations, factsPerTurn: more.iterations ? Number((added / more.iterations).toFixed(2)) : 0, stillOpen: completeness.requiredGaps(after).map((gap) => gap.label), stopReason: more.stopReason });
        log?.info(`[RESEARCH_GAP] round ${round + 1} done: ${session.counters.pages - before.pages} page(s) read, ${added} new verified fact(s); still open: ${completeness.requiredGaps(after).map((gap) => gap.label).join(', ') || 'none'} (${completeness.describe(after)})`);
        evaluation = after;
        if (!added || more.stopReason === 'model_error') break;
      }
    }
    // The research is only counted as done when pages were really read and facts really recorded. When the agent stopped early, the
    // site explorer searches for the official website, opens its pages by following the menu and records verified findings from each.
    if (focus !== 'images' && !stop.aborted && String(env.RESEARCH_EXPLORER ?? 'true').toLowerCase() !== 'false' && (session.counters.pages < 3 || book.counts().verified < 3)) {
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
  // Honest status: tool calls are not research. With a plan, it is complete when the required categories have verified facts and the coverage
  // score is reached; without one, the old minimum (3 pages read, 3 verified facts) is all that can be judged.
  const finalEvaluation = evaluate();
  const researchStatus = finalEvaluation.status;
  const statusReason = finalEvaluation.reason;
  log?.info(`[RESEARCH_COMPLETENESS] final: ${completeness.describe(finalEvaluation)}${gapRounds.length ? `; ${gapRounds.length} gap round(s)` : ''}`);
  log?.info(`[RESEARCH] ${researchStatus}: stop=${agentResult.stopReason}, ${agentResult.toolCalls} tool calls, ${session.counters.searches} web searches, ${session.counters.pages} pages read, ${counts.verified} verified and ${counts.unverified} unverified findings${statusReason ? ` (${statusReason})` : ''}`);
  log?.info(`[IMAGE_DISCOVERY] ${analysis.organization}: ${imageReport ? imageReport.candidates : 0} candidates, ${session.counters.imageInspections} inspected, ${discovered} technically valid, ${images.selected.length} chosen by the agent, ${images.rejected.length} rejected`);

  // Official information wins: where the official site and another source disagree about a figure or a year, the other source's fact is
  // not used (it stays in the record as unverified, with the reason).
  try {
    const disagreements = verification.verifyResearch({ findings: book.items, pages: [] }).conflicts;
    for (const conflict of disagreements) {
      const a = book.items.find((item) => item.id === conflict.a?.id);
      const b = book.items.find((item) => item.id === conflict.b?.id);
      if (!a || !b) continue;
      const [official, other] = a.tier === 'official' && b.tier !== 'official' ? [a, b] : b.tier === 'official' && a.tier !== 'official' ? [b, a] : [null, null];
      if (official && other.status === 'verified') { other.status = 'unverified'; other.reason = `contradicted by the official site (${official.sourceUrl})`; log?.info(`[RESEARCH] ${other.id} overridden by the official site: ${other.claim.slice(0, 100)}`); }
    }
  } catch (error) { log?.warn(`[RESEARCH] official-source check skipped: ${error.message}`); }
  // Identity: was the target's own website really read? Research that never reached it is not a successful research of the target.
  const identityVerdict = identity.confirmIdentity({ pages: [...session.pages.values()], target: book.target || analysis.organization });
  if (state.officialStatus && !state.officialStatus.ok) identityVerdict.reasons.push(`the official website ${state.officialStatus.url} could not be opened (${state.officialStatus.reason})`);
  log?.info(`[RESEARCH_IDENTITY] ${analysis.organization}: ${identityVerdict.confirmed ? `confirmed (${identityVerdict.officialPages} page(s) of its own site read)` : `NOT confirmed: ${identityVerdict.reasons.join('; ')}`}`);
  const organization = { ...(state.organization || {}), name: state.organization?.name || analysis.organization, type: state.organization?.type || analysis.type, location: state.organization?.location || analysis.location };
  const research = buildResearchObject({
    prompt, organization, summary: state.summary, missing: state.missing, findings: book, images, session, orgTokens: analysis.nameTokens, palettes: state.palettes, topics: analysis.topics, completeness: finalEvaluation,
    stopReason: agentResult.stopReason, stats: { iterations: agentResult.iterations, toolCalls: agentResult.toolCalls, trace: agentResult.trace, status: researchStatus, statusReason, explorer: explorerReport, imageDiscovery: imageReport, imagesDiscovered: discovered, gapRounds, harvested, completenessScore: finalEvaluation.score }
  });
  research.timings = session.timings;
  research.plan = plan;
  research.identity = { ...identityVerdict, target: analysis.organization, officialUrl: analysis.officialUrl || state.organization?.officialUrl || '', official: state.officialStatus || null };
  research.researchId = researchId;
  for (const item of session.timings.searches) log?.info(`[RESEARCH] search “${String(item.query).slice(0, 60)}” → ${item.engine || 'FAILED'} in ${item.ms}ms (${(item.tried || []).map((t) => `${t.engine}: ${t.outcome} ${t.ms}ms`).join('; ')})`);
  // The typed knowledge base: people, figures, projects, patents, awards, facilities ... as separate records, each with its source.
  let knowledge = null;
  if (focus !== 'images' && research.verifiedFacts.length) {
    progress.begin('organize', 'sorting the findings into people, figures, projects, awards and facilities');
    // The findings the agent did not type itself are typed by a model into whatever kinds of record they are (KNOWLEDGE_EXTRACTION=rules keeps the offline cues only).
    knowledge = await profiler.stage('evidence_extraction', async () => {
      let typed = {};
      if (String(env.KNOWLEDGE_EXTRACTION || 'auto').toLowerCase() !== 'rules') {
        try { typed = await knowledgeBase.extractTypes({ research, ask: input.askKnowledge || input.askContent || (ask ? makeContentAsk({ model, maxTokens: 6000, signal }) : null), signal }); }
        catch (error) { if (signal?.aborted) throw error; log?.warn(`[KNOWLEDGE] the findings could not be typed by a model (${error.message}); the offline cues are used`); }
      }
      const built = knowledgeBase.buildKnowledgeBase({ research, orgTokens: analysis.nameTokens, typed });
      profiler.note({ records: built.records.length });
      return built;
    });
    const broken = knowledgeBase.validateKnowledgeBase(knowledge);
    log?.info(`[KNOWLEDGE] ${knowledge.stats.records} record(s) from ${knowledge.stats.facts} verified fact(s): ${Object.entries(knowledge.stats.byType).map(([type, count]) => `${count} ${type}`).join(', ') || 'none'}; ${knowledge.stats.duplicatesMerged} duplicate(s) merged, ${knowledge.stats.conflicts} unresolved conflict(s), ${knowledge.dropped.length} dropped${broken.length ? `; INVALID: ${broken.slice(0, 3).join('; ')}` : ''}`);
  }
  // The typed records as the writer receives them (grouped by plan category, required first, within a budget). What is left out for space is recorded.
  const knowledgeOut = knowledge ? traceability.knowledgeBlock(research, knowledge, { maxChars: Number.parseInt(env.RESEARCH_KNOWLEDGE_BLOCK_CHARS, 10) || 8000 }) : { block: '', included: [], omitted: [] };
  if (knowledge) {
    research.diagnostics.knowledgeForWriter = { included: knowledgeOut.included.length, omitted: knowledgeOut.omitted.slice(0, 40) };
    log?.info(`[RESEARCH_TRACE] ${knowledgeOut.included.length} of ${knowledge.records.length} verified record(s) given to the writer${knowledgeOut.omitted.length ? `; ${knowledgeOut.omitted.length} left out for space: ${knowledgeOut.omitted.slice(0, 6).map((item) => item.title).join(', ')}` : ''}`);
  }
  research.trace = researchTrace({ researchId, startedAt, plan, session, book, images, agentResult, gapRounds, harvested, evaluation: finalEvaluation, knowledge, knowledgeOut, state });
  // Verify, organise and map the researched content (new websites only: an edit needs the facts, not a whole content plan).
  let captured = null; let checks = null; let contentPlan = null;
  if (mode === 'create' && focus !== 'images' && (book.items.length || session.pages.size)) {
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
      contentPlan = await profiler.stage('content_planning', async () => {
        const planned = await contentPlanner.planContent({ research, captured, verification: checks, ask: input.askContent || (ask ? makeContentAsk({ model, maxTokens: 9000, signal }) : null) });
        profiler.note({ records: planned.stats?.facts, sections: planned.stats?.sections });
        return planned;
      });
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
  return { knowledgeBlock: knowledgeOut.block, knowledge, discoveredImages, selectedImages: images.selected, tables, research, researchBlock: buildResearchBlock(research, { maxChars: contentPlan?.pages?.length ? 5000 : 12000 }), planningBrief: [planningBrief(research), contentPlanner.contentBrief(contentPlan)].filter(Boolean).join(' '), contentPlan, contentBlock: contentPlanner.contentBlock(contentPlan), capturedContent: captured, checks, entityLocal, officialUrl: research.organization.officialUrl, analysis, evidence: { verified: book.counts().verified, pages: session.counters.pages } };
}

/**
 * What a gap round starts from, so it records before it browses: per missing category, what is already recorded and which pages already
 * read look relevant to it (those with nothing recorded from them first: re-reading them is free), then the budget that is left.
 */
function gapBrief({ gaps, plan, session, book, limits, turns, orgTokens = [] }) {
  const byId = new Map(plan.categories.map((category) => [category.id, category]));
  const cited = new Set(book.items.map((item) => item.sourceUrl));
  const pages = [...new Set(session.pages.values())];
  const lines = [];
  for (const gap of gaps) {
    const category = byId.get(gap.id);
    if (!category) continue;
    const recorded = book.items.filter((item) => completeness.relation(item, category) >= 1).slice(0, 3).map((item) => `${item.status === 'verified' ? 'verified' : 'UNVERIFIED'}: ${String(item.claim).slice(0, 140)}`);
    const relevant = pages.map((page) => ({ url: page.finalUrl || page.url, title: page.title, score: completeness.pageRelevance(page, category), cited: cited.has(page.finalUrl || page.url) }))
      .filter((item) => item.score > 0).sort((a, b) => Number(a.cited) - Number(b.cited) || b.score - a.score).slice(0, 5);
    // Links seen on the pages read and not opened yet that look like they hold the open subtopics (the official site's first).
    const open = (category.subtopics || []).filter((sub) => (gap.open || []).includes(sub.label));
    const leads = completeness.relevantLinks(pages, category, { open, isRead: (url) => Boolean(session.getPage(url)), official: (url) => ['official', 'government', 'academic'].includes(classifyHost(hostOf(url), orgTokens)), limit: 5 });
    const toAnswer = open.length ? open.map((sub) => sub.label) : (category.questions || []);
    lines.push(`* ${gap.label}\n  already recorded: ${recorded.length ? recorded.join(' | ') : 'nothing'}${toAnswer.length ? `\n  still to answer: ${toAnswer.join('; ')}` : ''}${leads.length ? `\n  unopened links that look relevant: ${leads.map((link) => `"${link.text}" ${link.url}`).join(' ; ')}` : ''}\n  relevant pages already read: ${relevant.length ? relevant.map((item) => `${item.url}${item.title ? ` ("${String(item.title).slice(0, 50)}")` : ''}${item.cited ? '' : ' [nothing recorded from it yet]'}`).join(' ; ') : 'none: search for it'}`);
  }
  const budget = `pages left ${Math.max(0, limits.maxPages - session.counters.pages)}, searches left ${Math.max(0, limits.maxSearches - session.counters.searches)}, turns ${turns}, about ${Math.round(Math.max(0, session.timeLeftMs) / 1000)}s`;
  return `WHAT IS KNOWN PER GAP:\n${lines.join('\n')}\n\nWORK IN THIS ORDER: (1) re-read the relevant pages already read that have nothing recorded (extract_content with a focus; served from the cache, no page budget) and save_finding every fact they hold for the gaps, one fact per call, with the subtopic it answers; (2) open the unopened links that look relevant (navigate_to_page), then search for each subtopic still open; (3) finish_research, naming in "missing" each subtopic the official sources really do not publish (it is reported as unavailable, never filled).\nBUDGET LEFT: ${budget}.`;
}

/**
 * Everything needed to tell why a website did or did not get a piece of information, in one record: the plan, the searches, the pages,
 * the tool calls that failed, why facts were refused, the gap rounds, the completeness verdict, the pictures, and what the writer was given.
 * (What the website finally shows is added by the job's coverage audit, under the same research id.)
 */
function researchTrace({ researchId, startedAt, plan, session, book, images, agentResult, gapRounds, harvested = [], evaluation, knowledge, knowledgeOut, state = {} }) {
  const unverified = book.items.filter((item) => item.status !== 'verified');
  const reasons = {};
  for (const item of unverified) { const key = String(item.reason || 'unknown').replace(/\d[\d,.]*/g, 'N').slice(0, 80); reasons[key] = (reasons[key] || 0) + 1; }
  const byTool = {};
  for (const call of agentResult.trace || []) byTool[call.tool] = (byTool[call.tool] || 0) + 1;
  return {
    researchId, startedAt, finishedAt: new Date().toISOString(), stopReason: agentResult.stopReason,
    plan: { source: plan.source, reason: plan.reason, categories: plan.categories.map(({ id, label, priority }) => ({ id, label, priority })), imageNeeds: plan.imageNeeds.length },
    queries: session.searches.map((search) => ({ query: search.query, engine: search.engine, results: search.results.length })).slice(0, 40),
    pagesVisited: session.visits.map(({ url, title, via }) => ({ url, title: String(title || '').slice(0, 80), via })).slice(0, 80),
    failures: session.failures.slice(0, 30),
    toolCalls: { total: agentResult.toolCalls, byTool, failed: (agentResult.trace || []).filter((call) => !call.ok).map(({ tool, target }) => ({ tool, target })).slice(0, 40) },
    facts: { verified: book.items.length - unverified.length, unverified: unverified.length, refusedBecause: reasons },
    gapRounds,
    harvested,
    efficiency: { harvestedFacts: book.items.filter((item) => item.origin === 'harvest' && item.status === 'verified').length, agentFacts: book.items.filter((item) => item.origin !== 'harvest' && item.status === 'verified').length, turns: agentResult.iterations, verifiedFacts: book.items.length - unverified.length, verifiedPerTurn: agentResult.iterations ? Number(((book.items.length - unverified.length) / agentResult.iterations).toFixed(2)) : 0, extractionReminders: state.extractionNudges || 0, listItemsKept: book.items.reduce((total, item) => total + (item.status === 'verified' && item.listItems ? item.listItems.length : 0), 0) },
    completeness: { status: evaluation.status, score: evaluation.score, reason: evaluation.reason, required: evaluation.required, categories: evaluation.categories.map(({ id, state, verified }) => ({ id, state, verified })) },
    images: { inspected: images.byUrl.size, valid: [...images.byUrl.values()].filter((item) => item.valid).length, selected: images.selected.length, rejected: images.rejected.length },
    writer: knowledge ? { records: knowledge.records.length, given: knowledgeOut.included.length, leftOutForSpace: knowledgeOut.omitted.length } : { records: 0, given: 0, leftOutForSpace: 0 }
  };
}

/** The part of the research that is stored on the job (no image bytes). */
function researchRecord(result) {
  if (!result) return null;
  return { ...result.research, knowledge: result.knowledge ? knowledgeBase.summarizeKnowledge(result.knowledge) : undefined, images: result.research.images.map((image) => ({ ...image })), savedImages: (result.entityLocal?.assets || []).map(({ id, publicPath, researchSection, sourcePage, width, height, ownership, licenseStatus }) => ({ id, publicPath, researchSection, sourcePage, width, height, ownership, licenseStatus })) };
}

module.exports = { runBrowserResearch, researchRecord, buildResearchBlock, planningBrief, understandRequest, nameTokens, materializeImages, enabled };
