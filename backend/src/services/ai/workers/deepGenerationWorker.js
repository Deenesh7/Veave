/**
 * Deep generation worker (new sites only): builds a complete, detailed website from the plan instead of asking for the whole project in
 * one response.
 *
 *   shell      Navbar, Footer and the stylesheet, written once so every page shares navigation and design tokens
 *   sections   every planned section is its own component file, written in small batches page by page (pages run side by side);
 *              a cut-off answer keeps the sections it finished and only the unfinished ones are asked for again
 *   pages      each page file and src/App.jsx are assembled deterministically from the plan, so routes and navigation can never disagree
 *   checks     compile/import checks, content depth and repeated-text checks, then requirement coverage; whatever fails becomes a new
 *              task for exactly that section (or a new section for a requirement nothing covers) and the loop runs again
 *
 * Progress is a plain state object (deep/deepState.js) written through `persist` after every task, so a retry, a worker restart or a
 * recovered job continues with the pending tasks only. The worker never edits job state or the project and never marks anything
 * complete by itself: it returns the verdict (`status`, uncovered requirements) and the orchestrator decides.
 */
const aiProtocol = require('../aiProtocol');
const briefOutline = require('../deep/briefOutline');
const generationPipeline = require('../generationPipeline');
const planner = require('../composition/compositionPlanner');
const { TOKENS } = require('../composition/layoutCatalog');
const deepState = require('../deep/deepState');
const deepPlanner = require('../deep/deepPlanner');
const depth = require('../deep/depthChecks');
const coverage = require('../deep/requirementCoverage');
const contentCoverage = require('../knowledge/contentCoverageValidator');
const requirementMapper = require('../knowledge/requirementMapper');
const adaptiveLayout = require('../composition/adaptiveLayout');
const { generateWithRetry: generateWithRetryBase, isProviderStop } = require('../jobSupport/retry');
const { completeOpenRouterResponse } = require('../jobSupport/completion');
const { mergeOpenRouterUsage } = require('../jobSupport/usage');

const int = (name, fallback) => { const value = Number.parseInt(process.env[name], 10); return Number.isFinite(value) && value > 0 ? value : fallback; };
const config = () => ({
  sectionTokens: int('DEEP_SECTION_MAX_TOKENS', 12000), shellTokens: int('DEEP_SHELL_MAX_TOKENS', 12000), batch: int('DEEP_BATCH_SECTIONS', 3),
  concurrency: int('DEEP_PAGE_CONCURRENCY', 3), taskRetries: int('DEEP_TASK_RETRIES', 3), coverageRounds: int('DEEP_COVERAGE_ROUNDS', 2),
  fixRounds: int('DEEP_FIX_ROUNDS', 2), timeout: int('OPENROUTER_GENERATION_TIMEOUT_MS', 300000)
});

const SECTION_RULES = `You write ONE part of a multi-page React website: separate section components. The sitemap, layouts, spacing tokens and pictures below are decided; follow them.
OUTPUT: only complete <FILE path="..." operation="create"> blocks, one per requested file, each closed with </FILE>. No commentary, no markdown fences.
EACH FILE: a self-contained React component with a default export whose name is exactly the file's base name. It renders ONE <section> (with aria-labelledby pointing at its heading). The first section of a page (layout page-intro or a hero) holds the page's single <h1>; every other section uses <h2> and <h3> inside it. Allowed imports: react, react-router-dom, lucide-react. No data fetching, no other local imports, no CSS files.
NO FILLER: never write navigation-style or promotional filler such as "Explore the institution's story", "Find the course information available on this site", "Learn more about our...", "Discover our..." in place of information. Every sentence states something a visitor can learn; when the sources gave nothing for a point, leave the point out instead of describing the act of looking for it.
CONTENT (MANDATORY): write real, specific, useful copy at the planned length: informational sections carry roughly 60-150 words of substance in paragraphs of 2-4 sentences plus the structure the layout calls for (cards, timeline entries, lists, profiles, FAQ items) with their own text. Every card, list item and timeline entry says something different. Never repeat a sentence, fact or card from another section (the other sections are listed for that purpose), never pad, never write lorem ipsum, "coming soon", placeholders or instructions. State only facts present in the request, the researched facts or general knowledge about the subject that is certainly true; never invent names, dates, figures, prices, awards, rankings or quotations, and where a specific is not given describe the subject in general terms (the "missing information" list shows what must not be invented).
INTERACTION (MANDATORY): everything the brief asks to be interactive works with React state: forms (labelled inputs, required-field validation, an inline confirmation after submit; no network call), filters and tabs that really filter or switch content, programme explorers, accordions/FAQs, timelines with selectable steps, galleries with a lightbox or carousel controls. A button either links to a listed route, opens or toggles something on the page, or submits a form: never a dead button. A brief item that needs official data not given (fees, dates, placement figures, partners, logos) is shown as a clearly labelled editable placeholder ("To be confirmed by the institution"), never invented and never silently left out.
LINKS: internal links use <Link to="..."> and only to the routes listed in SITE ROUTES. No external links except mailto: / tel: when the request gives that contact detail.
PICTURES: use an <img> only for a picture listed for that exact section, with its exact src and alt, loading="lazy", inside an aspect-ratio frame with w-full object-cover. Never write another image URL and never use a picture for a section it was not listed for.
STYLE: Tailwind utility classes; colours only through the theme tokens (bg-bg, bg-surface, bg-surface-2, border-line, text-fg, text-muted, bg-brand-600 with text-on-brand, text-brand-600, bg-accent / text-accent for highlights, icons, eyebrows and badges); use BOTH the brand and the accent colour across the page (buttons and links in the brand, icon tiles, eyebrows, highlights and stat numbers in the accent, tinted bands in bg-surface-2) so the page is never one flat colour; the spacing, container and type classes from the composition plan; responsive from mobile up; no min-h-screen or fixed heights; no animations that hide content.`;

// Added only when the sections are written from the owner's uploaded document (PDF to website): the content is given, not invented.
const DOCUMENT_RULES = `SOURCE CONTENT RULES (this website is made from the owner's own document):
- Each section below has SOURCE CONTENT copied from the document. It is the ground truth. Present ALL of it in the section: every heading, paragraph, list item, number, date, name and table row, in the document's order. Improve the layout and tidy the wording; never drop, merge away, invent, round or contradict a fact.
- Do not add facts, statistics, names, contact details, awards or history that are not in the SOURCE CONTENT. Lines marked "NOT IN THE DOCUMENT" must not be written. "OPTIONAL WORDING" may be used for a headline, lead line or button, never as a fact.
- A TABLE stays a real <table> (inside an overflow-x-auto wrapper). A LIST stays a list. A LINK keeps its address exactly. Text marked UNVERIFIED is used only when its wording is clear.
- Use only the pictures listed for the section. A short section stays short: do not pad it.`;

