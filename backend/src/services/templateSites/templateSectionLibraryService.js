/**
 * "Add a section" for every category of the library: builds the template's content from the website (its own team, products, texts,
 * contact details and videos first, sample content for the rest), fills the picture places (the owner's unused library pictures, then
 * optional AI pictures, then painted pictures, never a broken address), optionally adapts the sample text to the site with AI, and inserts
 * the finished section after the chosen one as ordinary page code. Nothing is generated unless `ai` is true; the images category keeps its
 * own flow (templateImageSections).
 */
const AIUsage = require('../../models/AIUsage');
const library = require('./sectionLibrary');
const dsl = require('./sectionLibrary/dsl');
const defaults = require('./sectionLibrary/defaults');
const contentOf = require('./sectionLibrary/content');
const imageSections = require('./templateImageSections');
const imageGen = require('./templateImageGenerator');
const store = require('./siteFileStore');
const { getPage, idOf } = require('./templateSiteService');
const { extractSections } = require('./templatePageService');
const billing = require('../billing/usageService');
const aiContext = require('../../utils/aiContext');
const logger = require('../../utils/logger');
const { ValidationError } = require('../../utils/errors');

const textCredits = () => { const value = Number.parseInt(process.env.SECTION_TEXT_CREDITS, 10); return Number.isInteger(value) && value >= 0 ? value : 1; };

/** What the library offers, with what AI costs, for the studio. */
const catalog = () => ({ categories: library.catalog(), credits: { picture: imageGen.creditsPerImage(), text: textCredits() }, aiPictures: imageGen.isEnabled() });

function insertAfter(source, afterSectionId, jsx) {
  const list = extractSections(source, { withRanges: true }).filter((entry) => entry.kind === 'section' || entry.kind === 'component');
  if (!list.length) throw new ValidationError('This page has no section to add the new one next to. Generate the page first.');
  const anchor = afterSectionId ? list.find((entry) => entry.id === afterSectionId) : list[list.length - 1];
  if (!anchor) throw new ValidationError('That section is no longer on the page. Refresh the list and try again.');
  const end = imageSections.sectionEnd(source, anchor);
  const following = source.slice(end).replace(/^\s+/, '').slice(0, 1);
  if (following !== '<' && following !== '{') throw new ValidationError('The code around this section is a condition or a list, so a new section cannot be added here. Pick another section.');
  const pad = imageSections.indentOf(source, anchor.index);
  return `${source.slice(0, end)}\n\n${pad}${imageSections.indented(jsx, pad)}${source.slice(end)}`;
}

const ASPECT = { intro: '16:9', about: '4:3', products: '1:1', services: '4:3', portfolio: '4:3', team: '4:3', testimonials: '1:1' };
const SUBJECT = {
  team: (s) => `Friendly professional portrait of a person who could be ${s.subject}, soft natural light, plain background`,
  testimonials: () => 'Friendly portrait of a satisfied customer, soft natural light, plain background',
  products: (s) => `Product photograph of "${s.subject}" on a clean, softly lit background`,
  portfolio: (s) => `Photograph of the finished project "${s.subject}", well lit, editorial style`,
  services: (s) => `A photograph showing the service "${s.subject}" being carried out`,
  about: () => 'A candid photograph of the team or the place behind the business',
  intro: () => 'A wide, welcoming photograph that introduces the business'
};

/** AI pictures for the places that are still empty, in parallel; a picture that cannot be made leaves its place to a painted one. */
async function aiPictures(user, siteId, site, template, slots) {
  const limit = imageGen.maxImages();
  const todo = slots.slice(0, limit);
  if (!todo.length) return { made: 0, failed: 0, reason: '' };
  if (!imageGen.isEnabled()) return { made: 0, failed: todo.length, reason: 'AI picture generation is not available right now.' };
  const { generateFromPrompt } = require('./templateImagePromptService');
  const about = [site?.name, String(site?.description || site?.brief || '').replace(/\s+/g, ' ').slice(0, 200)].filter(Boolean).join(': ');
  const subject = SUBJECT[template.category] || (() => 'A photograph that suits this website');
  const results = await Promise.allSettled(todo.map((slot) => generateFromPrompt({ user, siteId, aspect: ASPECT[template.category] || '4:3', prompt: `${about}. ${subject(slot)}. No text or logos in the picture.` })));
  let made = 0; let reason = '';
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') { made += 1; todo[i].set(result.value.path.startsWith('/') ? result.value.path : `/${result.value.path}`, result.value.alt || ''); }
    else reason = reason || result.reason?.message || 'A picture could not be made.';
  });
  return { made, failed: todo.length - made, reason };
}

