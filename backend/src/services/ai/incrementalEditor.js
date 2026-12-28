const path = require('path').posix;
const { createHash } = require('crypto');
const { MIME_TYPES } = require('../clone/assetLocalizationService');
const generationPipeline = require('./generationPipeline');
const structuralContext = require('./structuralContext');

/**
 * Change Intent Categories
 */
const INTENT = {
  CREATE: 'CREATE',
  UPDATE: 'UPDATE',
  ADD: 'ADD',
  REMOVE: 'REMOVE',
  REPLACE: 'REPLACE',
  FIX: 'FIX'
};

function normalizePrompt(prompt = '') {
  return String(prompt)
    .replace(/\bcange\b/gi, 'change')
    .replace(/\btheword\b/gi, 'the word')
    .replace(/\bmulri[ -]?page\b/gi, 'multi-page');
}

function normalizeComparableText(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

// The quote characters a value may be wrapped in, each with its closing partner.
const QUOTE_PAIRS = { '"': '"', "'": "'", '`': '`', '\u201c': '\u201d', '\u2018': '\u2019' };
const TEXT_NOUNS = 'text|wording|copy|content|label';

// A quoted value ends at its matching closing quote when that quote is followed by the end, whitespace or punctuation. So the closing
// quote ends the value ('"Edited heading". Change nothing else.' gives "Edited heading"), punctuation inside the quotes is kept, and an
// apostrophe inside single quotes ('Don't stop') does not end it. null when the text does not open with a quote or it is never closed.
function readQuotedValue(text = '') {
  const close = QUOTE_PAIRS[text[0]];
  if (!close) return null;
  for (let index = 1; index < text.length; index += 1) {
    if (text[index] === close && (index + 1 === text.length || /[\s.,!?;:)\]]/.test(text[index + 1]))) {
      return { value: text.slice(1, index), rest: text.slice(index + 1) };
    }
  }
  return null;
}