const SHELL_RULES = `You write the shared frame of a multi-page React website. OUTPUT: only complete <FILE path="..." operation="create"> blocks closed with </FILE>, no commentary.
FILES: src/components/Navbar.jsx (default export Navbar), src/components/Footer.jsx (default export Footer), src/index.css.
Navbar (one sticky bar, compact and neatly aligned): the inner wrapper is 'mx-auto flex w-full max-w-6xl items-center justify-between gap-8 px-4 py-3 sm:px-6 lg:px-8'. LEFT: the logo when one is given, then the brand name in 'text-base font-semibold leading-tight sm:text-lg'; the bar holds the brand name only (no tagline, subtitle or description under or beside it); the brand name is NEVER cut off with an ellipsis or 'truncate': it may wrap onto two lines ('max-w-[14rem]'), and the whole brand block is 'shrink-0'. RIGHT (lg and wider): ONE row of at most five items: the main-menu routes only (not the ones marked footer only), written with their short menu labels, each a <NavLink> with 'text-sm font-medium whitespace-nowrap', evenly spaced ('gap-x-7'), the active one in the brand colour with a 2px underline ('underline underline-offset-8 decoration-2') and the others in the muted colour. When more than five routes are in the main menu show the first four and a "More" button (aria-expanded, chevron) that opens a small right-aligned dropdown (absolute, rounded border, bg-surface, shadow, py-1) with the rest; it closes on outside click and on Escape. When a Contact route exists show it as a small filled button ('rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-on-brand') at the far right instead of a plain link (it counts as one of the five). Below lg: a hamburger button (useState) that opens a full-width panel listing EVERY route with full labels, one per row with comfortable tap targets. Never put more than these items in the bar, never two rows, never a long page title. Footer: brand, a short line about the site, link columns grouping ALL routes, contact details only when the request gives them, copyright with the current year computed in code. Use only <Link>/<NavLink> to listed routes.
src/index.css: the @tailwind base/components/utilities directives and a :root block defining --bg, --surface, --surface-2, --line, --fg, --muted, --brand, --on-brand, --accent as space-separated RGB triplets (for example 255 255 255), taken from the DESIGN TOKENS (--brand = primary, --accent = accent, --bg = background, --surface = card, --line = border, --fg = text; --surface-2 a light tint of the brand; --on-brand white or near-black, whichever reads on the brand), plus a body rule using them and the site's font (and, when the DESIGN TOKENS give a heading font, an h1, h2, h3 rule with that font-family). Default to a light theme unless the design direction says otherwise.
Allowed imports: react, react-router-dom, lucide-react. Style with Tailwind and the theme tokens (bg-bg, bg-surface, border-line, text-fg, text-muted, bg-brand-600, text-on-brand).`;