const FIELDS = ['eyebrow', 'heading', 'text', 'text2', 'cta1', 'cta2'];
const ITEM_FIELDS = ['title', 'sub', 'text', 'kicker', 'cta', 'statLabel'];
const clean = (value, max = 400) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The sample words of the section rewritten for this business (names, numbers, prices and the site's own cards are never touched). */
async function adaptText(user, siteId, site, template, content) {
  const credits = textCredits();
  await billing.assertCanSpendCredits(idOf(user), credits, { projectId: site.projectId });
  const about = { name: site?.name || '', description: String(site?.description || site?.brief || '').replace(/\s+/g, ' ').slice(0, 600) };
  const draft = { ...Object.fromEntries(FIELDS.filter((key) => content[key]).map((key) => [key, content[key]])), items: content.items.map((item) => (item.fromSite ? {} : Object.fromEntries(ITEM_FIELDS.filter((key) => item[key]).map((key) => [key, item[key]])))) };
  const messages = [
    { role: 'system', content: 'You rewrite the sample wording of one website section so it suits a specific business. Reply with ONLY a JSON object with the same keys and the same number of "items" as given. Rules: keep every value about the same length; write plainly in the voice of the business; do not invent statistics, prices, awards, names of people or claims; keep a value that is already specific to the business; leave an empty item {} empty.' },
    { role: 'user', content: JSON.stringify({ business: about, section: `${template.categoryName}: ${template.name}`, draft }) }
  ];
  const openrouter = require('../ai/openrouterService');
  const model = process.env.TEMPLATE_EDIT_MODEL || process.env.TEMPLATE_OPENROUTER_MODEL || process.env.INCREMENTAL_OPENROUTER_MODEL || undefined;
  const userId = idOf(user);
  const response = await aiContext.run({ userId, projectId: site.projectId, feature: 'Section text' }, () => openrouter.generateCompletion(messages, { model, temperature: 0.4, max_tokens: 2000, timeout: 90000 }));
  const raw = /\{[\s\S]*\}/.exec(String(response?.content || ''));
  if (!raw) throw new Error('The answer could not be read.');
  const parsed = JSON.parse(raw[0]);
  let changed = 0;
  FIELDS.forEach((key) => { if (content[key] && typeof parsed[key] === 'string' && clean(parsed[key])) { content[key] = clean(parsed[key], key === 'heading' ? 120 : 400); changed += 1; } });
  (Array.isArray(parsed.items) ? parsed.items : []).forEach((entry, i) => {
    const item = content.items[i];
    if (!item || item.fromSite || !entry || typeof entry !== 'object') return;
    ITEM_FIELDS.forEach((key) => { if (item[key] && typeof entry[key] === 'string' && clean(entry[key])) { item[key] = clean(entry[key], key === 'title' ? 120 : 400); if (key === 'text' && item.quote) item.quote = item[key]; changed += 1; } });
  });
  try {
    const usage = response?.usage || {};
    await AIUsage.create({ userId, projectId: site.projectId, model: response?.model || model || 'unknown', provider: 'openrouter', inputTokens: usage.prompt_tokens || 0, outputTokens: usage.completion_tokens || 0, totalTokens: 0, cost: Number(usage.cost) || 0, usageSource: 'reported' });
    await billing.chargeFixedCredits(userId, credits, { projectId: site.projectId });
  } catch (error) { logger.error(`Could not bill the section text: ${error.message}`); }
  return changed;
}

/**
 * Adds the template to the page after `afterSectionId` (the end of the page when null).
 * @returns {{ changed, name, fromSite, fromLibrary, generated, painted, failed, reason, textAdapted, sample }}
 */
async function addSection({ user, siteId, pageId, templateId, afterSectionId = null, ai = false }) {
  const template = library.getTemplate(templateId);
  if (!template) throw new ValidationError('Choose one of the templates in the library.');
  if (template.engine === 'images') {
    const out = await imageSections.addImageSection({ user, siteId, pageId, layoutId: template.id, afterSectionId, ai });
    return { ...out, templateId, name: template.name };
  }
  const category = library.getCategory(template.category);
  const { site } = await getPage(user, siteId, pageId);
  const { files } = await store.readSite(site);
  const built = contentOf.buildContent(template, { site, files });
  const { content, fromSite } = built;
  const out = { fromLibrary: 0, generated: 0, painted: 0, failed: 0, reason: '', textAdapted: false };

  let slots = contentOf.slotsOf(content, template);
  // The owner's unused library pictures first, except in a team or testimonial (a stranger's photo must not become a named person's portrait).
  if (slots.length && !['team', 'testimonials'].includes(template.category)) {
    const pictures = await imageSections.unusedLibraryPictures(user, siteId, slots.length);
    pictures.forEach((picture, i) => slots[i].set(picture.src, picture.alt));
    out.fromLibrary = pictures.length;
    slots = slots.slice(pictures.length);
  }
  if (ai && category.ai.pictures && slots.length) {
    const made = await aiPictures(user, siteId, site, template, slots);
    out.generated = made.made; out.failed = made.failed; out.reason = made.reason;
  }
  if (ai && category.ai.text) {
    try { out.textAdapted = (await adaptText(user, siteId, site, template, content)) > 0; }
    catch (error) { out.textFailed = true; out.textReason = error.message || 'The text could not be adapted.'; }
  }
  // What is still a token is painted (a valid picture the owner replaces), never an empty or broken address.
  const painted = (picture) => defaults.kindOf(picture) ? defaults.resolveToken(picture) : picture;
  content.pictures.forEach((picture) => { if (defaults.kindOf(picture.src)) out.painted += 1; picture.src = painted(picture.src); });
  content.items.forEach((item) => { if (item.image && defaults.kindOf(item.image)) out.painted += 1; if (item.image) item.image = painted(item.image); });
  content.label = template.name;

  const jsx = dsl.renderJsx(template, content, { placeholder: (n) => defaults.resolveToken(`scene:${n + 2}`), mapPicture: defaults.mapPicture() });
  const result = await imageSections.edit({ user, siteId, pageId, kind: 'section-add', compute: (source) => ({ content: insertAfter(source, afterSectionId, jsx) }), describe: (_r, page) => `Added a ${template.categoryName} section (${template.name}) to ${page.name}` });
  const sample = !fromSite.text && !fromSite.items && !out.textAdapted;
  return { ...result, ...out, templateId, name: template.name, fromSite: fromSite.items + (fromSite.text ? 1 : 0), sample };
}

module.exports = { addSection, catalog, insertAfter, adaptText, aiPictures };
