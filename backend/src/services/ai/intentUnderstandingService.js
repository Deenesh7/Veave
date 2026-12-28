/**
 * The natural-language understanding (NLU) layer of both editors (the template studio and the incremental project editor). It reads what
 * an instruction MEANS, with the configured language model, never from a list of keywords: misspellings, broken grammar, shorthand,
 * Tamil-English mixing, "this" / "the one above" and follow-ups such as "also make it bigger" are read against the editor state (the
 * page, its sections, the selected element) and the conversation so far. The answer is one validated, structured intent: the kind of
 * change, its scope and target, the concrete changes, what must be preserved, and whether the owner must be asked first.
 *
 * Order of work:
 *   1. ONE structured model call (JSON mode) with the editor context and a summary of the earlier turns;
 *   2. a malformed answer is asked for once more; a failed provider is replaced by the fallback model (INTENT_FALLBACK_MODEL);
 *   3. only when no model can answer, the old typo-tolerant word reading (heuristicIntent) is used, marked "rules-fallback", so a job is
 *      never blocked; that reading is a last resort, not the interpreter.
 * The model's own confidence number is not trusted as such: it is mapped to the accuracy measured for that confidence on the evaluation
 * set (nlu/intentCalibration.json, written by scripts/nlu-eval.js). Switched on with INTENT_ENGINE=on (set in both env files).
 */
const crypto = require('node:crypto');
const logger = require('../../utils/logger');

const INTENTS = ['full_rewrite', 'full_redesign', 'partial_redesign', 'targeted_edit', 'content_expansion', 'content_replacement', 'section_addition', 'section_removal', 'bug_fix', 'responsive_improvement', 'functionality_change', 'seo_improvement', 'website_wide_change', 'image_replacement', 'style_change', 'clone_website', 'new_website'];
const SCOPES = ['element', 'section', 'multiple_sections', 'entire_page', 'multiple_pages', 'entire_website'];
const OPERATIONS = ['replace_content', 'redesign_layout', 'edit_target', 'add_content', 'add_section', 'remove_section', 'remove_content', 'fix_bug', 'make_responsive', 'change_style', 'replace_image', 'change_functionality', 'improve_seo', 'apply_site_wide', 'revert_previous'];

const CLARIFY_BELOW = 0.3; // below this (calibrated) the reading is not acted on as a guess: the owner is asked
const CONFIDENT = 0.5; // below this (calibrated) the engine does not change any rule: the previous behaviour applies
const FAST_PATH = 0.85; // kept for callers; the word reading no longer skips the model

// What a change touches, for the editors' own routing (the incremental editor's plan intents, the browser check of an element).
const ASPECTS = ['color', 'background', 'typography', 'size', 'spacing', 'layout', 'text', 'image', 'animation', 'behavior', 'responsive', 'structure', 'seo', 'style', 'other'];
const TARGET_REFS = ['named', 'selected', 'previous', 'relative', 'page', 'website', 'none'];
const AMBIGUITY = ['none', 'low_confidence', 'ambiguous'];

const enabled = (deps = {}) => (deps.intentEngine !== undefined ? Boolean(deps.intentEngine) : String(process.env.INTENT_ENGINE || 'off').toLowerCase() === 'on');

/* ------------------------------------------------ typo-tolerant word reading ------------------------------------------------ */

// Damerau-Levenshtein distance (one swap of two neighbouring letters counts as one mistake: "rewirte" -> "rewrite").
function distance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}

// Words that carry meaning for the reading. Each group lists its canonical word; a misspelling within 1 (short words) or 2 (long words) mistakes of one of them counts.
const VOCAB = {
  rewrite: ['rewrite', 'rewriting', 'redo', 'recreate', 'rebuild', 'revamp', 'overhaul', 'reimagine', 'regenerate'],
  redesign: ['redesign', 'restyle', 'modernize', 'modernise', 'modern', 'professional', 'prettier', 'polish', 'beautiful', 'attractive', 'stylish', 'premium', 'cleaner'],
  change: ['change', 'changes', 'update', 'modify', 'edit', 'alter', 'adjust', 'different', 'replace', 'swap', 'new'],
  remove: ['remove', 'delete', 'erase', 'eliminate', 'drop', 'hide'],
  add: ['add', 'insert', 'include', 'append', 'create'],
  fix: ['fix', 'broken', 'bug', 'error', 'crash', 'repair', 'wrong'],
  responsive: ['responsive', 'mobile', 'tablet', 'phone', 'breakpoint'],
  whole: ['whole', 'entire', 'everything', 'completely', 'totally', 'fully', 'all', 'every'],
  only: ['only', 'just', 'but', 'except'],
  keep: ['keep', 'preserve', 'retain', 'same', 'unchanged'],
  undo: ['undo', 'revert', 'rollback'],
  text: ['text', 'wording', 'copy', 'words', 'content', 'heading', 'paragraph'],
  layout: ['layout', 'design', 'style', 'look', 'appearance', 'theme'],
  image: ['image', 'images', 'photo', 'photos', 'picture', 'pictures', 'logo', 'banner'],
  color: ['color', 'colour', 'background', 'font', 'bigger', 'larger', 'smaller', 'bold'],
  seo: ['seo', 'metadata', 'keywords'],
  site: ['website', 'site', 'pages'],
  page: ['page'],
  section: ['section', 'sections'],
  part: ['navbar', 'nav', 'navigation', 'menu', 'header', 'footer', 'hero', 'sidebar', 'banner', 'button', 'form', 'pricing', 'testimonials', 'contact', 'gallery', 'card', 'cards'],
  // The short misspellings are listed because words under six letters are not matched loosely.
  lookup: ['search', 'serch', 'seach', 'serach', 'searh', 'saerch', 'research', 'reserch', 'google', 'browse', 'lookup', 'find', 'look', 'fetch', 'collect', 'gather'],
  web: ['online', 'internet', 'web', 'google', 'net', 'website'],
  behaviour: ['submit', 'click', 'search', 'filter', 'sticky', 'animation', 'popup', 'modal', 'login', 'checkout', 'validation']
};
const LOOKUP = new Map();
for (const [group, list] of Object.entries(VOCAB)) for (const word of list) if (!LOOKUP.has(word)) LOOKUP.set(word, group);

/** Group of a word, tolerating typos ("chnage" -> change, "rewirte" -> rewrite). Words under six letters must match exactly. */
function groupOf(word) {
  const direct = LOOKUP.get(word);
  if (direct) return { group: direct, exact: true };
  // Only longer words are matched loosely: "table" is one letter from "tablet" but is not a command.
  if (word.length < 6) return null;
  const allowed = word.length >= 9 ? 2 : 1;
  let best = null;
  for (const [known, group] of LOOKUP) {
    if (Math.abs(known.length - word.length) > allowed || known.length < 5) continue;
    const d = distance(word, known);
    if (d <= allowed && (!best || d < best.d)) best = { group, exact: false, d };
  }
  return best;
}

