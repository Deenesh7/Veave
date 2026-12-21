/**
 * Research completeness: the research plan compared with what was really collected.
 *
 * Every planned category is one of
 *   covered            enough verified facts that are about it (by the finding's own topic label or its record type)
 *   partial            something, but not enough: one verified fact, facts that only mention it in passing, or only unverified facts
 *   declared_missing   the agent looked and said in finish_research that the web does not have it (honest, not blocking)
 *   missing            nothing at all
 *
 * A category the plan breaks into SUBTOPICS (admissions: eligibility, procedure, dates, selection) is judged per subtopic: covered only when
 * every subtopic is answered by an independent verified fact of the right kind (a date for "dates", a person in a current role for "the
 * current head"), never because the category's name appears in a fact. A subtopic the agent says is not published counts as UNAVAILABLE
 * only after a gap round has looked for it; it is reported, never filled. Categories without subtopics keep the facts-per-category rule.
 *
 * The verdict decides whether the agent may finish, whether another research round is worth running for the gaps, and the final status
 * (completed / partial / insufficient) instead of the old "3 pages and 3 facts". It never lowers the bar of verification: only verified
 * facts cover a category, and nothing is invented to fill one.
 */
const stem = (word) => word.slice(0, Math.max(4, word.length - 2));
// A stem matches at the START of a word: "port" (portal) is not in "reporting", "appl" is in "applicants".
const stemRe = new Map();
const hasStem = (text, word) => {
  if (!stemRe.has(word)) stemRe.set(word, new RegExp(`(?:^|[^\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u'));
  return stemRe.get(word).test(text);
};
const GENERIC = new Set(['information', 'details', 'about', 'overview', 'general', 'other', 'their', 'with', 'from', 'that', 'this', 'list', 'and', 'the', 'its', 'key', 'main', 'important']);
const wordsOf = (value) => (String(value || '').toLowerCase().match(/[a-z]{4,}/g) || []).filter((word) => !GENERIC.has(word));

// The same slug as the findings' topic labels (researchObject.topicSlug), kept here so this module needs nothing from the browser side.
const topicSlug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'other';
const int = (value, fallback) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) && n >= 0 ? n : fallback; };
const num = (value, fallback) => { const n = Number.parseFloat(value); return Number.isFinite(n) ? n : fallback; };

/** Settings (env), every one optional. */
function completenessSettings(env = process.env) {
  return {
    factsPerCategory: Math.max(1, int(env.RESEARCH_FACTS_PER_CATEGORY, 2)),
    completeScore: Math.min(1, Math.max(0, num(env.RESEARCH_COMPLETE_SCORE, 0.7))),
    gapRounds: int(env.RESEARCH_GAP_ROUNDS, 2),
    gapIterations: Math.max(2, int(env.RESEARCH_GAP_ITERATIONS, 10)),
    // A gap round ends after this many turns in a row without a new verified fact (0 = never early).
    gapStallTurns: int(env.RESEARCH_GAP_STALL_TURNS, 3),
    // Statements on official pages already read that answer open subtopics are saved word for word (harvest.js); at most harvestLimit a pass.
    harvest: String(env.RESEARCH_HARVEST ?? 'true').toLowerCase() !== 'false',
    harvestLimit: Math.max(1, int(env.RESEARCH_HARVEST_LIMIT, 12))
  };
}

/** How strongly one finding is about one category: 2 = by its topic label or record type, 1 = its claim mentions it, 0 = not. */
function relation(item, category) {
  const labelWords = [...new Set([...wordsOf(category.label), ...wordsOf(category.id.replace(/_/g, ' '))])].map(stem);
  if (!labelWords.length) return 0;
  const section = String(item.section || '').toLowerCase();
  if (section === category.id) return 2;
  const sectionWords = wordsOf(section.replace(/_/g, ' ')).map(stem);
  if (sectionWords.some((word) => labelWords.includes(word))) return 2;
  if (item.entity?.type && (category.entityTypes || []).some((type) => type === item.entity.type || stem(type) === stem(item.entity.type))) return 2;
  const claim = String(item.claim || '').toLowerCase();
  return labelWords.some((word) => claim.includes(word)) ? 1 : 0;
}

/**
 * How strongly a page READ in this research is about a category: its title, address and headings name the category (2), or its text
 * mentions the category's words several times (1), or not at all (0). Used to tell the agent which pages it read hold facts it has not
 * recorded yet, without pestering it about pages that are about something else.
 */
function pageRelevance(page, category) {
  const labelWords = [...new Set([...wordsOf(category.label), ...wordsOf(String(category.id || '').replace(/_/g, ' ')), ...(category.entityTypes || []).flatMap((type) => wordsOf(String(type).replace(/_/g, ' ')))])].map(stem);
  if (!labelWords.length || !page) return 0;
  let path = '';
  try { path = new URL(page.finalUrl || page.url).pathname; } catch { path = String(page.url || ''); }
  const head = `${page.title || ''} ${path.replace(/[-_/.]+/g, ' ')} ${(page.headings || []).slice(0, 12).map((heading) => heading.text).join(' ')}`.toLowerCase();
  if (labelWords.some((word) => head.includes(word))) return 2;
  const body = String(page.text || '').slice(0, 6000).toLowerCase();
  const hits = labelWords.reduce((total, word) => total + (body.split(word).length - 1), 0);
  return hits >= 3 ? 1 : 0;
}

// Words that say nothing about WHAT a sentence answers ("IISc's official site lists ..."): never evidence for a subtopic.
const VAGUE = new Set(['official', 'site', 'website', 'page', 'pages', 'lists', 'listed', 'list', 'states', 'stated', 'describes', 'described', 'mentions', 'provides', 'offers', 'information', 'details',
  'general', 'overview', 'types', 'type', 'levels', 'level', 'various', 'several', 'other', 'others', 'name', 'names', 'institute', 'institution', 'institutions', 'university', 'college', 'organisation',
  'organization', 'school', 'company', 'main', 'current', 'recent', 'senior', 'structure', 'process', 'including', 'include', 'includes', 'among', 'number']);
/**
 * The stems a subtopic's answer is recognised by, in two groups: its LABEL's own words and its TERMS, both without the category's words (they
 * say only what it is about), vague words, or the organisation's own name (every sentence about it contains that).
 */
function subtopicStems(subtopic, category, { nameWords = [] } = {}) {
  const drop = new Set([...wordsOf(category.label), ...wordsOf(String(category.id || '').replace(/_/g, ' ')), ...nameWords.flatMap(wordsOf), ...VAGUE].map(stem));
  const keep = (words) => [...new Set(words.filter((word) => !VAGUE.has(word)).map(stem))].filter((word) => !drop.has(word));
  const label = keep(wordsOf(subtopic.label));
  // Figures a term names (a founding year) count too: wordsOf keeps letters only.
  const figures = (subtopic.terms || []).flatMap((term) => String(term).match(/\b\d{3,}\b/g) || []);
  const terms = [...keep((subtopic.terms || []).flatMap(wordsOf)), ...new Set(figures)].filter((word) => !label.includes(word));
  const all = [...label, ...terms];
  return Object.assign(all.length ? all : [...new Set(wordsOf(subtopic.label).map(stem))], { label, terms });
}

/**
 * How strongly a sentence answers a subtopic: 0 = not at all; a word of its label counts double, a term once. Vague words, the category's
 * and the organisation's own words were already taken out of the stems, and a fact answers one subtopic only (judgeSubtopics).
 */
function answerScore(text, stems) {
  const labelHits = stems.label.filter((word) => hasStem(text, word)).length;
  const termHits = stems.terms.filter((word) => hasStem(text, word)).length;
  return labelHits * 2 + termHits;
}

const MONTH = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
/** Does the finding hold the KIND of answer the subtopic needs (a real date, a figure, a current office holder ...)? */
function kindHolds(kind, item) {
  const text = String(item.claim || '');
  switch (kind) {
    case 'date': return MONTH.test(text) || /\b(?:19|20)\d\d\b/.test(text) || /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/.test(text);
    case 'number': return /\d/.test(text);
    case 'contact': return /@[\w-]+\.[\w.]+|\+?\d[\d\s()-]{6,}\d|\b\d{3}\s?\d{3}\b|\bp\.?o\.? box\b/i.test(text);
    // A list of things: the page-checked items of the finding, or a typed list of two or more (not any sentence with commas).
    case 'list': return (item.listItems || []).length >= 2 || /;/.test(String(item.entity?.fields?.name || '')) || /\b(?:are|include|includes|including|such as|lists?|:)\s+[A-Z0-9][^,]{1,60},\s*[A-Z0-9][^,]{1,60},/.test(text);
    case 'person': { const person = classify(item); return Boolean(person && person.roleKind !== 'other'); }
    case 'person_current': { const person = classify(item); return Boolean(person && person.roleKind !== 'other' && person.tenure === 'current'); }
    default: return true;
  }
}
const classify = (item) => require('./people').classifyPerson({ claim: item.claim, fields: item.entity?.fields || {} });

/** One subtopic of a category: answered (by which verified facts), conflicting, only unverified, unavailable (looked for, not published), or open. */
function judgeSubtopic(subtopic, category, findings, { missing = [], tried = new Set(), conflictIds = new Set(), nameWords = [], taken = new Set(), homeOf = null } = {}) {
  const stems = subtopicStems(subtopic, category, { nameWords });
  const labelStems = new Set(stems.label.length ? stems.label : stems);
  // The words only THIS subtopic has among its siblings: "applic" belongs to "Application procedure" and "Application dates" alike, so it
  // tells neither apart; "procedur" does.
  const siblingStems = new Set((category.subtopics || []).filter((other) => other.id !== subtopic.id).flatMap((other) => [...subtopicStems(other, category, { nameWords })]));
  const shared = (word) => [...siblingStems].some((other) => other.startsWith(word) || word.startsWith(other)); // "appl" (apply) ~ "applicati"
  const ownLabel = stems.label.filter((word) => !shared(word));
  const ownTerms = stems.terms.filter((word) => !shared(word));
  // The agent's tag names THIS subtopic: its id, or words of its label (one shared term is not enough: "Programme types" is no research initiative).
  const isTagged = (item) => {
    if (!item.subtopic) return false;
    if (topicSlug(item.subtopic) === subtopic.id) return true;
    const own = wordsOf(item.subtopic).filter((word) => !VAGUE.has(word)).map(stem);
    return own.length > 0 && own.every((word) => labelStems.has(word));
  };
  // The claim itself (not its topic label, which only says where it was filed).
  const textOf = (item) => String(item.claim || '').toLowerCase();
  const about = (item) => {
    const score = answerScore(textOf(item), stems);
    if (!score) return false; // it must say something about the subtopic, not only that the category exists
    // ... and belong here: tagged with this subtopic, clearly about it (a word of its label, or two of its terms), or filed under this
    // category, or under a topic of no plan category at all ("history_milestones" for the founding). A fact filed under ANOTHER category
    // answers here only clearly: "Bachelor of Science (Research)" is a programme, not a research initiative.
    const text = textOf(item);
    // A subtopic that needs a specific kind of value (a date, a figure, a contact, a person) is clear from one of its terms plus that value:
    // the founding year filed under an optional "History" category is still the founding.
    const termHits = stems.terms.filter((word) => hasStem(text, word)).length;
    const specific = ['date', 'number', 'contact', 'person_current', 'person'].includes(subtopic.kind) && kindHolds(subtopic.kind, item);
    const strong = stems.label.some((word) => hasStem(text, word)) || termHits >= 2 || (specific && termHits >= 1);
    // A plain-text subtopic has no value to check, only words: it needs its tag, a word of its label that no sibling has, or two terms that
    // no sibling has. An interview-schedule sentence is not the application procedure; a programmes list is not the selection route.
    if (subtopic.kind === 'text' && !isTagged(item)) return (ownLabel.length ? ownLabel : stems.label).some((word) => hasStem(text, word)) || ownTerms.filter((word) => hasStem(text, word)).length >= 2;
    if (isTagged(item) || strong) return true;
    const home = homeOf ? homeOf(item) : (relation(item, category) > 0 ? [category.id] : []);
    return home.length === 0 || home.includes(category.id);
  };
  const related = findings.filter(about);
  // A fact answers one subtopic of a category, not several: one sentence about application dates is not also the procedure and the selection.
  const answering = related.filter((item) => item.status === 'verified' && kindHolds(subtopic.kind, item) && !taken.has(item.id));
  const clean = answering.filter((item) => !conflictIds.has(item.id));
  const unverified = related.filter((item) => item.status !== 'verified').length;
  const declared = declaredMissing({ label: subtopic.label }, missing);
  let state;
  if (clean.length) state = 'answered';
  else if (answering.length) state = 'conflicting';
  else if (declared && tried.has(`${category.id}:${subtopic.id}`)) state = 'unavailable';
  else state = 'open';
  // A related verified fact that is not of the needed kind (a general statement, a former director for "the current head") is shown as such.
  const notEnough = related.filter((item) => item.status === 'verified' && !answering.includes(item)).length;
  // How well each answering fact fits this subtopic: the agent's own tag, then a specific kind (a date for a date), then the words.
  const fits = Object.fromEntries(clean.map((item) => [item.id, (isTagged(item) ? 6 : 0) + (['date', 'number', 'contact', 'person_current', 'person'].includes(subtopic.kind) ? 3 : 0) + answerScore(textOf(item), stems)]));
  return { id: subtopic.id, label: subtopic.label, kind: subtopic.kind, state, factIds: clean.map((item) => item.id).slice(0, 10), unverified, notOfKind: notEnough, declared, candidates: clean.length, fits };
}

/**
 * All subtopics of a category, each fact answering at most one of them. Every fact goes to the subtopic it fits best (the agent's tag, the
 * needed kind, the words), a subtopic with fewer candidates first on a tie; a fact no subtopic claimed stays free for any it fits.
 */
function judgeSubtopics(category, findings, options = {}) {
  const first = new Map(category.subtopics.map((sub) => [sub.id, judgeSubtopic(sub, category, findings, options)]));
  const pairs = [];
  for (const [subId, verdict] of first) for (const [factId, fit] of Object.entries(verdict.fits || {})) pairs.push({ subId, factId, fit, scarcity: verdict.candidates });
  pairs.sort((a, b) => b.fit - a.fit || a.scarcity - b.scarcity);
  const owner = new Map();
  const owns = new Set();
  for (const pair of pairs) if (!owner.has(pair.factId) && !owns.has(pair.subId)) { owner.set(pair.factId, pair.subId); owns.add(pair.subId); }
  return category.subtopics.map((sub) => {
    const taken = new Set([...owner].filter(([, subId]) => subId !== sub.id).map(([factId]) => factId));
    const verdict = judgeSubtopic(sub, category, findings, { ...options, taken });
    if (verdict.state !== 'answered' && first.get(sub.id).state === 'answered') verdict.sharedOnly = true; // its only facts answer another subtopic
    return verdict;
  });
}

/**
 * The plan categories a fact is FILED under: its topic label or record type names them (relation 2). A word of its sentence is no filing
 * ("government vesting order" does not file the founding under "Leadership and governance"); none = a topic of its own.
 */
function homeCategories(item, categories) {
  return categories.filter((category) => relation(item, category) >= 2).map((category) => category.id);
}

/** Did the agent say this category cannot be found (its "missing" list names it)? */
function declaredMissing(category, missing = []) {
  const labelWords = wordsOf(category.label).map(stem);
  if (!labelWords.length) return false;
  return (Array.isArray(missing) ? missing : []).some((line) => { const lower = String(line).toLowerCase(); return labelWords.filter((word) => lower.includes(word)).length >= Math.min(2, labelWords.length); });
}

/**
 * Queries aimed at one gap, each with the organisation's name (never a generic query). With open subtopics: one query per open subtopic
 * (on the official site when its address is known, then the open web), so a missing "admission dates" is searched for as such.
 */
function queriesFor(category, organization = '', location = '', { open = [], officialUrl = '' } = {}) {
  const subject = [organization, location && !String(organization).toLowerCase().includes(String(location).toLowerCase().split(',')[0]) ? String(location).split(',')[0] : ''].filter(Boolean).join(' ');
  let host = '';
  try { host = officialUrl ? new URL(officialUrl).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }
  const tidy = (query) => query.replace(/[?]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (open.length) {
    const out = open.slice(0, 4).flatMap((sub) => [host ? `site:${host} ${category.label} ${sub.label}` : null, `${subject} ${category.label} ${sub.label}`]).filter(Boolean);
    return [...new Set(out.map(tidy))].slice(0, 6);
  }
  const out = [...(category.questions || []).slice(0, 1).map((question) => `${subject} ${question}`), `${subject} ${category.label}`];
  return [...new Set(out.map(tidy))].slice(0, 2);
}

/**
 * Links seen on pages already read that were not opened yet and look like they hold a gap: their text or address names the category or one
 * of its open subtopics ("Eligibility", /admissions/important-dates). Links of the official site first.
 * @param pages session page records; @param isRead (url) => boolean; @param official (url) => boolean
 */
function relevantLinks(pages, category, { open = [], isRead = () => false, official = () => false, limit = 6, nameWords = [] } = {}) {
  const categoryStems = [...new Set([...wordsOf(category.label), ...wordsOf(String(category.id || '').replace(/_/g, ' '))].map(stem))];
  const subStems = [...new Set(open.flatMap((sub) => [...subtopicStems(sub, category, { nameWords })]))];
  const seen = new Map();
  for (const page of pages) {
    for (const link of page.links || []) {
      if (!link?.url || isRead(link.url) || /\.(?:jpe?g|png|gif|svg|webp|zip|docx?|xlsx?|pptx?)(?:$|\?)/i.test(link.url) || /^(?:mailto|tel|javascript):/i.test(link.url)) continue;
      let path = '';
      try { path = new URL(link.url).pathname; } catch { continue; }
      const text = `${link.text || ''} ${path.replace(/[-_/.]+/g, ' ')}`.toLowerCase();
      const sub = subStems.filter((word) => text.includes(word)).length;
      const cat = categoryStems.filter((word) => text.includes(word)).length;
      if (!sub && !cat) continue;
      const score = sub * 3 + cat + (official(link.url) ? 2 : 0) + (link.nav || link.footer ? -1 : 0);
      const known = seen.get(link.url);
      if (!known || known.score < score) seen.set(link.url, { url: link.url, text: String(link.text || '').slice(0, 60), score, subtopic: sub > 0 });
    }
  }
  return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * @param input { plan, findings: [finding items], missing: [what the agent said it could not find], images: { selected: [], discovered: n }, pages, settings }
 * @returns {{ planned, score, status, reason, categories, required, gaps, imageNeeds, suggestedQueries }}
 */
function evaluateCompleteness({ plan, findings = [], missing = [], images = {}, pages = 0, settings = completenessSettings(), tried = new Set(), conflictIds = new Set() }) {
  const verified = findings.filter((item) => item.status === 'verified');
  const categories = plan?.categories || [];
  if (!categories.length) {
    // Nothing was planned: the old minimum (pages read and verified facts) is all that can be judged.
    const ok = pages >= 3 && verified.length >= 3;
    return { planned: false, score: ok ? 1 : 0, status: ok ? 'completed' : (pages >= 1 && findings.length ? 'partial' : 'insufficient'), reason: ok ? '' : `${pages} page(s) read and ${verified.length} verified finding(s) (at least 3 of each are needed)`, categories: [], required: { total: 0, covered: 0, partial: 0, missing: 0 }, gaps: [], imageNeeds: [], suggestedQueries: [] };
  }
  const rows = categories.map((category) => {
    let strong = 0; let weak = 0; let unverified = 0;
    const factIds = [];
    for (const item of findings) {
      const how = relation(item, category);
      if (!how) continue;
      if (item.status !== 'verified') { unverified += 1; continue; }
      if (how === 2) strong += 1; else weak += 1;
      if (factIds.length < 20) factIds.push(item.id);
    }
    let state;
    let resolved = false;
    let subtopics = null;
    if (category.subtopics?.length) {
      // Judged per subtopic: covered only when each is answered by a verified fact of the right kind.
      subtopics = judgeSubtopics(category, findings, { missing, tried, conflictIds, nameWords: [plan.identity?.organization || ''], homeOf: (item) => homeCategories(item, plan.categories) });
      const answered = subtopics.filter((sub) => sub.state === 'answered').length;
      const unavailable = subtopics.filter((sub) => sub.state === 'unavailable').length;
      if (answered === subtopics.length) state = 'covered';
      else if (unavailable === subtopics.length) state = 'declared_missing';
      else if (answered || strong || weak || unverified) state = 'partial';
      else state = declaredMissing(category, missing) && tried.has(category.id) ? 'declared_missing' : 'missing';
      // What is left is looked for and not published: reported as unavailable, nothing more to research (but not "covered").
      resolved = state === 'partial' && answered > 0 && answered + unavailable === subtopics.length;
    } else {
      if (strong >= settings.factsPerCategory) state = 'covered';
      else if (strong || weak || unverified) state = 'partial';
      else state = declaredMissing(category, missing) ? 'declared_missing' : 'missing';
      // Some facts, and the agent says the rest is not on the web: nothing more to look for, but the category stays partial (it used to
      // count as covered, which let one fact stand for a whole category).
      resolved = state === 'partial' && strong > 0 && declaredMissing(category, missing);
    }
    return { id: category.id, label: category.label, priority: category.priority, state, resolved, verified: strong, mentions: weak, unverified, factIds, ...(subtopics ? { subtopics, open: subtopics.filter((sub) => sub.state === 'open' || sub.state === 'conflicting').map((sub) => sub.label), unavailable: subtopics.filter((sub) => sub.state === 'unavailable').map((sub) => sub.label) } : {}) };
  });
  const weight = (row) => (row.priority === 'required' ? 2 : 1);
  // A category with subtopics is worth the share of its subtopics answered (what is not published is left out, like a declared-missing category).
  const value = (row) => {
    if (row.state === 'covered') return 1;
    if (row.subtopics) { const counted = row.subtopics.filter((sub) => sub.state !== 'unavailable').length; return counted ? row.subtopics.filter((sub) => sub.state === 'answered').length / counted : 0; }
    return row.state === 'partial' ? 0.5 : 0;
  };
  // A category the agent says the web does not have is left out of the score: research cannot find what is not published.
  const scored = rows.filter((row) => row.state !== 'declared_missing');
  const total = scored.reduce((sum, row) => sum + weight(row), 0);
  const score = total ? Math.round((scored.reduce((sum, row) => sum + weight(row) * value(row), 0) / total) * 100) / 100 : 0;
  const requiredRows = rows.filter((row) => row.priority === 'required');
  const required = { total: requiredRows.length, covered: requiredRows.filter((row) => row.state === 'covered').length, partial: requiredRows.filter((row) => row.state === 'partial').length, missing: requiredRows.filter((row) => row.state === 'missing').length, declaredMissing: requiredRows.filter((row) => row.state === 'declared_missing').length };
  const gaps = rows.filter((row) => (row.state === 'missing' || row.state === 'partial') && !row.resolved).sort((a, b) => weight(b) - weight(a) || value(a) - value(b));
  const requiredOpen = gaps.filter((row) => row.priority === 'required').length;
  let status;
  if (!verified.length || !pages) status = 'insufficient';
  else if (!requiredOpen && score >= settings.completeScore) status = 'completed';
  else if (required.total && required.covered === 0 && score < 0.25) status = 'insufficient';
  else status = 'partial';
  const reason = status === 'completed' ? '' : [
    !verified.length ? 'no verified facts' : '',
    requiredOpen ? `required still open: ${gaps.filter((row) => row.priority === 'required').map((row) => `${row.label} (${row.state}${row.open?.length ? `: ${row.open.join(', ')}` : ''})`).join(', ')}` : '',
    score < settings.completeScore ? `coverage score ${score} below ${settings.completeScore}` : ''
  ].filter(Boolean).join('; ');
  // Picture needs: reported, never invented. A discovered picture is not a selected one.
  const selected = images.selected || [];
  const imageNeeds = (plan.imageNeeds || []).map((need) => ({ ...need, selected: selected.filter((image) => image.section === need.section).length }));
  const byId = new Map(categories.map((category) => [category.id, category]));
  const openSubs = (row) => (row.subtopics || []).filter((sub) => sub.state === 'open' || sub.state === 'conflicting').map((sub) => byId.get(row.id).subtopics.find((item) => item.id === sub.id)).filter(Boolean);
  const suggestedQueries = gaps.slice(0, 6).flatMap((row) => queriesFor(byId.get(row.id), plan.identity?.organization, plan.identity?.location, { open: openSubs(row), officialUrl: plan.identity?.officialUrl }));
  return { planned: true, score, status, reason, categories: rows, required, gaps: gaps.map(({ id, label, priority, state, verified: count, open }) => ({ id, label, priority, state, verified: count, ...(open ? { open } : {}) })), imageNeeds, suggestedQueries: [...new Set(suggestedQueries)].slice(0, 12) };
}

/** The gaps worth another research round: required categories that are missing or partial. */
const requiredGaps = (evaluation) => (evaluation?.gaps || []).filter((gap) => gap.priority === 'required');

/** The instruction for a gap round: exactly what is still missing and how to look for it. */
const KIND_HINT = { date: 'needs a real date or period', number: 'needs the figure', person_current: 'the person who holds it NOW, with the role; a founder or former holder does not count', person: 'a named person with the role', contact: 'the address, phone or e-mail', list: 'every item, as listed' };

function gapPrompt(evaluation, plan, round) {
  const byId = new Map((plan?.categories || []).map((category) => [category.id, category]));
  const lines = requiredGaps(evaluation).map((gap) => {
    const category = byId.get(gap.id) || {};
    if (gap.open?.length) return `- ${gap.label}: still to find: ${gap.open.map((label) => { const sub = (category.subtopics || []).find((item) => item.label === label); return `${label}${sub && sub.kind !== 'text' ? ` (${KIND_HINT[sub.kind]})` : ''}`; }).join('; ')}${category.expectedSources?.length ? ` [usually in: ${category.expectedSources.join(', ')}]` : ''}`;
    return `- ${gap.label} (${gap.state === 'partial' ? `only ${gap.verified} verified fact(s) so far` : 'nothing verified yet'})${category.questions?.length ? `: find ${category.questions.join('; ')}` : ''}${category.expectedSources?.length ? ` [usually in: ${category.expectedSources.join(', ')}]` : ''}`;
  });
  const queries = [...new Set(requiredGaps(evaluation).flatMap((gap) => { const category = byId.get(gap.id); if (!category) return []; const open = (category.subtopics || []).filter((sub) => (gap.open || []).includes(sub.label)); return queriesFor(category, plan.identity?.organization, plan.identity?.location, { open, officialUrl: plan.identity?.officialUrl }); }))];
  return `GAP ROUND ${round + 1}: the research so far is incomplete. These REQUIRED categories still lack verified facts:\n${lines.join('\n')}\n\nSuggested searches (adapt them to what you know): ${queries.slice(0, 6).map((query) => `"${query}"`).join(', ') || 'none'}.\nResearch ONLY these gaps: find the pages that state them (the official site's own pages first: get_internal_links with a filter, then searches), read them with extract_content, and save_finding every fact with its exact quote, using the category name as the section. Pages you already read are free to read again. If a category is really not published anywhere, name it in finish_research "missing". Never invent. Then call finish_research.`;
}

/** For the logs: one line per evaluation. */
const describe = (evaluation) => (evaluation.planned
  ? `${evaluation.status}, score ${evaluation.score}; required ${evaluation.required.covered}/${evaluation.required.total} covered, ${evaluation.required.partial} partial, ${evaluation.required.missing} missing, ${evaluation.required.declaredMissing} not published; ${evaluation.categories.map((row) => `${row.id}=${row.state}(${row.subtopics ? `${row.subtopics.filter((sub) => sub.state === 'answered').length}/${row.subtopics.length} subtopics${row.open?.length ? `; open: ${row.open.join(', ')}` : ''}${row.unavailable?.length ? `; unavailable: ${row.unavailable.join(', ')}` : ''}` : row.verified}${row.resolved ? ', rest not published' : ''})`).join(' ')}`
  : `${evaluation.status} (no plan: ${evaluation.reason || 'minimum reached'})`);

module.exports = { evaluateCompleteness, completenessSettings, requiredGaps, gapPrompt, queriesFor, relation, pageRelevance, relevantLinks, judgeSubtopic, judgeSubtopics, subtopicStems, answerScore, kindHolds, declaredMissing, describe };
