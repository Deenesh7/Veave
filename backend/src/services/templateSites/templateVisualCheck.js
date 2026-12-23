/**
 * Outcome check for a change that is about how the page LOOKS. The build and the behaviour tests prove the code runs; they cannot prove
 * that "cards" look like cards. This does, in three small steps that reuse the build's own browser run:
 *   1. plan:    one cheap call reads the owner's request and the new code and says what a person looking at the result must see
 *               (written for this request, not taken from a list) and which element of the page to photograph.
 *   2. capture: the runner photographs that element on desktop and phone during the normal browser gate and measures how it is painted.
 *   3. judge:   a vision model looks at the photographs and the measurements and says, outcome by outcome, whether the request was met.
 * When it is not met, the reasons go to one targeted repair of the page's own files, and the page is photographed and judged again.
 * Nothing here is a rule about a particular kind of change: the expectations come from the request and the site in front of the model.
 */
const logger = require('../../utils/logger');

const MAX_SOURCE = 12000;
const MAX_OUTCOMES = 6;

const PLAN_SYSTEM = `You prepare the visual acceptance check of ONE change to a React website. A browser will photograph the changed part of the page, and a reviewer will look at the photograph and decide whether the owner got what they asked for.

Return JSON only: {"visual":boolean,"outcomes":[string],"target":{"selector":string,"label":string}}

"visual" is true when the owner's request changes how part of the page looks or is arranged (layout, cards, grids, spacing, alignment, sizes, colours, images, typography, sections, hero, buttons, menus). It is false for a change that is only about wording, data, links or behaviour with nothing to look at; then leave "outcomes" empty and "target" empty.

"outcomes": 2 to ${MAX_OUTCOMES} short, concrete things a person LOOKING at the finished result must be able to see for the request to count as done. Work them out from what the owner said and from the design of this site (its colours, corners, spacing, typography in the code you are given): what does the thing they named look like when it is really done, here? Describe what is visible (separation between items, hierarchy, alignment, readable text, nothing cut off or overlapping, still good on a phone), never class names. The existing content the owner did not ask to change must still be there. Do not invent requirements the owner did not imply.

"target": the ONE element that contains the changed part, so it can be photographed. "selector" is a Playwright selector that matches exactly one element and exists in the code (an id such as #internships, or a tag with text such as section:has(h2:has-text("Open this cycle"))). Prefer the section that holds the change, not the whole page, and not a single small item. "label" is a few words naming it.`;

const JUDGE_SYSTEM = `You judge ONE change to a website by LOOKING at it. You get the owner's request, the visible outcomes the change must achieve, photographs of the changed part (desktop and phone) and measurements of how it is painted.

Return JSON only: {"met":boolean,"outcomes":[{"outcome":string,"met":boolean,"why":string}],"problems":[string],"fix":string}

Judge what a person sees, strictly and honestly:
- An outcome is met only if the photograph clearly shows it. Something that merely resembles it is not met: items separated only by a thin line or by nothing are not "cards"; a grid of bare text is not a "gallery"; a button that looks like body text is not a "button".
- Look at both the desktop and the phone photograph. Cut-off text, overlapping items, items too narrow to read, or a layout that breaks on the phone is a problem.
- The measurements are facts about the real rendering (size, background, border, corners, shadow, padding, and the gap to the next item). Use them to confirm what you see, for example whether repeated items really have their own surface, edge or space.
- Do not demand more than the request and the outcomes ask for. Do not fail a change for taste. The existing design of the site is correct; judge the change against it.
- If a photograph is missing or empty, say so in "problems" and set met to null.
"problems": what is wrong, in plain words, one short sentence each, naming what is visible. "fix": one short instruction for the person who will repair it, describing what the result must look like (not code), keeping the site's own look. Both empty when met.`;

const REPAIR_SYSTEM = `You repair the LOOK of one section of an existing React page. The owner's request was carried out, but a reviewer looked at the rendered page and says it does not yet look as requested.

Answer ONLY with <PATCH> blocks (SEARCH copied exactly from the file, unique in it). Change the markup and classes of the section named below so that the reviewer's problems are gone, using the site's own classes, colours, fonts and spacing so it still looks like the same website. Do NOT remove, add, reword or reorder any visible content: every heading, text, record, figure, picture and link stays. Keep every handler, state and data source working. Keep the markup balanced and the data-layout attributes. Touch nothing outside the section.`;

function parseJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw.startsWith('{') ? raw : (raw.match(/\{[\s\S]*\}/) || [''])[0]); } catch { return null; }
}

const ownWords = (instruction) => require('./templateValidationService').ownerWords(instruction);

function textModel() { return process.env.TEMPLATE_TEST_MODEL || process.env.TEMPLATE_EDIT_MODEL || process.env.TEMPLATE_OPENROUTER_MODEL || undefined; }
function visionModel() { return process.env.TEMPLATE_VISION_MODEL || process.env.TEMPLATE_EDIT_MODEL || process.env.TEMPLATE_OPENROUTER_MODEL || undefined; }