// The same marks as templateValidationService's CONTEXT_MARK: everything after them was added by the studio or the job, not typed by the owner.
const ownerPart = (instruction) => String(instruction || '').split(/\n\n(?:SECTION(?: \d+)? CONTENT|PAGE CONTENT|PAGE CONTEXT|\(The owner|\(A previous try|This applies to the text)/)[0].trim();

function readWords(text) {
  const words = String(text || '').toLowerCase().match(/[a-z']+/g) || [];
  const found = {};
  let typos = 0;
  words.forEach((word, index) => {
    const hit = groupOf(word);
    if (!hit) return;
    (found[hit.group] = found[hit.group] || []).push(index);
    if (!hit.exact) typos += 1;
  });
  return { words, found, typos, has: (group) => Boolean(found[group]?.length) };
}

/* ------------------------------------------------ the structured intent ------------------------------------------------ */

// A reading states its confidence as a number above 0 (or a numeric string); missing, null, 0 or words are an incomplete answer.
const confidenceGiven = (raw) => { const value = raw?.confidence; return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) > 0 && Number(value) <= 1; };
const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));
const str = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Checks and normalises an intent (from the model or from the rules). Returns null when it cannot be trusted. */
function validateIntent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const intent = str(raw.intent, 40);
  if (!INTENTS.includes(intent)) return null;
  const scope = SCOPES.includes(str(raw.scope, 40)) ? str(raw.scope, 40) : null;
  if (!scope) return null;
  const operations = (Array.isArray(raw.operations) ? raw.operations : []).slice(0, 8)
    .map((op) => ({ type: str(op?.type, 40), target: str(op?.target, 120) || 'entire_page' }))
    .filter((op) => OPERATIONS.includes(op.type));
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const replaces = raw.replaces_existing_content === true;
  // A request that REPLACES the existing (unrelated) content and also does something else (adds a section ...) is one combined request:
  // its widest part decides how far it reaches, so it is never read as "only add a section".
  const replaceScope = replaces ? (['page', 'website'].includes(str(raw.replace_scope, 10)) ? str(raw.replace_scope, 10) : (['entire_page', 'section', 'element', 'multiple_sections'].includes(scope) && intent === 'full_rewrite' ? 'page' : 'website')) : '';
  const transformIntents = ['full_rewrite', 'website_wide_change', 'new_website', 'clone_website'];
  let finalIntent = intent;
  let finalScope = scope;
  if (replaces) {
    if (!transformIntents.includes(intent)) finalIntent = replaceScope === 'website' ? 'website_wide_change' : 'full_rewrite';
    if (replaceScope === 'website' && finalScope !== 'entire_website') finalScope = 'entire_website';
    else if (replaceScope === 'page' && !['entire_page', 'multiple_pages', 'entire_website'].includes(finalScope)) finalScope = 'entire_page';
    if (!operations.some((op) => op.type === 'replace_content')) operations.unshift({ type: 'replace_content', target: replaceScope === 'website' ? 'entire_website' : 'entire_page' });
  }
  const rewriteRequired = replaces ? true : bool(raw.rewrite_required, intent === 'full_rewrite');
  return {
    intent: finalIntent, scope: finalScope,
    target: (Array.isArray(raw.target) ? raw.target : []).slice(0, 10).map((item) => str(item, 120)).filter(Boolean),
    operations: operations.length ? operations : [{ type: defaultOperation(finalIntent), target: finalScope === 'entire_page' ? 'entire_page' : str(raw.target?.[0], 120) || finalScope }],
    design_change: bool(raw.design_change, false),
    content_change: replaces ? true : bool(raw.content_change, false),
    preserve_existing_content: replaces ? false : bool(raw.preserve_existing_content, !rewriteRequired),
    preserve_existing_layout: replaces ? bool(raw.preserve_existing_layout, true) : bool(raw.preserve_existing_layout, !rewriteRequired),
    replaces_existing_content: replaces,
    text_only: bool(raw.text_only, false),
    replace_scope: replaceScope,
    preserve_functionality: bool(raw.preserve_functionality, true),
    rewrite_required: rewriteRequired,
    confidence: clamp01(raw.confidence),
    subject: str(raw.subject, 120) || null,
    web_research: typeof raw.web_research === 'boolean' ? raw.web_research : false,
    reasoning_summary: str(raw.reasoning_summary, 300),
    clarification: str(raw.clarification, 240) || null,
    ...structuredParts(raw, { intent: finalIntent, scope: finalScope, operations })
  };
}

/** The parts of the intent added for the NLU layer; every one has a safe default, so an older or partial answer stays valid. */
function structuredParts(raw, { intent, operations }) {
  const ref = raw.target_ref && typeof raw.target_ref === 'object' ? raw.target_ref : {};
  const constraints = raw.constraints && typeof raw.constraints === 'object' ? raw.constraints : {};
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const changes = (Array.isArray(raw.changes) ? raw.changes : []).slice(0, 12).map((item) => ({
    aspect: ASPECTS.includes(str(item?.aspect, 20)) ? str(item.aspect, 20) : 'other',
    property: str(item?.property, 60),
    value: str(item?.value, 160),
    target: str(item?.target, 120)
  })).filter((item) => item.property || item.value || item.aspect !== 'other');
  const pictureOps = operations.some((op) => op.type === 'replace_image');
  const otherOps = operations.some((op) => op.type !== 'replace_image');
  return {
    components: (Array.isArray(raw.components) ? raw.components : []).slice(0, 8).map((item) => str(item, 80)).filter(Boolean),
    target_ref: { kind: TARGET_REFS.includes(str(ref.kind, 20)) ? str(ref.kind, 20) : 'none', name: str(ref.name, 120), relation: str(ref.relation, 60) },
    changes,
    constraints: {
      preserve_layout: bool(constraints.preserve_layout, undefined),
      preserve_content: bool(constraints.preserve_content, undefined),
      preserve_unrelated: bool(constraints.preserve_unrelated, true),
      notes: (Array.isArray(constraints.notes) ? constraints.notes : []).slice(0, 6).map((note) => str(note, 120)).filter(Boolean)
    },
    normalized_instruction: str(raw.normalized_instruction, 400),
    references_previous: raw.references_previous === true,
    ambiguity: AMBIGUITY.includes(str(raw.ambiguity, 20)) ? str(raw.ambiguity, 20) : 'none',
    alternatives: (Array.isArray(raw.alternatives) ? raw.alternatives : []).slice(0, 4).map((item) => str(item, 160)).filter(Boolean),
    requires_clarification: raw.requires_clarification === true,
    wants_pictures: typeof raw.wants_pictures === 'boolean' ? raw.wants_pictures : pictureOps,
    pictures_only: typeof raw.pictures_only === 'boolean' ? raw.pictures_only : (pictureOps && !otherOps && intent === 'image_replacement'),
    language: str(raw.language, 20) || 'en',
    // What the message does to the project's lasting rules (context/memoryOps.js). memory_read says the model really answered it; a word-reading fallback never does.
    memory_ops: require('../context/memoryOps').normalize(raw.memory_ops),
    memory_read: Array.isArray(raw.memory_ops),
    // What information the result needs and where it must come from (ai/research/researchPolicy.js). Decides outside research; the yes/no fields above are older.
    information_needs: require('./research/researchPolicy').normalize(raw.information_needs),
    needs_read: Boolean(require('./research/researchPolicy').normalize(raw.information_needs)),
    act_now: raw.act_now !== false,
    picture_action: ['replace', 'add', 'remove'].includes(str(raw.picture_action, 10)) ? str(raw.picture_action, 10) : '',
    quantity: Number.isInteger(Number(raw.quantity)) && Number(raw.quantity) > 0 && Number(raw.quantity) <= 100 ? Number(raw.quantity) : null,
    ...(typeof raw.ai_feature === 'boolean' ? { ai_feature: raw.ai_feature } : {})
  };
}

function defaultOperation(intent) {
  return ({ full_rewrite: 'replace_content', full_redesign: 'redesign_layout', partial_redesign: 'redesign_layout', targeted_edit: 'edit_target', content_expansion: 'add_content', content_replacement: 'replace_content', section_addition: 'add_section', section_removal: 'remove_section', bug_fix: 'fix_bug', responsive_improvement: 'make_responsive', functionality_change: 'change_functionality', seo_improvement: 'improve_seo', website_wide_change: 'apply_site_wide', image_replacement: 'replace_image', style_change: 'change_style' })[intent] || 'edit_target';
}

/* ------------------------------------------------ deterministic reading (fallback and fast path) ------------------------------------------------ */

const SPLIT = /\s*(?:[;,]|\band then\b|\bthen\b|\band\b|\balso\b|\bplus\b)\s+(?=(?:\w+\s+){0,2}(?:add|remove|delete|change|chnage|make|replace|fix|redesign|rewrite|update|insert|keep|undo)\b)/i;

// "replace the existing website content with ...", "turn the current site into ...", "convert the template to ...".
const REPLACES_EXISTING = /\b(?:replace|swap|convert|transform|turn|change|update)\b[\s\S]{0,50}\b(?:existing|current|old|template|whole|entire|all)\b[\s\S]{0,40}\b(?:content|website|web site|site|text|information|info|copy)\b/;

const NAMED_ELEMENT = /\b(?:about(?: us)?|heading|headline|title|subtitle|tagline|slogan|paragraph|label|caption|button|link|hero|text of|wording of)\b/;
const WHOLE_CONTENT = /\b(?:web)?sites?\b|\b(?:whole|entire|full)\s+(?:page|content)\b|\b(?:this|the|my|our) page\b|\bpage content\b|\ball (?:the )?(?:pages|content)\b/;

