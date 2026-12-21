/**
 * The scope of a page change, decided once from what the owner did and said, and checked against the plan before anything is generated.
 *
 *   full_page          the whole page is rewritten (nothing ticked, and the owner's words or the reading say the page)
 *   selected_sections  the owner ticked several sections: only those change
 *   single_section     the owner ticked one section: only it changes
 *
 * The reading of a model is evidence, not the decision: it may not narrow a request for the whole page to one section ("rewrite this
 * page for Saveetha" read as scope "section"), and it may not widen ticked sections to the page (validation.isTickedEdit already decides).
 */
const validation = require('./templateValidationService');

// "rewrite this page", "replace the whole page", "convert the entire page", "make this page about ..." (a page, not a section of it).
const WHOLE_PAGE = /\b(?:rewrite|re-write|rewirte|replace|convert|change|redo|rebuild|transform|turn|make|update|adapt)\b[^.\n]{0,40}\b(?:(?:this|the|whole|entire|full|complete)\s+)+page\b|\b(?:whole|entire|full|complete)\s+page\b/i;
const NOT_WHOLE = /\b(?:section|hero|banner|header|footer|card|button|heading|paragraph|image|picture|photo)\b(?![^.\n]{0,10}\bpage\b)/i;

/**
 * @param input { instruction, intent }   intent: the reading (may be null)
 * @returns { scope, sections: [numbers], reason, narrowed: boolean }  narrowed: the reading said less than the owner asked for
 */
function resolveScope({ instruction = '', intent = null } = {}) {
  const sections = validation.selectedSectionNumbers(instruction);
  if (sections.length || validation.isTickedEdit(instruction)) {
    return { scope: sections.length > 1 ? 'selected_sections' : 'single_section', sections, reason: `the owner ticked section${sections.length > 1 ? 's' : ''} ${sections.join(', ') || '(named)'}`, narrowed: false };
  }
  const words = validation.ownerWords(instruction);
  const saysPage = WHOLE_PAGE.test(words) && !(NOT_WHOLE.test(words.replace(WHOLE_PAGE, '')) && !/\b(?:whole|entire|full|complete)\s+page\b/i.test(words));
  const readAsPage = ['entire_page', 'entire_website', 'multiple_pages'].includes(intent?.scope) || Boolean(intent?.replaces_existing_content) || intent?.intent === 'full_rewrite';
  if (saysPage || readAsPage) return { scope: 'full_page', sections: [], reason: saysPage ? 'the owner asked for the whole page' : 'the reading says the whole page', narrowed: saysPage && !readAsPage && Boolean(intent) };
  return { scope: 'single_section', sections: [], reason: 'a targeted change (no section ticked, the page not named as a whole)', narrowed: false, targeted: true };
}

/**
 * The reading made to agree with the scope: a full-page request the reading narrowed is widened back (the page is replaced, not one part).
 * @returns the intent to use (a copy), unchanged when it already agrees
 */
function alignIntent(intent, scope) {
  if (!intent || scope.scope !== 'full_page' || !scope.narrowed) return intent;
  return { ...intent, scope: 'entire_page', replaces_existing_content: true, intent: intent.intent === 'targeted_edit' || !intent.intent ? 'full_rewrite' : intent.intent };
}

/**
 * Is the plan able to do what the scope says? Checked before generation: every ticked section exists on the page, and a full-page change
 * may write the page itself. Returns the problems ('' entries are never returned).
 */
function checkPlan({ scope, page, files = [], owned = null }) {
  const problems = [];
  const source = (files.find((file) => file.path === page?.componentPath) || {}).content || '';
  if (scope.sections.length && source) {
    const count = require('./templatePageService').sectionBlocks(source).length;
    const missing = scope.sections.filter((number) => number < 1 || number > count);
    if (missing.length) problems.push(`The ticked section${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not on the ${page.name} page (it has ${count} section${count === 1 ? '' : 's'}).`);
  }
  if (scope.scope === 'full_page' && owned && !owned.has(page.componentPath)) problems.push(`The whole ${page.name} page was asked for, but the plan may not change the page itself (${page.componentPath}).`);
  return problems;
}

module.exports = { resolveScope, alignIntent, checkPlan, WHOLE_PAGE };