function defaultAsk(model, maxTokens = 2000) {
  const openrouter = require('../ai/openrouterService');
  return async (messages, { signal } = {}) => {
    const result = await openrouter.generateCompletion(messages, { model, temperature: 0, max_tokens: maxTokens, response_format: false, reasoning: { effort: 'low', exclude: true }, timeout: 90000, signal });
    return { content: String(result?.content || ''), usage: result?.usage || null };
  };
}

function sourceOf({ page, files, changedPaths }) {
  const shown = [];
  let size = 0;
  for (const path of [...new Set([page.componentPath, ...changedPaths])]) {
    const file = files.find((item) => item.path === path);
    if (!file || typeof file.content !== 'string' || file.encoding === 'base64') continue;
    const chunk = `--- ${path}\n${file.content}`.slice(0, Math.max(0, MAX_SOURCE - size));
    if (!chunk) break;
    shown.push(chunk);
    size += chunk.length;
  }
  return shown.join('\n\n');
}

/**
 * @returns {{ status: 'planned'|'not-visual'|'unavailable', outcomes?: string[], target?: {selector, label}, tests?: Array, usage?: object, reason?: string }}
 */
async function planVisual({ instruction, page, files, changedPaths, route, focus = '', deps = {}, signal }) {
  const ask = deps.askVisualPlanner || (process.env.OPENROUTER_API_KEY ? defaultAsk(textModel()) : null);
  if (!ask) return { status: 'unavailable', reason: 'No AI service is configured to plan the visual check.' };
  const messages = [
    { role: 'system', content: PLAN_SYSTEM },
    { role: 'user', content: `PAGE: ${page.name} (route ${route || page.route})\n${focus ? `SECTION THE OWNER SELECTED: ${focus}\n` : ''}\nOWNER REQUEST:\n${String(ownWords(instruction)).slice(0, 2500)}\n\nCODE AFTER THE CHANGE:\n${sourceOf({ page, files, changedPaths })}` }
  ];
  try {
    const answer = await ask(messages, { signal });
    const parsed = parseJson(answer.content);
    if (!parsed || typeof parsed.visual !== 'boolean') return { status: 'unavailable', reason: 'The visual planner gave no usable answer.', usage: answer.usage };
    if (!parsed.visual) return { status: 'not-visual', usage: answer.usage };
    const outcomes = (Array.isArray(parsed.outcomes) ? parsed.outcomes : []).map((item) => String(item).trim().slice(0, 240)).filter(Boolean).slice(0, MAX_OUTCOMES);
    const selector = String(parsed.target?.selector || '').trim().slice(0, 300);
    if (!outcomes.length || !selector) return { status: 'unavailable', reason: 'The visual planner named no outcome or no element.', usage: answer.usage };
    const label = String(parsed.target?.label || 'changed section').trim().slice(0, 80);
    const test = { name: `Visual: ${label}`, path: route || page.route || '/', viewports: ['desktop', 'mobile'], steps: [{ action: 'capture', selector, label }] };
    try { require('../../../runner/browserValidation.cjs').validatePlan({ version: 1, tests: [test] }); } catch (error) { return { status: 'unavailable', reason: `The visual check plan was invalid: ${error.message}`, usage: answer.usage }; }
    return { status: 'planned', outcomes, target: { selector, label }, tests: [test], usage: answer.usage };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`The visual check could not be planned: ${error.message}`);
    return { status: 'unavailable', reason: 'The visual planner was unavailable.' };
  }
}

/** The photographs the browser took (and removes them from the report, which is stored: pictures never go to the database). */
function takeCaptures(report) {
  const list = Array.isArray(report?.coverage?.captures) ? report.coverage.captures : [];
  if (report?.coverage && 'captures' in report.coverage) delete report.coverage.captures;
  return list;
}

const factsText = (facts) => {
  if (!facts) return '(not measured)';
  const line = (item) => `${item.tag} ${item.w}x${item.h}; background ${item.background}${item.backgroundImage ? ' + image' : ''}; border ${item.border}; corners ${item.radius}; shadow ${item.shadow}; padding ${item.padding}${item.gapToNext === undefined || item.gapToNext === null ? '' : `; space to next item ${item.gapToNext}px`}`;
  return [`section: ${line(facts.section)}`, facts.container ? `container of the repeated items (${facts.count}): ${line(facts.container)}` : 'no repeated items found', ...(facts.items || []).slice(0, 4).map((item, index) => `item ${index + 1}: ${line(item)}`)].join('\n');
};

/**
 * @returns {{ status: 'met'|'unmet'|'unchecked', problems: string[], fix: string, outcomes: Array, reason?: string, usage?: object }}
 */
