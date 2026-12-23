/**
 * Research authorisation: ONE decision, made once per job, about which kinds of outside research this task may use, and the single place
 * every research tool asks before it runs.
 *
 * Two capabilities, decided apart:
 *   content  facts about an organisation, person, place or product that are looked up outside the project (browser research, web search)
 *   images   photographs that are searched for outside the project (discovery, relevance checks, download)
 *
 * The decision comes from what the owner wants to accomplish and what information that needs (`information_needs`, answered by the intent
 * step in the same call that reads the instruction, or by one small call of the same kind when no intent reading exists). Naming an
 * organisation, rewriting text, or wanting pictures does not by itself authorise anything: only the information the result needs does.
 * No word of any request is looked at here.
 *
 * The plan is a plain object that travels with the job (retries and repairs get the same one), and every tool calls `assertPermitted`
 * before it starts. A tool that is not permitted does not run, whatever a prompt or a worker would have preferred.
 */
const crypto = require('crypto');
const logger = require('../../../utils/logger');

const CONTENT_SOURCES = ['existing', 'supplied', 'external', 'verify'];
const IMAGE_SOURCES = ['none', 'existing', 'find'];
const DEPTHS = ['focused', 'comprehensive'];

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The part of the intent step's instructions that is about information needs. It defines the answers by what the result NEEDS. */
const SPEC = `INFORMATION NEEDS. Decide what information the owner's result needs and where it must come from. Give "information_needs": {"content": ..., "images": ..., "depth": ..., "subject": ..., "explicit": ..., "reason": ...}.
"content" (the words and facts of the result):
- "existing": everything needed is already in the page, the selected part or the project: improving, rewriting, shortening, translating, restructuring or re-formatting existing text, turning existing information into cards, lists or tables, ordering, grouping or sorting items that are already there (judge the order from what is there), changing tone, wording or layout. Naming an organisation in the request does NOT make it "external" when the facts are already there.
- "supplied": the owner gave what is needed in the message, an attachment or a document, or the result needs no real-world facts (general or creative wording). Facts about the owner themself, their own business or their own site come from the owner: when the owner describes them, that description is the source and nothing about them is looked up, unless the owner asks for something to be looked up.
- "external": the result needs NEW facts about a real organisation, person, place, product or topic that are not in the page, the project or what the owner supplied, and a wrong or invented fact would be a mistake. Those facts must be looked up outside.
- "verify": the owner asks to check or confirm facts (existing or given) against reliable outside sources.
"images" (pictures of the result):
- "none": the request involves no picture work.
- "existing": pictures that are already on the website or that the owner supplied are placed, moved, resized, restyled, removed, or swapped between each other; nothing new has to be found.
- "find": real photographs must be searched for outside the project (to add, find or replace pictures with photographs of something specific).
"depth": "comprehensive" only when the result needs broad coverage of an organisation (a whole page or website of facts); otherwise "focused".
"subject": the organisation or topic that outside facts or photographs would be about, "" when none are needed.
"explicit": true only when the owner themselves asks to search, look up, research or verify something online (as opposed to a result that merely needs such facts).
"reason": one short sentence. Decide content and images separately: needing one never implies needing the other. When the owner's request is a text-only change, images is "none".`;

/** The model's answer, cleaned. Returns null when it did not answer (the caller then does not guess). */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const content = clip(raw.content, 20).toLowerCase();
  const images = clip(raw.images, 20).toLowerCase();
  if (!CONTENT_SOURCES.includes(content) && !IMAGE_SOURCES.includes(images)) return null;
  return {
    content: CONTENT_SOURCES.includes(content) ? content : 'existing',
    images: IMAGE_SOURCES.includes(images) ? images : 'none',
    depth: DEPTHS.includes(clip(raw.depth, 20).toLowerCase()) ? clip(raw.depth, 20).toLowerCase() : 'focused',
    subject: clip(raw.subject, 160),
    explicit: raw.explicit === true,
    reason: clip(raw.reason, 240)
  };
}

