/**
 * Reads a STRUCTURED brief: a long request written as numbered sections ("## 3. Homepage — Hero Experience", "## 19. Footer"). Such a brief
 * says three different things, and each must be used differently:
 *   content     a section of the website (its exact headline, supporting statement, buttons and items)
 *   directive   how every page must look or work (visual design, header and navigation, footer, technical requirements, creative
 *               direction, project objective): never a section of its own, it shapes the shell and every section
 * It also reads the navigation (utility and primary menus, the highlighted button) and the footer items the brief lists.
 * A short request is not a structured brief: parseBrief returns null and nothing changes.
 */
const { overlap } = require('./deepPlanner');

const DIRECTIVE_KINDS = [
  ['navigation', /\b(header|navigation|nav\b|menus?|mega[- ]?menus?)\b/i],
  ['footer', /\bfooter\b/i],
  ['design', /\b(visual design|design language|design system|look and feel|branding|brand identity|style guide|colou?r palette|typography|visual identity|aesthetic)\b/i],
  ['technical', /\b(technical|functional requirements|non-functional|tech(?:nology)? stack|performance requirements|seo requirements|integrations? requirements)\b/i],
  ['direction', /\b(creative direction|project objective|objective|overview|introduction to the project|purpose of the website|goals?|summary|final direction)\b/i]
];

const clean = (text) => String(text || '').replace(/\*\*|__/g, '').replace(/[ \t]+/g, ' ').trim();
const stripNumber = (title) => clean(title).replace(/^(?:section\s+)?\d+[.)]\s*/i, '').replace(/^[—–-]\s*/, '').trim();

/** The brief split into its top-level sections; null when the request is not written as a structured brief. */
function splitSections(prompt) {
  const text = String(prompt || '').replace(/\r\n/g, '\n');
  for (const level of ['##', '#', '###']) {
    const pattern = new RegExp(`^${level}\\s+(.+)$`, 'gm');
    const heads = [...text.matchAll(pattern)].filter((match) => !match[0].startsWith(`${level}#`));
    if (heads.length >= 4) {
      return heads.map((match, index) => {
        const start = match.index + match[0].length;
        const end = index + 1 < heads.length ? heads[index + 1].index : text.length;
        return { rawTitle: match[1], body: text.slice(start, end).trim() };
      });
    }
  }
  // Numbered plain-text headings ("1. Visual Design Language" on a line of its own).
  const numbered = [...text.matchAll(/^\s*(\d{1,2})[.)]\s+([A-Z][^\n]{2,90})$/gm)];
  if (numbered.length >= 6) {
    return numbered.map((match, index) => ({ rawTitle: `${match[1]}. ${match[2]}`, body: text.slice(match.index + match[0].length, index + 1 < numbered.length ? numbered[index + 1].index : text.length).trim() }));
  }
  return null;
}

function kindOf(title, body) {
  for (const [kind, pattern] of DIRECTIVE_KINDS) if (pattern.test(title)) return kind;
  // "## 20. Technical and Functional Requirements" style bodies that are only build requirements.
  if (/^\s*(?:build|requirements?:)/i.test(body) && /\b(responsive|seo|accessibility|wcag|cms|analytics)\b/i.test(body) && !/headline/i.test(body)) return 'technical';
  return 'content';
}

/** The text after a label ("Section headline:", "**Headline: ...**", "**Main Headline**"), up to the end of its paragraph. */
function labelled(body, labels) {
  for (const label of labels) {
    const inline = new RegExp(`\\*\\*\\s*${label}\\s*[:\\-–—]\\s*(.+?)\\*\\*`, 'i').exec(body)
      || new RegExp(`(?:^|\\n)\\s*(?:\\*\\*)?${label}(?:\\*\\*)?\\s*[:\\-–—]\\s*(?:\\*\\*)?([^\\n*]+?)(?:\\*\\*)?\\s*(?:\\n|$)`, 'i').exec(body);
    if (inline && clean(inline[1])) return clean(inline[1]);
    const block = new RegExp(`(?:^|\\n)\\s*(?:\\*\\*)?${label}(?:\\*\\*)?\\s*:?\\s*\\n+\\s*(?:\\*\\*)?([^\\n]+?)(?:\\*\\*)?\\s*(?:\\n|$)`, 'i').exec(body);
    if (block && clean(block[1]) && !/^[-*•]/.test(block[1].trim())) return clean(block[1]);
  }
  return '';
}

