/**
 * What the owner's request REQUIRES, written down before anything runs, so the end of the job can be judged against it.
 *
 * Three kinds, kept apart on purpose:
 *   explicit  - the owner said it ("find all university heads from <page>", "add a photo of ...")
 *   implied   - the request cannot be called done without it (people are listed: each one needs their portrait when the section shows
 *               portraits; a page is named as the source: the content must come from it)
 *   optional  - an enhancement that never blocks completion
 *
 * Pure and deterministic: no model call, so the same request always gives the same requirements and the result is testable.
 */
const { asksTextOnly } = require('../ai/intentUnderstandingService');

const PEOPLE_WORDS = '(?:heads?|leaders?|leadership|team|members?|faculty|staff|people|persons?|directors?|deans?|principals?|chancellors?|professors?|officers?|management|board|trustees?|advisors?|advisers?|doctors?|founders?|executives?|names?)';
const FIND_VERBS = '(?:find|list|add|get|fetch|collect|gather|include|show|replace|update|change|put|use|research|search|look\\s+up)';
const PEOPLE_REQUEST = new RegExp(`\\b${FIND_VERBS}\\b[^.\\n]{0,60}\\b(?:all\\s+|every\\s+|each\\s+|the\\s+)?(?:\\w+\\s+){0,3}${PEOPLE_WORDS}\\b`, 'i');
const PICTURE_WORDS = /\b(?:photos?|pictures?|images?|portraits?|headshots?|avatars?|faces?)\b/i;

const ownerText = (instruction) => String(instruction || '').split(/\n\s*\n|\(The owner|SECTION CONTENT/)[0];

/** The addresses the owner named as a source. */
function sourceUrls(instruction) {
  return [...new Set((ownerText(instruction).match(/https?:\/\/[^\s)"'<>]+/gi) || []).map((url) => url.replace(/[.,;:!?]+$/, '')))].slice(0, 5);
}

/** Pictures a section shows now, from the "SECTION CONTENT" block the studio adds ("- Picture: Portrait of X"). */
function sectionPictures(instruction) {
  const block = String(instruction || '').split(/SECTION CONTENT[^\n]*\n/)[1] || '';
  return block.split('\n').map((line) => /^\s*-\s*Picture:\s*(.+)$/i.exec(line)?.[1]?.trim()).filter(Boolean);
}

/**
 * @param {object} p
 * @param {string} p.instruction the job's instruction (as stored)
 * @param {object} [p.intent]    the reading of the instruction (nlu.intent), when there is one
 * @returns {{ requirements: object[], sources: string[], peoplePortraits: boolean }}
 */
function extractRequirements({ instruction, intent = null } = {}) {
  const owner = ownerText(instruction);
  const sources = sourceUrls(instruction);
  const shown = sectionPictures(instruction);
  const textOnly = asksTextOnly(owner);
  const movesSection = /^\s*select\s+section\b[^]*?\b(?:show|move|put|place|display|add|use)\s+(?:it|this|that)\b/i.test(owner);
  const wantsPeople = !movesSection && PEOPLE_REQUEST.test(owner.replace(/\([^)]*\)/g, ' ')) && !/\b(?:button|menu|colou?r|font|background)\b/i.test(owner.slice(0, 40));
  const namesPictures = PICTURE_WORDS.test(owner);
  const portraitsShown = shown.some((alt) => /\b(?:portrait|photo of|headshot|picture of)\b/i.test(alt));
  const requirements = [];
  const add = (item) => requirements.push({ id: `r${requirements.length + 1}`, ...item });

  if (wantsPeople) add({ type: 'people', description: 'List the people the request asks for, each with their name and role', required: true, origin: 'explicit', expectedCount: null });
  if (sources.length) add({ type: 'source', description: `Take the content from ${sources.join(', ')}`, required: true, origin: 'explicit', sources });
  if (namesPictures && !textOnly) add({ type: 'images', description: 'Add the pictures the request names', required: true, origin: 'explicit', expectedCount: null });
  // Implied: the section shows a portrait per person and the people are being replaced, so a person without their portrait is not done.
  if (wantsPeople && !textOnly && !namesPictures && (portraitsShown || intent?.pictures_only === false)) {
    add({ type: 'images', subtype: 'portraits', description: 'Show each listed person with their own portrait', required: true, origin: 'implied', expectedCount: null });
  } else if (wantsPeople && namesPictures && !textOnly) {
    const last = requirements[requirements.length - 1];
    if (last && last.type === 'images') { last.subtype = 'portraits'; last.description = 'Show each listed person with their own portrait'; }
  }
  if (!requirements.length) add({ type: 'change', description: 'Make the change that was asked for', required: true, origin: 'explicit' });
  return { requirements, sources, peoplePortraits: requirements.some((item) => item.subtype === 'portraits') };
}

module.exports = { extractRequirements, sourceUrls, sectionPictures, ownerText };