// The request asks for motion ("an animated website", "with scroll animations", "parallax", "interactive"): the writer may then use framer-motion.
const ANIMATION_WORDS = /\b(animat\w*|motion|moving|scroll[- ]?(?:reveal|effect|animation)s?|parallax|gsap|framer|transitions?|fade[- ]?in|micro[- ]?interactions?|hover effects?|interactive|lively|dynamic effects?)\b/i;
const NO_ANIMATION = /\b(?:no|without|avoid|don'?t (?:use|add)|static)\s+(?:any\s+)?(?:animations?|motion|effects?)\b/i;
const wantsAnimation = (prompt) => ANIMATION_WORDS.test(String(prompt || '')) && !NO_ANIMATION.test(String(prompt || ''));

const ANIMATION_RULES = `ANIMATION (the request asks for an animated website, so motion is REQUIRED in every section):
- Import exactly: import { motion } from 'framer-motion'. Framer Motion is the only animation library; never import gsap or 'motion/react'.
- Cards, list items, stats and timeline entries stagger in when scrolled into view: a parent motion.div with variants (hidden / show, staggerChildren 0.08 to 0.12) and initial="hidden" whileInView="show" viewport={{ once: true, amount: 0.15 }}; children motion.div with hidden { opacity: 0, y: 24 } and show { opacity: 1, y: 0, transition: { duration: 0.5, ease: 'easeOut' } }.
- Cards and buttons react: whileHover={{ y: -6 }} (cards) or whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }} (buttons), with a short spring.
- A hero animates on load with animate (not whileInView): headline, text and buttons rise in with a short stagger; a hero picture may scale from 1.06 to 1.
- Stat numbers may count up once when in view. Pictures may zoom slightly on hover (overflow-hidden frame, motion.img whileHover={{ scale: 1.05 }}).
- Tasteful: 0.3 to 0.8 s, distances of 16 to 40 px, no endless loops on content, no bouncing; respect useReducedMotion() from 'framer-motion' for large movements.`;

const sectionRules = (ctx) => (ctx.animated ? `${SECTION_RULES.replace('Allowed imports: react, react-router-dom, lucide-react.', 'Allowed imports: react, react-router-dom, lucide-react, framer-motion.').replace('; no animations that hide content.', '.')}\n${ANIMATION_RULES}` : SECTION_RULES);
/**
 * The shell a structured brief asks for: its utility and primary menus, the highlighted button, mega menus and the footer items. It
 * replaces the default "at most five items" bar, because the owner specified the navigation.
 */
function briefShellBlock(ctx, state) {
  const outline = ctx.sourceBySection ? null : briefOutline.parseBrief(ctx.prompt);
  if (!outline || (!outline.navigation && !outline.footer)) return '';
  const routes = state.pages.map((page) => `${page.name} -> ${page.route}`).join('; ');
  const lines = ["NAVIGATION AND FOOTER FROM THE OWNER'S BRIEF (these OVERRIDE the default bar above: build exactly this):"];
  const nav = outline.navigation;
  if (nav) {
    if (nav.utility.length) lines.push(`- A slim UTILITY BAR above the main bar (text-xs, the brand-dark or a muted surface), lg and wider, with: ${nav.utility.join(' | ')}. Each links to its matching route when one exists (${routes}); one with no page of its own links to the closest page (for example Contact Us -> the admissions or contact page, International Applicants -> the global or admissions page). On mobile these items are listed at the bottom of the menu panel.`);
    if (nav.primary.length) lines.push(`- The MAIN BAR shows ALL of these primary items on xl screens, in this order, with these labels: ${nav.primary.join(' | ')} (use text-[13px] xl:text-sm and gap-x-5 so they fit on one row; on lg show the first items and put the rest in a "More" dropdown). No "Home" item: the brand links home.`);
    if (nav.button) lines.push(`- A prominent "${nav.button}" button at the far right of the main bar in the ACCENT colour (bg-accent text-white, rounded-md px-4 py-2 font-semibold), linking to the admissions or application page; also at the top of the mobile panel.`);
    if (/mega[- ]?menu/i.test(nav.notes)) lines.push('- MEGA MENUS: hovering or focusing a primary item (or clicking its chevron) opens a full-width panel below the bar (absolute, bg-surface, border-b, shadow) with the page\'s name, one sentence on what it offers and 3-4 links to that page; it closes on mouse leave, Escape and outside click, and is keyboard reachable (aria-expanded).');
    if (/sticky|compact/i.test(nav.notes)) lines.push('- The header is sticky and becomes compact once the page is scrolled (useEffect on scroll: smaller padding, a shadow).');
  }
  if (outline.footer?.items.length) {
    lines.push(`- FOOTER (${/navy|dark/i.test(outline.footer.notes) ? 'a dark band in the brand colour with light text' : 'as the design direction says'}) containing every one of these: ${outline.footer.items.join(' | ')}. Items that are pages link to their route; legal items (privacy, accessibility, disclosures, grievance) link to the policies page when one exists; contact details, addresses and social links the brief does not give are labelled placeholders ("To be confirmed"), never invented.`);
    if (/newsletter/i.test(outline.footer.notes + outline.footer.items.join(' '))) lines.push(`- A newsletter sign-up in the footer (${(/newsletter subscription for ([^.\n]+)/i.exec(outline.footer.notes) || [])[1] || 'the site\'s updates'}): a labelled email input with validation and an inline thank-you message after submit (useState, no network call).`);
  }
  if (/whatsapp/i.test(outline.directives.technical + outline.directives.direction)) lines.push('- WHATSAPP SUPPORT (the brief asks for it): in Footer.jsx also render a fixed, accessible floating button at the bottom right (aria-label "Chat with admissions on WhatsApp", visible focus ring, bg-[#25D366] text-white rounded-full p-4 shadow) linking to "https://wa.me/" (the number is not given: add a code comment that the institution must add its number; never invent one).');
  return lines.join('\n');
}

const shellRules = (ctx) => (ctx.animated ? `${SHELL_RULES.replace('Allowed imports: react, react-router-dom, lucide-react.', 'Allowed imports: react, react-router-dom, lucide-react, framer-motion.')}\nANIMATION (requested): the navbar slides down on load (motion.header initial={{ y: -24, opacity: 0 }} animate={{ y: 0, opacity: 1 }}); the mobile panel opens and closes with AnimatePresence (key="mobile-menu", height and opacity); nav links have an animated active underline (motion.span layoutId="nav-underline"). Import { motion, AnimatePresence } from 'framer-motion'.` : SHELL_RULES);

// Every section of an animated website fades and rises in as it scrolls into view, even when its own code has no motion.
const REVEAL_SOURCE = `import React from 'react';\nimport { motion, useReducedMotion } from 'framer-motion';\n\nexport default function Reveal({ children }) {\n  const reduce = useReducedMotion();\n  if (reduce) return <>{children}</>;\n  return (\n    <motion.div initial={{ opacity: 0, y: 32 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, amount: 0.1 }} transition={{ duration: 0.6, ease: 'easeOut' }}>\n      {children}\n    </motion.div>\n  );\n}\n`;

const ctxOf = (input, cfg) => ({ ...input, cfg, animated: input.animated ?? (!input.sourceBySection && wantsAnimation(input.prompt)), usage: null, aborted: () => input.signal?.throwIfAborted() });

/** One model call that survives truncation: closed FILE blocks are kept even when the continuation fails. */
async function callModel(ctx, messages, maxTokens, label) {
  ctx.aborted();
  const generate = (m, options) => generateWithRetryBase(m, options, { signal: ctx.signal });
  const completion = await generate(messages, { model: ctx.model, max_tokens: maxTokens, timeout: ctx.cfg.timeout, reasoning: { effort: 'low', exclude: true }, plugins: [{ id: 'context-compression' }], response_format: false });
  const first = String(completion?.content || '');
  const before = ctx.usage;
  ctx.usage = mergeOpenRouterUsage(before, completion?.usage, ctx.model);
  try {
    const done = await completeOpenRouterResponse(messages, completion, { model: ctx.model, structured: true, continuationInstruction: 'Continue exactly where the interrupted FILE block stopped. Do not repeat earlier output. Finish the file and close every FILE tag; then write any remaining requested files.' });
    if (done !== completion) ctx.usage = mergeOpenRouterUsage(before, done?.usage, ctx.model); // continued: the returned usage already adds the first call to the continuation calls
    return { text: String(done?.content || ''), truncated: false };
  } catch (error) {
    if (isProviderStop(error) || ctx.signal?.aborted) throw error;
    ctx.log?.warn(`${label}: the answer was cut off and could not be continued (${error.message}); keeping the files it completed.`);
    return { text: first, truncated: true };
  }
}

/** The complete files of an answer: <FILE> blocks; a truncated answer only gives the blocks that were closed. */
function filesFromText(text, truncated) {
  const files = [];
  for (const match of String(text).matchAll(/<FILE\s+([^>]*)>([\s\S]*?)<\/FILE>/gi)) {
    const attributes = /path\s*=\s*["']([^"']+)["']/i.exec(match[1]);
    if (attributes) files.push({ path: attributes[1].trim().replace(/^\.?\//, ''), content: match[2].replace(/^\r?\n/, '').replace(/\s+$/, '\n') });
  }
  if (files.length || truncated) return files;
  try { return (aiProtocol.parseAIResponse(text, null).files || []).filter((file) => file.path && typeof file.content === 'string').map((file) => ({ path: String(file.path).replace(/^\.?\//, ''), content: file.content })); } catch { return []; }
}

const syntaxErrors = (file) => { try { return generationPipeline.validateGeneratedFiles([{ ...file, language: 'javascript', encoding: 'utf8' }]).filter((item) => item.category === 'syntax'); } catch { return []; } };

const componentName = (file) => file.split('/').pop().replace(/\.jsx$/, '');

/* ---------------------------------------------------------------- prompts ---------------------------------------------------------------- */

const tokenLines = (tokens = {}) => `DESIGN TOKENS (the palette chosen for THIS website; use these exact colours, do not fall back to black, grey or another palette): mood ${tokens.mood || 'clean'}; brand/primary ${tokens.primary || '#18181B'}; accent ${tokens.accent || tokens.primary || '#27272A'}; secondary ${tokens.secondary || '#71717A'}; background ${tokens.bg || '#F8F9FA'}; card ${tokens.cardBg || '#FFFFFF'}; border ${tokens.border || '#E2E5E8'}; text ${tokens.text || '#111827'}; radius ${tokens.radius || '14px'}; font ${tokens.font || 'Inter, sans-serif'}${tokens.headingFont ? `; HEADING font ${tokens.headingFont} (every h1, h2 and h3 uses the font-serif class)` : ''}. --brand is the primary colour and --accent the accent colour.`;

const routesBlock = (state) => `SITE ROUTES (the only valid internal links):\n${state.pages.map((page) => `- ${page.route}  ${page.name}${page.navLabel && page.navLabel !== page.name ? ` (menu label: "${page.navLabel}")` : ''}${page.inMenu === false ? ' [footer only: not in the main menu]' : ''}`).join('\n')}`;

const missingBlock = (state) => (state.missingInfo?.length ? `\nMISSING INFORMATION (never invent these; write around them in general terms; a fact the owner's brief states is NOT missing and is shown as the brief writes it):\n${state.missingInfo.map((item) => `- ${item}`).join('\n')}` : '');

/**
 * What every section writer reads of the request. A structured brief gives its directions for every page (objective, visual design,
 * technical requirements, creative direction); each section gets its own part of the brief separately. Other requests are given whole.
 */
function requestBlock(ctx) {
  const outline = ctx.sourceBySection ? null : briefOutline.parseBrief(ctx.prompt);
  if (!outline) return `ORIGINAL REQUEST:\n"${String(ctx.prompt).slice(0, 12000)}"`;
  const { direction, design, technical } = outline.directives;
  return `THE OWNER'S BRIEF - DIRECTIONS FOR EVERY PAGE (follow them; never describe them to visitors as content):\n${[direction, design, technical].filter(Boolean).join('\n\n').slice(0, 7000)}`;
}

function siteHeader(ctx, state) {
  const { plan } = ctx;
  return `${requestBlock(ctx)}\n\nSITE: ${state.siteName || 'the website'}${plan.industry ? ` (${plan.industry})` : ''}${plan.tone ? `; tone: ${plan.tone}` : ''}${plan.audience ? `; audience: ${plan.audience}` : ''}${plan.visualDirection ? `\nVISUAL DIRECTION: ${plan.visualDirection}` : ''}\n${tokenLines(ctx.designTokens)}\n${routesBlock(state)}${missingBlock(state)}`;
}

/** For a person's profile: the verified portrait to use, or the instruction to use a neutral design when none could be verified. */
function portraitNote(ctx, state, planSection) {
  const wants = state.requirements.filter((item) => (planSection.requirementIds || []).includes(item.id) && (item.requiredAssets || []).some((asset) => asset.type === 'person_portrait'));
  if (!wants.length) return '';
  const names = (ctx.knowledge?.entries || []).filter((entry) => entry.kind === 'person' && wants.some((item) => item.id === entry.requirementId)).map((entry) => entry.attributes?.name);
  const asset = (ctx.assets || []).find((item) => item.entityType === 'person' && names.some((name) => name && String(item.entity).toLowerCase() === name.toLowerCase()));
  if (asset) return `PORTRAIT: use ${asset.publicPath} alt="${asset.alt}" (verified picture of ${asset.entity}).`;
  return 'PORTRAIT: no verified photograph of this person exists. Do NOT show any photograph of anyone here (no stock person, doctor or student): use a neutral monogram (the initials in a rounded frame using theme colours) and never claim a picture is of them.';
}

function buildSectionMessages(ctx, state, statePage, batch, written) {
  const planPage = ctx.plan.pages.find((page) => page.id === statePage.id);
  const batchIds = new Set(batch.map((section) => section.id));
  const slice = { ...ctx.plan, pages: [{ ...planPage, sections: planPage.sections.filter((section) => batchIds.has(section.id)) }] };
  // The block describes a one-page site when it is given a single page; this is one page of a larger site.
  const block = planner.buildPromptBlock(slice, { assets: ctx.assets || [], entityAssets: ctx.entityAssets || [] }).replace(/\nONE-PAGE SITE:[^\n]*/, '');
  const labels = new Map(state.requirements.map((item) => [item.id, item.label]));
  const first = planPage.sections[0]?.id;
  const files = batch.map((section) => {
    const covers = section.requirementIds.map((id) => labels.get(id)).filter(Boolean);
    const planSection = planPage.sections.find((item) => item.id === section.id);
    return `- ${section.file} (default export ${componentName(section.file)}; section id "${section.id}"${section.id === first ? '; FIRST section of the page: contains the page\'s only <h1>' : ''}${planSection?.words ? `; about ${planSection.words === 'long' ? '220-300' : planSection.words === 'medium' ? '100-150' : '40-80'} words of copy` : ''})${covers.length ? `\n    must cover in depth: ${covers.join('; ')}` : ''}${planSection?.exactHeading ? `\n    EXACT HEADING (word for word): "${planSection.exactHeading}"` : ''}${planSection?.exactStatement ? `\n    EXACT SUPPORTING STATEMENT (word for word): "${planSection.exactStatement}"` : ''}${planSection?.exactCtas?.length ? `\n    EXACT BUTTONS: ${planSection.exactCtas.map((label) => `"${label}"`).join(', ')}` : ''}${planSection?.briefExcerpt ? `\n    THE OWNER'S BRIEF FOR THIS SECTION (build everything it asks for: every item, block, interaction and button; its instructions are not copy. Facts it states - rankings, ratings, memberships, names, numbers, years - are given by the owner and are shown exactly as written, never hedged or replaced by an explanation of what such facts mean; only facts it does NOT give become labelled placeholders):\n${planSection.briefExcerpt.split('\n').map((line) => `      ${line}`).join('\n')}` : ''}${section.note ? `\n    FIX THIS TIME: ${section.note}` : ''}`;
  }).join('\n');
  // What the sources verified for these sections (every course, the person, the dated facts) and what must not be invented.
  const verified = batch.map((section) => {
    const planSection = planPage.sections.find((item) => item.id === section.id);
    if (!planSection) return '';
    const content = requirementMapper.knowledgeBlockFor({ section: planSection, requirements: state.requirements, knowledge: ctx.knowledge });
    const portrait = portraitNote(ctx, state, planSection);
    return content || portrait ? `SECTION ${section.id}:\n${content}${portrait ? `\n  ${portrait}` : ''}` : '';
  }).filter(Boolean).join('\n');
  // The layout each section needs, computed from how many items it really has (columns, timeline mode, no empty slots).
  const layouts = batch.map((section) => {
    const planSection = planPage.sections.find((item) => item.id === section.id);
    const text = planSection ? adaptiveLayout.layoutInstruction(planSection) : '';
    return text ? `SECTION ${section.id}: ${text}` : '';
  }).filter(Boolean).join('\n');
  const sources = batch.map((section) => {
    const text = ctx.sourceBySection?.[`${statePage.id}/${section.id}`];
    return text ? `SECTION ${section.id} SOURCE CONTENT:\n${text}` : '';
  }).filter(Boolean).join('\n\n');
  const existing = batch.filter((section) => section.note && state.files[section.file]).map((section) => `--- CURRENT ${section.file} (improve it; keep what is accurate)\n${state.files[section.file].slice(0, 9000)}`).join('\n');
  const writtenHere = written.length ? `\nALREADY WRITTEN ON THIS PAGE (do not repeat any of it):\n${written.map((item) => `- ${item.heading}: ${item.text.replace(/\s+/g, ' ').slice(0, 180)}`).join('\n')}` : '';
  const elsewhere = state.pages.filter((page) => page.id !== statePage.id).map((page) => `- ${page.name}: ${page.sections.map((section) => section.heading).join(' | ')}`).join('\n');
  return [
    { role: 'system', content: `${ctx.baseSystem}\n\n${sectionRules(ctx)}${ctx.sourceBySection ? `\n\n${DOCUMENT_RULES}` : ''}` },
    { role: 'user', content: `${siteHeader(ctx, state)}\n\nPAGE: ${statePage.name} (${statePage.route})${planPage.purpose ? ` - ${planPage.purpose}` : ''}\nWRITE THESE FILES NOW:\n${files}\n${layouts ? `\n${layouts}\n` : ''}${verified ? `\nVERIFIED CONTENT (retrieved from the organisation's own sources; this is the ground truth for these sections):\n${verified}\n` : ''}${sources ? `\nSOURCE CONTENT FROM THE OWNER'S DOCUMENT (the ground truth for these sections; present all of it):\n${sources}\n` : ''}${writtenHere}\n\nOTHER PAGES' SECTIONS (their content must not be repeated here):\n${elsewhere || '(none)'}\n\n${block}${existing ? `\n\n${existing}` : ''}` }
  ];
}

/* ---------------------------------------------------------------- shell ---------------------------------------------------------------- */

/** A plain but complete frame, used only when the model could not produce a valid one after its retries. */
function fallbackShell(state, tokens = {}) {
  const rgb = (hex, fallback) => { const v = String(hex || '').replace('#', ''); return /^[0-9a-f]{6}$/i.test(v) ? [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)).join(' ') : fallback; };
  const links = state.pages.map((page) => `    { to: ${JSON.stringify(page.route)}, label: ${JSON.stringify(page.navLabel || page.name)} },`).join('\n');
  const menu = state.pages.filter((page) => page.inMenu !== false).slice(0, 5).map((page) => `    { to: ${JSON.stringify(page.route)}, label: ${JSON.stringify(page.navLabel || page.name)} },`).join('\n');
  const name = JSON.stringify(state.siteName || 'Home');
  return [
    { path: 'src/components/Navbar.jsx', content: `import React, { useState } from 'react';\nimport { NavLink, Link } from 'react-router-dom';\n\nconst links = [\n${menu}\n];\n\nexport default function Navbar() {\n  const [open, setOpen] = useState(false);\n  return (\n    <header className="sticky top-0 z-40 border-b border-line bg-bg/90 backdrop-blur">\n      <nav className="${TOKENS.container.wide} flex items-center justify-between py-3" aria-label="Main">\n        <Link to="/" className="text-lg font-semibold text-fg">{${name}}</Link>\n        <button type="button" className="md:hidden rounded-md border border-line px-3 py-1.5 text-sm text-fg" aria-expanded={open} onClick={() => setOpen(!open)}>Menu</button>\n        <ul className="hidden md:flex flex-wrap items-center gap-x-5 gap-y-1">\n          {links.map((link) => (\n            <li key={link.to}><NavLink to={link.to} end={link.to === '/'} className={({ isActive }) => \`text-sm \${isActive ? 'font-semibold text-brand-600' : 'text-muted hover:text-fg'}\`}>{link.label}</NavLink></li>\n          ))}\n        </ul>\n      </nav>\n      {open && (\n        <ul className="md:hidden border-t border-line bg-bg px-4 py-2">\n          {links.map((link) => (\n            <li key={link.to}><NavLink to={link.to} end={link.to === '/'} onClick={() => setOpen(false)} className="block py-2 text-sm text-fg">{link.label}</NavLink></li>\n          ))}\n        </ul>\n      )}\n    </header>\n  );\n}\n`, language: 'javascript', encoding: 'utf8' },
    { path: 'src/components/Footer.jsx', content: `import React from 'react';\nimport { Link } from 'react-router-dom';\n\nconst links = [\n${links}\n];\n\nexport default function Footer() {\n  return (\n    <footer className="border-t border-line bg-surface">\n      <div className="${TOKENS.container.wide} py-10">\n        <p className="text-lg font-semibold text-fg">{${name}}</p>\n        <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2">\n          {links.map((link) => (<li key={link.to}><Link to={link.to} className="text-sm text-muted hover:text-fg">{link.label}</Link></li>))}\n        </ul>\n        <p className="mt-6 text-sm text-muted">&copy; {new Date().getFullYear()} {${name}}. All rights reserved.</p>\n      </div>\n    </footer>\n  );\n}\n`, language: 'javascript', encoding: 'utf8' },
    { path: 'src/index.css', content: `@tailwind base;\n@tailwind components;\n@tailwind utilities;\n\n:root {\n  --bg: ${rgb(tokens.bg, '255 255 255')};\n  --surface: ${rgb(tokens.cardBg, '248 250 252')};\n  --surface-2: 241 245 249;\n  --line: ${rgb(tokens.border, '226 232 240')};\n  --fg: ${rgb(tokens.text, '15 23 42')};\n  --muted: ${rgb(tokens.secondary, '100 116 139')};\n  --brand: ${rgb(tokens.primary, '37 99 235')};\n  --on-brand: 255 255 255;\n  --accent: ${rgb(tokens.accent, '14 165 233')};\n}\n\nbody {\n  background-color: rgb(var(--bg));\n  color: rgb(var(--fg));\n  font-family: Inter, system-ui, sans-serif;\n}\n`, language: 'css', encoding: 'utf8' }
  ];
}

async function runShell(ctx, state, save) {
  if (state.shell.status === deepState.DONE) return;
  const all = ['src/components/Navbar.jsx', 'src/components/Footer.jsx', 'src/index.css'];
  let wanted = all.filter((path) => !state.files[path]);
  state.shell.status = 'running';
  while (state.shell.retries < ctx.cfg.taskRetries) {
    ctx.onProgress?.({ stepName: 'Building the shared navigation, footer and design tokens...' });
    try {
      const messages = [{ role: 'system', content: `${ctx.baseSystem}\n\n${shellRules(ctx)}` }, { role: 'user', content: `${siteHeader(ctx, state)}\n\n${ctx.plan.design ? `DESIGN DIRECTION (${ctx.plan.design.name}): headings: ${ctx.plan.design.headings}. Shapes: ${ctx.plan.design.shape}. Colour: ${ctx.plan.design.palette}.\n` : ''}${ctx.logo ? `LOGO (the organisation's own logo, from its document): in Navbar.jsx show <img src="${ctx.logo.publicPath}" alt="${String(ctx.logo.alt).replace(/"/g, "'")}" width={${ctx.logo.width}} height={${ctx.logo.height}} className="h-10 w-auto object-contain" /> next to the site name, linking to "/"; show it smaller in Footer.jsx. Use exactly this file; never another logo.\n` : ''}${briefShellBlock(ctx, state) ? `${briefShellBlock(ctx, state)}\n` : ''}Write exactly these files: ${wanted.join(', ')}.` }];
      const answer = await callModel(ctx, messages, ctx.cfg.shellTokens, 'shell');
      const files = filesFromText(answer.text, answer.truncated).filter((file) => wanted.includes(file.path));
      const bad = wanted.filter((path) => { const file = files.find((item) => item.path === path); return !file || (/\.jsx$/.test(path) && (!/export\s+default\b/.test(file.content) || syntaxErrors(file).length)) || (path.endsWith('.css') && !/@tailwind\s+base/.test(file.content)); });
      for (const file of files) if (!bad.includes(file.path)) state.files[file.path] = file.content; // valid files are kept even when others failed
      if (!bad.length) { state.shell.status = deepState.DONE; state.shell.error = ''; await save(state); return; }
      state.shell.error = `missing or invalid: ${bad.join(', ')}`;
    } catch (error) {
      if (isProviderStop(error) || ctx.signal?.aborted) throw error;
      state.shell.error = error.message;
    }
    state.shell.retries += 1; state.retries += 1;
    state.failedTasks.push({ task: 'shell', error: state.shell.error, at: new Date().toISOString() });
    await save(state);
    // Only the files still missing are asked for again.
    wanted = all.filter((path) => !state.files[path]);
    if (!wanted.length) break;
  }
  const missing = all.filter((path) => !state.files[path]);
  for (const file of fallbackShell(state, ctx.designTokens || {}).filter((item) => missing.includes(item.path))) state.files[file.path] = file.content;
  state.shell.status = deepState.DONE;
  await save(state);
}

/* ---------------------------------------------------------------- sections and pages ---------------------------------------------------------------- */

function pageSource(ctx, state, statePage) {
  const planPage = ctx.plan.pages.find((page) => page.id === statePage.id);
  const sections = statePage.sections.filter((section) => state.files[section.file]);
  const name = componentName(statePage.file);
  const description = String(planPage?.purpose || `${statePage.name} - ${state.siteName || ''}`).replace(/\s+/g, ' ').trim().slice(0, 158);
  const imports = sections.map((section) => `import ${componentName(section.file)} from '../components/sections/${componentName(section.file)}';`).join('\n');
  const animated = Boolean(ctx.animated);
  const body = sections.map((section, index) => (animated && index > 0 ? `      <Reveal><${componentName(section.file)} /></Reveal>` : `      <${componentName(section.file)} />`)).join('\n');
  return `import React from 'react';\nimport useSeo from '../hooks/useSeo';\n${animated ? "import Reveal from '../components/Reveal';\n" : ''}${imports}\n\nexport default function ${name}() {\n  useSeo({ title: ${JSON.stringify(`${statePage.name}${state.siteName ? ` | ${state.siteName}` : ''}`)}, description: ${JSON.stringify(description)} });\n  return (\n    <>\n${body}\n    </>\n  );\n}\n`;
}

function appSource(state) {
  const pages = state.pages.filter((page) => state.files[page.file]).map((page) => ({ name: componentName(page.file), route: page.route }));
  const imports = pages.map((page) => `import ${page.name} from './pages/${page.name}';`).join('\n');
  const routes = pages.map((page) => `            <Route path=${JSON.stringify(page.route)} element={<${page.name} />} />`).join('\n');
  return `import React, { useEffect } from 'react';\nimport { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';\nimport Navbar from './components/Navbar';\nimport Footer from './components/Footer';\n${imports}\n\nfunction ScrollToTop() {\n  const { pathname } = useLocation();\n  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);\n  return null;\n}\n\nexport default function App() {\n  return (\n    <BrowserRouter>\n      <ScrollToTop />\n      <div className="flex min-h-screen flex-col bg-bg text-fg">\n        <Navbar />\n        <main className="flex-1">\n          <Routes>\n${routes}\n            <Route path="*" element={<Navigate to="/" replace />} />\n          </Routes>\n        </main>\n        <Footer />\n      </div>\n    </BrowserRouter>\n  );\n}\n`;
}

/** Writes the sections of one page (in batches, retrying only what is unfinished) and then assembles the page file. */
async function runPage(ctx, state, statePage, save) {
  const planPage = ctx.plan.pages.find((page) => page.id === statePage.id);
  if (!planPage) return;
  statePage.status = 'running';
  let batchSize = ctx.cfg.batch;
  for (let guard = 0; guard < 60; guard += 1) {
    ctx.aborted();
    const pending = statePage.sections.filter((section) => section.status !== deepState.DONE && section.status !== 'failed');
    if (!pending.length) break;
    const batch = pending.slice(0, batchSize);
    batch.forEach((section) => { section.status = 'running'; });
    const written = statePage.sections.filter((section) => section.status === deepState.DONE && state.files[section.file]).map((section) => ({ heading: section.heading, text: depth.visibleText(state.files[section.file]) }));
    const done = state.pages.reduce((sum, page) => sum + page.sections.filter((section) => section.status === deepState.DONE).length, 0);
    ctx.onProgress?.({ stepName: `Writing ${statePage.name}: ${batch.map((section) => section.heading).join(', ')} (${done} of ${deepState.allSections(state).length} sections done)` });
    let produced = new Set();
    try {
      const answer = await callModel(ctx, buildSectionMessages(ctx, state, statePage, batch, written), ctx.cfg.sectionTokens, `${statePage.name} sections`);
      const files = filesFromText(answer.text, answer.truncated);
      for (const section of batch) {
        const file = files.find((item) => item.path === section.file);
        if (!file) { section.error = answer.truncated ? 'the answer was cut off before this section' : 'the section file was not returned'; continue; }
        const errors = syntaxErrors(file);
        if (errors.length) { section.error = `syntax error: ${errors[0].message}`; continue; }
        const check = depth.sectionProblems({ ...(planPage.sections.find((item) => item.id === section.id) || {}), id: section.id, heading: section.heading }, file.content);
        const hard = check.problems.filter((problem) => ['export', 'placeholder', 'heading'].includes(problem.kind));
        const thin = check.problems.filter((problem) => problem.kind === 'thin' || problem.kind === 'filler');
        // A thin section is kept (so nothing already written is lost) but asked for again while retries remain.
        state.files[section.file] = file.content;
        section.words = check.words;
        if (hard.length) { section.error = hard.map((problem) => problem.message).join('; '); delete state.files[section.file]; continue; }
        produced.add(section.id);
        if (thin.length && section.retries < ctx.cfg.taskRetries - 1) { section.note = `the last version had ${thin[0].message}; write the full planned depth with specific, non-repetitive substance.`; section.retries += 1; state.retries += 1; section.status = 'pending'; continue; }
        // The owner's exact headline must be on the page, word for word.
        const exact = planPage.sections.find((item) => item.id === section.id)?.exactHeading;
        const plainText = (value) => String(value || '').toLowerCase().replace(/&apos;|&#39;|’|‘/g, "'").replace(/[^a-z0-9']+/g, ' ').trim();
        if (exact && !plainText(depth.visibleText(file.content)).includes(plainText(exact)) && section.retries < ctx.cfg.taskRetries - 1) { section.note = `the heading must be exactly "${exact}" (the owner's own words); keep everything else that is good.`; section.retries += 1; state.retries += 1; section.status = 'pending'; continue; }
        section.status = deepState.DONE; section.note = ''; section.error = '';
      }
    } catch (error) {
      if (isProviderStop(error) || ctx.signal?.aborted) throw error;
      batch.forEach((section) => { section.error = error.message; });
    }
    for (const section of batch) {
      if (section.status === deepState.DONE || (section.status === 'pending' && produced.has(section.id))) continue;
      section.retries += 1; state.retries += 1;
      state.failedTasks.push({ task: `${statePage.id}/${section.id}`, error: section.error || 'no usable output', at: new Date().toISOString() });
      section.status = section.retries >= ctx.cfg.taskRetries ? 'failed' : 'pending';
      // After a failure ask for fewer sections at a time: smaller answers are less likely to be cut off.
      batchSize = 1;
      if (section.error) section.note = `the previous attempt failed (${section.error}); return this section complete and valid`;
    }
    await save(state);
  }
  const written = statePage.sections.filter((section) => state.files[section.file]);
  if (written.length) { state.files[statePage.file] = pageSource(ctx, state, statePage); }
  statePage.status = statePage.sections.every((section) => section.status === deepState.DONE) ? deepState.DONE : 'incomplete';
  await save(state);
}

async function pool(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const item = items[next]; next += 1; await work(item); } }));
}

async function runPages(ctx, state, save) {
  const todo = state.pages.filter((page) => page.sections.some((section) => section.status !== deepState.DONE && section.status !== 'failed') || !state.files[page.file]);
  await pool(todo, ctx.cfg.concurrency, (page) => runPage(ctx, state, page, save));
}

/* ---------------------------------------------------------------- assembly and checks ---------------------------------------------------------------- */

const fileObject = (path, content) => ({ path, content, language: path.endsWith('.css') ? 'css' : 'javascript', encoding: 'utf8' });

function assemble(ctx, state) {
  const files = Object.entries(state.files).filter(([path]) => path !== 'src/App.jsx' && path !== 'src/components/Reveal.jsx').map(([path, content]) => fileObject(path, content));
  if (ctx.animated) files.push(fileObject('src/components/Reveal.jsx', REVEAL_SOURCE));
  files.push(fileObject('src/App.jsx', appSource(state)));
  return files;
}

/** Compile / import problems of the assembled project mapped back to the section or shell task that wrote the file. */
function reopenBroken(state, diagnostics, cfg) {
  const byFile = new Map(allWritten(state).map((item) => [item.file, item]));
  let reopened = 0;
  for (const item of diagnostics) {
    const owner = byFile.get(item.path);
    if (owner?.section && owner.section.retries < cfg.taskRetries + cfg.fixRounds) {
      owner.section.status = 'pending'; owner.section.retries += 1; owner.section.note = `fix this compile problem: ${String(item.message).slice(0, 240)}`; owner.page.status = 'pending'; reopened += 1; state.retries += 1;
    }
  }
  return reopened;
}

const allWritten = (state) => deepState.allSections(state).map(({ page, section }) => ({ file: section.file, section, page }));

async function verifyBuild(ctx, state, save) {
  let files = assemble(ctx, state);
  for (let round = 0; round <= ctx.cfg.fixRounds; round += 1) {
    let remaining = '';
    let fixed = null;
    const salvaged = ctx.deps.salvagePartialProject(files, (text, repaired) => { remaining = text; fixed = repaired; });
    if (salvaged) return salvaged;
    const diagnostics = generationPipeline.validateGeneratedFiles(fixed || files).filter((item) => ['import', 'export', 'syntax', 'entry'].includes(item.category));
    if (round === ctx.cfg.fixRounds || !reopenBroken(state, diagnostics, ctx.cfg)) { ctx.log?.warn(`deep generation: compile problems left for the validation stage:\n${remaining}`); return fixed || files; }
    ctx.onProgress?.({ stepName: 'Fixing sections that did not compile...' });
    await runPages(ctx, state, save);
    files = assemble(ctx, state);
  }
  return files;
}

/** Sections that are thin, placeholder-like or repeat another section's text, found without a model. */
function depthIssues(ctx, state) {
  const issues = [];
  const entries = [];
  for (const { page, section } of deepState.allSections(state)) {
    const source = state.files[section.file];
    if (!source) continue;
    const planSection = ctx.plan.pages.find((item) => item.id === page.id)?.sections.find((item) => item.id === section.id) || { id: section.id, heading: section.heading, words: 'medium' };
    const check = depth.sectionProblems(planSection, source);
    section.words = check.words;
    entries.push({ key: `${page.id}/${section.id}`, text: check.text });
    for (const problem of check.problems.filter((item) => item.kind === 'thin' || item.kind === 'placeholder' || item.kind === 'filler')) issues.push({ page, section, kind: problem.kind, message: problem.message });
  }
  // A section written from a document must show every piece of that document's content that belongs to it.
  if (ctx.sourceChecks) {
    const match = require('../../documentProjects/contentMatch');
    for (const { page, section } of deepState.allSections(state)) {
      const source = state.files[section.file];
      const checks = ctx.sourceChecks[`${page.id}/${section.id}`];
      if (!source || !checks?.length) continue;
      const absent = match.missing(checks, depth.visibleText(source));
      if (absent.length) issues.push({ page, section, kind: 'source-missing', message: `${absent.length} piece(s) of the owner's document are not on this page yet. They MUST appear (every word, number and name): ${absent.slice(0, 14).map((item) => `"${item.text.slice(0, 200)}"`).join(' ; ')}` });
    }
  }
  // Every picture the owner's document gave this section must be shown in it.
  if (ctx.sourceChecks) {
    for (const { page, section } of deepState.allSections(state)) {
      const source = state.files[section.file];
      const route = ctx.plan.pages.find((item) => item.id === page.id)?.route;
      const wanted = (ctx.assets || []).filter((asset) => asset.sectionId === section.id && asset.route === route && asset.pdfImageId);
      if (!source || !wanted.length) continue;
      const absent = wanted.filter((asset) => !source.includes(asset.publicPath));
      if (absent.length) issues.push({ page, section, kind: 'document-picture-missing', message: `the owner's picture${absent.length > 1 ? 's' : ''} for this section ${absent.length > 1 ? 'are' : 'is'} not shown. Show ${absent.map((asset) => `<img src="${asset.publicPath}" alt="${String(asset.alt || '').replace(/"/g, "'")}" ... /> (${asset.width}x${asset.height})`).join(' and ')} in this section, exactly with that src, inside a frame with the picture's own proportion.` });
    }
  }
  // The same picture file in two sections is only allowed for a small logo or a person's portrait: otherwise the later section is rewritten.
  const usedAt = new Map();
  for (const { page, section } of deepState.allSections(state)) {
    const source = state.files[section.file] || '';
    for (const match of new Set(source.match(/\/assets\/images\/[\w./-]+\.(?:webp|jpe?g|png|avif)/gi) || [])) {
      const asset = (ctx.assets || []).find((item) => item.publicPath === match);
      if (asset && (asset.entityType === 'person' || asset.pictureKind === 'logo' || asset.category === 'logo')) continue;
      const first = usedAt.get(match);
      if (!first) usedAt.set(match, { page, section });
      else if (first.section.file !== section.file) {
        const free = (ctx.assets || []).filter((item) => !deepState.allSections(state).some(({ section: other }) => (state.files[other.file] || '').includes(item.publicPath)) && !item.entity).map((item) => `${item.publicPath} (${item.alt})`).slice(0, 4);
        issues.push({ page, section, kind: 'duplicate-image', message: `uses ${match}, which is already shown in "${first.section.heading}" on ${first.page.name}. A picture is used once: ${free.length ? `use one of these unused verified pictures if it fits this section's subject: ${free.join('; ')}; otherwise` : ''} remove the picture and lay the section out text-led (no empty image frame)` });
      }
    }
  }
  const repeated = depth.findRepeatedText(entries);
  for (const { page, section } of deepState.allSections(state)) {
    const passages = repeated.get(`${page.id}/${section.id}`);
    if (passages) issues.push({ page, section, kind: 'repeated', message: `repeats text already used in another section ("${passages[0]}")` });
  }
  return issues;
}

function reopenSection(state, page, section, note, cfg) {
  if (section.retries >= cfg.taskRetries + cfg.coverageRounds) return false;
  section.status = 'pending'; section.retries += 1; section.note = note; page.status = 'pending'; state.retries += 1;
  return true;
}

const missingNote = (requirement) => (requirement.missingItems?.length ? ` These verified items are not on the page yet and MUST appear by their exact names: ${requirement.missingItems.slice(0, 60).join('; ')}.` : '');

/** Requirements the sitemap or the written text does not cover become tasks: a new section for a missing one, a deeper rewrite for a partial one. */
function scheduleCoverageWork(ctx, state, uncovered) {
  let scheduled = 0;
  for (const requirement of uncovered) {
    // The sections that cover it (as judged by the validator, when it names sections) or, failing that, the sections it was mapped to.
    const cited = String(requirement.evidence || '').split(',').map((key) => key.trim()).filter((key) => key.includes('/'));
    const mapped = [...new Set([...(cited.length ? cited : []), ...(requirement.sectionIds || [])])];
    const targets = mapped.map((key) => { const [pageId, sectionId] = key.split('/'); const page = state.pages.find((item) => item.id === pageId); const section = page?.sections.find((item) => item.id === sectionId); return page && section ? { page, section } : null; }).filter(Boolean);
    if (requirement.status === coverage.PARTIAL && targets.length && !targets[0].section.coverageTried) {
      const { page, section } = targets[0];
      section.coverageTried = true;
      if (reopenSection(state, page, section, `the request requires "${requirement.label}" to be covered in depth here; the current text covers it only ${requirement.note || 'partly'}. ${missingNote(requirement)} Cover every aspect with specific content.`, ctx.cfg)) scheduled += 1;
      continue;
    }
    // A section planned for it that has not been rewritten for it yet is rewritten first; the same section is never asked twice.
    if (targets.length && !targets[0].section.coverageTried) {
      const { page, section } = targets[0];
      section.coverageTried = true;
      if (reopenSection(state, page, section, `the request requires "${requirement.label}" and this section was planned to cover it, but the site does not yet address it. Write specific content about it.${missingNote(requirement)}`, ctx.cfg)) scheduled += 1;
      continue;
    }
    // It already has a section that was rewritten for it: another section on the same topic would only repeat it.
    if (targets.length) continue;
    // Nothing on the site covers it: a new section on the page that fits it best.
    const key = deepPlanner.addRequirementSection(ctx.plan, requirement);
    const [pageId, sectionId] = key.split('/');
    const planSection = ctx.plan.pages.find((page) => page.id === pageId).sections.find((section) => section.id === sectionId);
    const added = deepState.addSectionToState(state, ctx.plan, pageId, planSection);
    if (added) { requirement.sectionIds = [key]; scheduled += 1; }
  }
  return scheduled;
}

/* ---------------------------------------------------------------- orchestration ---------------------------------------------------------------- */

/**
 * @param input { prompt, plan, deepPlan, baseSystem, designTokens, assets, entityAssets, model, ask, state?, persist, onProgress, log, signal }
 * @param deps  { salvagePartialProject }
 * @returns {{ ok: true, status: 'complete'|'incomplete', updatedFiles, generatedChanges, generatedAppCode, tokenUsage, state, summary, uncovered }
 *          | { ok: false, providerFailureReason, state }}
 */
async function generateDeepProject(input, deps) {
  const cfg = config();
  const ctx = { ...ctxOf(input, cfg), deps };
  const save = deepState.makePersister(input.persist);
  let state = input.state || deepState.createState({ prompt: input.prompt, plan: input.plan, requirements: input.deepPlan?.requirements || [], missingInfo: input.deepPlan?.missingInfo || [], siteName: input.deepPlan?.siteName || '' });
  if (!input.state) { state.siteName = state.siteName || input.plan.siteName || ''; }
  // A resumed run must write into the same sitemap: sections added by an earlier coverage round are restored into the plan.
  if (input.state) for (const page of state.pages) {
    const planPage = ctx.plan.pages.find((item) => item.id === page.id);
    if (!planPage) continue;
    for (const section of page.sections) if (!planPage.sections.some((item) => item.id === section.id)) planPage.sections.push({ id: section.id, purpose: section.note || section.heading, eyebrow: '', heading: section.heading, summary: section.heading, facts: [], factIds: [], words: 'medium', layout: 'editorial-image-right', spacing: 'major', width: 'standard', images: [], imageShortfall: 0, requirementIds: section.requirementIds });
  }
  await save(state);
  try {
    await runShell(ctx, state, save);
    await runPages(ctx, state, save);
    let files = await verifyBuild(ctx, state, save);

    for (let round = 0; ; round += 1) {
      ctx.onProgress?.({ stepName: 'Checking that every requirement of your request is covered...' });
      const issues = depthIssues(ctx, state);
      const { source } = ctx.knowledge
        ? await contentCoverage.validateCoverage({ requirements: state.requirements, state, knowledge: ctx.knowledge, assets: ctx.assets || [], ask: input.ask, minimumWords: 50 }).then((value) => { state.coverageReport = value.results; return value; })
        : await coverage.checkCoverage({ state, ask: input.ask, minimumWords: 50 });
      const uncovered = state.requirements.filter((item) => item.status !== coverage.COVERED && (item.importance === 'core' || item.status === coverage.MISSING));
      state.validation = { status: !uncovered.length && !issues.length ? 'passed' : 'pending', issues: issues.slice(0, 20).map((item) => `${item.page.name}/${item.section.heading}: ${item.message}`), coverageSource: source };
      await save(state);
      if ((!uncovered.length && !issues.length) || round >= cfg.coverageRounds) break;
      // More retrieval first: a requirement whose sourced items are missing gets one targeted search before it is rewritten.
      if (input.retrieve) for (const requirement of uncovered.filter((item) => !item.retrievalTried && item.status !== coverage.COVERED)) { requirement.retrievalTried = true; try { ctx.onProgress?.({ stepName: `Looking for more sources on ${requirement.label}...` }); await input.retrieve(requirement, ctx.knowledge); } catch (error) { if (ctx.signal?.aborted) throw error; } }
      let scheduled = scheduleCoverageWork(ctx, state, uncovered);
      // One rewrite per section carries every problem found in it (a duplicate picture and repeated text are fixed together, not one overwriting the other).
      const bySection = new Map();
      for (const item of issues) { const key = item.section.file; bySection.set(key, { item, messages: [...(bySection.get(key)?.messages || []), item.message] }); }
      for (const { item, messages } of bySection.values()) if (reopenSection(state, item.page, item.section, `${messages.join('. ALSO: ')}. Rewrite it with distinct, specific content.`, cfg)) scheduled += 1;
      if (!scheduled) break;
      state.coverageRounds += 1;
      await save(state);
      await runPages(ctx, state, save);
      files = await verifyBuild(ctx, state, save);
    }

    // Verdict: a core requirement nothing addresses, or a page that could not be written, keeps the site from being complete. A
    // requirement that is only partly covered is recorded (and was already rewritten once) but does not block delivery.
    const uncovered = state.requirements.filter((item) => item.status !== coverage.COVERED && item.importance === 'core');
    const blocking = uncovered.filter((item) => item.status === coverage.MISSING);
    const unfinished = state.pages.filter((page) => !state.files[page.file]).map((page) => page.name);
    const usable = state.pages.some((page) => state.files[page.file]) && state.shell.status === deepState.DONE;
    if (!usable) { state.status = 'failed'; await save(state); return { ok: false, providerFailureReason: 'deep generation produced no usable pages', state }; }
    state.status = !blocking.length && !unfinished.length ? 'complete' : 'incomplete';
    state.validation.status = state.status === 'complete' ? 'passed' : 'failed';
    await save(state);
    const appCode = files.find((file) => file.path === 'src/App.jsx')?.content || '';
    return { ok: true, status: state.status, updatedFiles: files, generatedChanges: files, generatedAppCode: appCode, tokenUsage: ctx.usage, state, summary: deepState.summarize(state), uncovered: uncovered.map((item) => item.label), blocking: blocking.map((item) => item.label), unfinished };
  } catch (error) {
    if (isProviderStop(error) || ctx.signal?.aborted) { await save(state); throw error; }
    ctx.log?.warn(`deep generation failed: ${error.message}`);
    state.status = 'failed'; state.failedTasks.push({ task: 'deep-generation', error: error.message, at: new Date().toISOString() });
    await save(state);
    return { ok: false, providerFailureReason: error.message, state };
  }
}

module.exports = { briefShellBlock, requestBlock, wantsAnimation, generateDeepProject, filesFromText, fallbackShell, appSource, pageSource, buildSectionMessages, SECTION_RULES };