const bulletsIn = (text) => [...String(text || '').matchAll(/^[ \t]*(?:[-•]|\*(?!\*))\s+(.+)$/gm)].map((match) => clean(match[1])).filter(Boolean);

/** The bullet list that follows a sub-heading ("**Utility Navigation**" then "- SIMATS University ..."). */
function listAfter(body, label) {
  const match = new RegExp(`(?:^|\\n)\\s*(?:\\*\\*|#{3,4}\\s*)?${label}(?:\\*\\*)?\\s*:?\\s*\\n+((?:[ \\t]*(?:[-•]|\\*(?!\\*))\\s[^\\n]+\\n?)+)`, 'i').exec(body);
  return match ? bulletsIn(match[1]) : [];
}

/** Buttons the brief names for a section: "Primary Call to Action: X", "Buttons:" lists, "**Apply Now** button". */
function ctasIn(body) {
  const out = [];
  for (const match of body.matchAll(/\*\*\s*(?:primary|secondary)?\s*call to action\s*:?\s*\*\*\s*:?\s*([^\n]+)/gi)) out.push(clean(match[1]));
  for (const match of body.matchAll(/(?:^|\n)\s*(?:primary|secondary)\s+call to action\s*:\s*([^\n]+)/gi)) out.push(clean(match[1]));
  out.push(...listAfter(body, '(?:buttons|calls? to action|include prominent calls to action)'));
  return [...new Set(out.filter((item) => item && item.length <= 60))];
}

/** Named blocks inside a section: 'a dedicated section titled "The Founder's Journey"', 'titled **SSM Insights**'. */
function namedBlocks(body) {
  const out = [];
  for (const match of body.matchAll(/\b(?:titled|called|named)\s+(?:\*\*|["“'])([^"”*'\n]{3,60})(?:\*\*|["”'])/gi)) {
    // "a film button titled ..." is a button, not a block of its own.
    if (/\b(button|link|cta|tab)\s*$/i.test(body.slice(Math.max(0, match.index - 25), match.index).trim())) continue;
    out.push(clean(match[1]));
  }
  return [...new Set(out)];
}

/**
 * @returns {null | { sections: [{ index, title, kind, body, headline, statement, ctas, items, named, role }], navigation, footer, directives }}
 */