class ResearchNotAuthorised extends Error {
  constructor(capability, tool, plan) { super(`${capability} research is not authorised for this task (${tool})`); this.name = 'ResearchNotAuthorised'; this.code = 'RESEARCH_NOT_AUTHORISED'; this.capability = capability; this.tool = tool; this.planId = plan?.id || null; }
}

// What really ran, for tests and for the job record: one entry per tool call that was allowed to start, one per refused attempt.
const audit = [];
const note = (entry) => { audit.push({ at: Date.now(), ...entry }); if (audit.length > 300) audit.shift(); };

const label = (capability) => (capability === 'images' ? 'Image' : 'Content');

/** A plan with nothing authorised (no plan was made, or the decision could not be made safely). */
const DENIED = Object.freeze({ id: 'none', workflow: 'none', decidedBy: 'none', needs: null, content: Object.freeze({ authorised: false, reason: 'no research decision was made', depth: 'focused', subject: '' }), images: Object.freeze({ authorised: false, reason: 'no research decision was made' }) });

const permits = (plan, capability) => Boolean(plan && plan[capability]?.authorised);

/** Every research tool calls this first. Throws when the capability was not authorised; logs what is about to run when it was. */
function assertPermitted(plan, capability, tool) {
  if (!permits(plan, capability)) {
    note({ capability, tool, ran: false, planId: plan?.id || null });
    logger.warn(`[RESEARCH_EXECUTION] ${label(capability)} research refused for ${tool}: not authorised (${plan?.[capability]?.reason || 'no plan'})`);
    throw new ResearchNotAuthorised(capability, tool, plan);
  }
  note({ capability, tool, ran: true, planId: plan.id });
  logger.info(`[RESEARCH_EXECUTION] Starting ${capability} research (${tool})`);
  return plan;
}

/** For a step that should simply not run when the capability is off (it must not fail the job). Same bookkeeping as assertPermitted. */
function tryPermitted(plan, capability, tool) {
  if (permits(plan, capability)) { note({ capability, tool, ran: true, planId: plan.id }); logger.info(`[RESEARCH_EXECUTION] Starting ${capability} research (${tool})`); return true; }
  skipped(plan, capability, tool);
  return false;
}

function skipped(plan, capability, tool = '') {
  note({ capability, tool, ran: false, planId: plan?.id || null });
  logger.info(`[RESEARCH_EXECUTION] ${label(capability)} research skipped${tool ? ` (${tool})` : ''}${plan?.[capability]?.reason ? `: ${plan[capability].reason}` : ''}`);
}

let counter = 0;
function build({ workflow, decidedBy, needs, textOnly = false, subject = '', switches = {} }) {
  const wantsContent = needs ? ['external', 'verify'].includes(needs.content) : false;
  const wantsImages = needs ? needs.images === 'find' : false;
  const contentOff = switches.content === false;
  const imagesOff = switches.images === false || textOnly;
  const why = (wanted, off, text) => (off && wanted ? (textOnly && text === 'images' ? 'the owner asked for text only' : 'switched off') : needs?.reason || (wanted ? 'the task needs it' : 'the task does not need it'));
  const plan = {
    id: `RP${Date.now().toString(36)}${(counter += 1).toString(36)}`, workflow, decidedBy, needs,
    content: { authorised: wantsContent && !contentOff, reason: why(wantsContent, contentOff, 'content'), depth: needs?.depth || 'focused', subject: clip(subject || needs?.subject, 160), mode: needs?.content || 'existing', explicit: Boolean(needs?.explicit) },
    images: { authorised: wantsImages && !imagesOff, reason: why(wantsImages, imagesOff, 'images'), mode: needs?.images || 'none', subject: clip(subject || needs?.subject, 160) }
  };
  logger.info(`[RESEARCH_POLICY] Content research: ${plan.content.authorised ? 'authorised' : 'not authorised'} (${plan.content.mode}${plan.content.authorised ? `, ${plan.content.depth}` : ''}; ${plan.content.reason})`);
  logger.info(`[RESEARCH_POLICY] Image research: ${plan.images.authorised ? 'authorised' : 'not authorised'} (${plan.images.mode}; ${plan.images.reason}) [${workflow}, decided by ${decidedBy}]`);
  return plan;
}