async function judgeVisual({ instruction, outcomes, captures, deps = {}, signal }) {
  const good = captures.filter((item) => item.image);
  if (!good.length) return { status: 'unchecked', problems: [], fix: '', outcomes: [], reason: captures.length ? `The changed part could not be photographed: ${captures.find((item) => item.error)?.error || 'no picture'}.` : 'The browser took no picture of the changed part.' };
  const ask = deps.askVisualJudge || (process.env.OPENROUTER_API_KEY ? defaultAsk(visionModel(), 2500) : null);
  if (!ask) return { status: 'unchecked', problems: [], fix: '', outcomes: [], reason: 'No vision reviewer is available.' };
  const content = [{ type: 'text', text: `OWNER REQUEST:\n${String(ownWords(instruction)).slice(0, 2500)}\n\nOUTCOMES THE CHANGE MUST ACHIEVE:\n${outcomes.map((item, index) => `${index + 1}. ${item}`).join('\n')}\n\n${good.length} photograph(s) follow, each with its measurements.` }];
  for (const item of good.slice(0, 4)) {
    content.push({ type: 'text', text: `PHOTOGRAPH: ${item.label} on the ${item.viewport === 'mobile' ? 'PHONE (390px wide)' : 'DESKTOP (1440px wide)'}\nMEASUREMENTS:\n${factsText(item.facts)}` });
    content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${item.image}` } });
  }
  try {
    const answer = await ask([{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content }], { signal });
    const parsed = parseJson(answer.content);
    if (!parsed || (typeof parsed.met !== 'boolean' && parsed.met !== null)) return { status: 'unchecked', problems: [], fix: '', outcomes: [], reason: 'The vision reviewer gave no usable answer.', usage: answer.usage };
    const list = (value) => (Array.isArray(value) ? value.map((item) => String(item).slice(0, 260)).filter(Boolean).slice(0, 5) : []);
    const results = (Array.isArray(parsed.outcomes) ? parsed.outcomes : []).slice(0, MAX_OUTCOMES).map((item) => ({ outcome: String(item?.outcome || '').slice(0, 240), met: item?.met === true, why: String(item?.why || '').slice(0, 260) }));
    if (parsed.met === null) return { status: 'unchecked', problems: list(parsed.problems), fix: '', outcomes: results, reason: 'The photographs could not be judged.', usage: answer.usage };
    // A verdict that says "met" while one of its own outcomes is not met is not trusted.
    const met = parsed.met === true && results.every((item) => item.met);
    const problems = list(parsed.problems);
    const unmetOutcomes = results.filter((item) => !item.met).map((item) => `${item.outcome}${item.why ? ` (${item.why})` : ''}`);
    return { status: met ? 'met' : 'unmet', problems: met ? [] : (problems.length ? problems : unmetOutcomes), fix: met ? '' : String(parsed.fix || '').slice(0, 500), outcomes: results, usage: answer.usage };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`The visual review was skipped: ${error.message}`);
    return { status: 'unchecked', problems: [], fix: '', outcomes: [], reason: 'The vision reviewer was unavailable.' };
  }
}

/** The one repair request for a result that does not look as asked: the section's own files, the owner's words and what the reviewer saw. */
function repairMessages({ instruction, verdict, outcomes, target, files }) {
  return [
    { role: 'system', content: REPAIR_SYSTEM },
    { role: 'user', content: `OWNER REQUEST:\n${String(ownWords(instruction)).slice(0, 2000)}\n\nSECTION (photographed as ${target?.selector || 'the changed section'}): ${target?.label || ''}\n\nWHAT THE RESULT MUST LOOK LIKE:\n${outcomes.map((item) => `- ${item}`).join('\n')}\n\nWHAT THE REVIEWER SAW THAT IS WRONG:\n${verdict.problems.map((item) => `- ${item}`).join('\n')}\n${verdict.fix ? `\nWHAT TO DO: ${verdict.fix}\n` : ''}\n${files.map((file) => `FILE ${file.path}:\n${file.content}`).join('\n\n')}` }
  ];
}

/** A short line for the job record: what the check found, in the owner's terms. */
function summarize({ status, verdict, repaired, reason }) {
  if (status === 'met') return repaired ? 'Looked at the finished page: it first fell short of the request, was corrected, and now looks as asked.' : 'Looked at the finished page: it looks as asked.';
  if (status === 'unmet') return `Looked at the finished page: it may not look fully as asked${verdict?.problems?.length ? ` (${verdict.problems.slice(0, 2).join(' ')})` : ''}. ${repaired ? 'One correction was tried.' : ''} Please check it in the preview and say what to change.`.replace(/\s+/g, ' ').trim();
  return reason ? `The look of the result could not be checked automatically: ${reason}` : '';
}

module.exports = { planVisual, judgeVisual, takeCaptures, repairMessages, summarize, factsText, PLAN_SYSTEM, JUDGE_SYSTEM, REPAIR_SYSTEM };