function parseBrief(prompt) {
  const raw = splitSections(prompt);
  if (!raw) return null;
  const sections = raw.map((section, index) => {
    const title = stripNumber(section.rawTitle);
    const kind = kindOf(title, section.body);
    const headline = labelled(section.body, ['section headline', 'main headline', 'headline', 'heading']);
    const statement = labelled(section.body, ['supporting statement', 'supporting text', 'subheadline', 'sub-headline', 'tagline']);
    const role = kind !== 'content' ? kind : /\bhero\b/i.test(title) ? 'hero' : /\b(final|closing)\b/i.test(title) ? 'closing' : 'content';
    const subheads = [...section.body.matchAll(/^\s*(?:#{3,4}\s+(.+)|\*\*([^*\n]{3,60})\*\*\s*)$/gm)].map((match) => clean(match[1] || match[2])).filter(Boolean);
    return { index, title, kind, body: section.body, headline, statement, ctas: ctasIn(section.body), items: bulletsIn(section.body).slice(0, 40), named: namedBlocks(section.body), subheads, role };
  });
  const nav = sections.filter((section) => section.kind === 'navigation');
  const navBody = nav.map((section) => section.body).join('\n\n');
  const button = (/\*\*([^*\n]{3,30})\*\*\s+button/i.exec(navBody) || [])[1] || '';
  const navigation = nav.length ? {
    utility: listAfter(navBody, 'utility (?:navigation|menu|bar)'),
    primary: listAfter(navBody, '(?:primary|main) (?:navigation|menu)'),
    button: clean(button),
    notes: navBody.replace(/^[ \t]*(?:[-•]|\*(?!\*))\s.*$/gm, '').replace(/\n{2,}/g, '\n').trim().slice(0, 900)
  } : null;
  const footerSection = sections.find((section) => section.kind === 'footer');
  const footer = footerSection ? { items: footerSection.items, notes: footerSection.body.replace(/^[ \t]*(?:[-•]|\*(?!\*))\s.*$/gm, '').replace(/\n{2,}/g, '\n').trim().slice(0, 600) } : null;
  const directive = (kind, max) => sections.filter((section) => section.kind === kind).map((section) => `${section.title}:\n${section.body}`).join('\n\n').slice(0, max);
  return {
    sections,
    navigation,
    footer,
    directives: { design: directive('design', 3500), technical: directive('technical', 2500), direction: directive('direction', 2500) }
  };
}

const isStructured = (prompt) => Boolean(splitSections(prompt));

// How much of the request the planning steps read. A detailed brief of 15-20k characters is only 4-5k tokens: it is read whole.
const PLAN_CHARS = () => Math.max(4000, Number.parseInt(process.env.PLAN_PROMPT_CHARS, 10) || 24000);
const planningText = (prompt) => String(prompt || '').slice(0, PLAN_CHARS());

/** A requirement that is really a design, navigation, footer or technical instruction (never a section of its own). */
function isDirectiveRequirement(requirement, outline) {
  const label = `${requirement.label} ${requirement.expectedSection || ''}`;
  if (/\b(navigation|nav menu|mega[- ]?menus?|header|footer|visual (?:design|language)|design language|typography|colou?r palette|premium visual|technical requirements?|functional requirements?|creative direction|prestige and inspiration|design inspiration)\b/i.test(label)) return true;
  if (!outline) return false;
  return outline.sections.some((section) => section.kind !== 'content' && (overlap(section.title, label) >= 0.67 || overlap(label, section.title) >= 0.67));
}

/** The brief section a requirement belongs to (by its label, expected section and description), or null. */
function briefSectionFor(requirement, outline) {
  if (!outline) return null;
  const text = `${requirement.label} ${requirement.expectedSection || ''} ${requirement.description || ''}`;
  let best = null;
  for (const section of outline.sections) {
    if (section.kind !== 'content') continue;
    const own = `${section.title} ${section.headline} ${section.named.join(' ')}`;
    let score = Math.max(overlap(section.title, text), section.headline ? overlap(section.headline, text) : 0, overlap(requirement.label, own));
    // A pillar or sub-block of the section ("### Experiential Learning") is that section's, exactly.
    for (const sub of [...section.subheads, ...section.items.slice(0, 20)]) score = Math.max(score, overlap(requirement.label, sub) >= 0.99 ? 1 : overlap(requirement.label, sub) * 0.9);
    // The section's text only counts for a specific label (three or more content words), so "Faculty" is not the hero because the hero mentions faculty.
    if (require('./deepPlanner').terms(requirement.label).length >= 3) score = Math.max(score, overlap(requirement.label, section.body.slice(0, 1500)) * 0.7);
    if (!best || score > best.score) best = { section, score };
  }
  return best && best.score >= 0.5 ? best.section : null;
}

/** How strongly a requirement IS the section itself (its title, headline or a titled block), not one of its parts. */
function primaryScore(requirement, section) {
  const text = `${requirement.label} ${requirement.expectedSection || ''}`;
  if (section.named.some((name) => overlap(name, text) >= 0.99)) return 0;
  return Math.max(overlap(section.title, text), section.headline ? overlap(section.headline, text) : 0, overlap(requirement.label, section.title));
}

/** The part of a brief section a writer needs (its own words, bounded). */
const excerptOf = (section, max = 2200) => `${section.title}${section.headline ? ` (headline: "${section.headline}")` : ''}\n${section.body}`.slice(0, max);

/**
 * Writes the brief onto the mapped sitemap (mutates it): each section takes the exact headline, statement and buttons of the brief
 * section it covers and the brief's own words for it, and the sections of every page follow the brief's order (a hero stays first and a
 * closing band last). Returns what changed, for the job record.
 */
function applyToPlan(plan, requirements = []) {
  const byId = new Map(requirements.map((item) => [item.id, item]));
  const changes = [];
  for (const page of plan.pages) {
    for (const section of page.sections) {
      const mine = (section.requirementIds || []).map((id) => byId.get(id)).filter(Boolean);
      const exact = mine.find((item) => item.exactHeading);
      // A page's opening keeps the page's own title; only the brief's hero gives Home's opening its headline.
      if (exact && section === page.sections[0] && /page-intro/.test(section.layout) && exact.briefRole !== 'hero') { /* keep the page title */ } else if (exact) {
        if (section.heading !== exact.exactHeading) changes.push(`${page.name}: "${section.heading}" -> "${exact.exactHeading}"`);
        section.heading = exact.exactHeading;
        section.exactHeading = exact.exactHeading;
        if (exact.exactStatement) section.exactStatement = exact.exactStatement;
        if (exact.exactCtas?.length) section.exactCtas = exact.exactCtas;
      }
      const listed = [...new Set(mine.flatMap((item) => item.briefItems || []))];
      if (listed.length) section.briefItems = listed;
      const excerpts = [...new Set(mine.map((item) => item.briefExcerpt).filter(Boolean))];
      if (excerpts.length) section.briefExcerpt = excerpts.join('\n\n').slice(0, 3200);
      const order = mine.filter((item) => Number.isInteger(item.brief)).map((item) => item.brief + (item.briefPart || 0));
      section.briefOrder = order.length ? Math.min(...order) : null;
    }
    // The brief's order: a section with no brief section keeps its place after the section before it.
    let last = -1;
    const keyed = page.sections.map((section, index) => {
      if (Number.isFinite(section.briefOrder)) last = section.briefOrder;
      const fixed = index === 0 && /hero|page-intro/.test(section.layout) ? -Infinity : (index === page.sections.length - 1 && /cta-band/.test(section.layout) && !Number.isFinite(section.briefOrder) ? Infinity : null);
      return { section, key: fixed ?? (Number.isFinite(section.briefOrder) ? section.briefOrder : last + 0.001 * (index + 1)), index };
    });
    const sorted = [...keyed].sort((a, b) => a.key - b.key || a.index - b.index).map((item) => item.section);
    if (sorted.some((section, index) => section !== page.sections[index])) changes.push(`${page.name}: sections put in the brief's order`);
    page.sections.splice(0, page.sections.length, ...sorted);
    page.sections.forEach((section, index) => { section.order = index + 1; });
  }
  return changes;
}

/**
 * The legal pages a brief's footer lists (privacy policy, accessibility statement, mandatory disclosures, grievance redressal) need a
 * page to link to: one "Policies" page with a section for each, written as labelled placeholders for the institution to complete.
 */
function ensureBriefPages(plan, outline) {
  const { LAYOUTS } = require('../composition/layoutCatalog');
  const legal = (outline?.footer?.items || []).filter((item) => /\b(privacy|accessibility|disclosures?|grievance|terms|cookie|refund|anti-?ragging|rti)\b/i.test(item));
  if (!legal.length || plan.pages.some((page) => /polic|legal|privacy/i.test(`${page.name} ${page.route}`))) return null;
  const slugOf = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const section = (id, heading, layout, summary, words) => ({ id, purpose: summary, eyebrow: '', heading, summary, facts: [], factIds: [], words, layout, spacing: LAYOUTS[layout].spacing, width: LAYOUTS[layout].width, images: [], imageShortfall: 0, order: 0, requirementIds: [] });
  const page = {
    id: 'policies', name: 'Policies', route: '/policies', purpose: 'The policies and statutory information the footer links to.', inMenu: false, navLabel: 'Policies',
    sections: [
      section('intro', 'Policies and Disclosures', 'page-intro', 'A short opening: the policies and statutory information of the institution, gathered in one place.', 'short'),
      ...legal.map((item) => section(slugOf(item), item.replace(/^./, (c) => c.toUpperCase()), 'text-block', `${item}: what it covers and how to reach the responsible office. The institution's official text is not given: write a short, accurate general outline and mark it clearly as "To be completed by the institution"; never invent officers, dates or contact details.`, 'short'))
    ]
  };
  page.sections.forEach((item, index) => { item.order = index + 1; });
  plan.pages.push(page);
  return page;
}

module.exports = { ensureBriefPages, applyToPlan, primaryScore, planningText, PLAN_CHARS, parseBrief, isStructured, isDirectiveRequirement, briefSectionFor, excerptOf, splitSections };