const cache = new Map();
const CACHE_MS = 30 * 60 * 1000;

const SYSTEM = `You read ONE instruction an owner gave about their website and decide what information the result needs. You do not edit anything.

${SPEC}

Answer with ONE JSON object: {"information_needs": {...}}.`;

let override = null;
/** Tests replace the model with a function (messages) => text. */
function setAsk(fn) { override = fn; }
function askFn(deps = {}) {
  if (deps.askResearchNeeds) return async (messages, options) => { const out = await deps.askResearchNeeds(messages, options); return typeof out === 'string' ? { content: out, usage: null } : out; };
  if (override) return async (messages) => ({ content: await override(messages), usage: null });
  if (!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key')) return null;
  return require('../intentUnderstandingService').askModel();
}

/** One small structured call, for flows that have no intent reading of their own (a new site, chat, the agents). Same schema as the intent step's. */
async function readNeeds({ instruction, context = {}, deps = {}, signal }) {
  const key = crypto.createHash('sha1').update(JSON.stringify([clip(instruction, 2000), context.summary || '', context.workflow || ''])).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS && !deps.noCache) return { needs: hit.needs, usage: null, cached: true };
  const ask = askFn(deps);
  if (!ask) return { needs: null, usage: null, error: 'No model is configured.' };
  const lines = [context.workflowNote, context.projectName ? `THE WEBSITE: ${context.projectName}` : '', context.summary ? `WHAT THE PAGE OR PROJECT ALREADY CONTAINS: ${context.summary}` : '', context.selection ? `SELECTED: ${context.selection}` : '', context.hasAttachments ? 'The owner attached files with this instruction.' : '', context.evidence ? `RESEARCH ALREADY AVAILABLE: ${context.evidence}` : ''].filter(Boolean);
  try {
    const answer = await ask([{ role: 'system', content: SYSTEM }, { role: 'user', content: `${lines.join('\n')}${lines.length ? '\n\n' : ''}INSTRUCTION:\n${String(instruction || '').slice(0, 2500)}` }], { signal });
    const parsed = require('../intentUnderstandingService').parseJson(answer.content);
    const needs = normalize(parsed?.information_needs || parsed);
    if (needs) { if (cache.size >= 200) cache.delete(cache.keys().next().value); cache.set(key, { at: Date.now(), needs }); }
    return { needs, usage: answer.usage || null };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`[RESEARCH_POLICY] The research needs could not be read: ${error.message}`);
    return { needs: null, usage: null, error: error.message };
  }
}

/** The needs from the intent step's own answer, or from its older yes/no fields when it gave no `information_needs` (an older answer). */
function fromIntent(intent, source) {
  if (!intent) return { needs: null, by: 'none' };
  if (intent.needs_read && intent.information_needs && source !== 'rules-fallback') return { needs: intent.information_needs, by: 'intent' };
  if (source === 'rules-fallback') return { needs: null, by: 'none' };
  // A model answer that predates `information_needs`: its explicit yes/no fields are the owner's explicit requests, used as they are.
  return { needs: { content: intent.web_research ? 'external' : 'existing', images: intent.wants_pictures ? 'find' : 'none', depth: 'focused', subject: clip(intent.subject, 160), explicit: Boolean(intent.web_research), reason: 'from the explicit request flags of the reading' }, by: 'intent-flags' };
}

/**
 * Makes the research plan for a task.
 * @param p.intent       the intent step's result ({ intent, source }) when there is one
 * @param p.instruction  the owner's words (used only when no intent reading carries information_needs)
 * @param p.workflow     a label for the log: 'template-page', 'template-site', 'project-edit', 'site-create', 'chat', 'agent'
 * @param p.context      what the task already has (summary of existing content, selection, evidence, attachments)
 * @param p.switches     { content, images }: false when that kind of research is switched off for the deployment
 * @param p.fallbackFlags the caller's own explicit-request flags ({ web_research, wants_pictures }), used ONLY when no model could read the task
 * @returns {Promise<object>} the plan: { id, workflow, decidedBy, needs, content: { authorised, depth, subject, reason }, images: { authorised, reason }, usage }
 */
