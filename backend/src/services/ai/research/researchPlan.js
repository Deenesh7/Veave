/**
 * The research plan: before the browser opens anything, the request is read for what THIS website needs to know.
 *
 *   identity      the organisation, its type, its place, its own website (from the request analysis)
 *   pages         the pages the requested website will have
 *   categories    the kinds of information to find, each { id, label, priority: required | optional, questions, entityTypes, expectedSources,
 *                 subtopics: the distinct things that together answer it, each { id, label, kind, terms } (see completeness.js) }
 *   imageNeeds    the pictures the website needs, each { subject, section, priority }
 *   questions     the open questions the research must answer
 *
 * Nothing is hardcoded per kind of organisation: a university plan names courses, departments and faculty because the model read a request
 * for a university, a hospital plan names doctors and specialties for the same reason. When no model is available, or its answer cannot be
 * read, the plan is built from the topics of the request analysis alone (the behaviour before this plan existed).
 */
const { topicSlug } = require('./browser/researchObject');

const LIMITS = { pages: 12, categories: 14, questions: 4, entityTypes: 4, sources: 4, imageNeeds: 10, openQuestions: 10, subtopics: 6, terms: 8 };
// What a subtopic's answer must contain to count (completeness.js checks it): a date, a figure, a person in a CURRENT role, any named person, contact details, a list, or text.
const KINDS = ['text', 'date', 'number', 'person_current', 'person', 'contact', 'list'];
const clean = (value, max = 120) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const list = (value, max, size = 120) => (Array.isArray(value) ? value : []).map((item) => clean(item, size)).filter(Boolean).slice(0, max);

const SYSTEM = `You plan the web research for a website about a real organisation, person, place or product. Read the request and decide what must be found on the web so the website can be written from real, sourced information. Plan for THIS subject and THIS request only: the categories of a hospital are not those of a university or a law firm. Answer with compact JSON only (no prose):
{"pages":["the pages the requested website will have"],
 "categories":[{"label":"a kind of information, e.g. Courses offered","priority":"required|optional","questions":["what exactly must be found"],"entity_types":["the kinds of records it yields, e.g. course, person"],"expected_sources":["where it is usually published, e.g. official programmes page, prospectus PDF"],
   "subtopics":[{"label":"one distinct thing that must be known for this category, e.g. Eligibility","kind":"${KINDS.join('|')}","terms":["words a sentence answering it would contain, e.g. eligible, qualification, marks"]}]}],
 "image_needs":[{"subject":"what the picture must show","section":"hero|campus|building|facilities|people|events|gallery|products|logo","priority":"required|optional"}],
 "questions":["open questions the research must answer"]}
Rules: at most ${LIMITS.categories} categories, ${LIMITS.questions} questions each; every REQUIRED category gets 2-${LIMITS.subtopics} subtopics: the separate things a visitor needs from it (for admissions of a college, for example: eligibility, application procedure, dates, selection; for leadership: the current head). A general statement that the category exists answers none of them. kind "person_current" is for a person who holds a role NOW (not a founder or a former holder); "date" needs a real date or period; "number" a figure; "contact" an address, phone or e-mail. "required" only for what the request asks for or what a visitor of this kind of website cannot do without (identity and contact always are); everything else "optional". Ask for facts that can be found on the web, never invent the answers.`;

function parseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/** A category of the plan with a stable id (the same slug the findings' topic labels use, so coverage can be matched). */
function category(input, priority = 'optional') {
  const label = clean(typeof input === 'string' ? input : input?.label, 80);
  if (!label) return null;
  return {
    id: topicSlug(label), label,
    priority: (typeof input === 'object' && input?.priority === 'required') || priority === 'required' ? 'required' : 'optional',
    questions: list(input?.questions, LIMITS.questions, 160),
    entityTypes: list(input?.entity_types || input?.entityTypes, LIMITS.entityTypes, 40).map((type) => type.toLowerCase()),
    expectedSources: list(input?.expected_sources || input?.expectedSources, LIMITS.sources, 100),
    subtopics: subtopicsOf(input?.subtopics)
  };
}

/** The subtopics of a category: distinct, each with a kind the completeness check understands and the words its answer would contain. */
function subtopicsOf(value) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const label = clean(typeof item === 'string' ? item : item?.label, 80);
    if (!label) continue;
    const id = topicSlug(label);
    if (out.some((known) => known.id === id)) continue;
    const kind = KINDS.includes(String(item?.kind || '').toLowerCase()) ? String(item.kind).toLowerCase() : 'text';
    out.push({ id, label, kind, terms: list(item?.terms, LIMITS.terms, 40).map((term) => term.toLowerCase()) });
    if (out.length >= LIMITS.subtopics) break;
  }
  return out;
}