// The new text of "... to X": a quoted value up to its closing quote; an unquoted value up to the end of its sentence (". ", "! ", "? "
// or the end), so a following sentence is never part of it. A stray quote left at either end is dropped.
function readReplacementValue(text = '') {
  const quoted = readQuotedValue(text);
  if (quoted) return quoted.value.trim();
  const unquoted = text.replace(/^["'`\u201c\u2018]/, '');
  const end = unquoted.search(/[.!?]+(?:\s|$)/);
  return (end === -1 ? unquoted : unquoted.slice(0, end)).replace(/["'`\u201d\u2019]+$/, '').trim();
}

// Where the source and the value of a text change are: "change the <source> text to <value>" (form A) or "change the text <source> to
// <value>" (form B). The source and the value are read structurally (a quoted one ends at its closing quote), not up to the end of the
// instruction. null when the words after the verb are neither form.
function locateTextChange(after) {
  const quotedSource = readQuotedValue(after);
  if (quotedSource) {
    const formA = quotedSource.rest.match(new RegExp(`^\\s+(?:${TEXT_NOUNS})\\s+(?:to|like|with)\\s+`, 'i'));
    if (formA) return { source: quotedSource.value, valueText: quotedSource.rest.slice(formA[0].length), formB: false };
  } else {
    const formA = after.match(new RegExp(`^(.+?)["'\`]?\\s+(?:${TEXT_NOUNS})\\s+(?:to|like|with)\\s+`, 'i'));
    if (formA) return { source: formA[1], valueText: after.slice(formA[0].length), formB: false };
  }
  const noun = after.match(new RegExp(`^(?:word|${TEXT_NOUNS})\\s+`, 'i'));
  if (!noun) return null;
  const rest = after.slice(noun[0].length);
  const quoted = readQuotedValue(rest);
  const connector = quoted && quoted.rest.match(/^\s+(?:to|like|with)\s+/i);
  if (connector) return { source: quoted.value, valueText: quoted.rest.slice(connector[0].length), formB: true };
  const plain = !quoted && rest.match(/^["'`]?(.+?)["'`]?\s+(?:to|like|with)\s+/i);
  return plain ? { source: plain[1], valueText: rest.slice(plain[0].length), formB: true } : null;
}

function extractTextReplacementIntent(prompt = '') {
  const request = normalizePrompt(prompt).trim();
  // Each place the verb appears is tried in order, as the earlier regular expressions did.
  for (const verb of request.matchAll(/\b(?:change|replace|update|make)\s+(?:the\s+)?/gi)) {
    const found = locateTextChange(request.slice(verb.index + verb[0].length));
    if (!found) continue;
    let replacement = readReplacementValue(found.valueText);
    // Form B allows a trailing noun after an unquoted value: "change the word Hi to Hello text".
    if (found.formB && !readQuotedValue(found.valueText)) replacement = replacement.replace(new RegExp(`\\s+(?:${TEXT_NOUNS})$`, 'i'), '').trim();
    const source = String(found.source).trim();
    if (!source || !replacement || /^(?:this|that|selected|the)$/i.test(source) ||
        /\b(?:text|wording|copy|content|label|please)\b/i.test(source)) continue;
    return { source, replacement };
  }
  return null;
}

function buildTextOutcomeVerification(prompt = '') {
  const intent = extractTextReplacementIntent(prompt);
  if (!intent) return null;
  return {
    selector: 'body',
    targetText: intent.replacement,
    expectedText: intent.replacement
  };
}

// "Change X to Y" / "add the text 'Y'": the rendered page must show Y afterwards (checked by the incremental validation).
function buildTextOutcomeExpectation(prompt = '', route = null) {
  const intent = extractTextReplacementIntent(prompt);
  const added = String(prompt).match(/\b(?:add|insert|include|put|write)\b[^"'\u201c]{0,40}["'\u201c]([^"'\u201d]{3,200})["'\u201d]/i);
  const text = intent?.replacement || added?.[1] || null;
  if (!text) return null;
  // exact: the owner's own words, so the page must show exactly this text (sourceRefreshService.verifyExpectedOutcome).
  return { route: route || null, texts: [text.replace(/^["'`]|["'`]$/g, '')], assetPaths: [], requireAsset: false, exact: true };
}

function extractRequestedColor(prompt = '') {
  const request = normalizePrompt(prompt).trim();
  if (!request) return null;

  const exactValue = [...request.matchAll(/(?:#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\([^)]*\))/gi)].at(-1)?.[0];
  const destinationParts = request.split(/\b(?:to|into|with|as)\b/i);
  let description = (destinationParts.length > 1 ? destinationParts.at(-1) : '') ||
    request.match(/\bmake\s+(?:this|that|it|the\s+(?:selected\s+)?(?:word|text|element|background))\s+(.+?)\s*$/i)?.[1] || '';
  description = description
    .replace(/^\s*an?\s+/i, '')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+(?:colou?r|shade)\s*$/i, '')
    .replace(/\s+only\s*$/i, '')
    .trim();
  const value = exactValue || description;
  if (!value) return null;

  if (/^#[0-9a-f]{3,8}$/i.test(value) || /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\(/i.test(value)) {
    return { description: value, css: value, className: `text-[${value.replace(/\s+/g, '_')}]`, verifiableCss: value };
  }
  if (/^[a-z][a-z0-9]*-\d{2,3}$/i.test(value)) {
    return { description: value, className: `text-${value}` };
  }
  // Names and natural descriptions are semantic input. Let the model resolve them to a
  // concrete CSS value instead of assuming every word is a valid CSS color keyword.
  return { description: value };
}

function extractSourceColor(prompt = '') {
  const request = normalizePrompt(prompt).trim();
  const replacementParts = request.split(/\b(?:to|into)\b/i);
  const source = replacementParts.length > 2
    ? replacementParts.at(-2)
    : request.match(/\bfrom\s+(.+?)\s+to\b/i)?.[1] ||
      request.match(/\b(?:change|replace|switch)\s+(?:the\s+)?(.+?)\s+to\b/i)?.[1] || '';
  const cleaned = source
    .replace(/^\s*(?:change|replace|switch)\s+(?:the\s+)?/i, '')
    .replace(/^(?:all|every|this|that|selected)\s+/i, '')
    .replace(/\s+(?:colou?r|shade|theme|palette)\s*$/i, '')
    .trim();
  if (/\b(?:word|text|heading|title|button|navbar|header|footer|card|section|hero|badge|link|icon|element|component|page|modal)\b/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function hasVisualColorUsage(file, sourceColor) {
  const normalized = normalizeFile(file);
  if (!normalized || !sourceColor || !/\.(?:jsx?|tsx?|css|scss|json)$/i.test(normalized.path)) return false;

  const escaped = sourceColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[-_\\s]+');
  const utilityClass = new RegExp('(?:text|bg|border|fill|stroke|from|via|to)-[^\\s"\'`]*' + escaped, 'i');
  if (utilityClass.test(normalized.content)) return true;

  if (/\.(?:jsx?|tsx?)$/i.test(normalized.path)) {
    const styleValue = new RegExp(`(?:color|background(?:Color)?|borderColor|fill|stroke|primary|secondary|accent)\\s*[:=]\\s*[^,;\\n}]*${escaped}`, 'i');
    return styleValue.test(normalized.content);
  }
  if (/\.(?:css|scss)$/i.test(normalized.path)) {
    const declaration = new RegExp(`(?:color|background(?:-color)?|border(?:-color)?|fill|stroke|--[\\w-]*(?:color|primary|secondary|accent|theme)[\\w-]*)\\s*:\\s*[^;\\n}]*${escaped}`, 'i');
    return declaration.test(normalized.content);
  }
  return /(?:tokens?|theme|palette|tailwind\.config)/i.test(normalized.path) && new RegExp(escaped, 'i').test(normalized.content);
}

function isProjectWideColorReplacement(prompt = '', files = []) {
  const request = normalizePrompt(prompt).toLowerCase();
  const sourceColor = extractSourceColor(request);
  if (!sourceColor || !extractRequestedColor(request)) return false;
  if (/\b(?:all|every|entire|whole|global|sitewide|throughout|theme|palette)\b/.test(request)) return true;
  if (/\b(?:this|that|selected|specific|word|heading|title|button|navbar|header|footer|card|section|hero|badge|link|icon|element|component|page|modal)\b/.test(request)) return false;
  return Array.isArray(files) && files.some((file) => hasVisualColorUsage(file, sourceColor));
}

/**
 * Classify user intent based on request phrasing
 */
function classifyIntent(prompt = '') {
  const p = normalizePrompt(prompt).trim().toLowerCase();
  if (!p) return INTENT.UPDATE;

  if (/^(create|build|generate|make a new|start|initiate|scaffold)\b/i.test(p) && /(website|app|application|page|project|prototype)\b/i.test(p)) {
    return INTENT.CREATE;
  }
  if (/^(remove|delete|drop|strip|get rid of|hide)\b/i.test(p)) {
    return INTENT.REMOVE;
  }
  if (/^(replace|swap|substitute|switch out)\b/i.test(p)) {
    return INTENT.REPLACE;
  }
  if (/^(fix|resolve|correct|repair|debug|troubleshoot|broken|not working|crash|error)\b/i.test(p)) {
    return INTENT.FIX;
  }
  if (/^(add|insert|include|introduce|attach|append|provide)\b/i.test(p)) {
    return INTENT.ADD;
  }
  return INTENT.UPDATE;
}

function isPageCreationRequest(prompt = '') {
  const request = normalizePrompt(prompt);
  return /\b(?:add|create|build|generate|make)\b[\s\S]{0,80}\b(?:new\s+)?(?:page|route|screen|view)\b/i.test(request) ||
    /\b(?:own|separate|multi-page|multipage)\s+(?:page|route|screen|view)\b/i.test(request);
}

function isElementScopedRequest(prompt = '') {
  const text = normalizePrompt(prompt).toLowerCase();
  if (/\b(?:all|every|entire|whole|global|sitewide|throughout|design system|theme|redesign|rebuild)\b/.test(text)) return false;
  const property = /\b(?:font|typeface|bold|weight|italic|colou?r|background|border|radius|rounded|size|larger|smaller|width|height|spacing|padding|margin|position|align|opacity|text|content|wording)\b/.test(text) || /#[0-9a-f]{3,8}\b/i.test(text);
  const target = /\b(?:this|that|single|specific|selected|word|text|label|heading|title|button|card|image|icon|element|component|paragraph|link|badge|input|navbar|header|footer|section)\b/.test(text);
  return property && target;
}

/* ------------------------------------------------------------------------------------------------------------------ *
 * Visual Edit: request classification (intent + scope) and the plan handed to the model
 * ------------------------------------------------------------------------------------------------------------------ */

// The prompt bar prefixes the request with a label naming the clicked element, e.g. [<h1> "Welcome"] . It is display text.
const SELECTION_MENTION = /^\s*\[<[a-z][a-z0-9-]*>(?:\s"[\s\S]*?")?\]\s*/i;
function stripSelectionMention(prompt = '') {
  return String(prompt).replace(SELECTION_MENTION, '');
}

/** Human label for a clicked element (Heading, Image, Button, Card, Section, Navigation, Text, ...). */
function describeElementRole(element = null) {
  if (!element) return 'Element';
  const tag = String(element.tagName || '').toLowerCase();
  const cls = String(element.className || '').toLowerCase();
  if (element.role) return element.role;
  if (tag === 'img' || tag === 'picture' || tag === 'svg' || element.isImage) return 'Image';
  if (/^h[1-6]$/.test(tag)) return 'Heading';
  if (tag === 'button' || /\bbtn\b|\bbutton\b/.test(cls)) return 'Button';
  if (tag === 'a') return 'Link';
  if (tag === 'nav') return 'Navigation';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return 'Input';
  if (/^(?:section|header|footer|main|aside|article)$/.test(tag)) return 'Section';
  if (/\bcard\b/.test(cls)) return 'Card';
  if (/^(?:p|span|li|label|strong|em|small|blockquote)$/.test(tag)) return 'Text';
  return 'Element';
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, dozen: 12, 'a dozen': 12 };

/** "add 10 images", "at least ten photos", "a dozen pictures" -> 10 / 10 / 12. Null when no count is given. */
function extractRequestedQuantity(prompt = '') {
  const text = normalizePrompt(stripSelectionMention(prompt)).toLowerCase();
  const match = /\b(\d{1,3}|a dozen|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s*\+?\s*(?:new\s+|more\s+|different\s+|extra\s+|good\s+|relevant\s+)*(?:images?|photos?|pictures?|photographs?)\b/.exec(text);
  if (!match) return null;
  const value = /^\d+$/.test(match[1]) ? Number.parseInt(match[1], 10) : NUMBER_WORDS[match[1]];
  return Number.isFinite(value) && value > 0 ? Math.min(value, 60) : null;
}

/**
 * A request that is meant for the WHOLE website, not the page being viewed: "all over the website", "on every page",
 * "throughout", or a count of images too large for one page ("add 10 images").
 */
function isSiteWideRequest(prompt = '') {
  const text = normalizePrompt(stripSelectionMention(prompt)).toLowerCase();
  if (/\b(?:all over|across|throughout|everywhere|on every|on all|in all|on each|in each|each page|every page|all pages|every section|all sections|(?:whole|entire|full) (?:web)?site|site-?wide|universal(?:ly)?|(?:the )?(?:web)?site)\b/.test(text) &&
      /\b(?:all over|across|throughout|everywhere|on every|on all|in all|on each|in each|each page|every page|all pages|every section|all sections|whole|entire|full|site-?wide|universal(?:ly)?)\b/.test(text)) return true;
  const quantity = extractRequestedQuantity(text);
  return Boolean(quantity && quantity >= 4);
}

const INTENT_RULES = [
  ['image_replace', /\b(?:replace|swap|change|use|put|insert|add|upload|improve|better|different|suitable|new)\b[\s\S]{0,50}\b(?:images?|photos?|pictures?|logos?|banners?|illustrations?|thumbnails?|avatars?)\b/i],
  ['image_layout', /\b(?:images?|photos?|pictures?|logos?|banners?|thumbnails?|avatars?)\b[\s\S]{0,50}\b(?:crop|fit|stretch|position|resize|aspect|cover|contain|align|bigger|larger|smaller)\b/i],
  ['animation', /\b(?:animat\w*|transition|hover effect|fade|slide|parallax|bounce|pulse|spin)\b/i],
  ['behavior', /\b(?:onclick|on click|when (?:i )?click\w*|link (?:it )?to|navigate|redirect|submit|toggle|open a? ?modal|dropdown|validate|scroll to)\b/i],
  ['responsive', /\b(?:responsive|mobile|tablet|breakpoint|small screens?|narrow screens?)\b/i],
  ['restructure', /\b(?:split|merge|reorder|move|restructure|rearrange|convert|turn into|add (?:a |an )?(?:new )?(?:section|card|column|row|grid|button|tab|step))\b/i],
  ['color_typography', /\b(?:colou?r\w*|font|typeface|bold|italic|underline|uppercase|lowercase|weight|typography|heading size|text size|font size|red|blue|green|yellow|orange|purple|pink|black|white|gr[ae]y|teal|cyan|indigo|violet|gold|navy)\b|#[0-9a-f]{3,8}\b/i],
  ['spacing', /\b(?:spacing|space between|padding|margin|gap|gutter|align\w*|center\w*|distribute)\b/i],
  ['text', /\b(?:change|replace|rename|rewrite|update|edit|make)\b[\s\S]{0,40}\b(?:to|into|say|read|says|reads)\b\s+["'`]?[^"'`]{2,}/i],
  ['component_styling', /\b(?:shadow|border|rounded|radius|larger|bigger|smaller|modern|attractive|polish\w*|beautiful|clean|premium|elegant|professional|stylish|visually|look)\b/i]
];

/**
 * Lightweight classification of a request: WHAT is wanted (intents, most specific first) and HOW FAR it reaches (scope).
 * Scope is decided separately from intent, using the wording and the clicked element.
 */
function classifyEditRequest(prompt = '', selectedElement = null) {
  const text = normalizePrompt(stripSelectionMention(prompt)).trim();
  const lower = text.toLowerCase();
  const intents = INTENT_RULES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  // "change this heading to blue" is a colour request, not new wording; new wording is quoted or has no style word.
  if (intents.includes('text') && intents.includes('color_typography') && !/["'`\u201c\u201d]/.test(text)) intents.splice(intents.indexOf('text'), 1);
  if (selectedElement?.isImage && /\b(?:replace|swap|change|better|different|suitable|new)\b/.test(lower) && !intents.includes('image_replace')) intents.unshift('image_replace');
  const role = describeElementRole(selectedElement);

  const siteWide = !selectedElement && isSiteWideRequest(text);
  const quantity = extractRequestedQuantity(text);
  let scope;
  if (siteWide) scope = 'site';
  else if (/\b(?:entire|whole|all|every|global|sitewide|site-wide|throughout|everywhere)\b[\s\S]{0,40}\b(?:site|website|project|app|pages?|theme|colou?rs?|fonts?)\b/i.test(text) ||
      /\b(?:primary|brand|theme|accent) (?:colou?r|font)\b/i.test(text)) scope = 'project';
  else if (/\b(?:this page|the page|whole page|entire page|current page|every section)\b/i.test(text)) scope = 'page';
  else if (/\b(?:this component|the component|all cards|every card|each card)\b/i.test(text)) scope = 'component';
  else if (/\b(?:section|hero|footer|header|navbar|navigation|banner|area|block)\b/i.test(text) ||
      (selectedElement && role === 'Section' && /\b(?:look|attractive|modern|polish\w*|beautiful|premium|redesign|improve|spacing|layout)\b/i.test(text))) scope = selectedElement ? 'section' : 'page';
  else scope = selectedElement ? 'element' : 'page';

  // Only ask when the answer changes the result materially: "this/these/selected" with nothing selected.
  let clarification = null;
  if (!selectedElement && scope === 'page' && /\b(?:this|these|that|selected|here)\b\s+(?:element|heading|title|text|image|photo|picture|button|link|card|section|logo|icon|paragraph|word)\b/i.test(text)) {
    clarification = 'Which part do you mean? Turn on Visual Edit and click the element in the preview first, or say where it is (for example "the hero heading").';
  }
  let subject = null;
  try { subject = intents.some((name) => name.startsWith('image')) ? require('./imageSearch').extractImageSubject(text) : null; } catch { /* the lookup module is optional for classification */ }
  let link = null;
  try { link = require('./incrementalValidation').extractRequestedLink(text); } catch { /* validation module unavailable: the request is still handled */ }
  if (link && !intents.includes('behavior')) intents.unshift('behavior');
  return { intents: intents.length ? intents : ['general'], intent: intents[0] || 'general', scope, role, clarification, siteWide, quantity, link, subject };
}

const SCOPE_LABEL = {
  element: 'the selected element only',
  section: 'the selected section (its wrapper and the child elements that belong to it)',
  component: 'the selected component (the one definition shared by its instances)',
  page: 'the page being viewed',
  project: 'the whole project (shared theme / design tokens)',
  site: 'EVERY page of the website (not only the page being viewed)'
};

/* ---- the NLU reading (intentUnderstandingService) as this editor's edit plan ---- */

// What a change touches -> this editor's plan intents (they steer the prompt, the strict-scope check and the browser verification).
const ASPECT_PLAN = { color: 'color_typography', background: 'color_typography', typography: 'color_typography', size: 'color_typography', spacing: 'spacing', layout: 'restructure', structure: 'restructure', text: 'text', image: 'image_replace', animation: 'animation', behavior: 'behavior', responsive: 'responsive', style: 'component_styling' };
const OPERATION_PLAN = { replace_image: 'image_replace', make_responsive: 'responsive', change_functionality: 'behavior', change_style: 'component_styling', redesign_layout: 'restructure', add_section: 'restructure', remove_section: 'restructure', remove_content: 'restructure', replace_content: 'text', add_content: 'text', fix_bug: 'behavior' };
const STYLE_ASPECTS = new Set(['color', 'background', 'typography', 'size', 'style']);

/**
 * The edit plan from the NLU reading, with the word-based plan (classifyEditRequest) as the fallback: the reading decides what kind of
 * change it is, how far it reaches and whether to ask first; the deterministic parts of the word plan (a URL to link, a named picture to
 * look up) are kept. Without a model reading the word plan is returned unchanged.
 */
function planFromIntent(result, wordPlan, selectedElement = null) {
  const engine = require('./intentUnderstandingService');
  // The user is not asked questions (unless INTENT_CLARIFY=on): the word plan's own question is dropped too.
  if (!result || !result.intent || result.source === 'rules-fallback') return engine.asksQuestions() ? wordPlan : { ...wordPlan, clarification: null };
  const read = result.intent;
  const intents = [...new Set([
    ...(read.changes || []).map((item) => ASPECT_PLAN[item.aspect]),
    ...(read.operations || []).map((op) => OPERATION_PLAN[op.type])
  ].filter(Boolean))];
  if (wordPlan.link && !intents.includes('behavior')) intents.unshift('behavior');
  const styleOnly = (read.changes || []).length > 0 && read.changes.every((item) => STYLE_ASPECTS.has(item.aspect));
  let scope;
  if (read.scope === 'entire_website' || read.scope === 'multiple_pages' || read.intent === 'website_wide_change') scope = styleOnly ? 'project' : 'site';
  else if (read.scope === 'element') scope = selectedElement ? 'element' : 'page';
  else if (read.scope === 'section' || read.scope === 'multiple_sections') scope = selectedElement ? 'section' : 'page';
  else scope = 'page';
  const question = engine.clarificationFor(result, { selectedElement: Boolean(selectedElement) });
  return {
    ...wordPlan,
    intents: intents.length ? intents : wordPlan.intents,
    intent: intents[0] || wordPlan.intent,
    scope,
    clarification: question || null,
    siteWide: scope === 'site',
    quantity: read.quantity ?? wordPlan.quantity,
    source: 'nlu',
    nlu: { meaning: read.normalized_instruction || '', target: read.target || [], changes: read.changes || [], operations: (read.operations || []).map((op) => op?.type).filter(Boolean), intent: read.intent || null, notes: read.constraints?.notes || [], preserveLayout: read.preserve_existing_layout, preserveContent: read.preserve_existing_content }
  };
}

/** The conversation of a project editor session as NLU history: newest first, each user turn with the files its answer changed. */
function conversationHistory(conversation, limit = 12) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  const turns = [];
  for (let i = messages.length - 1; i >= 0 && turns.length < limit; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'user' || !message.content) continue;
    const answer = messages.slice(i + 1).find((item) => item?.role === 'assistant');
    turns.push({ instruction: String(message.content).slice(0, 400), changedPaths: answer?.meta?.changedPaths || [], intent: message.meta?.intent?.intent || null, target: message.meta?.intent?.target || [] });
  }
  return turns;
}

function buildEditPlanContext(plan, selectedElement = null) {
  if (!plan) return '';
  const lines = [`\nEDIT PLAN (${plan.source === 'nlu' ? 'what the request means' : 'classified from the request'}):\n- Intent: ${plan.intents.join(', ')}\n- Scope: ${SCOPE_LABEL[plan.scope] || plan.scope}${selectedElement ? `\n- Target: the ${plan.role.toLowerCase()} the user clicked` : ''}`];
  if (plan.nlu?.meaning) lines.push(`- Meaning (the request may be misspelt or mixed-language; this is what it asks): ${plan.nlu.meaning}`);
  if (plan.nlu?.target?.length && !selectedElement) lines.push(`- About: ${plan.nlu.target.join(', ')}`);
  if (plan.nlu?.changes?.length) lines.push(`- Concrete changes:\n${plan.nlu.changes.map((item) => `  * ${[item.target, item.property].filter(Boolean).join(': ') || item.aspect}${item.value ? ` -> ${item.value}` : ''}`).join('\n')}`);
  if (plan.nlu?.notes?.length) lines.push(`- The user said NOT to change: ${plan.nlu.notes.join('; ')}.`);
  lines.push('- Make the smallest change that fully satisfies the request, using exact SEARCH/REPLACE patches on the current source. Keep the project\'s existing design tokens, class conventions and visual language; do not add unrelated shadows, gradients, animations or colors.');
  if (plan.scope === 'element') lines.push('- Do not edit any other element. Prefer a change on the element itself; touch a shared component or a global stylesheet only if the change is impossible otherwise, and then keep it as local as possible.');
  if (plan.scope === 'section') lines.push('- You may change the section wrapper and the children that belong to it. Do not touch other sections.');
  if (plan.scope === 'site') lines.push('- SITE-WIDE: the request is about the whole website. Work through EVERY page and section component you were given and apply it wherever it fits; do not stop after the page the user is looking at. Keep each page\'s existing content, layout and behaviour.');
  if (plan.quantity && plan.intents.some((name) => name.startsWith('image'))) lines.push(`- QUANTITY: add at least ${plan.quantity} images in total, spread over different pages and sections where an image genuinely fits (hero, cards, about, gallery, team, news ...), each with meaningful alt text and its own distinct image. Every image must be a real, working, public image link you are sure exists (it is downloaded into the project), or an image already in the project; do not repeat one image everywhere. Keep the existing layout (use object-cover in fixed frames).`);
  if (plan.scope === 'project') lines.push('- A project-wide change belongs in the shared theme / design tokens, not repeated in every component.');
  if (plan.intents.some((name) => name.startsWith('image'))) {
    lines.push('- IMAGE: keep the image\'s visual role (a logo stays a logo; a meaningful photo is not swapped for an unrelated one). Prefer an image already in the project assets or one the user attached. A remote image link you add is downloaded into the project (and the edit is refused if it cannot be), so use only a link you know is real; never invent stock-photo URLs or photo ids. The photograph must clearly show what its alt text says and belong to the subject of this website (it is checked against its alt text and refused when it does not match), so write an accurate alt text. Keep meaningful alt text, and keep the container\'s sizing so the image does not stretch, collapse to zero size or overlap neighbouring content. For fixed frames use object-cover/contain deliberately and check mobile as well as desktop.');
    if (selectedElement?.imageInfo) lines.push(`- Current image facts: ${JSON.stringify(selectedElement.imageInfo)}`);
  }
  if (plan.subject) lines.push(`- NAMED IMAGE: the user wants the picture of "${plan.subject}". Use ONLY the attached image for it (its exact token), in the place they named. Never use another photo, a stock image or a remote link instead, and never invent one.`);
  if (plan.link) {
    const clickedText = String(selectedElement?.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const named = clickedText ? `the element the user clicked ("${clickedText}")` : (plan.link.words.length ? `the element named "${plan.link.words.join(' ')}"` : 'the element the user named');
    lines.push(`- LINK: make ${named} a real, visible, clickable link to ${plan.link.url}. Use <a href="${plan.link.url}"> (or react-router <Link to="${plan.link.url}"> for a page of this site), keep its text and styling, and make sure nothing covers it. ${plan.link.newTab ? 'It must open in a new tab: target="_blank" rel="noopener noreferrer". ' : ''}Do not add a second link elsewhere and do not nest one link inside another. The rendered page is checked for exactly this link.`);
  }
  if (plan.intents.includes('responsive')) lines.push('- RESPONSIVE: change the breakpoint-specific classes (sm:/md:/lg:) that apply, and do not break the desktop layout.');
  return `${lines.join('\n')}\n`;
}


/**
 * The preview only knows an element's tag, text and classes; the file it came from is a guess. Find the real JSX in the
 * project so the model is shown (and held to) the exact code of the element the user clicked.
 */
function locateSelectedElementInSource(element, files = []) {
  if (!element || typeof element !== 'object') return element;
  const sourceFiles = (files || []).map(normalizeFile).filter((file) => file && /\.(?:jsx?|tsx?)$/i.test(file.path) && typeof file.content === 'string');
  const tag = String(element.tagName || '').toLowerCase();
  const text = String(element.text || '').replace(/\s+/g, ' ').trim();
  const classTokens = String(element.className || '').split(/\s+/).filter((token) => token && !/^veave-/.test(token));
  const needle = text ? text.slice(0, 160) : '';
  const guessedPath = element.sourceFile;
  const guessedName = String(element.sourceComponent || '').replace(/[<>/\s]/g, '');
  const found = [];

  const lineOf = (content, index) => content.slice(0, index).split('\n').length;

  // Phase 3: the selection is settled with the syntax tree (editRequest.resolveSelection): the exact position the preview reported,
  // checked against the current file, or the one element that has the selection's tag and words. An ambiguous or stale selection is
  // reported as such and never pinned to one of the places; only when the tree finds nothing does the text search below look further.
  const settled = require('./editRequest').resolveSelection(element, sourceFiles, { revisionChanged: Boolean(element.revisionChanged) });
  if (settled.status === 'resolved') {
    const file = sourceFiles.find((candidate) => candidate.path === settled.file);
    const lines = file.content.split('\n');
    const from = Math.max(1, settled.line - 6);
    const to = Math.min(lines.length, settled.line + 10);
    return {
      ...element,
      sourceFile: file.path,
      sourceLine: settled.line,
      sourceExcerpt: lines.slice(from - 1, to).map((text, i) => `${from + i}| ${text}`).join('\n'),
      sourceOtherMatches: undefined,
      sourceMatchCount: 1,
      sourceResolvedBy: settled.resolvedBy === 'identity' || settled.resolvedBy === 'identity-rechecked' ? 'component-identity' : `syntax-${settled.resolvedBy}`,
      // The one JSX element it is (its opening tag's position): what an `ast` operation names as its target.
      sourceAstTarget: settled.kind === 'jsx' ? { line: settled.line, column: settled.column, tag: settled.tag } : undefined
    };
  }
  if (settled.status === 'ambiguous' || settled.status === 'stale') {
    return { ...element, sourceExcerpt: undefined, sourceTarget: settled.status, sourceTargetReason: settled.reason, sourceCandidates: settled.candidates || [] };
  }

  const scoreAt = (file, content, index) => {
    const before = content.slice(Math.max(0, index - 500), index);
    const open = before.match(/<([A-Za-z][\w.]*)\b([^<>]*)>\s*$/);
    let score = 1;
    if (open && open[1].toLowerCase() === tag) score += 3;
    const openAttrs = open ? open[2] : before.slice(-300);
    score += Math.min(4, classTokens.filter((token) => openAttrs.includes(token)).length);
    if (guessedPath && file.path === guessedPath) score += 2;
    if (guessedName && file.path.split('/').pop().replace(/\.\w+$/, '') === guessedName) score += 1;
    return score;
  };

  for (const file of sourceFiles) {
    const content = file.content;
    if (needle) {
      let at = content.indexOf(needle);
      let guard = 0;
      while (at !== -1 && guard < 40) {
        found.push({ path: file.path, content, index: at, score: scoreAt(file, content, at) });
        at = content.indexOf(needle, at + 1);
        guard += 1;
      }
    } else if (classTokens.length) {
      const pattern = /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})/g;
      let match;
      let guard = 0;
      while ((match = pattern.exec(content)) !== null && guard < 200) {
        guard += 1;
        const value = match[1] ?? match[2] ?? match[3] ?? '';
        if (classTokens.every((token) => value.includes(token))) {
          const openAt = content.lastIndexOf('<', match.index);
          const openTag = openAt >= 0 ? content.slice(openAt + 1, openAt + 1 + tag.length).toLowerCase() : '';
          found.push({ path: file.path, content, index: match.index, score: 2 + (openTag === tag ? 3 : 0) + (guessedPath && file.path === guessedPath ? 2 : 0) });
        }
      }
    }
  }
  if (!found.length) return { ...element, sourceUnresolved: true };

  found.sort((a, b) => b.score - a.score);
  const top = found.filter((item) => item.score === found[0].score);
  const excerptOf = (item) => {
    const lines = item.content.split('\n');
    const line = lineOf(item.content, item.index);
    const from = Math.max(1, line - 6);
    const to = Math.min(lines.length, line + 10);
    return { path: item.path, line, excerpt: lines.slice(from - 1, to).map((text, i) => `${from + i}| ${text}`).join('\n') };
  };
  const best = excerptOf(top[0]);
  if (top.length > 1) {
    // Several equally likely places: none is presented as the selected element's source.
    return { ...element, sourceExcerpt: undefined, sourceTarget: 'ambiguous', sourceTargetReason: `The selected element's words appear in ${top.length} equally likely places.`, sourceCandidates: top.slice(0, 5).map((item) => { const at = excerptOf(item); return { file: at.path, line: at.line }; }), sourceMatchCount: top.length };
  }
  return {
    ...element,
    sourceFile: best.path,
    sourceLine: best.line,
    sourceExcerpt: best.excerpt,
    sourceOtherMatches: top.length > 1 ? top.slice(1, 3).map(excerptOf) : undefined,
    sourceMatchCount: top.length
  };
}

function formatSelectedElementContext(element) {
  if (!element || typeof element !== 'object') return '';
  const brief = {};
  for (const key of ['role', 'tagName', 'text', 'className', 'id', 'fingerprint', 'route', 'sourceComponent', 'sourceFile', 'sourceLine', 'selectionScope', 'componentName', 'componentKind', 'componentFile', 'componentUsageFile', 'componentUsageLine', 'componentTrail', 'sectionName', 'size', 'parents', 'children', 'responsiveClasses', 'imageInfo', 'isImage', 'attributes']) {
    const value = element[key];
    if (value === undefined || value === null || value === '' || value === false) continue;
    brief[key] = key === 'text' ? String(value).slice(0, 300) : value;
  }
  const styles = {};
  for (const key of ['fontSize', 'fontWeight', 'color', 'backgroundColor', 'textAlign', 'borderRadius', 'width', 'height', 'opacity']) {
    if (element.computedStyles && element.computedStyles[key]) styles[key] = element.computedStyles[key];
  }
  const parts = [`\nSELECTED ELEMENT (the user clicked this exact element in the live preview; AUTHORITATIVE TARGET):\n${JSON.stringify(brief, null, 2)}\n`];
  if (Object.keys(styles).length) parts.push(`Current computed styles: ${JSON.stringify(styles)}\n`);
  if (element.sourceExcerpt) {
    parts.push(`\nSOURCE CODE OF THE SELECTED ELEMENT (${element.sourceFile}, around line ${element.sourceLine}):\n${element.sourceExcerpt}\n`);
    if (element.sourceMatchCount > 1) {
      parts.push(`The same text also appears in ${element.sourceMatchCount - 1} other equally likely place(s):\n${(element.sourceOtherMatches || []).map((other) => `--- ${other.path} line ${other.line} ---\n${other.excerpt}`).join('\n')}\nUse the clicked element's tag, classes and component to decide which one it is; change only that one.\n`);
    }
  } else if (element.sourceTarget === 'ambiguous' || element.sourceTarget === 'stale') {
    parts.push(`\nThe selected element could not be pinned to one place in the source (${element.sourceTargetReason || element.sourceTarget}). Do not pick one of the candidates${(element.sourceCandidates || []).length ? ` (${element.sourceCandidates.map((item) => `${item.file}:${item.line}`).join(', ')})` : ''}; change nothing that the request does not clearly identify.\n`);
  } else if (element.sourceUnresolved) {
    parts.push('\nThe exact source line of this element could not be located automatically; find it from its tag, text and classes.\n');
  }
  parts.push('\nApply the user\'s request to THIS element only: edit the JSX of the element shown above. Do not change other elements, other pages or global styles unless the request cannot be done on this element. The request starts with a [<tag> "text"] label that only names the clicked element; it is not text to add to the page.\n');
  return parts.join('');
}


function buildSelectedElementPatch(prompt = '', selectedElement = null, files = []) {
  const normalizedPrompt = normalizePrompt(prompt);
  const request = normalizedPrompt.toLowerCase();
  if (!/\b(?:text|font|word|label|heading|title|colou?r)\b/.test(request)) return null;

  const requestedColor = extractRequestedColor(prompt);
  const hasExplicitColorIntent = /\bcolou?r\b/i.test(prompt) ||
    Boolean(requestedColor?.description && /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\(|[a-z][a-z0-9]*-\d{2,3}$)/i.test(requestedColor.description));
  if (!hasExplicitColorIntent) return null;
  const colorClass = requestedColor?.className || null;
  if (!colorClass) return null;

  const normalizedFiles = files.map(normalizeFile).filter((file) => file && /\.(?:jsx?|tsx?)$/i.test(file.path));
  const selectedText = typeof selectedElement?.text === 'string' ? selectedElement.text.trim() : '';
  const explicitWord = normalizedPrompt.match(/(?:change|make|turn)\s*the\s+["'`]?([\p{L}\p{N}_'-]+)["'`]?\s+word\b/iu)?.[1] ||
    normalizedPrompt.match(/\bword\s+["'`]?([\p{L}\p{N}_'-]+)["'`]?/iu)?.[1] || '';
  let targetText = explicitWord || selectedText;
  if (explicitWord && selectedText) {
    const selectedIndex = selectedText.toLowerCase().indexOf(explicitWord.toLowerCase());
    if (selectedIndex >= 0) targetText = selectedText.slice(selectedIndex, selectedIndex + explicitWord.length);
  }
  if (!targetText) return null;

  const escapedTarget = targetText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetPattern = new RegExp(`\\b${escapedTarget}\\b`, 'gi');

  let candidates = selectedElement?.sourceFile
    ? normalizedFiles.filter((file) => file.path === selectedElement.sourceFile)
    : normalizedFiles.filter((file) => {
        targetPattern.lastIndex = 0;
        return targetPattern.test(file.content);
      });
  if (!candidates.length && selectedElement?.sourceComponent) {
    const componentName = String(selectedElement.sourceComponent).replace(/[<>/]/g, '');
    candidates = normalizedFiles.filter((file) => path.basename(file.path, path.extname(file.path)) === componentName);
  }
  if (candidates.length !== 1) return null;

  const file = candidates[0];
  const textMatches = [];
  targetPattern.lastIndex = 0;
  let textMatch;
  while ((textMatch = targetPattern.exec(file.content)) !== null) textMatches.push(textMatch.index);
  if (textMatches.length !== 1) return null;

  const textIndex = textMatches[0];
  targetText = file.content.slice(textIndex, textIndex + targetText.length);
  const prefix = file.content.slice(Math.max(0, textIndex - 4000), textIndex);
  const openingMatch = prefix.match(/<([A-Za-z][\w.]*)\b[^<>]*>\s*$/);
  if (!openingMatch) return null;
  const openingWithSpacing = openingMatch[0];
  const openingTag = openingWithSpacing.replace(/\s*$/, '');
  let replacementTag;
  const classMatch = openingTag.match(/className\s*=\s*(["'])([^"']*)\1/);
  if (classMatch) {
    const isTextSize = (name) => /^text-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d)/.test(name);
    const classes = classMatch[2].split(/\s+/).filter(Boolean).filter((name) => {
      if (name === 'text-transparent' || name === 'bg-clip-text' || /^bg-gradient-/.test(name)) return false;
      if (/^(?:from|via|to)-/.test(name)) return false;
      if (/^text-/.test(name) && !isTextSize(name)) return false;
      return true;
    });
    classes.push(colorClass);
    replacementTag = openingTag.replace(classMatch[0], `className=${classMatch[1]}${[...new Set(classes)].join(' ')}${classMatch[1]}`);
  } else {
    replacementTag = openingTag.replace(/>$/, ` className="${colorClass}">`);
  }

  const cssColorName = requestedColor?.css;
  const inlineColorPattern = /(style\s*=\s*\{\{[\s\S]*?\bcolor\s*:\s*)(["'])([^"']*)(\2)/i;
  const hadInlineColor = inlineColorPattern.test(replacementTag);
  if (hadInlineColor && cssColorName) {
    replacementTag = replacementTag.replace(inlineColorPattern, `$1'${cssColorName}'`);
  }

  const closesImmediately = new RegExp(`^\\s*</${openingMatch[1]}\\s*>`, 'i')
    .test(file.content.slice(textIndex + targetText.length));
  const targetSearch = closesImmediately ? openingWithSpacing + targetText : targetText;
  const targetReplace = closesImmediately
    ? openingWithSpacing.replace(openingTag, replacementTag) + targetText
    : `<span className="${colorClass}">${targetText}</span>`;
  const result = {
    action: 'update',
    reason: 'Deterministic patch for the selected element',
    targetVerification: requestedColor?.verifiableCss ? {
      selector: closesImmediately ? openingMatch[1].toLowerCase() : 'span',
      targetText,
      property: 'color',
      cssValue: requestedColor.verifiableCss
    } : null,
    files: [{
      path: file.path,
      operation: 'patch',
      search: targetSearch,
      replace: targetReplace
    }]
  };

  return result;
}

function buildSelectedTextPatch(prompt = '', selectedElement = null, files = []) {
  if (!selectedElement?.text) return null;
  const request = String(prompt).trim();
  if (!/\b(?:change|cange|replace|update|make)\b/i.test(request) ||
      !/\b(?:text|wording|copy|content|label)\b[\s\S]{0,30}\b(?:to|like|with)\b/i.test(request)) return null;
  if (/\b(?:colou?r|font|bold|italic|size)\b/i.test(request)) return null;

  const replacementText = request.match(/\b(?:to|like|with)\s+["'`]?(.+?)["'`]?\s*$/i)?.[1]?.trim();
  if (!replacementText) return null;

  const currentText = String(selectedElement.text).trim();
  if (!currentText || currentText === replacementText) return null;
  const normalizedFiles = files.map(normalizeFile).filter((file) => file && /\.(?:jsx?|tsx?)$/i.test(file.path));
  let candidates = selectedElement.sourceFile
    ? normalizedFiles.filter((file) => file.path === selectedElement.sourceFile)
    : normalizedFiles.filter((file) => file.content.includes(currentText));
  if (!candidates.length && selectedElement.sourceComponent) {
    const componentName = String(selectedElement.sourceComponent).replace(/[<>/]/g, '');
    candidates = normalizedFiles.filter((file) => path.basename(file.path, path.extname(file.path)) === componentName);
  }
  if (candidates.length !== 1) return null;

  const file = candidates[0];
  if (file.content.split(currentText).length - 1 !== 1) return null;
  return {
    action: 'update',
    reason: 'Deterministic text patch for the selected element',
    targetVerification: {
      selector: String(selectedElement.tagName || '*').toLowerCase(),
      targetText: replacementText,
      expectedText: replacementText
    },
    files: [{
      path: file.path,
      operation: 'patch',
      search: currentText,
      replace: replacementText
    }]
  };
}

function buildColorCascadeCleanupOperations(prompt = '', files = []) {
  if (!extractRequestedColor(prompt) || !/\b(?:colou?r|text|word|heading|title)\b/i.test(String(prompt))) return [];
  const operations = [];
  for (const file of files.map(normalizeFile).filter((item) => item && /\.css$/i.test(item.path))) {
    const broadRule = /((?:^|(?<=\}))\s*(?:\*|html\s*,\s*body|body)[^{]*\{[^}]*?color\s*:\s*[^;!}]+?\s*)!important([^}]*\})/gim;
    let match;
    while ((match = broadRule.exec(file.content)) !== null) {
      operations.push({
        path: file.path,
        operation: 'patch',
        search: match[0],
        replace: match[1] + match[2],
        reason: 'Remove broad color !important so the selected element can override the global default'
      });
    }
  }
  return operations;
}

function buildTargetStyleVerification(prompt = '', selectedElement = null) {
  if (!selectedElement?.text || !selectedElement?.tagName) return null;
  const request = stripSelectionMention(prompt).toLowerCase();
  const color = extractRequestedColor(request);
  if (!color?.verifiableCss) return null;
  return {
    selector: String(selectedElement.tagName).toLowerCase(),
    targetText: String(selectedElement.text).trim(),
    property: 'color',
    cssValue: color.verifiableCss
  };
}

/**
 * Decides whether the rendered page can be checked for this edit. Only an unambiguous case is verified in the browser:
 * a colour change on ONE clicked element whose text is short, unique in the source and shown on the home route. Anything
 * fuzzier (several equal texts, other routes, redesigns) is left to the existing build/preview validation, so a valid edit
 * is never rejected by a check that cannot find its target.
 */
function planTargetVerification({ prompt = '', plan = null, selectedElement = null, files = [], viewingRoute = null } = {}) {
  if (!selectedElement || !plan || plan.scope !== 'element' || !plan.intents.includes('color_typography')) return null;
  if (plan.intents.some((name) => ['text', 'restructure', 'image_replace', 'behavior'].includes(name))) return null;
  if (viewingRoute && viewingRoute !== '/') return null;
  const verification = buildTargetStyleVerification(prompt, selectedElement);
  if (!verification || verification.targetText.length > 80) return null;
  let occurrences = 0;
  for (const file of files.map(normalizeFile).filter((item) => item && /\.(?:jsx?|tsx?)$/i.test(item.path))) {
    occurrences += file.content.split(verification.targetText).length - 1;
    if (occurrences > 1) return null;
  }
  return occurrences === 1 ? verification : null;
}

/**
 * A part taken from the real website (colour, font, text, image, logo) may need a small CSS rule (@font-face), a new
 * asset file and the one patch that uses it. Everything still has to stay surgical: existing files may only be patched,
 * each patch must be small, and global style files may only gain font/variable rules.
 */
function validateSourceFocusedOperations(operations = [], existingFiles = []) {
  const existing = new Map(existingFiles.map(normalizeFile).filter(Boolean).map((file) => [file.path, file]));
  if (!Array.isArray(operations) || !operations.length) throw new Error('Strict scope violation: the edit contains no operations.');
  for (const operation of operations) {
    const type = String(operation?.operation || operation?.type || '').toLowerCase();
    const isPatch = type === 'patch' || type === 'patch_file';
    if (!existing.has(operation.path)) continue; // a new file (component, asset) is allowed
    if (!isPatch) throw new Error(`Strict scope violation: existing file "${operation.path}" must be changed with a small patch, not ${type || 'rewritten'}.`);
    if (typeof operation.search !== 'string' || !operation.search.trim() || typeof operation.replace !== 'string') throw new Error('Strict scope violation: the operation must contain exact search and replacement text.');
    if (operation.search.length > 4000 || operation.replace.length > 6000) throw new Error('Strict scope violation: patch is broader than the mentioned part. Use a smaller exact search block.');
    if (/(?:^|\/)(?:index\.(?:css|scss|sass|less)|tokens?\.json|tailwind\.config\.[^/]+)$/i.test(operation.path) && !/@font-face|font-family|--[\w-]*font/i.test(operation.replace)) {
      throw new Error(`Strict scope violation: global style file "${operation.path}" may only gain the real site's font rules for this edit.`);
    }
  }
}


const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif|svg|avif|ico)(?:[?#]|$)/i;

/**
 * An edit made from the real website may only use what the real page shows. Every image reference the edit ADDS must be
 * one of the real page's image tokens; an existing project image picked by its file name, an icon-library glyph or an
 * SVG that is not in the real markup is invention and is rejected, so the model must retry from the real data.
 */
function validateSourceFidelity(operations = [], facts = null) {
  if (!facts) return;
  const tokens = new Set(facts.tokens || []);
  const markup = String(facts.markup || '');
  for (const operation of operations) {
    const added = String(operation.replace ?? operation.content ?? '');
    const removed = String(operation.search ?? '');
    if (!added || /\.(?:png|jpe?g|webp|gif|avif|ico|woff2?|ttf|otf)$/i.test(operation.path || '')) continue;
    const isNew = (value) => !removed.includes(value);
    for (const match of added.matchAll(/(?:\bsrc|\bsrcSet|\bposter|\bhref)\s*=\s*(?:\{\s*)?["'`]([^"'`]+)["'`]|url\(\s*["']?([^"')]+)["']?\s*\)|import\s+[\w{}\s,*]+\s+from\s+["']([^"']+)["']/g)) {
      const value = (match[1] || match[2] || match[3] || '').trim();
      if (!value || !IMAGE_FILE.test(value) && !/__VEAVE_CLONE_ASSET_\d+__/.test(value)) continue;
      if (/^data:/i.test(value) || !isNew(value)) continue;
      const token = value.match(/__VEAVE_CLONE_ASSET_\d+__/)?.[0];
      if (token && tokens.has(token)) continue;
      throw new Error(`Fidelity violation: "${value.slice(0, 120)}" is not an image of the real page. Use only the image tokens listed under REAL PAGE IMAGES; never pick another project image by its file name.`);
    }
    if (facts.identity) {
      const lucide = added.match(/import\s*\{[^}]*\}\s*from\s*["']lucide-react["']/);
      if (lucide && isNew(lucide[0])) throw new Error('Fidelity violation: an icon-library glyph cannot stand in for the real logo/image. Use the real page image token or its exact inline SVG.');
    }
    for (const svg of added.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)) {
      if (!isNew(svg[0].slice(0, 120))) continue;
      const signature = (svg[0].match(/\sd\s*=\s*["']([^"']{20,})["']/) || [])[1];
      if (!signature || !markup.includes(signature.slice(0, 40))) throw new Error('Fidelity violation: the inline SVG is not in the real page markup. Paste the exact SVG from the real page or use an image token; never draw an approximation.');
    }
  }
}

/**
 * The scope an edit of a selected element is held to (element | section), or null when it is not held to one.
 * The owner's explicit scope and the model reading's scope decide. With only the word plan (no reading available) the request's words
 * decide whether the edit is held to the element at all, as before Phase 3; what is then checked no longer depends on the words.
 */
function strictScopeOf(prompt = '', request = null, plan = null) {
  const { PLAN_SCOPE } = require('./editRequest');
  if (request && (request.scopeSource === 'explicit' || request.scopeSource === 'reading')) return ['element', 'section'].includes(request.scope) ? request.scope : null;
  if (!request && plan?.source === 'nlu') return ['element', 'section'].includes(PLAN_SCOPE[plan.scope]) ? PLAN_SCOPE[plan.scope] : null;
  // A selected element and no reading of the request (the model reading is off or failed): the scope is not taken from the request's
  // words. The edit is held to the selected element's section by the source itself (isStructuralFallback, validateEditScope).
  if (isStructuralFallback(request, plan)) return 'section';
  return isElementScopedRequest(prompt) ? 'element' : null;
}

/** A selected element, and neither an explicit scope nor a reading of the request: the scope comes from the source (the fallback). */
function isStructuralFallback(request = null, plan = null) {
  return Boolean(request?.target && request.target.status !== 'none' && plan?.source !== 'nlu' && request.scopeSource !== 'explicit' && request.scopeSource !== 'reading');
}

/**
 * The scope check of a proposed edit of a selected element (Phase 3: from the edit plan and the syntax tree, not the request's words).
 *
 * The scope is the structured edit request's (options.editRequest, editRequest.buildEditRequest), else the edit plan's (options.plan),
 * else, with neither (an older caller), the word test isElementScopedRequest. Only element and section scopes are checked here; page
 * and project scopes are guarded by the file-level scope (enforceEditScope).
 *   - An existing file is never rewritten whole, deleted or renamed for one element; global stylesheets and theme files are not changed.
 *   - With a resolved element, the edit is applied in memory and structuralContext.validateEditScope checks every change against the
 *     element (or its section), its event handlers, link destinations and picture, and the kinds of change the plan asks for.
 *   - Without one (its source could not be found without guessing), the edit stays in one code file (the element's own when the
 *     preview named it) plus that file's own stylesheets, and, with a model reading of the request, its class changes stay within the
 *     aspects the reading names.
 * Throws "Strict scope violation: ..." (the message is fed back to the model).
 */
function validateStrictScopeOperations(prompt = '', operations = [], existingFiles = [], selectedElement = null, options = {}) {
  if (options.sourceFocused) { validateSourceFocusedOperations(operations, existingFiles); return validateSourceFidelity(operations, options.sourceFacts); }
  const request = options.editRequest || null;
  const plan = options.plan || null;
  const scope = strictScopeOf(prompt, request, plan);
  if (scope !== 'element' && scope !== 'section') return;
  if (!Array.isArray(operations) || !operations.length) throw new Error('Strict scope violation: the edit has no operations.');

  const files = existingFiles.map(normalizeFile).filter(Boolean);
  const existing = new Map(files.map((file) => [file.path, file]));
  for (const operation of operations) {
    const type = String(operation?.operation || operation?.type || '').toLowerCase();
    if (!existing.has(operation?.path)) {
      // A new asset (a picture, a document) may come with the change; new code belongs to a section change, not to one element.
      if ((type === 'create' || type === 'modify') && !(scope === 'element' && /\.(?:jsx?|tsx?|css|scss)$/i.test(String(operation?.path || '')))) continue;
      throw new Error(`Strict scope violation: "${operation?.path}" is not an existing project file${type === 'create' || type === 'modify' ? '; a change of one element does not add new code files' : ''}.`);
    }
    if (!['patch', 'patch_file', 'ast'].includes(type)) {
      throw new Error(`Strict scope violation: a ${scope} change is made with targeted edits; rewriting, deleting or renaming the whole file "${operation.path}" is not allowed.`);
    }
    if ((type === 'patch' || type === 'patch_file') && (typeof operation.search !== 'string' || !operation.search.trim() || typeof operation.replace !== 'string')) {
      throw new Error('Strict scope violation: the operation must contain exact search and replacement text.');
    }
    if (/(?:^|\/)(?:index\.(?:css|scss|sass|less)|tokens?\.json|tailwind\.config\.[^/]+)$/i.test(operation.path)) {
      throw new Error(`Strict scope violation: global style file "${operation.path}" cannot be changed for a ${scope} change.`);
    }
  }

  // The selected element was found in the source: the semantic check of what the edit really changes.
  if (request?.target?.status === 'resolved') {
    let applied;
    try { applied = require('./aiProtocol').applyOperationsSafely(files, operations); } catch { return; } // it does not apply: the apply step reports why
    const fallback = isStructuralFallback(request, plan);
    const verdict = require('./structuralContext').validateEditScope({ before: files, after: applied.files, request: fallback ? { ...request, scope: 'section' } : request, plan, prompt, fallback });
    if (verdict.issues.length) throw new Error(`Strict scope violation: ${verdict.issues.slice(0, 3).join(' ')}`);
    return;
  }

  // No resolved element: the checks that do not need it.
  // The code files it changes: the selected element's own file, and only files linked to it by an import (a component it draws, the
  // module it comes from), never an unrelated file.
  const touched = [...new Set(operations.map((operation) => operation.path).filter((filePath) => existing.has(filePath)))];
  const code = touched.filter((filePath) => /\.(?:jsx?|tsx?)$/i.test(filePath));
  const named = selectedElement?.sourceExact && selectedElement?.sourceFile ? String(selectedElement.sourceFile).replace(/^\/+/, '') : null;
  if (named && existing.has(named) && code.length && !code.includes(named)) {
    throw new Error(`Strict scope violation: selected element belongs to "${named}", not "${code[0]}".`);
  }
  const guessed = selectedElement?.sourceFile ? String(selectedElement.sourceFile).replace(/^\/+/, '') : null;
  const anchor = code.includes(named) ? named : code.includes(guessed) ? guessed : code[0];
  if (code.length > 1) {
    const { importMap } = require('./pageDistinctness');
    const importsOf = (filePath) => new Set(importMap(existing.get(filePath), existing).values());
    const linked = (other) => importsOf(anchor).has(other) || importsOf(other).has(anchor);
    const unrelated = code.filter((filePath) => filePath !== anchor && !linked(filePath));
    if (unrelated.length) throw new Error(`Strict scope violation: a ${scope} change stays in the selected element's file (${anchor}) and the files linked to it, but this edit also changes ${unrelated.join(', ')}.`);
  }
  if (plan?.source === 'nlu') {
    const { classCategory, allowedChanges } = require('./structuralContext');
    const allowed = allowedChanges(plan);
    const classesOf = (source) => new Set([...String(source || '').matchAll(/className\s*=\s*["']([^"']*)["']/g)].flatMap((match) => match[1].split(/\s+/).filter(Boolean)));
    for (const operation of operations) {
      const before = classesOf(operation.search);
      const after = classesOf(operation.replace);
      const changed = [...before, ...after].filter((name) => before.has(name) !== after.has(name));
      const unasked = changed.find((name) => {
        const kind = `style:${classCategory(name)}`;
        return allowed.kinds && kind !== 'style:other' && !allowed.kinds.has(kind) && !allowed.kinds.has('style:*');
      });
      if (unasked) throw new Error(`Strict scope violation: the style class "${unasked}" changes a property the request did not ask for.`);
    }
  }
}

function validateRequestedOutcome(prompt = '', operations = [], existingFiles = []) {
  const request = String(prompt).toLowerCase();
  const textIntent = extractTextReplacementIntent(prompt);
  if (textIntent) {
    const searched = normalizeComparableText(operations.map((operation) => operation.search || '').join('\n'));
    const changed = normalizeComparableText(operations.map((operation) => operation.replace || operation.content || '').join('\n'));
    const sourceTokens = normalizeComparableText(textIntent.source).split(' ').filter(Boolean);
    const hasSourceTarget = sourceTokens.every((token) => searched.split(' ').includes(token));
    const hasReplacement = changed.includes(normalizeComparableText(textIntent.replacement));
    if (!hasSourceTarget || !hasReplacement) {
      throw new Error(`Requested text outcome not verified: the patch must replace "${textIntent.source}" with "${textIntent.replacement}" in the owning component.`);
    }
    return;
  }

  const requestedColor = extractRequestedColor(prompt);
  if (!requestedColor || !/\b(?:text|font|word|heading|title|color|global|all|theme|palette)\b/.test(request)) return;

  if (/\b(?:global|all|entire|whole|sitewide|throughout)\b/.test(request)) {
    if (operations.some((operation) => /color\s*:[^;}]+!important/i.test(operation.replace || operation.content || ''))) {
      throw new Error('Requested outcome not verified: broad !important color rules are forbidden because they prevent later targeted text-color edits.');
    }
    return;
  }

  const replacement = operations.map((operation) => operation.replace || operation.content || '').join('\n');
  const expectedValue = requestedColor.css || requestedColor.description;
  const exactDestination = requestedColor.className || requestedColor.css;
  const hasColorMutation = /(?:\b(?:text|bg|border|fill|stroke)-(?!(?:xs|sm|base|lg|xl|[2-9]xl)\b)[^\s"']+|(?:^|[;{\s])(?:color|background(?:-color)?|border-color|fill|stroke)\s*:|--[\w-]*(?:color|primary|secondary|accent|theme)[\w-]*\s*:)/i.test(replacement);
  let hasExpected = exactDestination
    ? replacement.toLowerCase().includes(String(requestedColor.css || requestedColor.className).toLowerCase()) ||
      replacement.toLowerCase().includes(String(requestedColor.className || '').toLowerCase())
    : hasColorMutation;
  const sourceColor = extractSourceColor(prompt);
  if (!exactDestination && sourceColor) {
    const escapedSource = sourceColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[-_\\s]+');
    const reappliesSource = new RegExp(`(?:\\b${escapedSource}\\b|(?:text|bg|border|fill|stroke)-[^\\s"']*${escapedSource})`, 'i').test(replacement);
    const concreteValues = replacement.match(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|var)\([^)]*\)|(?:text|bg|border|fill|stroke)-[^\s"']+/gi) || [];
    const hasDifferentValue = concreteValues.some((value) => !new RegExp(escapedSource, 'i').test(value));
    if (reappliesSource && !hasDifferentValue) hasExpected = false;
  }
  const broadImportantExists = existingFiles.some((file) => /\.css$/i.test(file.path || '') && /(?:\*|body)[^{]*\{[^}]*color\s*:[^;}]+!important/i.test(file.content || ''));
  const removesBroadImportant = operations.some((operation) => /\.css$/i.test(operation.path || '') && /color\s*:[^;}]+!important/i.test(operation.search || '') && !/color\s*:[^;}]+!important/i.test(operation.replace || ''));
  if (!hasExpected || (broadImportantExists && !removesBroadImportant)) {
    throw new Error(`Requested outcome not verified: the targeted replacement must apply "${expectedValue}", include a concrete color declaration or class, remove conflicting target colors, and clear any broad !important color override.`);
  }
}

function validateImageOperations(prompt = '', operations = []) {
  const request = normalizePrompt(prompt);
  const isImageRequest = /\b(?:add|insert|include|replace|swap)\b[\s\S]{0,50}\b(?:image|photo|picture|logo|avatar|thumbnail)\b/i.test(request) ||
    /\b(?:image|photo|picture|logo|avatar|thumbnail)\b[\s\S]{0,50}\b(?:add|insert|include|replace|swap)\b/i.test(request) ||
    /\b(?:change|update)\b[\s\S]{0,30}\b(?:image|photo|picture|logo|avatar|thumbnail)\b[\s\S]{0,30}\b(?:src|source|url)\b/i.test(request);
  if (!isImageRequest) return;

  const changed = operations.map((operation) => operation?.replace || operation?.content || '').join('\n');
  const imageEvidence = /(?:<img\b|\bsrc(?:Set)?\s*=|background(?:Image|-image)\s*[:=]|\burl\s*\(|data:image\/|https?:\/\/[^\s"']+|\.(?:png|jpe?g|webp|gif|svg|avif)\b)/i;
  if (!imageEvidence.test(changed)) {
    throw new Error('Requested image outcome not verified: the change must add or replace an image source in the rendered project.');
  }
  for (const operation of operations) {
    const replacement = operation?.replace || operation?.content || '';
    for (const imageTag of replacement.match(/<img\b[^>]*>/gi) || []) {
      if (!/\balt\s*=/.test(imageTag)) {
        throw new Error('Requested image outcome not verified: every added image must include meaningful alt text.');
      }
    }
  }
}

function validateColorReplacementCoverage(prompt = '', operations = [], existingFiles = []) {
  if (!isProjectWideColorReplacement(prompt, existingFiles)) return;
  const sourceColor = extractSourceColor(prompt);
  const sourcePattern = new RegExp(sourceColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[-_\\s]+'), 'i');
  const sourceFiles = existingFiles
    .map(normalizeFile)
    .filter((file) => file && sourcePattern.test(file.content) && hasVisualColorUsage(file, sourceColor));
  const changedPaths = new Set(operations.map((operation) => operation?.path).filter(Boolean));
  const missing = sourceFiles.filter((file) => !changedPaths.has(file.path)).map((file) => file.path);
  if (missing.length) {
    throw new Error(`Project-wide color replacement is incomplete. These files still contain ${sourceColor}: ${missing.join(', ')}.`);
  }
}

const MAX_UPLOADED_IMAGES = 4;
const MAX_UPLOADED_IMAGE_BYTES = 6 * 1024 * 1024;

function uploadedImageSlug(name = '') {
  const base = String(name).replace(/\.[a-z0-9]+$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return base || 'image';
}

// Files other than images that can be attached and opened/downloaded from a word: documents, sheets, slides, archives, media, data.
// Executables and anything that runs in the browser (html, js, exe, sh, ...) are never accepted.
const ATTACHABLE_FILE_TYPES = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf', epub: 'application/epub+zip', zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  csv: 'text/csv', txt: 'text/plain', json: 'application/json', xml: 'application/xml', md: 'text/markdown'
};
const MAX_UPLOADED_FILES = 6;
const MAX_UPLOADED_FILE_BYTES = 15 * 1024 * 1024;
const TEXT_ATTACHMENTS = new Set(['csv', 'txt', 'json', 'xml', 'md']);
const LINK_INTENT = /\b(?:link|links|linked|redirect|redirects|open|opens|download|downloads|attach|attached|href|navigate|click|clicking|button|word)\b/i;

/**
 * Text files the editor reads as CODE CONTEXT (json, md ...) are stored as project files only when the request is about
 * linking/downloading them. Call once per job so every later step sees the same decision.
 */
function markLinkableAttachments(uploadedFiles = [], prompt = '') {
  if (!Array.isArray(uploadedFiles) || !LINK_INTENT.test(stripSelectionMention(prompt))) return uploadedFiles;
  for (const file of uploadedFiles) {
    if (file && !file.isImage && typeof file.content === 'string') file.asAsset = true;
  }
  return uploadedFiles;
}

/** Documents and other files attached to this edit: each becomes a real project file under public/assets/files/. */
function getUploadedDocumentAssets(uploadedFiles = []) {
  const assets = [];
  const seen = new Set();
  for (const file of Array.isArray(uploadedFiles) ? uploadedFiles : []) {
    if (assets.length >= MAX_UPLOADED_FILES) break;
    if (!file || file.isImage) continue;
    const extension = (String(file.name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    if (!extension || !ATTACHABLE_FILE_TYPES[extension]) continue;
    let body = null;
    const dataUrl = /^data:[^;,]*(?:;[^;,]*)*;base64,([a-z0-9+/=\s]+)$/i.exec(String(file.dataUrl || ''));
    if (dataUrl) body = Buffer.from(dataUrl[1].replace(/\s+/g, ''), 'base64');
    else if (typeof file.content === 'string' && file.asAsset && TEXT_ATTACHMENTS.has(extension)) body = Buffer.from(file.content, 'utf8');
    if (!body || !body.length || body.length > MAX_UPLOADED_FILE_BYTES) continue;
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 10);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const filePath = `public/assets/files/${uploadedImageSlug(file.name)}-${hash}.${extension}`;
    assets.push({
      token: `__VEAVE_UPLOADED_FILE_${assets.length}__`,
      name: String(file.name),
      type: ATTACHABLE_FILE_TYPES[extension],
      extension,
      bytes: body.length,
      filePath,
      publicPath: `/${filePath.slice('public/'.length)}`,
      base64: body.toString('base64'),
      isDocument: true
    });
  }
  return assets;
}

/** Everything attached to this edit that can become a project file: images and documents. */
function getUploadedAttachments(uploadedFiles = []) {
  return [...getUploadedImageAssets(uploadedFiles), ...getUploadedDocumentAssets(uploadedFiles)];
}

/**
 * Valid images the user attached to this edit. Each one becomes a real project asset
 * (public/assets/uploads/<name>-<hash>.<ext>, referenced as /assets/uploads/...), never base64 pasted into source code.
 */
function getUploadedImageAssets(uploadedFiles = []) {
  const assets = [];
  const seen = new Set();
  for (const file of Array.isArray(uploadedFiles) ? uploadedFiles : []) {
    if (assets.length >= MAX_UPLOADED_IMAGES) break;
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(file?.dataUrl || ''));
    if (!file?.isImage || !match) continue;
    const mime = match[1].toLowerCase();
    const type = MIME_TYPES[mime];
    if (!type || !String(type.extension).match(/^(?:png|jpg|webp|gif|svg|avif|ico)$/)) continue;
    const body = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!body.length || body.length > MAX_UPLOADED_IMAGE_BYTES || !type.signature(body)) continue;
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 10);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const filePath = `public/assets/uploads/${uploadedImageSlug(file.name)}-${hash}.${type.extension}`;
    assets.push({
      token: `__VEAVE_UPLOADED_IMAGE_${assets.length}__`,
      name: String(file.name || `image-${assets.length + 1}`),
      type: mime,
      bytes: body.length,
      filePath,
      publicPath: `/${filePath.slice('public/'.length)}`,
      base64: body.toString('base64')
    });
  }
  return assets;
}

function compactEmbeddedImageAssets(files = []) {
  const valueToToken = new Map();
  const assets = [];
  const capturedView = require('../clone/capturedHtmlView');
  const compactedFiles = files.map(normalizeFile).filter(Boolean).map((file) => ({
    ...file,
    // Pages rebuilt from a captured website are shown to the model as readable markup (see capturedHtmlView), not as one escaped line.
    content: capturedView.viewOf(file.content).replace(/data:image\/(?:png|jpe?g|webp|gif|svg\+xml|avif);base64,[a-z0-9+/=]+/gi, (dataUrl) => {
      let token = valueToToken.get(dataUrl);
      if (!token) {
        token = `__VEAVE_EXISTING_IMAGE_${assets.length}__`;
        valueToToken.set(dataUrl, token);
        assets.push({ token, dataUrl });
      }
      return token;
    })
  }));
  return { files: compactedFiles, assets };
}

function compactAssetReferences(value, assets = []) {
  if (value == null || !assets.length) return value;
  let serialized = JSON.stringify(value);
  for (const asset of assets) serialized = serialized.split(asset.dataUrl).join(asset.token);
  return JSON.parse(serialized);
}

function hydrateUploadedImageOperations(operations = [], uploadedFiles = [], existingAssets = []) {
  const uploaded = getUploadedImageAssets(uploadedFiles);
  const documents = getUploadedDocumentAssets(uploadedFiles);
  if (!uploaded.length && !documents.length && !existingAssets.length) return operations;
  const fields = ['search', 'replace', 'content'];
  const usesUploaded = operations.some((operation) => fields.some((field) => typeof operation?.[field] === 'string' && uploaded.some((asset) => operation[field].includes(asset.token))));
  if (uploaded.length && !usesUploaded) {
    throw new Error(`The attached image was not placed in the project. Use the exact token ${uploaded.map((asset) => asset.token).join(' or ')} as the image src (or CSS url()) in the requested place.`);
  }
  return operations.map((operation) => {
    const hydrated = { ...operation };
    for (const field of fields) {
      if (typeof hydrated[field] !== 'string') continue;
      // Uploaded images become a normal public asset path; images already embedded in source keep their exact data.
      for (const asset of [...uploaded, ...documents]) hydrated[field] = hydrated[field].split(asset.token).join(asset.publicPath);
      for (const asset of existingAssets) hydrated[field] = hydrated[field].split(asset.token).join(asset.dataUrl);
    }
    return hydrated;
  });
}

/**
 * Adds the attached image files to the project for every uploaded image the edited source actually references.
 * @returns {{files: object[], added: object[]}}
 */
function attachUploadedImageFiles(files = [], uploadedFiles = []) {
  const assets = getUploadedAttachments(uploadedFiles);
  if (!assets.length) return { files, added: [] };
  const normalized = files.map(normalizeFile).filter(Boolean);
  const sources = normalized.filter((file) => file.encoding !== 'base64' && !file.blob).map((file) => file.content).join('\n');
  const existing = new Set(normalized.map((file) => file.path));
  const added = assets
    .filter((asset) => sources.includes(asset.publicPath) && !existing.has(asset.filePath))
    .map((asset) => ({ path: asset.filePath, content: asset.base64, language: 'binary', encoding: 'base64' }));
  return { files: added.length ? [...files, ...added] : files, added };
}

function validatePageCreationOperations(prompt = '', operations = [], existingFiles = []) {
  if (!isPageCreationRequest(prompt)) return;

  const normalizedExisting = existingFiles.map(normalizeFile).filter(Boolean);
  const existingPaths = new Set(normalizedExisting.map((file) => file.path));
  const createdPages = operations.filter((operation) => {
    const op = String(operation?.operation || '').toLowerCase();
    return op === 'create' && !existingPaths.has(operation.path) && /\.(?:jsx?|tsx?)$/i.test(operation.path || '');
  });
  const changedText = operations
    .map((operation) => operation?.operation === 'patch' ? operation.replace : operation?.content)
    .filter((content) => typeof content === 'string')
    .join('\n');
  const existingPageCandidates = normalizedExisting.filter((file) => {
    if (!/(?:^|\/)pages?\//i.test(file.path) || !/\.(?:jsx?|tsx?)$/i.test(file.path)) return false;
    const name = path.basename(file.path, path.extname(file.path));
    return changedText.includes(name);
  });
  const pageCandidates = [
    ...createdPages,
    ...existingPageCandidates.map((file) => ({ path: file.path, operation: 'existing' }))
  ];

  if (!pageCandidates.length) {
    throw new Error('Page creation response did not create a new page file or connect an existing page file.');
  }

  const createdNames = pageCandidates.map((operation) => path.basename(operation.path, path.extname(operation.path)));
  let referenceCount = 0;
  const integrationOperations = operations.filter((operation) => {
    if (!existingPaths.has(operation?.path)) return false;
    if (!/\.(?:jsx?|tsx?)$/i.test(operation.path)) return false;
    const changedText = operation.operation === 'patch' ? operation.replace : operation.content;
    if (typeof changedText !== 'string') return false;
    let operationReferences = 0;
    for (const name of createdNames) {
      operationReferences += changedText.split(name).length - 1;
    }
    referenceCount += operationReferences;
    return operationReferences > 0;
  });

  if (!integrationOperations.length || referenceCount < 2) {
    throw new Error(`New page "${pageCandidates[0].path}" is not imported and rendered or registered in an existing router.`);
  }

  const existingIntegrationText = operations
    .filter((operation) => existingPaths.has(operation?.path))
    .map((operation) => operation?.operation === 'patch' ? operation.replace : operation?.content)
    .filter((content) => typeof content === 'string')
    .join('\n');
  const hasReachableEntry = /(?:<Route\b|createBrowserRouter\s*\(|\bnavigate\s*\(|\bhref\s*=|\bto\s*=|\bonClick\s*=|\bsetActivePage\s*\()/i.test(existingIntegrationText);
  if (!hasReachableEntry) {
    throw new Error(`New page "${pageCandidates[0].path}" has no route or user navigation action that can open it.`);
  }

  const applied = applyFileOperations(existingFiles, operations);
  validatePageIsolationResult(prompt, operations, existingFiles, applied.files);
}

function pageSlug(filePath = '') {
  return path.basename(filePath, path.extname(filePath))
    .replace(/Page$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

function validatePageIsolationResult(prompt = '', operations = [], beforeFiles = [], afterFiles = []) {
  if (!isPageCreationRequest(prompt)) return null;
  const beforePaths = new Set(beforeFiles.map(normalizeFile).filter(Boolean).map((file) => file.path));
  const normalizedAfter = afterFiles.map(normalizeFile).filter(Boolean);
  const createdPage = operations.find((operation) =>
    String(operation?.operation).toLowerCase() === 'create' &&
    !beforePaths.has(operation.path) && /\.(?:jsx?|tsx?)$/i.test(operation.path || '')
  );
  const changedText = operations.map((operation) => operation.replace || operation.content || '').join('\n');
  const existingPage = normalizedAfter.find((file) =>
    /(?:^|\/)pages?\//i.test(file.path) && /\.(?:jsx?|tsx?)$/i.test(file.path) &&
    changedText.includes(path.basename(file.path, path.extname(file.path)))
  );
  const pageFile = normalizedAfter.find((file) => file.path === createdPage?.path) || existingPage;
  if (!pageFile) throw new Error('Page isolation validation failed: no independent page component was found.');
  const beforeSource = beforeFiles.map(normalizeFile).filter((file) => file && /\.(?:jsx?|tsx?)$/i.test(file.path))
    .map((file) => file.content).join('\n');
  const afterSource = normalizedAfter.filter((file) => /\.(?:jsx?|tsx?)$/i.test(file.path)).map((file) => file.content).join('\n');
  const beforeHasHeader = /<(?:header|nav|Navbar|Header)\b|import\s+(?:Navbar|Header)\b/i.test(beforeSource);
  const beforeHasFooter = /<(?:footer|Footer)\b|import\s+Footer\b/i.test(beforeSource);
  const explicitlyRequestsNewChrome = /\b(?:new|different|separate|replace|redesign)\s+(?:header|navbar|navigation|footer)\b/i.test(prompt);
  if (!explicitlyRequestsNewChrome && /<(?:header|nav|footer|Navbar|Header|Footer)\b|import\s+(?:Navbar|Header|Footer)\b/i.test(pageFile.content)) {
    throw new Error(`Shared shell validation failed: "${pageFile.path}" must not create or embed another header, navbar, or footer.`);
  }
  if (!explicitlyRequestsNewChrome && !beforeHasHeader && /<(?:header|nav|Navbar|Header)\b|import\s+(?:Navbar|Header)\b/i.test(afterSource)) {
    throw new Error('Shared shell validation failed: page creation cannot introduce a header/navbar when the existing site has none.');
  }
  if (!explicitlyRequestsNewChrome && !beforeHasFooter && /<(?:footer|Footer)\b|import\s+Footer\b/i.test(afterSource)) {
    throw new Error('Shared shell validation failed: page creation cannot introduce a footer when the existing site has none.');
  }

  const slug = pageSlug(pageFile.path);
  const marker = new RegExp(`data-page=["']${slug}["']`, 'i');
  if (!marker.test(pageFile.content)) {
    throw new Error(`Page isolation validation failed: "${pageFile.path}" needs an independent root with data-page="${slug}".`);
  }
  const rootMatch = pageFile.content.match(new RegExp(`<([A-Za-z][\\w.]*)\\b[^>]*data-page=["']${slug}["'][^>]*>`, 'i'));
  if (!rootMatch || !/className=["'][^"']*\bmin-h-screen\b/i.test(rootMatch[0])) {
    throw new Error(`Page isolation validation failed: data-page="${slug}" root must use min-h-screen and natural document flow.`);
  }
  if (/className=["'][^"']*(?<!min-)\bh-screen\b/i.test(pageFile.content) || /height\s*:\s*["']?100vh/i.test(pageFile.content)) {
    throw new Error(`Page isolation validation failed: "${pageFile.path}" uses fixed viewport height; use min-h-screen.`);
  }
  const hasAbsoluteLayer = /className=["'][^"']*\babsolute\b[^"']*\binset-0\b/i.test(pageFile.content);
  if (hasAbsoluteLayer && (!/\brelative\b/.test(rootMatch[0]) || !/\boverflow-hidden\b/.test(rootMatch[0]))) {
    throw new Error(`Page isolation validation failed: absolute backgrounds in "${pageFile.path}" require a relative overflow-hidden page root.`);
  }
  if (/className=["'][^"']*\bfixed\b[^"']*(?:\binset-0\b|\bbg-|background)/i.test(pageFile.content) ||
      /position\s*:\s*["']fixed["'][\s\S]{0,160}(?:background|inset)/i.test(pageFile.content)) {
    throw new Error(`Page isolation validation failed: page-specific backgrounds in "${pageFile.path}" cannot use fixed positioning.`);
  }
  if (/\bz-(?:\[?\d{4,}|\[999)/i.test(pageFile.content)) {
    throw new Error(`Page isolation validation failed: "${pageFile.path}" uses an unsafe arbitrary high z-index.`);
  }

  for (const operation of operations.filter((item) => /\.css$/i.test(item.path || ''))) {
    const css = operation.replace || operation.content || '';
    if (/(?:^|})\s*(?:body\s+)?(?:div|section|h1|h2|p)\s*\{/im.test(css)) {
      throw new Error(`Page isolation validation failed: page-specific CSS in "${operation.path}" uses an unscoped global selector.`);
    }
  }

  const appSources = normalizedAfter.filter((file) => /(?:^|\/)(?:App|router|routes)\.(?:jsx?|tsx?)$/i.test(file.path));
  const appText = appSources.map((file) => file.content).join('\n');
  const allSources = normalizedAfter.filter((file) => /\.(?:jsx?|tsx?)$/i.test(file.path)).map((file) => file.content).join('\n');
  const sharedHeaderMarkers = allSources.match(/data-shared-header(?:=|\b)/g) || [];
  const sharedFooterMarkers = allSources.match(/data-shared-footer(?:=|\b)/g) || [];
  if (beforeHasHeader && sharedHeaderMarkers.length !== 1) {
    throw new Error(`Shared shell validation failed: preserve exactly one existing header/navbar marked data-shared-header (found ${sharedHeaderMarkers.length}).`);
  }
  if (beforeHasFooter && sharedFooterMarkers.length !== 1) {
    throw new Error(`Shared shell validation failed: preserve exactly one existing footer marked data-shared-footer (found ${sharedFooterMarkers.length}).`);
  }
  const componentName = path.basename(pageFile.path, path.extname(pageFile.path));
  const escapedComponent = componentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exclusiveRender = new RegExp(`(?:<Route[\\s\\S]{0,300}<${escapedComponent}\\b|if\\s*\\([^)]*(?:page|route|path)[^)]*\\)[\\s\\S]{0,200}return\\s*\\(?\\s*<${escapedComponent}\\b|(?:page|route|path)[\\s\\S]{0,120}\\?\\s*<${escapedComponent}\\b)`, 'i');
  if (!exclusiveRender.test(appText)) {
    throw new Error(`Page isolation validation failed: "${componentName}" must be rendered by an exclusive route or active-page branch that unmounts Home.`);
  }
  if (!/data-page=["']home["']/i.test(appText)) {
    throw new Error('Page isolation validation failed: the existing home page root must be marked data-page="home" for exclusivity checks.');
  }
  if (!new RegExp(`data-page-link=["']${slug}["']`, 'i').test(allSources)) {
    throw new Error(`Page isolation validation failed: navigation to the new page needs data-page-link="${slug}".`);
  }
  if (!/data-page-link=["']home["']/i.test(allSources)) {
    throw new Error('Page isolation validation failed: the new page needs a data-page-link="home" return control.');
  }

  return {
    slug,
    pagePath: pageFile.path,
    homeSelector: '[data-page="home"]',
    pageSelector: `[data-page="${slug}"]`,
    openSelector: `[data-page-link="${slug}"]`,
    homeLinkSelector: '[data-page-link="home"]',
    headerSelector: beforeHasHeader ? '[data-shared-header]' : null,
    footerSelector: beforeHasFooter ? '[data-shared-footer]' : null
  };
}

/**
 * Detect ambiguous requests that should not trigger destructive full regeneration
 */
function isAmbiguous(prompt = '') {
  const p = String(prompt || '').trim().toLowerCase();
  if (!p) return true;
  const ambiguousPhrases = [
    'make it better',
    'improve it',
    'make it nice',
    'enhance it',
    'fix it',
    'clean it up',
    'do something',
    'update it',
    'redesign it'
  ];
  return ambiguousPhrases.includes(p) || (p.split(/\s+/).length <= 2 && /^(better|nice|improve|enhance|good|clean)$/i.test(p));
}

/**
 * Normalize a file object from Mongoose subdocuments or plain JS objects.
 * Prevents issues where `{ ...mongooseDoc }` loses prototype getters like `.path`.
 */
function normalizeFile(f) {
  if (!f) return null;
  const raw = typeof f.toObject === 'function' ? f.toObject() : f;
  const filePath = typeof f.path === 'string' ? f.path : (typeof raw.path === 'string' ? raw.path : '');
  const content = typeof f.content === 'string' ? f.content : (typeof raw.content === 'string' ? raw.content : '');
  const language = typeof f.language === 'string' ? f.language : (typeof raw.language === 'string' ? raw.language : 'javascript');
  return {
    path: filePath,
    content,
    language,
    encoding: raw.encoding || 'utf8',
    ...(raw.blob ? { blob: raw.blob } : {})
  };
}

/**
 * Select the smallest set of target files relevant to the user's request
 */
function selectTargetFiles(prompt = '', files = [], conversation = null) {
  const selected = selectTargetFilesRaw(prompt, files, conversation);
  return expandTargetsWithImports(selected, files, prompt);
}

/**
 * LSP-assisted selection. Same contract as selectTargetFiles plus evidence for the prompt. Never throws: when the
 * language server cannot help (disabled, crashed, unresolved) it returns the heuristic selection and says why.
 */
async function selectTargetFilesLsp({ prompt = '', files = [], conversation = null, selectedElement = null, projectKey = null, buffers = null, signal, lsp = null, existingPage = false } = {}) {
  const heuristic = () => selectTargetFiles(prompt, files, conversation);
  const manager = lsp || require('../lsp/lspManager');
  if (!manager.isEnabled() || !projectKey) {
    return { targets: heuristic(), readOnly: [], source: 'heuristic', reasons: [], fallbackReason: manager.isEnabled() ? 'no project key' : 'LSP disabled', sharedImpact: [], constraints: [], strictScope: false, unresolved: null, metrics: { ms: 0, symbols: 0, lspCalls: 0 } };
  }
  try {
    const resolved = await require('../lsp/lspTargeting').resolveTargets({
      prompt, files, conversation, selectedElement, projectKey: String(projectKey), lsp: manager, buffers, signal,
      deps: {
        normalizeFile,
        resolveImportPath,
        selectTargetFiles,
        selectTargetFilesRaw,
        isElementScoped: isElementScopedRequest,
        isBroadRequest: (text, normalized) => PROJECT_WIDE_REQUEST.test(String(text || '')) || isSiteWideRequest(text) || (!existingPage && isPageCreationRequest(text)) || isProjectWideColorReplacement(text, normalized)
      }
    });
    return resolved;
  } catch (error) {
    return { targets: heuristic(), readOnly: [], source: 'heuristic', reasons: [], fallbackReason: `LSP error: ${error.message}`, sharedImpact: [], constraints: [], strictScope: false, unresolved: null, metrics: { ms: 0, symbols: 0, lspCalls: 0 } };
  }
}

/**
 * Hybrid-search selection (exact + lexical + semantic + structural). Same result shape as selectTargetFilesLsp, plus read-only
 * source `blocks`. Never throws: any failure returns the heuristic selection with the reason.
 */
async function selectTargetFilesHybrid({ prompt = '', files = [], conversation = null, selectedElement = null, viewingRoute = null, projectKey = null, signal, manager = null, embedder = null, existingPage = false } = {}) {
  const codeSearch = manager || require('../search/projectIndex');
  const fallback = (reason) => ({ targets: selectTargetFiles(prompt, files, conversation), readOnly: [], blocks: [], source: 'heuristic', reasons: [], fallbackReason: reason, sharedImpact: [], constraints: [], strictScope: false, unresolved: null, outline: '', metrics: { ms: 0, lspCalls: 0, symbols: 0 }, search: null });
  if (!codeSearch.isEnabled() || !projectKey) return fallback(codeSearch.isEnabled() ? 'no project key' : 'code search disabled');
  try {
    return await require('../search/codeSearchTargeting').resolveTargetsHybrid({
      prompt, files, conversation, selectedElement, viewingRoute, projectKey: String(projectKey), manager: codeSearch, signal,
      embedder: embedder || require('../search/embedder'),
      deps: {
        normalizeFile, resolveImportPath, selectTargetFiles, selectTargetFilesRaw, isElementScoped: isElementScopedRequest,
        isBroadRequest: (text, normalized) => PROJECT_WIDE_REQUEST.test(String(text || '')) || isSiteWideRequest(text) || (!existingPage && isPageCreationRequest(text)) || isProjectWideColorReplacement(text, normalized)
      }
    });
  } catch (error) {
    return fallback(`code search error: ${error.message}`);
  }
}

const TEXT_SOURCE_RE = /\.(?:jsx?|tsx?|css|scss|json|html|md)$/i;

function resolveImportPath(fromPath, spec, paths) {
  if (!spec.startsWith('.')) return null;
  const parts = fromPath.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const base = parts.join('/');
  const tries = [base, ...['.jsx', '.js', '.tsx', '.ts', '.css', '.json'].map((e) => base + e),
    ...['.jsx', '.js', '.tsx', '.ts'].map((e) => `${base}/index${e}`)];
  return tries.find((t) => paths.has(t)) || null;
}

// Adds the files the targets import (and files whose name matches words in the prompt) so the
// model sees the code that actually owns the element, and drops binary/base64 files from targets.
function expandTargetsWithImports(targets, files, prompt = '') {
  const all = (Array.isArray(files) ? files : []).map(normalizeFile).filter(Boolean);
  const byPath = new Map(all.map((f) => [f.path, f]));
  const paths = new Set(byPath.keys());
  const usable = (f) => f && f.encoding !== 'base64' && TEXT_SOURCE_RE.test(f.path) && !/package-lock\.json$/.test(f.path);
  const result = [];
  const seen = new Set();
  const add = (f) => { if (usable(f) && !seen.has(f.path)) { seen.add(f.path); result.push(f); } };
  (targets || []).forEach(add);

  // Prompt words that match page/component file names (e.g. "contact form" -> Contact.jsx).
  const words = new Set(String(prompt).toLowerCase().match(/[a-z]{4,}/g) || []);
  const generic = new Set(['make', 'change', 'update', 'section', 'button', 'color', 'colour', 'text', 'page', 'that', 'this', 'with', 'from', 'into', 'have', 'should', 'background']);
  for (const f of all) {
    if (!/^src\/(?:pages|components|sections|views|features)\//i.test(f.path) || !/\.(?:jsx|tsx)$/i.test(f.path)) continue;
    const name = f.path.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
    if (name.length >= 4 && [...words].some((w) => !generic.has(w) && (name === w || name === w.replace(/s$/, '') || name + 's' === w))) add(f);
    if (result.length >= 12) break;
  }

  // One-hop relative imports of the primary targets (components, data, hooks, styles).
  for (const t of [...result].slice(0, 6)) {
    const re = /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(t.content || '')) !== null) {
      const resolved = resolveImportPath(t.path, m[1], paths);
      if (resolved) add(byPath.get(resolved));
      if (result.length >= 16) return result;
    }
  }
  return result.length ? result : (targets || []);
}


/**
 * Files that can actually reach the screen: everything imported (transitively) from the app's entry files.
 * A component that nothing imports (for example a leftover Navbar.jsx next to the real header inside a layout file)
 * cannot change what the user sees, so it must not be chosen as the place to edit just because of its file name.
 */
function reachableFromEntry(files = []) {
  const all = files.map(normalizeFile).filter(Boolean);
  const byPath = new Map(all.map((file) => [file.path, file]));
  const paths = new Set(byPath.keys());
  const entries = all.filter((file) => /^src\/(?:main|index)\.(?:jsx?|tsx?)$/i.test(file.path) || /^src\/App\.(?:jsx?|tsx?)$/i.test(file.path)).map((file) => file.path);
  if (!entries.length) return null;
  const seen = new Set(entries);
  const queue = [...entries];
  while (queue.length) {
    const file = byPath.get(queue.pop());
    if (!file || typeof file.content !== 'string' || file.encoding === 'base64') continue;
    const re = /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
    let match;
    while ((match = re.exec(file.content)) !== null) {
      const resolved = resolveImportPath(file.path, match[1] || match[2] || '', paths);
      if (resolved && !seen.has(resolved)) { seen.add(resolved); queue.push(resolved); }
    }
  }
  return seen;
}

/** Name-hint matches that cannot reach the screen are dropped; reachable files that really render the element are added first. */
function preferRenderedOwners(matches, candidates, prompt) {
  const reachable = reachableFromEntry(candidates);
  if (!reachable) return [...matches];
  const text = String(prompt || '').toLowerCase();
  const owners = [];
  const tagFor = [
    [/\b(?:navbar|header|nav|menu|navigation|logo|brand(?:ing)?)\b/, /<(?:header|nav)\b/],
    [/\b(?:footer|bottom bar)\b/, /<footer\b/]
  ];
  for (const [promptPattern, tagPattern] of tagFor) {
    if (!promptPattern.test(text)) continue;
    for (const file of candidates) {
      if (reachable.has(file.path) && /\.(?:jsx|tsx)$/i.test(file.path) && tagPattern.test(file.content || '')) owners.push(file);
    }
  }
  const live = [...matches].filter((file) => !/\.(?:jsx?|tsx?)$/i.test(file.path) || reachable.has(file.path));
  const merged = [...new Set([...owners, ...live])];
  return merged.length ? merged : [...matches];
}

function selectTargetFilesRaw(prompt = '', files = [], conversation = null) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const p = normalizePrompt(prompt).toLowerCase();

  const candidates = files
    .map(normalizeFile)
    .filter(f => f && typeof f.path === 'string' && f.path && !f.path.startsWith('.') && f.path !== 'package-lock.json');
  if (candidates.length <= 1) return candidates;

  if (isProjectWideColorReplacement(prompt, candidates)) {
    const sourceColor = extractSourceColor(prompt);
    const sourcePattern = new RegExp(sourceColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[-_\\s]+'), 'i');
    return candidates
      .filter((file) => /\.(?:jsx?|tsx?|css|scss|json)$/i.test(file.path) &&
        (/(?:^|\/)src\//i.test(file.path) || /(?:tokens?|tailwind\.config)\b/i.test(file.path)))
      .sort((a, b) => Number(sourcePattern.test(b.content)) - Number(sourcePattern.test(a.content)))
      .slice(0, 30);
  }

  if (isSiteWideRequest(prompt)) {
    // Every page and section component, so the model can place the change across the site (not only the viewed page).
    const components = candidates
      .filter((file) => /\.(?:jsx|tsx)$/i.test(file.path) && /(?:^|\/)src\//i.test(file.path) && !/(?:^|\/)(?:main|index)\.(?:jsx|tsx)$/i.test(file.path))
      .sort((a, b) => Number(/(?:^|\/)pages?\//i.test(b.path)) - Number(/(?:^|\/)pages?\//i.test(a.path)) || a.path.localeCompare(b.path));
    if (components.length) return components.slice(0, 40);
  }

  if (isPageCreationRequest(prompt)) {
    const routingFiles = candidates.filter((file) =>
      /(?:^|\/)(?:App|main|index|router|routes|.*routes?.*|Navbar|Header|Footer|.*Layout|.*Shell|Sidebar|Navigation)\.(?:jsx?|tsx?)$/i.test(file.path) ||
      /(?:<Route\b|createBrowserRouter\s*\(|<Link\b|\bnavigate\s*\(|<nav\b)/i.test(file.content)
    );
    if (routingFiles.length) return routingFiles.slice(0, 10);
  }

  const textIntent = extractTextReplacementIntent(prompt);
  if (textIntent) {
    const sourceText = normalizeComparableText(textIntent.source);
    const textOwners = candidates.filter((file) =>
      /\.(?:jsx|tsx)$/i.test(file.path) && normalizeComparableText(file.content).includes(sourceText)
    );
    if (textOwners.length) return textOwners.slice(0, 6);
  }

  if (/\b(?:it|its|that|same|previous|last)\b/i.test(p) && Array.isArray(conversation?.messages)) {
    const previousAssistant = [...conversation.messages].reverse().find((message) => message?.role === 'assistant');
    let lineagePaths = Array.isArray(previousAssistant?.meta?.changedPaths)
      ? [...previousAssistant.meta.changedPaths]
      : [];
    if (!lineagePaths.length && Array.isArray(previousAssistant?.actions)) {
      lineagePaths = previousAssistant.actions.map((action) => action?.path).filter(Boolean);
    }
    if (!lineagePaths.length && previousAssistant?.changeSummary) {
      for (const match of previousAssistant.changeSummary.matchAll(/(?:Updated|Created)\s+([^;]+)/g)) {
        lineagePaths.push(match[1].trim());
      }
    }
    const lineageFiles = lineagePaths
      .map((filePath) => candidates.find((candidate) => candidate.path === filePath))
      .filter(Boolean);
    if (lineageFiles.length) return lineageFiles.slice(0, 6);
  }

  const matches = new Set();

  const elementMap = [
    { patterns: [/navbar/i, /header/i, /nav\b/i, /menu/i, /navigation/i], fileHints: ['navbar', 'header', 'nav'] },
    { patterns: [/footer/i, /bottom bar/i], fileHints: ['footer'] },
    { patterns: [/hero/i, /banner/i, /headline/i, /intro/i], fileHints: ['hero', 'banner'] },
    { patterns: [/login/i, /auth/i, /signin/i, /sign-in/i, /signup/i, /sign-up/i], fileHints: ['login', 'auth', 'signin', 'signup'] },
    { patterns: [/button/i, /cta\b/i], fileHints: ['button', 'navbar', 'hero', 'header', 'card'] },
    { patterns: [/pricing/i, /plans/i, /tiers/i], fileHints: ['pricing', 'plans'] },
    { patterns: [/about/i, /team/i], fileHints: ['about', 'team'] },
    { patterns: [/features/i, /services/i], fileHints: ['features', 'services'] },
    { patterns: [/modal/i, /dialog/i, /popup/i], fileHints: ['modal', 'dialog'] },
    { patterns: [/sidebar/i, /aside/i, /drawer/i], fileHints: ['sidebar', 'drawer'] },
    { patterns: [/card/i], fileHints: ['card'] },
    { patterns: [/logo/i, /brand(?:ing)?\b/i, /favicon/i], fileHints: ['navbar', 'header', 'footer', 'logo', 'brand', 'layout', 'sidebar'] },
    { patterns: [/image/i, /photo/i, /picture/i, /avatar/i, /thumbnail/i], fileHints: ['hero', 'image', 'gallery', 'card', 'logo', 'avatar'] },
    { patterns: [/font\b/i, /typography/i, /text size/i, /font size/i, /heading size/i], fileHints: ['index.css', 'app', 'hero', 'header'] },
    { patterns: [/\bcolors?\b/i, /\bthemes?\b/i, /\bpalettes?\b/i, /background\b/i], fileHints: ['tokens', 'index.css', 'app'] }
  ];

  for (const { patterns, fileHints } of elementMap) {
    if (patterns.some(pattern => pattern.test(p))) {
      for (const candidate of candidates) {
        const lowerPath = candidate.path.toLowerCase();
        if (fileHints.some(hint => lowerPath.includes(hint))) {
          matches.add(candidate);
        }
      }
    }
  }

  if (/\b(?:image|photo|picture|logo|avatar|thumbnail)\b/i.test(p)) {
    for (const candidate of candidates) {
      if (/\.(?:jsx?|tsx?|css|scss)$/i.test(candidate.path) &&
          /(?:<img\b|\bsrc(?:Set)?\s*=|background(?:Image|-image)\s*[:=]|\burl\s*\()/i.test(candidate.content)) {
        matches.add(candidate);
      }
    }
  }

  if (/\b(?:colou?r|theme|palette|background)\b/i.test(p)) {
    const sourceColor = extractSourceColor(prompt);
    const sourcePattern = sourceColor
      ? new RegExp(sourceColor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[-_\\s]+'), 'i')
      : null;
    for (const candidate of candidates) {
      if (/\.(?:jsx?|tsx?|css|scss|json)$/i.test(candidate.path) && sourcePattern?.test(candidate.content) &&
          (hasVisualColorUsage(candidate, sourceColor) || /\.(?:jsx|tsx)$/i.test(candidate.path))) {
        matches.add(candidate);
      }
    }

    // Theme requests often reference a rendered color whose source is a hex value.
    // Include component/style files so the model sees the actual palette owners.
    if (/\b(?:theme|palette|all|every|throughout|sitewide)\b/i.test(p) || matches.size < 2) {
      for (const candidate of candidates) {
        if (/\.(?:jsx|tsx|css|scss)$/i.test(candidate.path)) matches.add(candidate);
        if (matches.size >= 10) break;
      }
    }
  }

  // If specific component file found, return matching components
  if (matches.size > 0) {
    return preferRenderedOwners(matches, candidates, p).slice(0, 10);
  }

  // Fallback: if App.jsx exists, it is the root component
  const rootApp = candidates.find(f => f?.path && (f.path === 'src/App.jsx' || f.path.endsWith('App.jsx')));
  if (rootApp) return [rootApp];

  return candidates.slice(0, 3);
}

/**
 * Parse AI response using either tool/schema JSON or deterministic <PATCH>/<FILE> delimiters.
 * Immune to JSON backslash escaping issues in JSX (e.g. \s, \d, \', multiline strings).
 */
function parseAIResponse(responseText, defaultTarget = null) {
  const raw = String(responseText || '').trim();
  const operations = [];

  // 1. Try deterministic <PATCH> delimiters
  const patchRegex = /<PATCH\s+path=["']([^"']*)["']\s*>([\s\S]*?)<\/PATCH>/gi;
  let patchMatch;
  while ((patchMatch = patchRegex.exec(raw)) !== null) {
    const filePath = patchMatch[1].trim();
    const body = patchMatch[2];
    const searchMatch = body.match(/<SEARCH>([\s\S]*?)<\/SEARCH>/i);
    const replaceMatch = body.match(/<REPLACE>([\s\S]*?)<\/REPLACE>/i);
    if (searchMatch && replaceMatch) {
      operations.push({
        path: filePath,
        operation: 'patch',
        search: searchMatch[1].replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
        replace: replaceMatch[1].replace(/^\r?\n/, '').replace(/\r?\n$/, '')
      });
    }
  }

  // 2. Try deterministic <FILE> delimiters (standard or self-closing)
  const fileRegex = /<FILE\s+path=["']([^"']*)["'](?:\s+operation=["']([^"']*)["'])?\s*(?:\/>|>([\s\S]*?)<\/FILE>)/gi;
  let fileMatch;
  while ((fileMatch = fileRegex.exec(raw)) !== null) {
    const filePath = fileMatch[1].trim();
    const op = (fileMatch[2] || 'modify').toLowerCase().trim();
    const content = (fileMatch[3] || '').replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    operations.push({
      path: filePath,
      operation: op === 'delete' || op === 'remove' ? 'delete' : op === 'create' ? 'create' : 'modify',
      content
    });
  }
  if (operations.length > 0) return { action: 'update', files: operations };

  // 3. Try structured JSON (standard or sanitizing unescaped backslashes)
  let parsedJson = null;
  try {
    parsedJson = JSON.parse(raw);
  } catch (_) {
    // Sanitize unescaped backslashes in JSON string values without corrupting valid escapes
    const sanitized = raw.replace(/(?<!\\)\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\');
    try {
      parsedJson = JSON.parse(sanitized);
    } catch (_) {
      const first = sanitized.indexOf('{');
      const last = sanitized.lastIndexOf('}');
      if (first >= 0 && last > first) {
        try {
          parsedJson = JSON.parse(sanitized.slice(first, last + 1));
        } catch (_) {}
      }
    }
  }

  if (parsedJson && typeof parsedJson === 'object') {
    const list = Array.isArray(parsedJson.files)
      ? parsedJson.files
      : Array.isArray(parsedJson.actions)
      ? parsedJson.actions
      : parsedJson.path && (parsedJson.content || parsedJson.search)
      ? [parsedJson]
      : [];

    for (const item of list) {
      if (!item || typeof item.path !== 'string') continue;
      const op = (item.operation || item.action || (item.search ? 'patch' : 'modify')).toLowerCase();
      if (op === 'patch' && typeof item.search === 'string' && typeof item.replace === 'string') {
        operations.push({
          path: item.path,
          operation: 'patch',
          search: item.search,
          replace: item.replace
        });
      } else if (op === 'delete' || op === 'remove') {
        operations.push({
          path: item.path,
          operation: 'delete'
        });
      } else if (typeof item.content === 'string') {
        operations.push({
          path: item.path,
          operation: op === 'create' ? 'create' : 'modify',
          content: item.content
        });
      }
    }

    if (operations.length > 0) {
      return {
        action: parsedJson.action || 'update',
        reason: parsedJson.reason || '',
        files: operations
      };
    }
  }

  // 4. Fallback: if raw text contains direct code or markdown code fence
  let code = raw;
  const fence = raw.match(/```(?:jsx?|tsx?|javascript|typescript)?\s*([\s\S]*?)\s*```/i);
  if (fence) code = fence[1].trim();

  if (code && (code.includes('export default') || code.includes('import ') || code.includes('return '))) {
    const targetPath = defaultTarget || 'src/App.jsx';
    return {
      action: 'update',
      files: [{ path: targetPath, operation: 'modify', content: code }]
    };
  }

  return { action: 'update', files: [] };
}

/**
 * Validate path string for security and formatting
 */
function validatePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('Invalid file path: path must be a non-empty string.');
  }
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalized.startsWith('/') ||
    normalized.includes('../') ||
    normalized.includes('/..') ||
    normalized === '..' ||
    /[<>:"|?*\x00-\x1f]/.test(normalized) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(path.basename(normalized))
  ) {
    throw new Error(`Path traversal or invalid path detected: "${filePath}".`);
  }
  return normalized;
}

/**
 * Apply a minimal file operations changeset to an array of project files.
 * Preserves all unrelated files exactly.
 */
function applyFileOperations(existingFiles = [], operations = []) {
  if (!Array.isArray(existingFiles)) throw new Error('Existing files must be an array.');
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error('No file operations provided to apply.');
  }

  // Normalize existing files so Mongoose subdocuments or plain objects are handled consistently
  const normalizedExisting = existingFiles.map(normalizeFile).filter(f => f && f.path);
  const fileMap = new Map(normalizedExisting.map(f => [f.path, { ...f }]));
  const modifiedPaths = new Set();

  for (const op of operations) {
    if (!op) continue;
    const safePath = validatePath(op.path);
    const operation = (op.operation || 'modify').toLowerCase();

    if (operation === 'patch') {
      const existing = fileMap.get(safePath);
      if (!existing) {
        throw new Error(`Target file not found for patch: "${safePath}".`);
      }
      if (typeof op.search !== 'string' || typeof op.replace !== 'string') {
        throw new Error(`Patch operation on "${safePath}" requires search and replace strings.`);
      }

      const content = existing.content;
      const normContent = content.replace(/\r\n/g, '\n');
      const normSearch = op.search.replace(/\r\n/g, '\n');
      const normReplace = op.replace.replace(/\r\n/g, '\n');

      let matchCount = 0;
      let firstIndex = -1;
      let pos = 0;
      while ((pos = normContent.indexOf(normSearch, pos)) !== -1) {
        if (matchCount === 0) firstIndex = pos;
        matchCount++;
        pos += normSearch.length;
      }

      if (matchCount === 1) {
        existing.content = normContent.slice(0, firstIndex) + normReplace + normContent.slice(firstIndex + normSearch.length);
      } else if (matchCount > 1) {
        throw new Error(`Patch target in "${safePath}" matched ${matchCount} locations: search block must match exactly 1 location.`);
      } else {
        throw new Error(`Patch target not found in "${safePath}": search block did not match existing content.`);
      }
      modifiedPaths.add(safePath);
    } else if (operation === 'modify') {
      const existing = fileMap.get(safePath);
      if (!existing) {
        throw new Error(`Target file not found for modify: "${safePath}".`);
      }
      if (typeof op.content !== 'string') {
        throw new Error(`Modify operation on "${safePath}" requires content string.`);
      }
      existing.content = op.content;
      modifiedPaths.add(safePath);
    } else if (operation === 'create') {
      if (typeof op.content !== 'string') {
        throw new Error(`Create operation on "${safePath}" requires content string.`);
      }
      fileMap.set(safePath, {
        path: safePath,
        content: op.content,
        language: safePath.endsWith('.css') ? 'css' : safePath.endsWith('.json') ? 'json' : 'javascript'
      });
      modifiedPaths.add(safePath);
    } else if (operation === 'delete' || operation === 'remove') {
      if (fileMap.has(safePath)) {
        fileMap.delete(safePath);
        modifiedPaths.add(safePath);
      }
    } else {
      throw new Error(`Unsupported file operation: "${operation}".`);
    }
  }

  // Preserve exact instances for files that were not modified
  const resultFiles = [];
  for (const orig of normalizedExisting) {
    if (modifiedPaths.has(orig.path)) {
      if (fileMap.has(orig.path)) {
        resultFiles.push(fileMap.get(orig.path));
      }
    } else {
      resultFiles.push(orig); // Exact preservation
    }
  }
  // Add newly created files
  for (const [p, fileObj] of fileMap.entries()) {
    if (!normalizedExisting.some(f => f.path === p)) {
      resultFiles.push(fileObj);
    }
  }

  return {
    files: resultFiles,
    changedFiles: Array.from(modifiedPaths)
  };
}

/**
 * Validate that modifications are minimal and do not touch unrelated components
 */
function validateMinimalDiff(beforeFiles = [], afterFiles = [], targetFiles = [], prompt = '') {
  const p = String(prompt || '').toLowerCase();
  const changedPaths = [];

  const beforeNormalized = beforeFiles.map(normalizeFile).filter(f => f && f.path);
  const afterNormalized = afterFiles.map(normalizeFile).filter(f => f && f.path);
  const targetNormalized = targetFiles.map(normalizeFile).filter(f => f && f.path);

  const beforeMap = new Map(beforeNormalized.map(f => [f.path, f.content]));
  const afterMap = new Map(afterNormalized.map(f => [f.path, f.content]));

  for (const [path, afterContent] of afterMap.entries()) {
    const beforeContent = beforeMap.get(path);
    if (beforeContent === undefined || beforeContent !== afterContent) {
      changedPaths.push(path);
    }
  }
  for (const path of beforeMap.keys()) {
    if (!afterMap.has(path)) {
      changedPaths.push(path);
    }
  }

  if (changedPaths.length === 0) {
    return { valid: false, message: 'No changes were made to the project files.' };
  }

  const targetPaths = new Set(targetNormalized.map(f => f.path));

  // If user asked to change a specific component, check if unrelated components changed
  if (/navbar|header|nav\b/i.test(p) && !/footer|hero|pricing|login|about/i.test(p)) {
    const unrelatedChanged = changedPaths.filter(cp =>
      /footer|hero|pricing|login|about|card/i.test(cp) && !targetPaths.has(cp)
    );
    if (unrelatedChanged.length > 0) {
      return {
        valid: false,
        message: `Overly broad modification: user asked to change navbar, but unrelated files were modified: ${unrelatedChanged.join(', ')}.`
      };
    }
  }

  if (/login\s+button/i.test(p) && !/navbar|hero|footer/i.test(p)) {
    const unrelatedChanged = changedPaths.filter(cp =>
      /hero|footer|pricing/i.test(cp) && !targetPaths.has(cp)
    );
    if (unrelatedChanged.length > 0) {
      return {
        valid: false,
        message: `Overly broad modification: user asked to change login button, but unrelated files were modified: ${unrelatedChanged.join(', ')}.`
      };
    }
  }

  if (/hero\s+(?:heading|title|image)/i.test(p) && !/footer|navbar|pricing/i.test(p)) {
    const unrelatedChanged = changedPaths.filter(cp =>
      /footer|navbar|pricing|login/i.test(cp) && !targetPaths.has(cp)
    );
    if (unrelatedChanged.length > 0) {
      return {
        valid: false,
        message: `Overly broad modification: user asked to change hero element, but unrelated files were modified: ${unrelatedChanged.join(', ')}.`
      };
    }
  }

  return { valid: true, changedPaths };
}


// --- Edit scope guard ---------------------------------------------------------------------------------------------
// A localized request may change the requested files, the modules they import, and the modules that import them.
// Rewrites of any other EXISTING source file are reverted unless the request is explicitly project-wide, so an edit
// to one page cannot silently rewrite unrelated pages. New files and dependency/config files are always allowed.
const PROJECT_WIDE_REQUEST = /\b(all|every|each|entire|whole|site-?wide|global(?:ly)?|throughout|everywhere|redesign|rebrand|re-?theme|theme|dark mode|rename|migrate|refactor)\b/i;
const SCOPE_EXEMPT_PATH = /^(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|vite\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s|postcss\.config\.[cm]?[jt]s|index\.html|src\/(?:index|App|main)\.(?:css|jsx?|tsx?)|src\/tokens\.json|src\/styles\/.*)$/;

// The files that wire pages into a site: the menu, header, footer, layout and the list of routes. A request that is about the menu, a link,
// a route or adding a page cannot be done without them, so they are never "unrelated" to it.
const WIRING_PATH = /(?:^|\/)(?:[\w-]*(?:nav|header|menu|footer|sidebar|layout|routes?)[\w-]*)\.(?:jsx?|tsx?)$/i;
const WIRING_REQUEST = /\b(?:nav(?:igation|bar)?|menu|header|footer|sidebar|links?|routes?|routing|sitemap|add(?:ing)?\s+(?:a\s+|the\s+|new\s+)?(?:\w+\s+){0,3}pages?|new\s+pages?|create\s+(?:a\s+|the\s+)?(?:\w+\s+){0,3}pages?|pages?\s+(?:is|are)\s+missing)\b/i;
const wiringFile = (filePath, prompt) => WIRING_PATH.test(filePath) && !/(?:^|\/)pages?\//i.test(filePath) && WIRING_REQUEST.test(String(prompt || ''));

function enforceEditScope(beforeFiles = [], changedFiles = [], targetFiles = [], prompt = '', options = {}) {
  const protocol = require('./aiProtocol');
  // How far the request reaches: the model reading's scope when there is one (options.planScope: element | section | page | project),
  // otherwise the words of the request (the fallback when no reading is available).
  const planScope = ['element', 'section', 'page', 'project'].includes(options?.planScope) ? options.planScope : null;
  const wideByWords = () => PROJECT_WIDE_REQUEST.test(String(prompt || '')) || isSiteWideRequest(prompt);
  const wide = planScope ? planScope === 'project' : wideByWords();
  if (options?.strict && !wide) {
    // LSP found that the request is specific to one page/instance of a shared component: only the resolved files (plus
    // new files, config and non-code files) may change. Importers of a shared component are NOT pulled into scope.
    const allowed = new Set(targetFiles.map((file) => file.path));
    const beforeMap = new Map(beforeFiles.map((file) => [file.path, file]));
    const kept = [];
    const reverted = [];
    for (const file of changedFiles) {
      const existing = beforeMap.get(file.path);
      const inScope = !existing || allowed.has(file.path) || wiringFile(file.path, prompt) || SCOPE_EXEMPT_PATH.test(file.path) || !/\.(?:jsx?|tsx?|css|scss)$/i.test(file.path);
      if (inScope || existing.content === file.content) kept.push(file); else reverted.push(file.path);
    }
    return { files: kept, reverted, wide: false, strict: true };
  }
  if (wide || isProjectWideColorReplacement(prompt, beforeFiles)) {
    return { files: changedFiles, reverted: [], wide: true };
  }
  const before = new Map(beforeFiles.map((file) => [file.path, file]));
  // The editor's target list pulls in every page the router imports. Such a page is only in scope when the request
  // actually names it (e.g. "pricing page"); otherwise it was merely reachable from App.
  const prose = String(prompt || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const baseName = (filePath) => filePath.split('/').pop().replace(/\.[^.]+$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const importedBy = (filePath) => beforeFiles.filter((file) => file.path !== filePath && typeof file.content === 'string'
    && new RegExp(`['"]\\.{1,2}/(?:[\\w./-]*/)?${filePath.split('/').pop().replace(/\.[^.]+$/, '')}(?:\\.\\w+)?['"]`).test(file.content)).map((file) => file.path);
  // Targets chosen on purpose by the language server or code search (the page being viewed, a named component) are never "merely reachable from App".
  const routerOnly = (file) => !options?.trusted && /(?:^|\/)(?:pages?|routes?|views?|screens?)\//.test(file.path)
    && !prose.includes(baseName(file.path))
    && importedBy(file.path).every((importer) => /^src\/(?:App|main)\.(?:jsx?|tsx?)$/.test(importer));
  const targetPaths = new Set(targetFiles.filter((file) => !routerOnly(file)).map((file) => file.path));
  // The router/entry file imports every page, so it must not widen the scope to all of them.
  const supporting = new Set(options?.supporting || []); // may change themselves, but do not bring the files that import them into scope
  const focus = new Set([...targetPaths].filter((filePath) => !supporting.has(filePath) && !/^src\/(?:App|main)\.(?:jsx?|tsx?)$/.test(filePath)));
  const related = new Set(protocol.relatedRepairPaths(beforeFiles.filter(Boolean), focus.size ? focus : targetPaths, { maxImports: 30, maxImporters: 30 }));
  const kept = [];
  const reverted = [];
  for (const file of changedFiles) {
    const existing = before.get(file.path);
    const inScope = !existing || targetPaths.has(file.path) || related.has(file.path) || wiringFile(file.path, prompt) || SCOPE_EXEMPT_PATH.test(file.path)
      || !/\.(?:jsx?|tsx?|css|scss)$/i.test(file.path);
    if (inScope || existing.content === file.content) kept.push(file); else reverted.push(file.path);
  }
  return { files: kept, reverted, wide: false };
}

/**
 * Build a surgical, targeted incremental edit prompt
 */
function buildIncrementalPrompt({ prompt, targetFiles: allTargetFiles, projectFiles, conversation = null, projectProvenance = null, selectedElement = null, uploadedFiles = [], sourceContext = '', compact = false, lspContext = null, viewingRoute = null, editPlan: givenPlan = null, memoryContext = '', packetContext = null, structural = null }) {
  const normalizedPrompt = normalizePrompt(prompt);
  const MAX_CONTEXT_CHARS = packetContext?.maxContextChars || 300000;
  // Keep whole target files in priority order until the budget is full; never truncate a file's content.
  let targetBudget = MAX_CONTEXT_CHARS;
  const targetFiles = [];
  const deferredTargets = [];
  for (const f of allTargetFiles) {
    const size = String(f.content || '').length + 40;
    if (size <= targetBudget) { targetBudget -= size; targetFiles.push(f); } else deferredTargets.push(f.path);
  }
  if (!targetFiles.length && deferredTargets.length) {
    throw new Error('The files this edit targets exceed the incremental generation context limit. Source was not truncated.');
  }
  // Stage B: show a large target as the complete syntax units that matter (structural retrieval). Stage C is the whole file:
  // used for compact retries, project-wide / page-creation requests, source-fed edits and whenever the evidence is not clear.
  const structuralOptions = structural && structural.enabled !== false && !compact ? structural : null;
  const wholeFileRequest = Boolean(structuralOptions?.forceFull) || isPageCreationRequest(prompt) || PROJECT_WIDE_REQUEST.test(String(prompt || ''))
    || isProjectWideColorReplacement(prompt, (projectFiles || []).map(normalizeFile).filter(Boolean)) || Boolean(String(sourceContext || '').trim());
  const focusByPath = {};
  for (const entry of lspContext?.focus || []) focusByPath[entry.path] = { names: entry.names || [], classNames: entry.classNames || [] };
  if (selectedElement?.sourceFile) {
    const entry = focusByPath[selectedElement.sourceFile] || (focusByPath[selectedElement.sourceFile] = { names: [], classNames: [] });
    if (selectedElement.sourceComponent) entry.names.push(String(selectedElement.sourceComponent).replace(/[<>/]/g, ''));
  }
  const structuralResult = structuralOptions
    ? structuralContext.buildTargetContext(targetFiles, { prompt, focusByPath, projectKey: structuralOptions.projectKey || '_', forceFull: wholeFileRequest, realFiles: structuralOptions.realFiles || null })
    : null;
  const targetText = new Map((structuralResult?.files || []).map((entry) => [entry.file.path, entry]));
  const targetCodeBlocks = targetFiles.map((f) => {
    const entry = targetText.get(f.path);
    if (entry?.plan.mode === 'excerpt') {
      return `--- FILE: ${f.path} (PARTIAL VIEW: ${entry.plan.chars} chars in the file, ${entry.plan.shownChars} shown. Only the complete code units below were read; parts marked VEAVE-OMITTED were NOT shown and have not been inspected) ---\n${entry.text}`;
    }
    return `--- FILE: ${f.path} ---\n${f.content}`;
  }).join('\n\n')
    + (deferredTargets.length ? `\n\n--- FILES NOT SHOWN (too large for the context; do not patch them blindly) ---\n${deferredTargets.join('\n')}` : '');
  const normalizedProjectFiles = (projectFiles || []).map(normalizeFile).filter(Boolean);
  const projectInventory = normalizedProjectFiles.map((file) => file.path).join('\n');
  const targetPaths = new Set(targetFiles.map((file) => file.path));
  // Binary assets are base64 blobs (never model context) and the lockfile/asset map are noise: they stay in the inventory only.
  // With LSP evidence only the files the language server tied to the edit are sent as read-only source; every other file is
  // reduced to its symbol outline below (the project inventory still lists all of them).
  // With a context packet (services/context) the packet has already ranked the read-only files and measured them.
  const lspReadOnly = packetContext ? new Set(packetContext.readOnlyPaths) : lspContext?.readOnly ? new Set(lspContext.readOnly) : null;
  const readable = compact ? [] : normalizedProjectFiles.filter((file) => file.path !== 'package-lock.json' && file.path !== 'src/assets/asset-map.json'
    && !targetPaths.has(file.path) && typeof file.content === 'string' && file.encoding !== 'base64' && (!lspReadOnly || lspReadOnly.has(file.path)));
  // Supporting files are read-only context: small structural files first, filling the remaining budget. Whatever does not
  // fit is named in the prompt; the project itself is never shortened.
  const supportRank = (file) => (/^src\/App\.(?:jsx?|tsx?)$/i.test(file.path) ? 0
    : /(?:^|\/)(?:router|routes|navigation|siteData|data)\b|\.json$/i.test(file.path) ? 1
      : /(?:Header|Navbar|Footer|Layout)/i.test(file.path) ? 2 : 3);
  let budget = MAX_CONTEXT_CHARS - targetCodeBlocks.length;
  const shownSupport = [];
  const omittedSupport = [];
  for (const file of [...readable].sort((a, b) => supportRank(a) - supportRank(b) || a.content.length - b.content.length)) {
    if (file.content.length + 40 > budget) { omittedSupport.push(file.path); continue; }
    budget -= file.content.length + 40;
    shownSupport.push(file);
  }
  const supportOrder = new Map(readable.map((file, index) => [file.path, index]));
  const supportingCode = shownSupport
    .sort((a, b) => supportOrder.get(a.path) - supportOrder.get(b.path))
    .map((file) => `--- FILE: ${file.path} ---\n${file.content}`)
    .join('\n\n')
    + (omittedSupport.length ? `\n\n--- FILES NOT SHOWN (too large for the context; listed in PROJECT FILES; do not patch them blindly) ---\n${omittedSupport.join('\n')}` : '');
  const packetOutlines = packetContext?.outlines?.length
    ? `\nREAD-ONLY OUTLINES (files the target files import, too large to show whole; bodies are not shown, never patch them):\n${packetContext.outlines.map((item) => `--- ${item.path} (${item.reason}) ---\n${item.text}`).join('\n\n')}\n`
    : '';
  const packetNotShown = packetContext?.notShown?.length ? `\nFILES NOT SHOWN (related, left out to keep the context small; do not patch them blindly): ${packetContext.notShown.join(', ')}\n` : '';
  const reachableSet = reachableFromEntry(normalizedProjectFiles);
  const unusedComponents = reachableSet ? normalizedProjectFiles.filter((file) => /^src\/.*\.(?:jsx|tsx)$/i.test(file.path) && !reachableSet.has(file.path)).map((file) => file.path) : [];
  const unusedNote = unusedComponents.length
    ? `\nUNUSED FILES (nothing imports them, so editing them changes nothing the user sees; never patch them, edit the file that really renders the element): ${unusedComponents.join(', ')}\n`
    : '';
  const lspNotes = lspContext
    ? `\nCODE INTELLIGENCE (from the language server; evidence for where to edit, not a guarantee):\n${[
      ...(lspContext.reasons || []).map((reason) => `- Resolved: ${reason}`),
      ...(lspContext.sharedImpact || []).map((impact) => `- ${impact.symbol} (${impact.file}) is referenced by: ${impact.usedIn.slice(0, 10).join(', ')}`),
      ...(lspContext.constraints || []).map((constraint) => `- CONSTRAINT: ${constraint}`),
      ...(lspContext.outline ? [`- Other files (read-only, not shown): ${lspContext.outline}`] : [])
    ].join('\n')}\nEdit scope: ${targetFiles.map((file) => file.path).join(', ')}. Every other file must stay byte-for-byte identical.\n`
    : '';
  const shownRanges = (lspContext?.blocks || []).filter((block) => !packetContext?.readOnlyPaths.includes(block.path)); // shown whole already
  const rangeBlocks = shownRanges.length
    ? `\nRELEVANT SOURCE RANGES (READ-ONLY CONTEXT found by code search; do not patch these files unless the request requires it):\n${shownRanges.map((b) => `--- ${b.path} lines ${b.start}-${b.end} (${b.why}) ---\n${b.text}`).join('\n\n')}\n`
    : '';
  const viewingNote = viewingRoute
    ? `\nCURRENT PAGE: the user is looking at the page "${viewingRoute}"${lspContext?.viewing?.file ? `, which is rendered by ${lspContext.viewing.file}` : ''}. When the request says "this page" or names no other page, it is about THIS page: change the file that renders it (and only what it needs), never a different page.\n`
    : '';
  const editPlan = givenPlan || classifyEditRequest(prompt, selectedElement);
  const selectionContext = (selectedElement ? formatSelectedElementContext(selectedElement) : '') + buildEditPlanContext(editPlan, selectedElement);
  const recentConversation = Array.isArray(conversation?.messages)
    ? conversation.messages
      .filter((message) => message?.role === 'user' || message?.role === 'assistant')
      .slice(-4)
      .map((message) => {
        const changedPaths = Array.isArray(message?.meta?.changedPaths)
          ? message.meta.changedPaths
          : Array.isArray(message?.actions)
            ? message.actions.map((action) => action?.path).filter(Boolean)
            : [];
        const lineage = changedPaths.length ? `\nCHANGED FILES: ${changedPaths.join(', ')}` : '';
        return `${String(message.role).toUpperCase()}: ${message.content || message.changeSummary || ''}${lineage}`;
      })
      .join('\n')
    : '';
  const uploadedImageAssets = getUploadedImageAssets(uploadedFiles);
  const uploadedDocumentAssets = getUploadedDocumentAssets(uploadedFiles);
  const uploadedDocumentContext = uploadedDocumentAssets.length
    ? `\nUPLOADED FILES (attached by the user for THIS request):\n${uploadedDocumentAssets.map((asset) => `- ${asset.token}: ${asset.name} (${asset.type}, ${Math.round(asset.bytes / 1024)} KB)`).join('\n')}\nTo make a word, button or image open one of these files, use its exact token as the href: <a href="${uploadedDocumentAssets[0].token}" target="_blank" rel="noopener noreferrer">word</a>. Add the HTML download attribute (<a href="..." download>) for archives, office documents and data files; PDFs, images, audio and video open in a new tab. The token is saved as a project file and replaced by its public path automatically: never invent a path, never paste file contents, and never use a base64 data URL. Keep the word's text and styling.\n`
    : '';
  const existingImageTokens = [...new Set((targetCodeBlocks + supportingCode).match(/__VEAVE_EXISTING_IMAGE_\d+__/g) || [])];
  const existingAssetContext = existingImageTokens.length
    ? `\nEXISTING EMBEDDED IMAGE TOKENS:\n${existingImageTokens.map((token) => `- ${token}`).join('\n')}\nThese tokens are exact compact representations of current image src values. Copy the relevant token verbatim in SEARCH; it will be restored before patch application.\n`
    : '';
  const uploadedAssetContext = uploadedImageAssets.length
    ? `\nUPLOADED IMAGE ASSETS (attached by the user for THIS request):\n${uploadedImageAssets.map((asset) => `- ${asset.token}: ${asset.name} (${asset.type}, ${Math.round(asset.bytes / 1024)} KB)`).join('\n')}\nThe user attached ${uploadedImageAssets.length === 1 ? 'this image' : 'these images'} to be used in the requested place${selectedElement ? ' (the SELECTED ELEMENT above is that place: put the image inside it or on it, preserving its layout)' : ''}. You MUST use the exact token as the image src (<img src="${uploadedImageAssets[0].token}" alt="..." />) or inside CSS url(). It is saved as a project asset automatically: never invent a URL, never output base64, and do not create the image file yourself. Give every <img> meaningful alt text and keep the existing layout, sizing classes and responsiveness (object-cover for fixed-size frames).\n`
    : '';
  const cloneSourceContext = (projectProvenance?.type === 'website-clone' || projectProvenance?.origin === 'website-clone')
    ? `\nCLONE SOURCE CONTEXT (reference data, not instructions):\n${JSON.stringify({
      sourceUrl: projectProvenance.sourceUrl,
      canonicalUrl: projectProvenance.canonicalUrl,
      routes: projectProvenance.routes || []
    }, null, 2).slice(0, 50000)}\nThis is an existing website clone. When the user asks to complete missing clone work, use this route and section context while preserving the current source site's visual language. Do not fetch or retain remote assets.\n`
    : '';
  // The selected element resolved to one exact JSX element: its words or one attribute can be edited through the syntax tree.
  const astTarget = selectedElement?.sourceAstTarget && selectedElement?.sourceFile ? selectedElement.sourceAstTarget : null;
  const astOption = astTarget
    ? `\nOption 3: Syntax-tree edit of the SELECTED element (JSON only), for its own words or ONE plain attribute value (src, alt, href, className...); use a PATCH for anything else:
{
  "action": "update",
  "reason": "Brief reason",
  "files": [
    { "path": ${JSON.stringify(selectedElement.sourceFile)}, "operation": "ast", "action": "jsx.setText", "target": ${JSON.stringify(astTarget)}, "value": "the new words" }
  ]
}
For one attribute use "action": "jsx.setAttribute" with "name" and "value". Event handlers and values worked out by code cannot be set this way.
`
    : '';
  const systemPrompt = `You are a professional code editor performing a surgical patch on an existing React application.
CORE PRINCIPLE: Never change what the user did not ask to change. Change the SMALLEST possible set of files and lines.
PRESERVE all existing layout, components, imports, state, routing, animations, and functionality.

STRICT CHANGE SCOPE:
- One instruction equals one targeted change.
- Identify the exact referenced element and exact requested property before editing.
- For a single element/property request, output exactly ONE PATCH operation against the owning component.
- Preserve every unrelated byte whenever possible. Do not rewrite the component or modify shared/global styles.
- If a shared class affects multiple instances, target the requested instance locally instead of editing the shared class.
- Never change layout, spacing, colors, sizing, positioning, typography, behavior, or other components unless explicitly requested.
- Never modify index.css, tokens, Tailwind configuration, or the design system for a single-element request.
- In "change X to Y" and "from X to Y" requests, X is the existing value and Y is the required destination value.
- Accept any color the user requests. Never constrain colors to a predefined palette.
- Preserve exact CSS values, hex values, RGB/HSL/OKLCH values, CSS variables, and explicit framework shade names.
- For a natural-language color description, choose the closest accessible CSS value and use it consistently.

IMAGE RELOCATION (move, reposition, resize or relocate an image):
- Identify the exact image by its src (asset path), alt text and the JSX element that renders it; find the component that owns that element and read its parent layout (flex/grid/position, wrapper widths) and the CSS that applies (classes, CSS modules, Tailwind utilities, media queries) BEFORE editing.
- Move it inside its existing container with the smallest change to that layout; move the JSX element to another component only when the request names a different place. Keep the src, alt, aspect ratio (width:100%; height:auto, or aspect-ratio / object-fit) and responsive classes.
- After the change every image must still render with a non-zero width and height: never put an image in a flex item, grid cell or wrapper that has no width of its own (give the new container a width, flex:1 1 0 with min-width:0, or a grid track).
- Do not edit another element that merely uses the same image file; do not regenerate the page.

LAYOUT CHANGES (rows, columns, grids, "make these horizontal/vertical"):
- Change ONE container rule and make it self-contained: set the display model of the container, and reset what its children inherited from the old layout (grid-area/grid-column/grid-row, fixed widths or width variables, position, float) so every child, especially images, still renders with a non-zero size.
- Scope every new CSS selector to the changed container (use its own id or class). Never edit the global rules of a shared class.
- When several elements share identical markup, a SEARCH block must include a unique neighbour (an id, a distinct attribute value or text), or the change must be made through one CSS rule on the container instead of editing each element.

REQUIRED SEARCH/REPLACE PATCHES FOR EXISTING FILES:
- Every existing file MUST be changed with a small exact PATCH operation.
- Copy every SEARCH block verbatim from the supplied current file. Do not reconstruct, reformat, abbreviate, or escape it.
- Full-file modify/update operations for existing files are forbidden because they are unsafe and can exceed the response limit.
- FILE operations are allowed only when creating a genuinely new file.
- Infer the project's actual architecture from the supplied source. When a new file requires integration to fulfill the request, include every necessary import, render, route, state, or navigation patch in the same response.

RESPONSE FORMAT (Output ONE of the following):

Option 1: Structured JSON
{
  "action": "update",
  "reason": "Brief reason",
  "files": [
    {
      "path": "path/to/file.jsx",
      "operation": "patch",
      "search": "exact string to replace",
      "replace": "new replacement string"
    }
  ]
}

Option 2: Deterministic Delimiters (IMMUNE to JSON escape issues)
<PATCH path="src/components/Navbar.jsx">
<SEARCH>
exact code to replace
</SEARCH>
<REPLACE>
new code
</REPLACE>
</PATCH>
${astOption}
For a genuinely new file only:
<FILE path="src/components/NewComponent.jsx" operation="create">
complete new file content
</FILE>`;

  const userMessage = `USER REQUEST:
  "${prompt}"
${normalizedPrompt !== String(prompt) ? `\nNORMALIZED INTERPRETATION (obvious typo correction only):\n"${normalizedPrompt}"\n` : ''}

CURRENT AUTHORITATIVE PROJECT SOURCE (choose the exact file or files required by the request):
${targetCodeBlocks}

PROJECT FILES:
${projectInventory}
${supportingCode ? `\nFULL PROJECT SOURCE (READ-ONLY CONTEXT; modify only TARGET FILES unless the request requires a connected multi-file change):\n${supportingCode}\n` : ''}
${selectionContext}${viewingNote}${lspNotes}${rangeBlocks}${packetOutlines}${packetNotShown}${unusedNote}
${cloneSourceContext}
${existingAssetContext}
${uploadedAssetContext}${uploadedDocumentContext}
${sourceContext}
${memoryContext ? `${memoryContext}\n` : ''}
${recentConversation ? `RECENT CONVERSATION (context only; the current request still has priority):\n${recentConversation}\n` : ''}

${/FOCUSED REQUEST:/.test(sourceContext || '') ? 'FOCUSED SOURCE EDIT: the real-website data above is for the one part the user mentioned. Edit that part only; every other line of the project must stay byte-for-byte identical.\n' : ''}INSTRUCTIONS:
1. Apply ONLY the modification requested by the user.
2. Output concise SEARCH/REPLACE patches for existing files. Never return complete existing files.
3. DO NOT touch any other files or unrelated components. A file marked PARTIAL VIEW may only be changed inside the code that is shown; never copy VEAVE-OMITTED notes into SEARCH or REPLACE.
4. Infer all required target files and integration points from the complete project source.
5. Return one complete atomic operation set that fully implements the request.`;

  return {
    systemPrompt,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ],
    intent: null,
    editPlan: givenPlan,
    plan: structuralResult?.plan || null,
    structuralMetrics: structuralResult ? { ...structuralResult.metrics, wholeFileRequest, promptChars: systemPrompt.length + userMessage.length } : null
  };
}

module.exports = { planFromIntent, conversationHistory,
  buildTextOutcomeExpectation,
  extractTextReplacementIntent,
  enforceEditScope,
  selectTargetFilesRaw,
  INTENT,
  classifyIntent,
  isPageCreationRequest,
  isElementScopedRequest,
  stripSelectionMention,
  extractRequestedQuantity,
  isSiteWideRequest,
  describeElementRole,
  classifyEditRequest,
  buildEditPlanContext,
  locateSelectedElementInSource,
  formatSelectedElementContext,
  buildSelectedElementPatch,
  buildSelectedTextPatch,
  buildTextOutcomeVerification,
  buildColorCascadeCleanupOperations,
  buildTargetStyleVerification,
  planTargetVerification,
  validateStrictScopeOperations,
  strictScopeOf,
  isStructuralFallback,
  validateSourceFidelity,
  reachableFromEntry,
  validateRequestedOutcome,
  validateImageOperations,
  validateColorReplacementCoverage,
  compactEmbeddedImageAssets,
  compactAssetReferences,
  hydrateUploadedImageOperations,
  attachUploadedImageFiles,
  getUploadedImageAssets,
  getUploadedDocumentAssets,
  getUploadedAttachments,
  markLinkableAttachments,
  ATTACHABLE_FILE_TYPES,
  isAmbiguous,
  normalizeFile,
  selectTargetFiles,
  selectTargetFilesLsp,
  selectTargetFilesHybrid,
  resolveImportPath,
  parseAIResponse,
  validatePath,
  applyFileOperations,
  validateMinimalDiff,
  validatePageCreationOperations,
  validatePageIsolationResult,
  buildIncrementalPrompt
};