async function decide({ intent = null, instruction = '', workflow = 'task', context = {}, deps = {}, switches = {}, fallbackFlags = null, signal } = {}) {
  const reading = intent?.intent ? intent : null;   // the intent step's result: { intent, source }
  let { needs, by } = fromIntent(reading?.intent || null, reading?.source);
  let usage = null;
  if (!needs) {
    // No reading carries the needs (no intent step ran, or only its word-reading fallback did): one small call of the same kind decides.
    const read = await readNeeds({ instruction, context: { ...context, workflow }, deps, signal });
    usage = read.usage;
    if (read.needs) { needs = read.needs; by = 'needs-reader'; }
  }
  if (!needs) {
    // Nothing could read the task. Only what the owner explicitly asked for in the fallback reading's own flags may run; nothing is guessed.
    const flags = reading?.intent || fallbackFlags;
    needs = flags && (flags.web_research || flags.wants_pictures) ? { content: flags.web_research ? 'external' : 'existing', images: flags.wants_pictures ? 'find' : 'none', depth: 'focused', subject: clip(flags.subject, 160), explicit: Boolean(flags.web_research), reason: 'no model could read the task; only its explicit request flags are used' } : null;
    by = needs ? 'fallback-explicit' : 'none';
  }
  const plan = build({ workflow, decidedBy: by, needs, textOnly: Boolean(reading?.intent?.text_only), subject: needs?.subject || reading?.intent?.subject || '', switches });
  plan.usage = usage;
  return plan;
}

/**
 * Is research that already exists enough for this task? Only when it is about the same subject and carries verified facts. Research of
 * another subject is never reused, and a task that does not authorise content research never consumes any.
 */
function canReuse(plan, prior, { sameSubject } = {}) {
  if (!permits(plan, 'content') || !prior) return { reuse: false, reason: !permits(plan, 'content') ? 'content research is not authorised' : 'no earlier research' };
  const has = Boolean(prior.found || prior.knowledge?.records?.length || prior.items?.length);
  if (!has) return { reuse: false, reason: 'the earlier research found nothing' };
  const wanted = plan.content.subject;
  const had = prior.organisation || prior.researchObject?.organization?.name || '';
  if (wanted && had) {
    const same = sameSubject ? sameSubject(had, wanted) : require('../../templateSites/templateWebResearch').samesOrganisation(had, wanted);
    if (!same) return { reuse: false, reason: `the earlier research was about ${had}, not ${wanted}` };
  } else if (wanted && !had) return { reuse: false, reason: 'the earlier research names no subject' };
  return { reuse: true, reason: `verified research of ${had || 'the same subject'} already exists` };
}

/**
 * A plan made by the caller itself, without any reading of a task: for code that has already decided (tests, scripts) and says so. It is
 * labelled "caller" in every log line. Production flows never use it: they get their plan from decide().
 */
function grant({ content = true, images = true, depth = 'focused', subject = '', reason = 'granted by the caller' } = {}) {
  return build({ workflow: 'caller', decidedBy: 'caller', needs: { content: content ? 'external' : 'existing', images: images ? 'find' : 'none', depth, subject, reason } });
}

/** A short, storable account of the decision (for the job record). */
const summarize = (plan) => plan && ({ id: plan.id, workflow: plan.workflow, decidedBy: plan.decidedBy, content: { authorised: plan.content.authorised, mode: plan.content.mode, depth: plan.content.depth, subject: plan.content.subject, reason: plan.content.reason }, images: { authorised: plan.images.authorised, mode: plan.images.mode, reason: plan.images.reason } });

module.exports = { SPEC, normalize, decide, grant, readNeeds, fromIntent, build, canReuse, permits, assertPermitted, tryPermitted, skipped, summarize, setAsk, ResearchNotAuthorised, DENIED, audit, CONTENT_SOURCES, IMAGE_SOURCES };