/** One category per id, required winning over optional when the model named the same thing twice. */
function dedupe(categories) {
  const byId = new Map();
  for (const item of categories.filter(Boolean)) {
    const known = byId.get(item.id);
    if (!known) byId.set(item.id, item);
    else if (item.priority === 'required') known.priority = 'required';
  }
  return [...byId.values()].slice(0, LIMITS.categories);
}

/** The plan without a model: the request analysis's topics, with no priority known (optional). Only a model-made plan drives the completeness checks. */
function fallbackPlan(analysis = {}, reason = 'no planning model') {
  return {
    version: 1, source: 'analysis', reason,
    identity: identityOf(analysis),
    pages: [], categories: dedupe((analysis.topics || []).map((topic) => category(topic))), imageNeeds: [], questions: []
  };
}

const identityOf = (analysis = {}) => ({ organization: clean(analysis.organization, 160), type: clean(analysis.type, 80), location: clean(analysis.location, 120), officialUrl: clean(analysis.officialUrl, 300) });

/**
 * @param input { prompt, analysis (from understandRequest), ask(system, user) | null, signal }
 * @returns the plan; never throws for a model problem (cancellation is passed on)
 */
async function buildResearchPlan({ prompt, analysis = {}, ask = null }) {
  if (!ask) return fallbackPlan(analysis);
  let data = null;
  try {
    const identity = identityOf(analysis);
    data = parseJson(await ask(SYSTEM, `REQUEST:\n${String(prompt || '').slice(0, 3000)}\n\nSUBJECT (already identified): ${JSON.stringify(identity)}`));
  } catch (error) {
    if (/abort|cancel/i.test(error?.message || '')) throw error;
    return fallbackPlan(analysis, `the planning model failed: ${clean(error?.message, 100)}`);
  }
  const categories = dedupe((Array.isArray(data?.categories) ? data.categories : []).map((item) => category(item)));
  if (!categories.length) return fallbackPlan(analysis, 'the planning model gave no categories');
  return {
    version: 1, source: 'model', reason: '',
    identity: identityOf(analysis),
    pages: list(data.pages, LIMITS.pages, 60),
    categories,
    imageNeeds: (Array.isArray(data.image_needs) ? data.image_needs : []).map((item) => ({ subject: clean(item?.subject, 140), section: clean(item?.section, 30).toLowerCase() || 'general', priority: item?.priority === 'required' ? 'required' : 'optional' })).filter((item) => item.subject).slice(0, LIMITS.imageNeeds),
    questions: list(data.questions, LIMITS.openQuestions, 200)
  };
}

/** The labels the rest of the research already uses as its topic list (coverage checks, the "not found" list, the research object). */
const topicsOf = (plan) => (plan?.categories || []).map((item) => item.label);

/** The plan as the agent reads it in its instructions (compact: what to find, how important, where it is usually published). */
function agentView(plan) {
  if (!plan) return undefined;
  return {
    pages: plan.pages.length ? plan.pages : undefined,
    categories: plan.categories.map((item) => ({ label: item.label, priority: item.priority, ...(item.subtopics?.length ? { subtopics: item.subtopics.map((sub) => `${sub.label} [${sub.kind}]`) } : {}), ...(item.questions.length ? { find: item.questions } : {}), ...(item.entityTypes.length ? { records: item.entityTypes } : {}), ...(item.expectedSources.length ? { look_in: item.expectedSources } : {}) })),
    image_needs: plan.imageNeeds.length ? plan.imageNeeds.map((item) => `${item.subject} (${item.section}${item.priority === 'required' ? ', required' : ''})`) : undefined,
    questions: plan.questions.length ? plan.questions : undefined
  };
}

/** For the logs: one line with the plan's shape. */
const describePlan = (plan) => `${plan.source}: ${plan.categories.length} categor${plan.categories.length === 1 ? 'y' : 'ies'} (${plan.categories.filter((item) => item.priority === 'required').map((item) => item.label).join(', ') || 'none'} required), ${plan.pages.length} page(s), ${plan.imageNeeds.length} image need(s), ${plan.questions.length} question(s)${plan.reason ? ` [${plan.reason}]` : ''}`;

module.exports = { buildResearchPlan, fallbackPlan, topicsOf, agentView, describePlan, subtopicsOf, LIMITS, KINDS };