/** Reads ONE clause of an instruction. */
function readClause(text, ctx) {
  const r = readWords(text);
  const lower = String(text).toLowerCase();
  const has = r.has;
  const selected = (ctx.selectedSections || []).length > 0;
  const named = r.found.part ? r.words.filter((word) => LOOKUP.get(word) === 'part' || (groupOf(word) || {}).group === 'part') : [];
  const wholeWord = has('whole') || /\bevery ?thing\b/.test(lower);
  const siteWord = /\b(?:whole|entire|every|all|across|throughout)\b[\s\S]{0,30}\b(?:web)?sites?\b|\b(?:web)?site-?wide\b|\bevery page\b|\ball (?:the )?pages\b|\bacross\b[\s\S]{0,20}\bpages?\b|\bwhole (?:web)?site\b|\bother pages\b/.test(lower);
  const pageWord = has('page') || /\bthis (?:design|layout|look)\b/.test(lower);
  let scope = siteWord ? 'entire_website' : selected ? ((ctx.selectedSections || []).length > 1 ? 'multiple_sections' : 'section') : named.length || has('section') ? 'section' : 'entire_page';
  if (!siteWord && !selected && !named.length && /\b(?:button|link|heading|title|this|that|it)\b/.test(lower) && ctx.selectedElement) scope = 'element';
  const target = [...new Set(named)].slice(0, 6);

  const clause = { text, scope, target, design_change: false, content_change: false, preserveContent: null, preserveLayout: null, score: 0.7 };
  const set = (intent, op, score, extra = {}) => Object.assign(clause, { intent, op, score }, extra);

  const negatedLayout = /\b(?:do not|don't|dont|without|never)\b[\s\S]{0,25}\b(?:change|touch|alter|modify)\b[\s\S]{0,25}\b(?:layout|design|style|look)\b/.test(lower) || (has('keep') && has('layout') && has('text') && has('change'));
  const keepRest = has('only') && (has('keep') || /\beverything else\b|\bremaining\b|\brest\b|\bonly\b/.test(lower)) || /\bkeep (?:everything|the rest|the remaining)\b|\beverything else\b/.test(lower);

  if (has('undo')) return set('targeted_edit', 'revert_previous', 0.9, { scope: 'entire_page', target: [], preserveContent: true, preserveLayout: true });
  if (negatedLayout) return set('content_replacement', 'replace_content', 0.88, { content_change: true, preserveLayout: true, preserveContent: false });
  // "replace the existing website content with the real information of X": the existing content is swapped, not added to.
  // "update the existing text in the about section" / "change the old heading text for admissions" edits the words of a named part: it never replaces the page or the website.
  const editsNamedPart = (selected || named.length > 0 || has('section') || NAMED_ELEMENT.test(lower)) && !WHOLE_CONTENT.test(lower);
  if (REPLACES_EXISTING.test(lower) && !editsNamedPart) {
    const website = siteWord || /\b(?:web)?sites?\b/.test(lower);
    return set(website ? 'website_wide_change' : 'full_rewrite', 'replace_content', 0.8, { scope: website ? 'entire_website' : 'entire_page', design_change: false, content_change: true, preserveContent: false, preserveLayout: true, replaces: true, replaceScope: website ? 'website' : 'page' });
  }
  if (has('rewrite') && !has('only')) {
    if (siteWord) return set('website_wide_change', 'apply_site_wide', 0.82, { design_change: true, content_change: true, preserveContent: false, preserveLayout: false });
    if (scope === 'entire_page' || wholeWord || pageWord) return set('full_rewrite', 'replace_content', r.typos ? 0.8 : 0.93, { scope: 'entire_page', design_change: true, content_change: true, preserveContent: false, preserveLayout: false });
    return set('content_replacement', 'replace_content', 0.8, { content_change: true, preserveContent: false });
  }
  if (has('remove') && has('add')) return set('section_addition', 'add_section', 0.6);
  if (has('remove')) return set(has('section') || named.length || selected ? 'section_removal' : 'targeted_edit', has('section') || named.length || selected ? 'remove_section' : 'remove_content', 0.82, { content_change: true });
  if (has('fix')) return set('bug_fix', 'fix_bug', 0.85, { preserveContent: true, preserveLayout: true });
  if (has('responsive')) return set('responsive_improvement', 'make_responsive', 0.9, { design_change: true, preserveContent: true });
  if (has('seo')) return set('seo_improvement', 'improve_seo', 0.88, { preserveContent: true, preserveLayout: true });
  if (has('add') && (has('section') || /\b(?:pricing|testimonials?|faq|footer|team|gallery)\b/.test(lower))) return set('section_addition', 'add_section', 0.86, { content_change: true, preserveContent: true });
  if (has('add') && /\b(?:more|extra|additional)\b/.test(lower)) return set('content_expansion', 'add_content', 0.84, { content_change: true, preserveContent: true });
  if (has('add') && has('text')) return set('content_expansion', 'add_content', 0.8, { content_change: true, preserveContent: true });
  if (has('add') && has('image')) return set('image_replacement', 'replace_image', 0.8, { content_change: true, preserveContent: true });
  if (has('image') && has('change')) return set('image_replacement', 'replace_image', 0.8, { preserveContent: true });
  if (has('behaviour') && !has('layout')) return set('functionality_change', 'change_functionality', 0.7, { preserveContent: true });
  if (has('change') && wholeWord && !keepRest) {
    if (siteWord) return set('website_wide_change', 'apply_site_wide', 0.8, { design_change: true, content_change: true, preserveContent: false, preserveLayout: false });
    // "change all the text of the courses section": the words of that part change, the page around it does not.
    if (editsNamedPart && has('text') && !has('layout') && !has('redesign') && !pageWord) return set('content_replacement', 'replace_content', 0.8, { scope: scope === 'entire_page' ? 'section' : scope, content_change: true, preserveContent: false, preserveLayout: true });
    return set('full_rewrite', 'replace_content', r.typos ? 0.72 : 0.84, { scope: 'entire_page', design_change: true, content_change: true, preserveContent: false, preserveLayout: false });
  }
  if (has('redesign') || has('layout')) {
    if (keepRest) return set('targeted_edit', 'edit_target', 0.7, { design_change: true, preserveContent: true });
    if (siteWord) return set('website_wide_change', 'apply_site_wide', 0.78, { design_change: true, preserveContent: true });
    if (selected || named.length) return set('partial_redesign', 'redesign_layout', 0.72, { design_change: true, preserveContent: true });
    return set('full_redesign', 'redesign_layout', r.typos ? 0.62 : 0.74, { scope: 'entire_page', design_change: true, preserveContent: true, preserveLayout: false });
  }
  if (has('color')) return set('style_change', 'change_style', keepRest ? 0.85 : 0.78, { design_change: true, preserveContent: true, preserveLayout: true });
  if (has('change') || has('text')) return set('targeted_edit', 'edit_target', keepRest || named.length ? 0.8 : 0.55, { content_change: has('text') || !named.length, preserveContent: keepRest || named.length > 0 });
  if (siteWord) return set('website_wide_change', 'apply_site_wide', 0.65, { design_change: true, preserveContent: true });
  if (/\b(?:dont|don't|do not)\b[\s\S]{0,12}\blike\b|\bbetter\b|\bbad\b|\bugly\b|\bboring\b/.test(lower)) return set('full_redesign', 'redesign_layout', 0.55, { scope: 'entire_page', design_change: true, preserveContent: true, preserveLayout: false });
  return set('targeted_edit', 'edit_target', 0.35);
}

// Higher = reaches further. The overall intent of a multi-part instruction is its widest part.
const REACH = { new_website: 15, clone_website: 15, full_rewrite: 14, website_wide_change: 13, full_redesign: 12, partial_redesign: 10, content_replacement: 9, section_addition: 8, section_removal: 8, functionality_change: 7, content_expansion: 6, responsive_improvement: 6, image_replacement: 5, style_change: 5, seo_improvement: 4, bug_fix: 4, targeted_edit: 3 };

const SUBJECT_INTENTS = new Set(['full_rewrite', 'full_redesign', 'website_wide_change', 'content_replacement']);
const NOT_A_SUBJECT = /^(?:this|that|these|those|the|a|an|my|our|it|its|every|each|all|any|me|you|us|now|mobile|tablet|desktop|phones?|screens?|everyone|example|better|clarity|consistency|speed|seo|accessibility|users?|visitors?|(?:the )?(?:page|section|site|website|web site|design|layout|header|footer|navbar|menu))(?:\s+(?:page|section|site|website|web site|design|layout|one|part|time))?$/i;
/**
 * Does the owner ask for facts from the web ("search online to find the programmes and their fees", "serch the web for ...")? A search verb
 * close to a word for the web; typos are tolerated. "Website" alone is not the web: "add a search box to my website" is not asking for research.
 */
function asksForWebResearch(text) {
  const read = readWords(ownerPart(text));
  const verbs = read.found.lookup || [];
  const web = (read.found.web || []).filter((index) => read.words[index] !== 'website' && read.words[index] !== 'net');
  if (/\b(?:search|look up|find|get|fetch|collect|gather|research)\b[^.\n]{0,30}\b(?:from|on|in|using|via)\s+(?:the\s+)?(?:web|internet|google|online)\b/i.test(String(text))) return true;
  return verbs.some((verb) => web.some((index) => index > verb && index - verb <= 4));
}

/** The owner said only the words change ("change the text only", "just the wording", "no pictures"): no pictures are made or searched, no web research runs. */
function asksTextOnly(text) {
  return /\b(?:text|wording|words|content|copy)\s+only\b|\bonly\s+(?:the\s+)?(?:text|wording|words|content|copy)\b|\bjust\s+(?:the\s+)?(?:text|wording|words|copy)\b|\b(?:no|without)\s+(?:new\s+)?(?:pictures?|images?|photos?)\b/i.test(ownerPart(text));
}

/** "...for Saveetha Medical College": the new subject, when the instruction names one. */
function namedSubject(text) {
  const match = String(text || '').replace(/\s+/g, ' ').replace(/\b(?:for|about|on)\s+(?:the\s+)?(?:real\s+|actual\s+)?(?:information|info|details|facts)\s+(?:about|on|of)\s+/gi, 'for ').match(/\b(?:for|about|into|as)\s+(?:the\s+|a\s+|an\s+|my\s+|our\s+)?([^,.;:!?]{3,90})/i);
  if (!match) return null;
  const subject = match[1].split(/\s+(?:and|then|but|also|remove|delete|add|keep|with|without|please|plz|pls|so|because|using|use)\b/i)[0].replace(/\s+(?:website|web site|site|page)$/i, '').trim();
  if (subject.length < 3 || subject.split(/\s+/).length > 8 || NOT_A_SUBJECT.test(subject)) return null;
  return subject;
}

/** Typo-tolerant, no-model reading of an instruction. Always returns a valid intent. */
// The studio's lead naming the section ('In the section "Anatomy and Physiology": ', 'In section 02 ("Team"): ') says WHERE, not what to do:
// read as words it made "add a background image" look like "add a section".
const SECTION_LEAD = /^In (?:the section "[^"]*"|(?:(?:and |, )?section \d+ \("[^"]*"\)(?:,? ?(?:and )?)?)+):\s*/i;
function heuristicIntent(instruction, ctx = {}) {
  const text = ownerPart(instruction).replace(SECTION_LEAD, '');
  // "Do not change the layout, just update the text" is ONE instruction: a negation is not split from what follows it.
  const clauses = /\b(?:do not|don't|dont|without)\b[\s\S]{0,25}\b(?:change|touch|alter|modify)\b|\b(?:keep|preserve|retain)\b[\s\S]{0,25}\b(?:layout|design|style|look|theme)\b/i.test(text) ? [text] : text.split(SPLIT).map((part) => part.trim()).filter((part) => part.split(/\s+/).length >= 1 && part.length > 1);
  const read = (clauses.length ? clauses : [text]).map((part) => readClause(part, ctx));
  const main = read.slice().sort((a, b) => (REACH[b.intent] || 0) - (REACH[a.intent] || 0))[0];
  const contentChange = read.some((c) => c.content_change);
  const keepsContent = read.every((c) => c.preserveContent !== false);
  const confidence = clamp01(Math.min(...read.map((c) => c.score)) + (read.length > 1 ? -0.05 : 0));
  return validateIntent({
    intent: main.intent, scope: main.scope, target: [...new Set(read.flatMap((c) => c.target))],
    operations: read.map((c) => ({ type: c.op, target: c.target[0] || (c.scope === 'entire_page' ? 'entire_page' : c.scope) })),
    design_change: read.some((c) => c.design_change), content_change: contentChange,
    preserve_existing_content: keepsContent, preserve_existing_layout: read.every((c) => c.preserveLayout !== false) && !read.some((c) => c.design_change),
    preserve_functionality: true, rewrite_required: read.some((c) => c.intent === 'full_rewrite'), confidence,
    subject: !['element', 'section', 'multiple_sections'].includes(main.scope) && (SUBJECT_INTENTS.has(main.intent) || read.some((c) => c.replaces)) ? namedSubject(text) : null,
    replaces_existing_content: read.some((c) => c.replaces),
    text_only: asksTextOnly(text),
    replace_scope: read.find((c) => c.replaces)?.replaceScope || undefined,
    web_research: asksForWebResearch(text),
    reasoning_summary: `Read from the wording${read.length > 1 ? ` (${read.length} parts)` : ''}.`
  });
}

/* ------------------------------------------------ model reading ------------------------------------------------ */

const SYSTEM = `You are the language-understanding step of a website builder. You read ONE instruction the owner typed and say what it MEANS, so the editor can carry it out. You do not edit anything.

How owners write: fast, with spelling mistakes ("chnage the heder colur to blak"), broken grammar, shorthand ("abt", "bg", "pls"), missing words, slang, repeated words, and Tamil or other languages mixed with English ("intha section ah change pannu" = change this section). Read the meaning, never the spelling. Never refuse because of the wording.

Use the CONTEXT:
- "this", "that", "it", "here", "the selected one" mean the SELECTED ELEMENT or SELECTED SECTIONS when there are any.
- "the one above / below / next / previous" is relative to the selected element or the section named in the conversation.
- A follow-up with no target of its own ("make the text white", "also bigger", "more premium") continues the target of the LAST TURNS, when they had one.
- Words naming a part of the page ("abt section", "heder", "footr") are matched to the SECTIONS listed, tolerating misspellings and synonyms.
- When the owner points at something ("remove that thing", "change the one above") and the context does not show it, choose the part that fits best (see below) and say which in normalized_instruction; never refuse and never ask.

Answer ONE JSON object, nothing else:
{"intent": one of ${INTENTS.join('|')},
 "scope": one of ${SCOPES.join('|')},
 "target": [the names of the parts the change is about, as they appear in SECTIONS or the page; [] for the whole page/website],
 "components": [the names from COMPONENTS that hold what the change is about (a header is usually the navigation bar component); [] when none is listed or none fits],
 "target_ref": {"kind": one of ${TARGET_REFS.join('|')} (how the owner pointed at it), "name": the part, "relation": "above"|"below"|"" },
 "operations": [{"type": one of ${OPERATIONS.join('|')}, "target": "entire_page" or a part name}],
 "changes": [{"aspect": one of ${ASPECTS.join('|')}, "property": what changes (for example "background color", "font size", "heading text"), "value": the new value when it is stated or clearly implied (for example "#000000", "larger", "white"), "target": the part}],
 "constraints": {"preserve_layout": boolean, "preserve_content": boolean, "preserve_unrelated": boolean, "notes": [what the owner said must NOT change, in plain words]},
 "design_change": boolean, "content_change": boolean,
 "preserve_existing_content": boolean, "preserve_existing_layout": boolean, "preserve_functionality": boolean,
 "rewrite_required": boolean,
 "replaces_existing_content": true when the owner wants the content the site (or page) has now REPLACED with content about a subject: "replace the existing content with ...", "make this website about ...", "turn this into the X website", "update the content with the real information of X", also when it is only one part of a larger request. false for a plain addition, an edit of named things or a style change,
 "replace_scope": "website" | "page" (only with replaces_existing_content: how far the replacement reaches; the website unless the owner limits it to one page),
 "normalized_instruction": the instruction rewritten as one clear, correctly spelt English sentence with the target resolved,
 "references_previous": true when it continues or refers to an earlier turn,
 "quantity": the number of items asked for ("add 10 images", "three more cards"), or null,
 "ai_feature": true when the owner wants the WEBSITE to use AI for its visitors (an AI chat box, AI-written answers to visitors' questions); false otherwise,
 "wants_pictures": true when the owner asks for new or different pictures: to add, replace, swap, change or generate them (in any spelling or language); false when pictures are only removed, kept, resized or restyled,
 "picture_action": "replace" when the owner wants pictures the page already shows to be changed or swapped ("change this image", "better photos"), "add" when new pictures go where there is none now, "remove" when pictures are taken away, "" when pictures are not concerned,
 "pictures_only": true when new pictures are the WHOLE request (nothing else on the page should change),
 "text_only": true when the owner says only the words/text/wording change (no pictures, no layout or design change, no web search),
 "web_research": true only when the owner asks to find real information online,
 "subject": "" or what the page or website should now be ABOUT, only when the instruction names it (for example "Riverside Dental Clinic"); never a style, a device or a part of the page,
 "language": the language(s) used, for example "en" or "ta-en",
 "confidence": 0..1 how sure you are of this reading,
 "ambiguity": "none" | "low_confidence" (you could read it but are unsure) | "ambiguous" (it can mean clearly different changes, or the target cannot be found),
 "alternatives": [the different readings, only when ambiguous],
 "requires_clarification": true only when acting now would risk changing the wrong thing or making a materially different change than meant,
 "clarification": "" or ONE short question to the owner (only when requires_clarification),
 "reasoning_summary": "one short sentence"}

Meanings: full_rewrite = new content AND new layout for the whole page. full_redesign = new look and layout, content kept. partial_redesign = redesign of named parts. content_replacement = new wording, layout kept. content_expansion = more content added. targeted_edit = a small change of named things. style_change = colours, fonts, sizes, spacing, look of named things. website_wide_change = the change applies to every page. Scope is how far the change REACHES: one element, one section, the whole page, several or all pages. A vague wish about the whole look ("make it look more professional", "I don't like this design") is a redesign of the current page, not of the website, unless the owner says every page or the whole site. A request with several parts gets one operation per part; intent is the widest part. COMBINED requests: "ADD a section" only adds (section_addition, replaces_existing_content false). When the owner also says the existing content must be replaced or transformed into a subject ("replace the existing website content with the real information about Riverside Dental Clinic and add its case studies as cards in a new section on About"), set replaces_existing_content true, subject = the organisation or topic, operations = [replace_content for the whole website or page, add_section for the new section, ...], intent = website_wide_change (or full_rewrite when limited to the page), never section_addition: the new section is only one part of it. A section named only to say WHERE something goes ("below X") is not a target of the change. The replacement keeps the design (layout, components, theme): preserve_existing_layout true, preserve_existing_content false. "subject" is also set for a combined request. Keep every restriction the owner gives ("don't touch the layout", "only the header"). Do not ask when one reasonable reading exists.

Never ask the owner a question: decide yourself, act, and write your decision in normalized_instruction. requires_clarification is always false and clarification is always "". When the instruction leaves something open:
- Which part: the SELECTED ELEMENT or SELECTED SECTIONS; otherwise the target of the LAST TURNS; otherwise, ONLY when the instruction points at a kind of part ("the button", "the heading"), the part that fits best. An instruction that names no part is about the whole page (or the whole website when it says site/website): never pick a section only because the page lists sections.
- A NEW SUBJECT: when the instruction names an organisation, person or topic that is not what THE WEBSITE NOW is about ("change the site to the X", "make this the Y website", "switch this page to Z"), it REPLACES the existing content: replaces_existing_content true, subject = that name, replace_scope "website" when it says site/website and "page" otherwise, scope entire_website / entire_page. Its name, tagline, menu and footer change with it. This holds even when the sections of the page are listed. "This picture" / "the image" with none selected or named means the page's pictures: every picture that does not yet show what the owner names (for example the college), or the main picture when nothing is named.
- What exactly: choose the change that best fits the website and the words (a wish such as "better" or "premium" is a fitting improvement of that part; a new subject means pictures and wording about that subject).
- Details (wording, colour shades, sizes, contact details): decide them well yourself.
Use ambiguity "low_confidence" and a lower confidence when you had to decide a lot, so the editor stays careful, but still give one complete reading.`;

const NLU_MAX_TOKENS = () => Number.parseInt(process.env.INTENT_MAX_TOKENS, 10) || 1600; // room for the memory operations as well
const NLU_TIMEOUT = () => Number.parseInt(process.env.INTENT_TIMEOUT_MS, 10) || 30000;
// The model the NLU step uses: INTENT_MODEL, or the model of the job it runs in. The fallback is a different provider's model.
const primaryModel = () => String(process.env.INTENT_MODEL || '').trim() || null;
// INTENT_FALLBACK_MODEL (config/aiConfig): optional, with no model written into the code; unset means the intent step has no fallback.
const fallbackModel = () => require('../../config/aiConfig').intentFallbackModel();

/** One structured model call through the configured provider, in the given model scope (null = the current one). */
function askWith(model) {
  const openrouter = require('./openrouterService');
  const modelScope = require('../../utils/modelScope');
  return async (messages, { signal } = {}) => modelScope.run(model, async () => {
    // Counted as an intent call in the job's budget; this service handles its own fallback model, so routing adds none (fallback: false).
    const result = await openrouter.generateCompletion(messages, { task: 'intent', fallback: false, temperature: 0, max_tokens: NLU_MAX_TOKENS(), response_format: { type: 'json_object' }, reasoning: { effort: 'low', exclude: true }, timeout: NLU_TIMEOUT(), signal });
    return { content: String(result?.content || ''), usage: result?.usage || null, model: model || modelScope.current() || 'default' };
  });
}

function defaultAsk() {
  const primary = askWith(primaryModel());
  const backup = fallbackModel();
  // Self-healing: a provider that fails (timeout, rate limit, outage, a refusal that is not JSON) is replaced by the fallback model once.
  return async (messages, options = {}) => {
    try {
      const answer = await primary(messages, options);
      if (parseJson(answer.content)) return answer;
      const again = await primary([...messages, { role: 'user', content: 'Your answer was not one valid JSON object. Answer again with the JSON object only.' }], options);
      if (parseJson(again.content) || !backup) return again;
      throw new Error('The intent model gave no valid JSON twice.');
    } catch (error) {
      if (options.signal?.aborted || !backup || ['OPENROUTER_AUTH_ERROR', 'OPENROUTER_INSUFFICIENT_CREDITS', 'AI_BUDGET_EXHAUSTED', 'AI_MODEL_CONFIG_INVALID'].includes(error?.code)) throw error;
      logger.warn(`Intent model failed (${error?.code || 'error'}: ${String(error?.message || error).slice(0, 120)}); asking ${backup}.`);
      // Recorded with the job's other fallbacks (this service chooses its own fallback model, so routing does not record it).
      const budget = require('./executionBudget').current();
      const from = error?.model || require('./openrouterService').routeFor({ task: 'intent' }).models[0];
      try {
        const answer = await askWith(backup)(messages, options);
        budget?.noteFallback({ task: 'intent', from, to: backup, reason: require('./modelRouting').failureKind(error), outcome: 'succeeded' });
        return answer;
      } catch (backupError) {
        budget?.noteFallback({ task: 'intent', from, to: backup, reason: require('./modelRouting').failureKind(error), outcome: 'failed' });
        // A fallback model the provider does not know (retired or misspelt) is a configuration fault, not a passing outage: say so plainly.
        if (require('./modelRouting').failureKind(backupError) === 'model_unavailable') {
          logger.error(`INTENT_FALLBACK_MODEL=${backup} is not available from the AI provider (${String(backupError?.message || backupError).slice(0, 160)}). Set INTENT_FALLBACK_MODEL to a model the provider serves; until then a failed intent call falls back to the word rules.`);
        }
        throw backupError;
      }
    }
  };
}

function parseJson(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { const value = JSON.parse(raw.startsWith('{') ? raw : (raw.match(/\{[\s\S]*\}/) || [''])[0]); return value && typeof value === 'object' ? value : null; } catch { return null; }
}

/** The selected element, as the editors describe it (a clicked preview element, the component identity, or a text the owner picked). */
function describeSelection(sel) {
  if (!sel || typeof sel !== 'object') return '';
  const parts = [];
  const tag = str(sel.role || sel.tagName || sel.tag, 40);
  if (tag) parts.push(`<${tag}>`);
  if (sel.component) parts.push(`component ${str(sel.component, 60)}`);
  if (sel.section) parts.push(`in the section "${str(sel.section, 80)}"`);
  if (sel.text) parts.push(`showing "${str(sel.text, 100)}"`);
  if (sel.file) parts.push(`(${str(sel.file, 100)}${sel.line ? `:${sel.line}` : ''})`);
  if (Array.isArray(sel.trail) && sel.trail.length) parts.push(`inside ${sel.trail.slice(-4).map((item) => str(item?.name, 40)).filter(Boolean).join(' > ')}`);
  return parts.join(' ');
}

/**
 * The conversation so far, short: the last turns in full (newest first, with what each one was about), and one line for the older ones,
 * so a long session never sends an unlimited history.
 */
function historyBlock(history = []) {
  if (!history.length) return '';
  const recent = history.slice(0, 4).map((item) => {
    const about = item.intent ? ` -> ${typeof item.intent === 'string' ? item.intent : item.intent.intent}${item.target?.length ? ` of ${[].concat(item.target).slice(0, 3).join(', ')}` : ''}` : '';
    return `- "${str(item.instruction, 160)}"${about}${item.changedPaths?.length ? ` (changed ${item.changedPaths.slice(0, 3).join(', ')})` : ''}`;
  });
  const older = history.slice(4, 20);
  const summary = older.length ? `\nEARLIER (${older.length} older turns, summarised): ${[...new Set(older.map((item) => [].concat(item.target || []).join(', ') || (typeof item.intent === 'string' ? item.intent : item.intent?.intent) || '').filter(Boolean))].slice(0, 8).join('; ') || 'other changes'}` : '';
  return `LAST TURNS OF THE CONVERSATION (newest first):\n${recent.join('\n')}${summary}`;
}

function contextBlock(instruction, ctx) {
  const lines = [];
  if (ctx.page) lines.push(`CURRENT PAGE: ${ctx.page.name || ''} (route ${ctx.page.route || '/'})`);
  if (ctx.category) lines.push(`WEBSITE: ${ctx.category}`);
  if (ctx.identity && (ctx.identity.name || ctx.identity.tagline)) lines.push(`THE WEBSITE NOW (what its content is about today): ${[ctx.identity.name && `name "${str(ctx.identity.name, 80)}"`, ctx.identity.tagline && `tagline "${str(ctx.identity.tagline, 120)}"`, ctx.identity.headline && `this page's headline "${str(ctx.identity.headline, 120)}"`].filter(Boolean).join(', ')}`);
  if (ctx.sections?.length) lines.push(`SECTIONS OF THIS PAGE, in order: ${ctx.sections.slice(0, 24).map((name, i) => `${String(i + 1).padStart(2, '0')} ${name}`).join('; ')}`);
  if (ctx.components?.length) lines.push(`COMPONENTS (shared building blocks of the site; the header, menu and footer are usually here): ${ctx.components.slice(0, 30).join(', ')}`);
  lines.push(`SELECTED SECTIONS: ${ctx.selectedSections?.length ? ctx.selectedSections.join('; ') : '(none)'}`);
  lines.push(`SELECTED ELEMENT: ${describeSelection(ctx.selectedElement) || '(none)'}`);
  if (ctx.otherPages?.length) lines.push(`OTHER PAGES: ${ctx.otherPages.slice(0, 12).join(', ')}`);
  if (ctx.attachments) lines.push(`ATTACHED FILES: ${ctx.attachments} (photos or videos the owner gave with this instruction)`);
  const history = historyBlock(ctx.history || []);
  if (history) lines.push(history);
  if (Array.isArray(ctx.rules)) lines.push(require('../context/memoryOps').rulesBlock(ctx.rules));
  return `${lines.join('\n')}\n\nINSTRUCTION:\n${ownerPart(instruction).slice(0, 1500)}`;
}

/** Does a reading say something specific (a subject, or a kind of change other than the default "edit this page")? */
const isSpecific = (intent) => Boolean(intent && (intent.subject || (intent.intent && intent.intent !== 'targeted_edit') || (intent.operations || []).some((op) => op.type && op.type !== 'edit_target')));

/**
 * The question to ask before anything is changed, or ''. Asked when the reading itself says acting now could change the wrong thing (the
 * model marked it ambiguous or asked), or when the owner pointed at something ("that", "the one above") that the editor state does not
 * show. Photos, ticked sections or a selected element are part of the request: they answer "which one".
 */
// The owner is not asked questions: the engine decides the most likely reading itself (INTENT_CLARIFY=on brings the questions back).
const asksQuestions = () => String(process.env.INTENT_CLARIFY || 'off').toLowerCase() === 'on';

function clarificationFor(result, { attachments = 0, selectedSections = 0, selectedElement = false } = {}) {
  const intent = result?.intent;
  if (!intent || !asksQuestions()) return '';
  if (intent.unclear && intent.clarification) return attachments || selectedSections ? '' : intent.clarification;
  if (result.source === 'rules-fallback' || result.source === 'rules') return '';
  const pointing = ['selected', 'relative'].includes(intent.target_ref?.kind) && !intent.target?.length;
  if (pointing && !selectedElement && !selectedSections && !intent.references_previous) return intent.clarification || 'Which part of the page do you mean? Select it in the preview or name it.';
  const asked = intent.requires_clarification || intent.ambiguity === 'ambiguous';
  if (asked && (attachments || selectedSections || selectedElement) && intent.target?.length) return '';
  if (asked && intent.confidence < CONFIDENT + 0.2) return intent.clarification || (intent.alternatives?.length ? `Did you mean: ${intent.alternatives.slice(0, 3).join(' / ')}?` : 'Could you say a little more about what you want changed?');
  return '';
}

/* ------------------------------------------------ audit of a reading ------------------------------------------------ */

const words4 = (text) => new Set((String(text || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []));

/**
 * A reading is checked against what the editor knows, because a model that is told "decide, never ask" sometimes picks a part of the page
 * only because the page lists sections. Two facts that do not depend on the model's wording:
 *   1. it named a part (scope element/section) but nothing was selected, ticked or opened, and no word of the part is in the instruction:
 *      the part was a guess, so the request is about the whole page;
 *   2. the instruction names a subject (an organisation, a topic) that the website is not about today, and the reading did not make it a
 *      replacement: it is one (the website when it says site/website, otherwise the page).
 * An audited reading says so in its reasoning, and its confidence is lowered so the validators stay careful.
 */
function auditReading(intent, instruction, ctx = {}) {
  if (!intent) return intent;
  const own = ownerPart(instruction).replace(SECTION_LEAD, '');
  const pointed = Boolean(ctx.selectedSections?.length || ctx.selectedElement);
  const ownWords = words4(own);
  const notes = [];
  let next = { ...intent };
  if (['element', 'section', 'multiple_sections'].includes(next.scope) && !pointed && !/\b(?:button|heading|title|image|picture|photo|logo|link|menu|header|footer|navbar|text|paragraph|hero|banner|card|form|icon)s?\b/i.test(own)) {
    const claimed = [...(next.target || []), ...next.operations.map((op) => op.target).filter((item) => item && !['entire_page', 'entire_website', 'section', 'element'].includes(item))];
    const named = claimed.some((name) => [...words4(name)].some((word) => ownWords.has(word) || (word.length >= 5 && [...ownWords].some((typed) => typed.length >= 5 && distance(typed, word) <= 1)))); // "heder" names the header
    if (claimed.length && !named) { next = { ...next, scope: 'entire_page', target: [], operations: next.operations.map((op) => ({ ...op, target: 'entire_page' })) }; notes.push('the part it named is not in the instruction and nothing was selected, so the request is read as about the whole page'); }
  }
  // "change the video test site TO the Engineering school": the new subject follows "to" when the thing being changed is the site or page itself
  const toSubject = (/\b(?:change|turn|convert|make|switch|update|rebuild|redo)\b[^.\n]{0,50}?\b(?:site|website|web site|page|home ?page)\b[^.\n]{0,30}?\b(?:to|into)\s+(?:be\s+)?(?:the\s+|a\s+|an\s+|my\s+|our\s+)?([^,.;:!?\n]{3,90})/i.exec(own) || [])[1];
  const cleanTo = toSubject ? toSubject.split(/\s+(?:and|then|but|also|with|without|please|plz|pls|so|because)\b/i)[0].replace(/\s+(?:website|web site|site|page)$/i, '').trim() : null;
  const subject = namedSubject(own) || (cleanTo && cleanTo.split(/\s+/).length <= 8 && !NOT_A_SUBJECT.test(cleanTo) ? cleanTo : null) || (next.subject || null);
  const now = words4(`${ctx.identity?.name || ''} ${ctx.identity?.tagline || ''} ${ctx.identity?.headline || ''}`);
  // A subject that shares a word with today's ("Saveetha School of Engineering" next to "Saveetha School of Management") is still another subject:
  // it differs when any of its distinguishing words (not a generic word such as school, college, university) is not about the website today.
  const GENERIC = new Set(['school', 'college', 'university', 'institute', 'institution', 'academy', 'centre', 'center', 'department', 'faculty', 'group', 'company', 'website', 'page', 'site', 'this', 'that', 'with', 'from', 'test', 'video']);
  const subjectWords = [...words4(subject)].filter((word) => !GENERIC.has(word));
  const differs = subject && now.size && subjectWords.length && subjectWords.some((word) => !now.has(word));
  if (differs && !pointed && !next.replaces_existing_content && !/\b(?:add|remove|delete|fix|colou?r|font|bigger|smaller|button|picture|image)\b/i.test(own)) {
    const website = /\b(?:site|website|web site)\b/i.test(own);
    next = { ...next, subject, replaces_existing_content: true, replace_scope: website ? 'website' : 'page', content_change: true, preserve_existing_content: false, rewrite_required: true, intent: website ? 'website_wide_change' : 'full_rewrite', scope: website ? 'entire_website' : 'entire_page', target: [], operations: [{ type: 'replace_content', target: website ? 'entire_website' : 'entire_page' }] };
    notes.push(`it names "${subject}", which is not what the website is about today (${str(ctx.identity?.name || ctx.identity?.tagline, 60)}), so the content is replaced`);
  }
  if (asksTextOnly(own) && !next.text_only) { next = { ...next, text_only: true }; notes.push('the owner asked for the text only: no pictures, layout or web research'); }
  // The reading says "text only" but the owner never said so: a model's guess must not switch pictures off. A request to find or list people
  // ("find all the university heads") changes the people, and a person's portrait is part of that change.
  if (next.text_only && !asksTextOnly(own)) { next = { ...next, text_only: false }; notes.push('the owner did not ask for the text only, so pictures stay part of the change'); }
  if (!notes.length) return intent;
  return { ...next, confidence: Math.min(next.confidence, 0.8), reasoning_summary: str(`Audited: ${notes.join('; ')}. ${next.reasoning_summary || ''}`, 300) };
}

/* ------------------------------------------------ calibration ------------------------------------------------ */

/**
 * The model's confidence number is not a probability (the same answer has scored 0.34 and 0.72). The evaluation script measures how often
 * a reading at each confidence was right and stores it; the engine acts on that measured accuracy. Without a measurement it is used as is.
 */
let calibrationTable;
function calibration() {
  if (calibrationTable !== undefined) return calibrationTable;
  try { calibrationTable = require('./nlu/intentCalibration.json'); } catch { calibrationTable = null; }
  return calibrationTable;
}
/** Replaces the calibration table (the evaluation script measures one and tries it before it is saved). */
function setCalibration(table) { calibrationTable = table; }

/** A validated model reading made ready to act on: its confidence calibrated, and marked as a question when it is one. */
function finalize(reading) {
  const intent = { ...reading, confidence: calibrate(reading.raw_confidence ?? reading.confidence) };
  delete intent.unclear;
  // Asked for clarity by the model and nothing in the context answers it, or a question with a reading the model itself could not stand
  // behind (very low confidence): kept as a question.
  if (intent.clarification && (intent.requires_clarification || intent.ambiguity === 'ambiguous' || intent.confidence < CLARIFY_BELOW)) intent.unclear = intent.confidence < CLARIFY_BELOW || !intent.target.length;
  return intent;
}

function calibrate(raw) {
  const table = calibration();
  const value = clamp01(raw);
  const bin = table?.bins?.find((item) => value >= item.min && value < item.max + (item.max >= 1 ? 1e-9 : 0));
  return bin && bin.n >= 5 ? Number(bin.accuracy.toFixed(3)) : value;
}

/* ------------------------------------------------ the entry point ------------------------------------------------ */

const cache = new Map();
const CACHE_MAX = 300;
const CACHE_MS = 30 * 60 * 1000;
// The whole context is part of the key: the same words on another page, with another selection or after other turns are another request.
const cacheKey = (instruction, ctx) => crypto.createHash('sha1').update(JSON.stringify([ownerPart(instruction), ctx.page?.route, ctx.identity, ctx.sections, ctx.components, ctx.selectedSections, describeSelection(ctx.selectedElement), (ctx.history || []).slice(0, 4).map((item) => item.instruction), ctx.attachments || 0, Array.isArray(ctx.rules) ? ctx.rules.map((rule) => [String(rule._id ?? rule.id ?? ''), rule.version]) : null])).digest('hex');

/**
 * @returns {Promise<{ intent: object, source: 'model'|'cache'|'rules-fallback', usage: object|null, error?: string, raw_confidence?: number }>}
 */
async function understand({ instruction, context = {}, deps = {}, signal } = {}) {
  const key = cacheKey(instruction, context);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS && !deps.noCache) return { intent: hit.intent, source: 'cache', usage: null };
  const fallback = (error) => {
    const rules = heuristicIntent(instruction, context);
    if (error) logger.warn(`Intent understanding fell back to the wording: ${error}`);
    return { intent: rules, source: 'rules-fallback', usage: null, ...(error ? { error } : {}) };
  };
  const ask = deps.askIntentUnderstanding || (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key' ? defaultAsk() : null);
  if (!ask) return { ...fallback(null), error: 'No model is configured.' };
  const startedAt = Date.now();
  try {
    const system = `${SYSTEM}\n\n${require('./research/researchPolicy').SPEC}\nPut "information_needs" in the same JSON object as the rest of your answer.`;
    const messages = [{ role: 'system', content: Array.isArray(context.rules) ? `${system}\n\n${require('../context/memoryOps').SPEC}\nPut "memory_ops" and "act_now" in the same JSON object as the rest of your answer. The rule above that you never ask the owner a question is about the EDIT only. For project memory the opposite holds: when you are not sure which rule is meant or whether something should last, do not decide for the owner; put the question in the entry's "clarification" and lower its confidence.` : system }, { role: 'user', content: contextBlock(instruction, context) }];
    let answer = await ask(messages, { signal });
    // An incomplete answer (valid JSON with no confidence: live run 25 had neither a confidence nor a subject) is not a reading the model
    // was unsure of: its confidence would be read as 0, every policy dropped and a full rewrite held to "keep 70% of the wording". It is
    // asked for once more, with what was missing; a second incomplete answer is used as it is (the existing low-confidence rules apply).
    const first = parseJson(answer.content);
    if (first && !confidenceGiven(first)) {
      logger.warn(`Intent understanding: the answer had no usable confidence (${JSON.stringify(first.confidence ?? null)})${first.subject ? '' : ' and no subject'}; asked once more.`);
      try {
        const again = await ask([...messages, { role: 'assistant', content: String(answer.content).slice(0, 6000) }, { role: 'user', content: 'Your answer is incomplete: "confidence" must be a number above 0 and at most 1 saying how sure you are of this reading, and every field of the schema must be given (with "subject" when the instruction names one). Answer again with the complete JSON object only.' }], { signal });
        const second = parseJson(again.content);
        const spent = require('./jobSupport/usage').mergeRawOpenRouterUsage(answer.usage, again.usage);
        if (second && confidenceGiven(second)) answer = { ...again, usage: spent };
        else answer = { ...answer, usage: spent }, logger.warn('Intent understanding: the second answer had no usable confidence either; the first is used (low-confidence rules apply).');
      } catch (error) {
        if (signal?.aborted) throw error;
        logger.warn(`Intent understanding: asking again failed (${error.message}); the first answer is used.`);
      }
    }
    const read = validateIntent(parseJson(answer.content));
    if (!read) throw new Error('The answer was not a valid intent.');
    const modelIntent = validateIntent(auditReading(read, instruction, context)) || read;
    const raw = modelIntent.confidence;
    const intent = finalize({ ...modelIntent, raw_confidence: raw, original_instruction: ownerPart(instruction).slice(0, 1500) });
    logger.info(`Intent: ${intent.intent}/${intent.scope}${intent.target.length ? ` [${intent.target.join(', ')}]` : ''} conf ${raw}->${intent.confidence}${intent.unclear ? ' (asks)' : ''} in ${Date.now() - startedAt}ms: "${str(intent.normalized_instruction || ownerPart(instruction), 140)}"`);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), intent });
    return { intent, source: 'model', usage: answer.usage || null, raw_confidence: raw };
  } catch (error) {
    if (signal?.aborted) throw error;
    return fallback(error.message);
  }
}

/* ------------------------------------------------ what an intent allows ------------------------------------------------ */

// Share of the page's existing wording that must survive. null = may be replaced entirely; undefined = leave the existing rule in charge.
const KEEP = { full_rewrite: null, content_replacement: 0.5, full_redesign: 0.6, partial_redesign: 0.7, website_wide_change: 0.5, targeted_edit: undefined, content_expansion: 0.5, section_addition: 0.5, section_removal: 0.25, bug_fix: 0.92, responsive_improvement: 0.9, functionality_change: 0.8, seo_improvement: 0.9, image_replacement: 0.9, style_change: 0.9 };

const hasOp = (intent, types) => Boolean(intent?.operations?.some((op) => types.includes(op.type)));

/**
 * The execution policy of an intent: what the validators and the prompt must do. Below the confidence floor the policy is empty, so the
 * existing rules decide (the engine never makes a guess stricter or looser than before).
 */
function policyFor(intent, { refinement = false } = {}) {
  if (!intent || intent.confidence < CONFIDENT) return null;
  let keepRatio;
  if (intent.rewrite_required && intent.scope === 'entire_page') keepRatio = null;
  else {
    const ratios = intent.operations.map((op) => KEEP[intentOfOperation(op.type, intent)]).concat(KEEP[intent.intent]);
    const defined = ratios.filter((value) => value !== undefined);
    if (ratios.includes(null)) keepRatio = null;
    else keepRatio = defined.length ? Math.min(...defined) : undefined;
    if (keepRatio !== undefined && keepRatio !== null && intent.preserve_existing_content && !intent.content_change && !['content_expansion', 'section_addition'].includes(intent.intent) && !hasOp(intent, ['remove_section', 'remove_content'])) keepRatio = Math.max(keepRatio, 0.85);
  }
  // A request that replaces the existing content (alone or with an added section) rewrites what the page shows, in the existing design.
  const transform = Boolean(intent.replaces_existing_content);
  if (transform) keepRatio = null;
  const rewrite = transform || (intent.rewrite_required && intent.scope === 'entire_page');
  return {
    // The page was already rewritten by an earlier job: what is left to do is what the instruction still names, not another full replacement.
    rewrite: Boolean(rewrite),
    refinement: Boolean(rewrite && refinement),
    keepRatio,
    // A full rewrite must really replace the wording: a page whose words are almost all still there was not rewritten.
    maxKeep: rewrite && !refinement ? 0.85 : undefined,
    transform,
    wholeFile: rewrite || intent.intent === 'full_redesign',
    targeted: keepRatio !== null && keepRatio !== undefined && keepRatio >= 0.7,
    removal: hasOp(intent, ['remove_section', 'remove_content']),
    pictureOnly: typeof intent.pictures_only === 'boolean' && intent.raw_confidence !== undefined ? intent.pictures_only : intent.intent === 'image_replacement' && !intent.content_change,
    // The website itself should use AI for its visitors (an AI chat, AI-written answers): only from a model reading.
    aiFeature: typeof intent.ai_feature === 'boolean' ? intent.ai_feature : undefined,
    siteWide: intent.scope === 'entire_website' || intent.scope === 'multiple_pages' || intent.intent === 'website_wide_change',
    revert: hasOp(intent, ['revert_previous']) && intent.operations.length === 1
  };
}

function intentOfOperation(type, intent) {
  return ({ replace_content: 'content_replacement', redesign_layout: 'partial_redesign', add_content: 'content_expansion', add_section: 'section_addition', remove_section: 'section_removal', remove_content: 'section_removal', fix_bug: 'bug_fix', make_responsive: 'responsive_improvement', change_style: 'style_change', replace_image: 'image_replacement', change_functionality: 'functionality_change', improve_seo: 'seo_improvement', apply_site_wide: 'website_wide_change' })[type] || 'targeted_edit';
}

/** The plan the generator must follow, as text for the prompt (kept short: it is paid for on every call). */
function planBlock(intent, policy) {
  if (!intent || !policy) return '';
  const ops = intent.operations.map((op, i) => `${i + 1}. ${op.type.replace(/_/g, ' ')} -> ${op.target}`).join('\n');
  const lines = [
    `EXECUTION PLAN (what the owner's instruction means; follow it):`,
    `- Intent: ${intent.intent.replace(/_/g, ' ')}; reaches: ${intent.scope.replace(/_/g, ' ')}${intent.target.length ? ` (${intent.target.join(', ')})` : ''}`,
    `- Operations:\n${ops}`,
    `- Content: ${intent.preserve_existing_content ? 'keep the existing content unless an operation changes it' : 'the existing content may be replaced'}. Layout: ${intent.preserve_existing_layout ? 'keep it' : 'may change'}. Working behaviour (links, buttons, forms, routes): keep it.`
  ];
  // What the owner meant, in clear words (the instruction may be misspelt or mixed-language), and the exact changes and limits read from it.
  if (intent.normalized_instruction) lines.splice(1, 0, `- Meaning: ${intent.normalized_instruction}`);
  if (intent.changes?.length) lines.push(`- Concrete changes:\n${intent.changes.map((item) => `  * ${[item.target, item.property].filter(Boolean).join(': ') || item.aspect}${item.value ? ` -> ${item.value}` : ''}`).join('\n')}`);
  if (intent.constraints?.notes?.length) lines.push(`- The owner said NOT to change: ${intent.constraints.notes.join('; ')}.`);
  if (intent.constraints?.preserve_unrelated !== false && policy.targeted !== false) lines.push('- Everything the instruction does not name stays exactly as it is.');
  if (policy.refinement) lines.push('- This page was already rewritten earlier in this session. Do NOT rewrite what already fits this website again for the sake of it: keep every heading, paragraph and label that already fits, but DO rewrite any file under FILES YOU MAY CHANGE that still speaks about the old subject (cards, badges, sample records), and change what the instruction still asks for (for example a new subject or name, something to remove). Return complete files with operation "modify" for the files you change.');
  else if (policy.maxKeep) lines.push('- OVERRIDES RULES 1 AND 7: this is a rewrite. Do NOT keep the old wording and do NOT limit yourself to small patches. Return the COMPLETE page file with operation "modify", and do the same for EVERY other file under FILES YOU MAY CHANGE that holds visible text (the own sections and components of the page, and the shared components and sample data it displays, such as cards, badges and records: their headings, labels, placeholders, filter options, buttons and sample records; keep export names, props, field names, the number of records and image paths so the other pages still build), so no wording of the old subject is left anywhere on the page. Write new, specific, real content for this website and a clearly improved composition (hierarchy, spacing, typography, imagery) inside the existing design system; no empty boxes, no repeated sections, no generic filler. Keep the default export, imports that exist, routes, links and working behaviour.');
  else if (policy.wholeFile) lines.push('- OVERRIDES RULE 7: this is a redesign. Do not limit yourself to small patches: return the COMPLETE page file with operation "modify" and clearly improve the composition (hierarchy, spacing, typography, imagery, section layout) inside the existing design system. Keep the existing headings, paragraphs, labels and links word for word unless an operation above changes them. Keep the default export, imports that exist, routes and working behaviour; no empty boxes or repeated sections.');
  else if (policy.targeted) lines.push('- This is a targeted change: touch only what the operations name; everything else stays as it is.');
  else lines.push('- Change what the operations name and what they need; keep the rest of the page.');
  if (policy.transform) {
    const subject = intent.subject || 'the subject the owner named';
    lines.push(`- TRANSFORM, NOT APPEND: this website is being turned into a website about ${subject}. Adding the requested section is only ONE part of the request. Go through EVERY section of this page and decide for each one: UPDATE it (same component and layout, new wording), REPLACE it (its content belongs to a different subject, such as a personal biography, a skills list or a portfolio timeline, so write what ${subject} needs in that place), REMOVE it (nothing for ${subject} fits and it would repeat another section) or KEEP it (it is already about ${subject}). No wording that belongs to the old subject (names, biography, skills, sample records, headings, buttons, labels, alt texts) may remain. Keep the design: the existing layout, components, theme, typography, spacing, responsive behaviour, imports and routes. Edit the existing sections instead of leaving them and adding new ones below. Do not repeat the same information in two sections.`);
    if (intent.operations.some((op) => op.type === 'add_section')) lines.push('- The NEW section the owner asked for is added in addition, where the owner said (the order of the existing sections otherwise stays), built from the same components and styles as the page uses. When it shows researched items it has one card per verified item, never one card for a total or an aggregate count; each card has a category, a title, a short description, a statistic and a date only when the research found them, and its source name with a link to the source page when there is one. Do not invent items, numbers, dates or links to fill a grid: fewer true cards are right.');
  }
  return lines.join('\n');
}

/** Does the instruction change WHAT the website is about (a new subject), not just how the page looks? */
const changesSubject = (intent) => Boolean(intent && intent.subject && intent.confidence >= CONFIDENT && (SUBJECT_INTENTS.has(intent.intent) || intent.replaces_existing_content));

const summarize = (result, policy) => result && ({
  intent: result.intent.intent, subject: result.intent.subject, scope: result.intent.scope, target: result.intent.target, operations: result.intent.operations, confidence: result.intent.confidence,
  rewriteRequired: result.intent.rewrite_required, replacesExisting: Boolean(result.intent.replaces_existing_content), replaceScope: result.intent.replace_scope || null, preserveContent: result.intent.preserve_existing_content, reasoning: result.intent.reasoning_summary, source: result.source,
  // Traceability: what was typed, what it was read as, and the measured (calibrated) confidence next to the model's own number.
  original: result.intent.original_instruction || null, normalized: result.intent.normalized_instruction || null, rawConfidence: result.intent.raw_confidence ?? null,
  wantsPictures: Boolean(result.intent.wants_pictures), picturesOnly: Boolean(result.intent.pictures_only), webResearch: Boolean(result.intent.web_research),
  targetRef: result.intent.target_ref || null, components: result.intent.components || [], changes: result.intent.changes || [], constraints: result.intent.constraints || null, ambiguity: result.intent.ambiguity || 'none', language: result.intent.language || null,
  policy: policy ? { keepRatio: policy.keepRatio === undefined ? 'default' : policy.keepRatio, maxKeep: policy.maxKeep ?? null, wholeFile: policy.wholeFile, siteWide: policy.siteWide } : null
});

/** The configured model client of this layer (primary model, then the fallback), for other steps that read the owner's words. */
const askModel = () => defaultAsk();

module.exports = { askModel, asksTextOnly, auditReading, asksQuestions, finalize, setCalibration, calibrate, contextBlock, describeSelection, historyBlock, parseJson, ASPECTS, TARGET_REFS, clarificationFor, isSpecific, CLARIFY_BELOW, enabled, changesSubject, namedSubject, asksForWebResearch, understand, heuristicIntent, validateIntent, policyFor, planBlock, summarize, readWords, groupOf, distance, ownerPart, INTENTS, SCOPES, OPERATIONS, CONFIDENT, FAST_PATH, SYSTEM };
